pub mod python;
pub mod workspaces;

use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{Query, State};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use lite_core::{
	is_realpath_in_workspace, resolve_workspace_path, CoreError, ProjectMemberRoot,
	WorkspaceBackend, PROTOCOL_VERSION,
};
use lite_fs::LocalFsBackend;
use lite_lsp::{LanguageManager, OverlayInput};
use lite_pty::{PtyEvent, PtyManager};
use lite_scm::ScmService;
use lite_search::{search_workspace_code, search_workspace_files, CodeSearchOptions};
use python::PythonRunManager;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use tokio::sync::mpsc;
use tower_http::compression::CompressionLayer;
use tower_http::services::{ServeDir, ServeFile};
use uuid::Uuid;
use workspaces::{
	browse_directories, now_millis, ProjectSummary, ProjectWorkspaceAction, WorkspaceCatalogStore,
};

const SERVER_VERSION: &str = "0.3.1-rust";

#[derive(Debug, Clone)]
pub struct ServerConfig {
	pub host: String,
	pub port: u16,
	pub root_cwd: PathBuf,
	pub allowed_roots: Vec<PathBuf>,
	pub web_dist: Option<PathBuf>,
	pub pkg_root: Option<PathBuf>,
	pub workspaces_file: Option<PathBuf>,
	pub auth_token: Option<String>,
}

impl ServerConfig {
	pub fn new(root_cwd: PathBuf) -> Self {
		let canonical = std::fs::canonicalize(&root_cwd).unwrap_or(root_cwd);
		Self {
			host: "127.0.0.1".to_string(),
			port: 8787,
			allowed_roots: vec![canonical.clone()],
			root_cwd: canonical,
			web_dist: None,
			pkg_root: None,
			workspaces_file: None,
			auth_token: None,
		}
	}
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct TerminalInfo {
	id: String,
	path_style: &'static str,
	cwd: String,
	title: String,
	cols: u16,
	rows: u16,
	running: bool,
	exit_code: Option<i32>,
}

struct ClientSession {
	cwd: PathBuf,
	workspace_id: String,
	workspace_root: Option<String>,
	rev: u64,
	projects: Vec<ProjectSummary>,
	terminals: HashMap<String, Vec<TerminalInfo>>,
}

impl ClientSession {
	fn new(initial_cwd: PathBuf) -> Self {
		let cwd_str = initial_cwd.display().to_string();
		let ws_id = project_root_key(&initial_cwd);
		Self {
			cwd: initial_cwd,
			workspace_id: ws_id,
			workspace_root: None,
			rev: 0,
			projects: vec![ProjectSummary {
				path: cwd_str,
				last_used: now_millis(),
			}],
			terminals: HashMap::new(),
		}
	}

	fn next_snapshot(&mut self) -> Value {
		self.rev += 1;
		json!({
			"type": "snapshot",
			"state": {
				"cwd": self.cwd.display().to_string(),
				"workspaceId": self.workspace_id,
				"workspaceRoot": self.workspace_root,
				"rev": self.rev,
			}
		})
	}

	fn remember_project(&mut self, dir: &Path) {
		let p = dir.display().to_string();
		if let Some(existing) = self.projects.iter_mut().find(|e| e.path == p) {
			existing.last_used = now_millis();
		} else {
			self.projects.push(ProjectSummary {
				path: p,
				last_used: now_millis(),
			});
		}
		self.projects.sort_by(|a, b| b.last_used.cmp(&a.last_used));
	}

	fn terminals_for(&self, ws_id: &str) -> Vec<TerminalInfo> {
		self.terminals.get(ws_id).cloned().unwrap_or_default()
	}
}

fn project_root_key(dir: &Path) -> String {
	let canonical = std::fs::canonicalize(dir).unwrap_or_else(|_| dir.to_path_buf());
	let s = canonical.display().to_string();
	if cfg!(windows) {
		s.to_ascii_lowercase()
	} else {
		s
	}
}

pub struct AppState {
	pub config: ServerConfig,
	pub fs: Arc<LocalFsBackend>,
	pub pty: Arc<PtyManager>,
	pub scm: Arc<ScmService>,
	pub lsp: Arc<LanguageManager>,
	pub python: Arc<PythonRunManager>,
	pub workspaces: Arc<WorkspaceCatalogStore>,
	sessions: Mutex<HashMap<String, ClientSession>>,
}

impl AppState {
	pub fn new(config: ServerConfig) -> Arc<Self> {
		let pkg_root = config.pkg_root.clone();
		let ws_file = config
			.workspaces_file
			.clone()
			.unwrap_or_else(WorkspaceCatalogStore::default_file_path);
		Arc::new(Self {
			config,
			fs: Arc::new(LocalFsBackend::new()),
			pty: Arc::new(PtyManager::new()),
			scm: Arc::new(ScmService::new()),
			lsp: Arc::new(LanguageManager::new(pkg_root, None)),
			python: Arc::new(PythonRunManager::new()),
			workspaces: Arc::new(WorkspaceCatalogStore::new(ws_file)),
			sessions: Mutex::new(HashMap::new()),
		})
	}

	fn is_allowed_root(&self, candidate: &Path, client_id: Option<&str>) -> bool {
		let Ok(real) = std::fs::canonicalize(candidate) else {
			return false;
		};
		if self.config.allowed_roots.iter().any(|allowed| {
			let real_allowed = std::fs::canonicalize(allowed).unwrap_or_else(|_| allowed.clone());
			real == real_allowed || real.starts_with(&real_allowed)
		}) {
			return true;
		}
		if let Some(cid) = client_id {
			if let Ok(map) = self.sessions.lock() {
				if let Some(sess) = map.get(cid) {
					let real_cwd = std::fs::canonicalize(&sess.cwd).unwrap_or_else(|_| sess.cwd.clone());
					if real == real_cwd || real.starts_with(&real_cwd) {
						return true;
					}
					if let Some(ref wr) = sess.workspace_root {
						let real_wr = std::fs::canonicalize(wr).unwrap_or_else(|_| PathBuf::from(wr));
						if real == real_wr {
							return true;
						}
					}
					if sess.projects.iter().any(|p| {
						let rp = std::fs::canonicalize(&p.path).unwrap_or_else(|_| PathBuf::from(&p.path));
						real == rp || real.starts_with(&rp)
					}) {
						return true;
					}
				}
			}
		}
		// Allow any registered Workspace member directory
		let cat = self.workspaces.read_prepared();
		cat.workspaces.iter().any(|ws| {
			ws.root
				.as_deref()
				.map(|r| std::fs::canonicalize(r).unwrap_or_else(|_| PathBuf::from(r)) == real)
				.unwrap_or(false)
				|| ws.paths.iter().any(|p| {
					let rp = std::fs::canonicalize(p).unwrap_or_else(|_| PathBuf::from(p));
					real == rp || real.starts_with(&rp)
				})
		})
	}

	fn resolve_cwd(
		&self,
		requested: Option<&str>,
		fallback: &Path,
		client_id: Option<&str>,
	) -> Result<PathBuf, StatusCode> {
		match requested {
			Some(raw) if !raw.trim().is_empty() => {
				let p = PathBuf::from(raw);
				if self.is_allowed_root(&p, client_id) {
					Ok(std::fs::canonicalize(&p).unwrap_or(p))
				} else {
					Err(StatusCode::FORBIDDEN)
				}
			}
			_ => Ok(fallback.to_path_buf()),
		}
	}

	fn client_cwd(&self, client_id: Option<&str>) -> PathBuf {
		client_id
			.and_then(|cid| self.sessions.lock().ok()?.get(cid).map(|s| s.cwd.clone()))
			.unwrap_or_else(|| self.config.root_cwd.clone())
	}

	fn workspace_member_roots(&self, client_id: Option<&str>, active_cwd: &Path) -> Vec<ProjectMemberRoot> {
		let ws_root = client_id.and_then(|cid| {
			self.sessions
				.lock()
				.ok()?
				.get(cid)
				.and_then(|s| s.workspace_root.clone())
		});
		let mut out = Vec::new();
		let mut seen = std::collections::HashSet::new();
		let add = |out: &mut Vec<ProjectMemberRoot>,
		           seen: &mut std::collections::HashSet<PathBuf>,
		           p: &Path,
		           label: Option<&str>| {
			let real = std::fs::canonicalize(p).unwrap_or_else(|_| p.to_path_buf());
			if !real.is_dir() || !seen.insert(real.clone()) {
				return;
			}
			let name = label
				.map(|s| s.trim().to_string())
				.filter(|s| !s.is_empty())
				.unwrap_or_else(|| {
					real.file_name()
						.and_then(|s| s.to_str())
						.unwrap_or("workspace")
						.to_string()
				});
			out.push(ProjectMemberRoot {
				cwd: real.display().to_string(),
				name,
			});
		};

		if let Some(wr) = ws_root {
			let cat = self.workspaces.read_prepared();
			if let Some(group) = cat.workspaces.iter().find(|w| w.root.as_deref() == Some(&wr)) {
				let active_real = std::fs::canonicalize(active_cwd).unwrap_or_else(|_| active_cwd.to_path_buf());
				for mp in &group.paths {
					if std::fs::canonicalize(mp).unwrap_or_else(|_| PathBuf::from(mp)) == active_real {
						let label = group.project_names.as_ref().and_then(|m| m.get(mp)).map(|s| s.as_str());
						add(&mut out, &mut seen, Path::new(mp), label);
					}
				}
				for mp in &group.paths {
					let label = group.project_names.as_ref().and_then(|m| m.get(mp)).map(|s| s.as_str());
					add(&mut out, &mut seen, Path::new(mp), label);
				}
			}
		}
		if out.is_empty() {
			add(&mut out, &mut seen, active_cwd, None);
		}
		out
	}

	fn authorize_headers(&self, headers: &HeaderMap, query_token: Option<&str>) -> bool {
		let Some(ref expected) = self.config.auth_token else {
			return true;
		};
		if expected.is_empty() {
			return true;
		}
		if let Some(qt) = query_token {
			if constant_time_eq(qt.as_bytes(), expected.as_bytes()) {
				return true;
			}
		}
		if let Some(val) = headers.get("x-lite-ide-token").and_then(|v| v.to_str().ok()) {
			if constant_time_eq(val.as_bytes(), expected.as_bytes()) {
				return true;
			}
		}
		if let Some(val) = headers.get(header::AUTHORIZATION).and_then(|v| v.to_str().ok()) {
			if let Some(token) = val.strip_prefix("Bearer ") {
				if constant_time_eq(token.as_bytes(), expected.as_bytes()) {
					return true;
				}
			}
		}
		false
	}
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
	if a.len() != b.len() {
		return false;
	}
	let mut diff = 0u8;
	for (x, y) in a.iter().zip(b.iter()) {
		diff |= x ^ y;
	}
	diff == 0
}

fn origin_allowed(headers: &HeaderMap) -> bool {
	let Some(origin) = headers.get(header::ORIGIN).and_then(|v| v.to_str().ok()) else {
		return true;
	};
	let lower = origin.to_ascii_lowercase();
	lower.starts_with("http://127.0.0.1")
		|| lower.starts_with("http://localhost")
		|| lower.starts_with("http://[::1]")
		|| lower.starts_with("https://127.0.0.1")
		|| lower.starts_with("https://localhost")
		|| lower == "tauri://localhost"
		|| lower == "http://tauri.localhost"
		|| lower == "https://tauri.localhost"
}

async fn security_headers(req: axum::extract::Request, next: Next) -> Response {
	let mut resp = next.run(req).await;
	let headers = resp.headers_mut();
	headers.insert(
		header::X_CONTENT_TYPE_OPTIONS,
		HeaderValue::from_static("nosniff"),
	);
	headers.insert(
		header::REFERRER_POLICY,
		HeaderValue::from_static("no-referrer"),
	);
	headers.insert(header::X_FRAME_OPTIONS, HeaderValue::from_static("SAMEORIGIN"));
	resp
}

pub fn build_router(state: Arc<AppState>) -> Router {
	let mut router = Router::new()
		.route("/api/health", get(health_handler))
		.route("/api/file", get(raw_file_handler))
		.route("/api/workspace-search", post(workspace_search_handler))
		// SCM routes (both /api/scm/* and Node-compatible /api/git/* aliases)
		.route("/api/scm/status", get(scm_status_handler))
		.route("/api/scm/diff", get(scm_diff_handler))
		.route("/api/scm/blame", get(scm_blame_handler))
		.route("/api/scm/file-history", get(scm_history_handler))
		.route("/api/scm/commit-diff", get(scm_commit_diff_handler))
		.route("/api/git/blame", get(scm_blame_handler))
		.route("/api/git/file-history", get(scm_history_handler))
		.route("/api/git/commit-diff", get(scm_commit_diff_handler))
		// LSP routes
		.route("/api/language/status", post(lang_status_handler))
		.route("/api/language/retry", post(lang_retry_handler))
		.route("/api/language/definition", post(lang_definition_handler))
		.route("/api/language/references", post(lang_references_handler))
		.route("/api/language/hover", post(lang_hover_handler))
		.route("/api/language/symbols", post(lang_symbols_handler))
		.route("/api/language/workspace-symbols", post(lang_workspace_symbols_handler))
		.route("/api/language/document", post(lang_document_handler))
		.route("/api/language/format", post(lang_format_handler))
		// Python Run routes
		.route("/api/python/interpreters", post(py_interpreters_handler))
		.route("/api/python/select-interpreter", post(py_select_interpreter_handler))
		.route("/api/python/run", post(py_run_handler))
		.route("/api/python/stdin", post(py_stdin_handler))
		.route("/api/python/stop", post(py_stop_handler))
		.route("/ws", get(ws_handler));

	if let Some(ref dist) = state.config.web_dist {
		if dist.is_dir() {
			let index_html = dist.join("index.html");
			let serve_dir = ServeDir::new(dist).fallback(ServeFile::new(index_html));
			router = router.fallback_service(serve_dir);
		}
	}

	router
		.layer(CompressionLayer::new())
		.layer(middleware::from_fn(security_headers))
		.with_state(state)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct HealthResponse {
	ok: bool,
	backend: &'static str,
	server_version: &'static str,
	protocol_version: u32,
	cwd: String,
}

async fn health_handler(State(state): State<Arc<AppState>>) -> Json<HealthResponse> {
	Json(HealthResponse {
		ok: true,
		backend: "rust",
		server_version: SERVER_VERSION,
		protocol_version: PROTOCOL_VERSION,
		cwd: state.config.root_cwd.display().to_string(),
	})
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawFileQuery {
	path: String,
	cwd: Option<String>,
	client_id: Option<String>,
	token: Option<String>,
}

async fn raw_file_handler(
	State(state): State<Arc<AppState>>,
	headers: HeaderMap,
	Query(q): Query<RawFileQuery>,
) -> Response {
	if !state.authorize_headers(&headers, q.token.as_deref()) {
		return (StatusCode::UNAUTHORIZED, "Unauthorized").into_response();
	}
	let fallback = state.client_cwd(q.client_id.as_deref());
	let cwd = match state.resolve_cwd(q.cwd.as_deref(), &fallback, q.client_id.as_deref()) {
		Ok(c) => c,
		Err(code) => return (code, "Forbidden").into_response(),
	};
	let resolved = match resolve_workspace_path(&cwd, &q.path) {
		Ok(r) => r,
		Err(_) => return (StatusCode::FORBIDDEN, "Path outside workspace").into_response(),
	};
	if !is_realpath_in_workspace(&cwd, &resolved.abs) {
		return (StatusCode::FORBIDDEN, "Symlink outside workspace").into_response();
	}
	match tokio::fs::read(&resolved.abs).await {
		Ok(bytes) => {
			let mut resp = bytes.into_response();
			resp.headers_mut().insert(
				header::CACHE_CONTROL,
				HeaderValue::from_static("no-store"),
			);
			resp
		}
		Err(_) => (StatusCode::NOT_FOUND, "Not found").into_response(),
	}
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WorkspaceSearchRequest {
	client_id: Option<String>,
	cwd: Option<String>,
	mode: String,
	query: String,
	#[serde(default)]
	case_sensitive: bool,
	#[serde(default)]
	whole_word: bool,
	#[serde(default)]
	regex: bool,
	#[serde(default)]
	include: IncludeField,
	#[serde(default)]
	roots: Option<Vec<ProjectMemberRoot>>,
}

#[derive(Deserialize, Default)]
#[serde(untagged)]
enum IncludeField {
	#[default]
	Empty,
	One(String),
	Many(Vec<String>),
}

impl IncludeField {
	fn into_vec(self) -> Vec<String> {
		match self {
			Self::Empty => Vec::new(),
			Self::One(s) => s
				.split(',')
				.map(|p| p.trim().to_string())
				.filter(|p| !p.is_empty())
				.collect(),
			Self::Many(v) => v,
		}
	}
}

async fn workspace_search_handler(
	State(state): State<Arc<AppState>>,
	headers: HeaderMap,
	Json(req): Json<WorkspaceSearchRequest>,
) -> Response {
	if !origin_allowed(&headers) || !state.authorize_headers(&headers, None) {
		return (StatusCode::FORBIDDEN, Json(json!({ "ok": false, "error": "Forbidden" })))
			.into_response();
	}

	let fallback_cwd = state.client_cwd(req.client_id.as_deref());
	let cwd = match state.resolve_cwd(req.cwd.as_deref(), &fallback_cwd, req.client_id.as_deref()) {
		Ok(c) => c,
		Err(code) => {
			return (code, Json(json!({ "ok": false, "error": "Workspace unavailable" })))
				.into_response();
		}
	};

	let projects: Vec<ProjectMemberRoot> = match req.roots {
		Some(list) if !list.is_empty() => list
			.into_iter()
			.filter(|p| state.is_allowed_root(Path::new(&p.cwd), req.client_id.as_deref()))
			.collect(),
		_ => state.workspace_member_roots(req.client_id.as_deref(), &cwd),
	};
	let multi_project = projects.len() > 1;
	let query = req.query.trim().to_string();

	if query.is_empty() {
		return Json(json!({
			"ok": true,
			"multiProject": multi_project,
			"matches": [],
			"files": [],
			"symbols": [],
			"supported": true,
		}))
		.into_response();
	}

	match req.mode.as_str() {
		"code" => {
			let opts = CodeSearchOptions {
				query,
				case_sensitive: req.case_sensitive,
				whole_word: req.whole_word,
				regex: req.regex,
				include: req.include.into_vec(),
				..Default::default()
			};
			let result = tokio::task::spawn_blocking(move || search_workspace_code(&projects, &opts))
				.await
				.unwrap_or(lite_search::CodeSearchResult {
					matches: Vec::new(),
					truncated: false,
					error: Some("search task failed".to_string()),
				});
			if result.matches.is_empty() {
				if let Some(err) = result.error {
					return Json(json!({
						"ok": false,
						"multiProject": multi_project,
						"error": err,
						"matches": [],
					}))
					.into_response();
				}
			}
			let mut body = json!({
				"ok": true,
				"multiProject": multi_project,
				"matches": result.matches,
			});
			if result.truncated {
				body["truncated"] = json!(true);
			}
			Json(body).into_response()
		}
		"file" => {
			let result =
				tokio::task::spawn_blocking(move || search_workspace_files(&projects, &query, 120, 4000))
					.await
					.unwrap_or(lite_search::FileSearchResult {
						files: Vec::new(),
						truncated: false,
					});
			let mut body = json!({
				"ok": true,
				"multiProject": multi_project,
				"files": result.files,
			});
			if result.truncated {
				body["truncated"] = json!(true);
			}
			Json(body).into_response()
		}
		"symbol" => {
			let cid = req.client_id.as_deref().unwrap_or("search-client");
			let mut symbols: Vec<Value> = Vec::new();
			let mut any_supported = false;
			for proj in &projects {
				let res = state
					.lsp
					.workspace_symbols(cid, Path::new(&proj.cwd), &query, None)
					.await;
				if res
					.get("status")
					.and_then(|s| s.get("supported"))
					.and_then(|v| v.as_bool())
					!= Some(false)
				{
					any_supported = true;
				}
				if let Some(arr) = res.get("symbols").and_then(|v| v.as_array()) {
					for sym in arr {
						if symbols.len() >= 100 {
							break;
						}
						let mut obj = sym.clone();
						obj["projectCwd"] = json!(proj.cwd);
						obj["projectName"] = json!(proj.name);
						symbols.push(obj);
					}
				}
			}
			Json(json!({
				"ok": true,
				"multiProject": multi_project,
				"supported": any_supported || projects.is_empty(),
				"symbols": symbols,
			}))
			.into_response()
		}
		_ => (
			StatusCode::BAD_REQUEST,
			Json(json!({ "ok": false, "error": "Invalid search mode" })),
		)
			.into_response(),
	}
}

#[derive(Deserialize)]
struct WsQuery {
	token: Option<String>,
}

async fn ws_handler(
	ws: WebSocketUpgrade,
	State(state): State<Arc<AppState>>,
	headers: HeaderMap,
	Query(q): Query<WsQuery>,
) -> Response {
	if !origin_allowed(&headers) || !state.authorize_headers(&headers, q.token.as_deref()) {
		return (StatusCode::FORBIDDEN, "Forbidden").into_response();
	}
	ws.on_upgrade(move |socket| handle_ws(socket, state))
}

async fn handle_ws(mut socket: WebSocket, state: Arc<AppState>) {
	let (out_tx, mut out_rx) = mpsc::unbounded_channel::<String>();
	let mut client_id: Option<String> = None;
	let mut active_ptys: Vec<String> = Vec::new();

	loop {
		tokio::select! {
			Some(outbound) = out_rx.recv() => {
				if socket.send(Message::Text(outbound.into())).await.is_err() {
					break;
				}
			}
			incoming = socket.recv() => {
				let Some(Ok(msg)) = incoming else {
					break;
				};
				match msg {
					Message::Text(text) => {
						handle_ws_text(
							&text,
							&state,
							&mut client_id,
							&mut active_ptys,
							&out_tx,
						).await;
					}
					Message::Close(_) => break,
					_ => {}
				}
			}
		}
	}

	for id in active_ptys {
		state.pty.kill(&id);
	}
	if let Some(cid) = client_id {
		state.lsp.evict_client(&cid).await;
	}
}

fn send_json(tx: &mpsc::UnboundedSender<String>, value: Value) {
	let _ = tx.send(value.to_string());
}

fn map_core_error(err: CoreError) -> (&'static str, String) {
	match err {
		CoreError::PathEscape | CoreError::Forbidden => ("forbidden", err.to_string()),
		CoreError::NotFound(_) => ("not_found", err.to_string()),
		CoreError::AlreadyExists(_) => ("already_exists", err.to_string()),
		CoreError::Conflict { .. } => ("conflict", err.to_string()),
		CoreError::InvalidInput(_) => ("invalid", err.to_string()),
		CoreError::Io(_) => ("io", err.to_string()),
	}
}

fn emit_git_branch(state: &Arc<AppState>, cwd: &Path, out_tx: &mpsc::UnboundedSender<String>) {
	let (branch, detached, not_repo) = state.scm.current_branch(cwd);
	send_json(
		out_tx,
		json!({
			"type": "git_branch",
			"cwd": cwd.display().to_string(),
			"branch": branch,
			"detached": detached,
			"notRepo": not_repo,
		}),
	);
}

async fn handle_ws_text(
	raw: &str,
	state: &Arc<AppState>,
	client_id_slot: &mut Option<String>,
	active_ptys: &mut Vec<String>,
	out_tx: &mpsc::UnboundedSender<String>,
) {
	let Ok(payload) = serde_json::from_str::<Value>(raw) else {
		send_json(out_tx, json!({ "type": "notice", "level": "error", "text": "Invalid JSON" }));
		return;
	};
	let msg_type = payload.get("type").and_then(|v| v.as_str()).unwrap_or("");

	if msg_type == "hello" {
		let cid = payload
			.get("clientId")
			.and_then(|v| v.as_str())
			.filter(|s| !s.trim().is_empty())
			.map(|s| s.to_string())
			.unwrap_or_else(|| Uuid::new_v4().to_string());
		*client_id_slot = Some(cid.clone());

		let (snapshot, ws_id, terminals, projects, cwd) = {
			let mut map = state.sessions.lock().unwrap();
			let sess = map
				.entry(cid.clone())
				.or_insert_with(|| ClientSession::new(state.config.root_cwd.clone()));
			let snap = sess.next_snapshot();
			let ws_id = sess.workspace_id.clone();
			let terms = sess.terminals_for(&ws_id);
			let projs = sess.projects.clone();
			let cwd = sess.cwd.clone();
			(snap, ws_id, terms, projs, cwd)
		};

		send_json(
			out_tx,
			json!({
				"type": "ready",
				"clientId": cid,
				"serverVersion": SERVER_VERSION,
				"protocolVersion": PROTOCOL_VERSION,
			}),
		);
		send_json(out_tx, snapshot);
		send_json(
			out_tx,
			json!({
				"type": "terminal_list",
				"workspaceId": ws_id,
				"terminals": terminals,
			}),
		);
		send_json(out_tx, json!({ "type": "projects", "projects": projects }));
		emit_git_branch(state, &cwd, out_tx);
		return;
	}

	// Ensure a session exists even if a lightweight client skips `hello`
	let client_id = match client_id_slot.as_ref() {
		Some(cid) => cid.clone(),
		None => {
			let cid = Uuid::new_v4().to_string();
			if let Ok(mut map) = state.sessions.lock() {
				map.entry(cid.clone())
					.or_insert_with(|| ClientSession::new(state.config.root_cwd.clone()));
			}
			*client_id_slot = Some(cid.clone());
			cid
		}
	};

	let current_cwd = state.client_cwd(Some(&client_id));

	match msg_type {
		"ping" => {
			send_json(out_tx, json!({ "type": "pong" }));
		}
		"list_projects" => {
			let projects = state
				.sessions
				.lock()
				.ok()
				.and_then(|m| m.get(&client_id).map(|s| s.projects.clone()))
				.unwrap_or_default();
			send_json(out_tx, json!({ "type": "projects", "projects": projects }));
		}
		"remove_project" => {
			let target = payload.get("path").and_then(|v| v.as_str()).unwrap_or("");
			let projects = if let Ok(mut map) = state.sessions.lock() {
				if let Some(sess) = map.get_mut(&client_id) {
					sess.projects.retain(|p| p.path != target);
					sess.projects.clone()
				} else {
					Vec::new()
				}
			} else {
				Vec::new()
			};
			send_json(out_tx, json!({ "type": "projects", "projects": projects }));
		}
		"list_project_workspaces" => {
			let catalog = state.workspaces.read_prepared();
			send_json(out_tx, json!({ "type": "project_workspaces", "catalog": catalog }));
		}
		"project_workspace_action" => {
			let req_id = payload
				.get("requestId")
				.and_then(|v| v.as_str())
				.unwrap_or("")
				.to_string();
			let revision = payload.get("revision").and_then(|v| v.as_u64()).unwrap_or(0);
			let action: Result<ProjectWorkspaceAction, _> =
				serde_json::from_value(payload.get("action").cloned().unwrap_or(Value::Null));
			match action {
				Ok(act) => match state.workspaces.apply(revision, act) {
					Ok((catalog, workspace_id)) => {
						send_json(
							out_tx,
							json!({ "type": "project_workspaces", "catalog": catalog }),
						);
						send_json(
							out_tx,
							json!({
								"type": "project_workspace_result",
								"requestId": req_id,
								"ok": true,
								"workspaceId": workspace_id,
							}),
						);
					}
					Err(err) => {
						send_json(
							out_tx,
							json!({
								"type": "project_workspace_result",
								"requestId": req_id,
								"ok": false,
								"error": err,
							}),
						);
					}
				},
				Err(err) => {
					send_json(
						out_tx,
						json!({
							"type": "project_workspace_result",
							"requestId": req_id,
							"ok": false,
							"error": err.to_string(),
						}),
					);
				}
			}
		}
		"browse_dirs" => {
			let raw_p = payload.get("path").and_then(|v| v.as_str());
			let res = browse_directories(raw_p, &current_cwd);
			let mut v = serde_json::to_value(res).unwrap_or_else(|_| json!({}));
			v["type"] = json!("dir_browse");
			send_json(out_tx, v);
		}
		"set_cwd" => {
			let req_id = payload
				.get("requestId")
				.and_then(|v| v.as_str())
				.map(|s| s.to_string());
			let requested = payload
				.get("path")
				.or_else(|| payload.get("cwd"))
				.and_then(|v| v.as_str())
				.unwrap_or("");
			let ws_root_req = payload
				.get("workspaceRoot")
				.and_then(|v| v.as_str())
				.filter(|s| !s.is_empty())
				.map(|s| s.to_string());

			let target = PathBuf::from(requested);
			if !target.is_dir() {
				send_json(
					out_tx,
					json!({
						"type": "cwd_result",
						"ok": false,
						"cwd": current_cwd.display().to_string(),
						"requestId": req_id,
						"error": format!("Directory does not exist: {requested}"),
					}),
				);
				return;
			}
			let canonical = std::fs::canonicalize(&target).unwrap_or(target);
			let next_ws_id = match ws_root_req.as_deref() {
				Some(wr) => project_root_key(Path::new(wr)),
				None => project_root_key(&canonical),
			};

			let (snap, terminals, projects) = {
				let mut map = state.sessions.lock().unwrap();
				let sess = map
					.entry(client_id.clone())
					.or_insert_with(|| ClientSession::new(canonical.clone()));
				sess.cwd = canonical.clone();
				sess.workspace_id = next_ws_id.clone();
				sess.workspace_root = ws_root_req;
				sess.remember_project(&canonical);
				let snap = sess.next_snapshot();
				let terms = sess.terminals_for(&next_ws_id);
				let projs = sess.projects.clone();
				(snap, terms, projs)
			};

			send_json(
				out_tx,
				json!({
					"type": "cwd_result",
					"ok": true,
					"cwd": canonical.display().to_string(),
					"requestId": req_id,
				}),
			);
			send_json(out_tx, snap);
			send_json(
				out_tx,
				json!({ "type": "terminal_list", "workspaceId": next_ws_id, "terminals": terminals }),
			);
			send_json(out_tx, json!({ "type": "projects", "projects": projects }));
			emit_git_branch(state, &canonical, out_tx);
		}
		"list_files" => {
			let rel = payload.get("path").and_then(|v| v.as_str()).unwrap_or("").to_string();
			let cwd = match state.resolve_cwd(
				payload.get("cwd").and_then(|v| v.as_str()),
				&current_cwd,
				Some(&client_id),
			) {
				Ok(c) => c,
				Err(_) => {
					send_json(out_tx, json!({
						"type": "files",
						"cwd": current_cwd.display().to_string(),
						"path": rel,
						"parent": Value::Null,
						"entries": [],
						"error": { "code": "denied", "message": "Forbidden cwd" },
					}));
					return;
				}
			};
			let fs = Arc::clone(&state.fs);
			let cwd_str = cwd.display().to_string();
			let rel_err = rel.clone();
			let res = tokio::task::spawn_blocking(move || fs.list_dir(&cwd, &rel)).await;
			match res {
				Ok(Ok(listing)) => {
					let mut val = serde_json::to_value(listing).unwrap_or_else(|_| json!({}));
					val["type"] = json!("files");
					send_json(out_tx, val);
				}
				Ok(Err(err)) => {
					let code = match err {
						CoreError::NotFound(_) => "missing",
						CoreError::PathEscape | CoreError::Forbidden => "denied",
						_ => "unavailable",
					};
					send_json(out_tx, json!({
						"type": "files",
						"cwd": cwd_str,
						"path": rel_err,
						"parent": Value::Null,
						"entries": [],
						"error": { "code": code, "message": err.to_string() },
					}));
				}
				Err(_) => {}
			}
		}
		"read_file" => {
			let rel = payload.get("path").and_then(|v| v.as_str()).unwrap_or("").to_string();
			let request_id = payload
				.get("requestId")
				.and_then(|v| v.as_str())
				.map(|s| s.to_string());
			let cwd = match state.resolve_cwd(
				payload.get("cwd").and_then(|v| v.as_str()),
				&current_cwd,
				Some(&client_id),
			) {
				Ok(c) => c,
				Err(_) => {
					send_json(out_tx, json!({
						"type": "file_result",
						"operation": "read",
						"requestId": request_id,
						"cwd": current_cwd.display().to_string(),
						"path": rel,
						"ok": false,
						"error": "Forbidden cwd",
					}));
					return;
				}
			};
			let fs = Arc::clone(&state.fs);
			let cwd_str = cwd.display().to_string();
			let rel_out = rel.clone();
			let res = tokio::task::spawn_blocking(move || fs.read_file(&cwd, &rel)).await;
			match res {
				Ok(Ok(mut content)) => {
					content.request_id = request_id;
					let mut val = serde_json::to_value(content).unwrap_or_else(|_| json!({}));
					val["type"] = json!("file_content");
					send_json(out_tx, val);
				}
				Ok(Err(err)) => {
					let (_, message) = map_core_error(err);
					send_json(out_tx, json!({
						"type": "file_result",
						"operation": "read",
						"requestId": request_id,
						"cwd": cwd_str,
						"path": rel_out,
						"ok": false,
						"error": message,
					}));
				}
				Err(_) => {}
			}
		}
		"write_file" => {
			let rel = payload.get("path").and_then(|v| v.as_str()).unwrap_or("").to_string();
			let text = payload.get("text").and_then(|v| v.as_str()).unwrap_or("").to_string();
			let request_id = payload
				.get("requestId")
				.and_then(|v| v.as_str())
				.map(|s| s.to_string());
			let expected_version = payload
				.get("expectedVersion")
				.and_then(|v| v.as_str())
				.map(|s| s.to_string());
			let force = payload.get("force").and_then(|v| v.as_bool()).unwrap_or(false);
			let cwd = match state.resolve_cwd(
				payload.get("cwd").and_then(|v| v.as_str()),
				&current_cwd,
				Some(&client_id),
			) {
				Ok(c) => c,
				Err(_) => {
					send_json(out_tx, json!({
						"type": "file_result",
						"operation": "write",
						"requestId": request_id,
						"cwd": current_cwd.display().to_string(),
						"path": rel,
						"ok": false,
						"error": "Forbidden cwd",
					}));
					return;
				}
			};
			let fs = Arc::clone(&state.fs);
			let rel_out = rel.clone();
			let cwd_notify = cwd.clone();
			let cwd_str = cwd.display().to_string();
			let res = tokio::task::spawn_blocking(move || {
				fs.write_file(&cwd, &rel, &text, expected_version.as_deref(), force)
			})
			.await;
			match res {
				Ok(Ok(outcome)) => {
					state.scm.invalidate_status(&cwd_notify);
					state
						.lsp
						.notify_files_changed(&cwd_notify, std::slice::from_ref(&rel_out))
						.await;
					send_json(
						out_tx,
						json!({
							"type": "file_result",
							"operation": "write",
							"requestId": request_id,
							"cwd": cwd_str,
							"path": rel_out,
							"ok": true,
							"version": outcome.version,
						}),
					);
				}
				Ok(Err(err)) => {
					let is_conflict = matches!(err, CoreError::Conflict { .. });
					let (_, message) = map_core_error(err);
					send_json(
						out_tx,
						json!({
							"type": "file_result",
							"operation": "write",
							"requestId": request_id,
							"cwd": cwd_str,
							"path": rel_out,
							"ok": false,
							"conflict": is_conflict,
							"error": message,
						}),
					);
				}
				Err(_) => {}
			}
		}
		"create_file" => {
			let rel = payload.get("path").and_then(|v| v.as_str()).unwrap_or("").to_string();
			let kind = payload.get("kind").and_then(|v| v.as_str()).unwrap_or("file");
			let text = payload.get("text").and_then(|v| v.as_str()).unwrap_or("").to_string();
			let request_id = payload
				.get("requestId")
				.and_then(|v| v.as_str())
				.map(|s| s.to_string());
			let cwd = match state.resolve_cwd(
				payload.get("cwd").and_then(|v| v.as_str()),
				&current_cwd,
				Some(&client_id),
			) {
				Ok(c) => c,
				Err(_) => {
					send_json(out_tx, json!({
						"type": "file_result",
						"operation": "create",
						"requestId": request_id,
						"cwd": current_cwd.display().to_string(),
						"path": rel,
						"ok": false,
						"error": "Forbidden cwd",
					}));
					return;
				}
			};
			let cwd_str = cwd.display().to_string();
			let rel_out = rel.clone();
			let cwd_notify = cwd.clone();
			if kind == "directory" {
				let res = match resolve_workspace_path(&cwd, &rel) {
					Ok(r) if is_realpath_in_workspace(&cwd, &r.abs) => std::fs::create_dir_all(&r.abs)
						.map_err(CoreError::Io),
					_ => Err(CoreError::Forbidden),
				};
				match res {
					Ok(()) => {
						send_json(out_tx, json!({
							"type": "file_result",
							"operation": "create",
							"requestId": request_id,
							"cwd": cwd_str,
							"path": rel_out,
							"ok": true,
						}));
					}
					Err(err) => {
						send_json(out_tx, json!({
							"type": "file_result",
							"operation": "create",
							"requestId": request_id,
							"cwd": cwd_str,
							"path": rel_out,
							"ok": false,
							"error": err.to_string(),
						}));
					}
				}
				return;
			}

			let fs = Arc::clone(&state.fs);
			let res = tokio::task::spawn_blocking(move || fs.create_file(&cwd, &rel, &text)).await;
			match res {
				Ok(Ok(outcome)) => {
					state.scm.invalidate_status(&cwd_notify);
					state
						.lsp
						.notify_files_changed(&cwd_notify, std::slice::from_ref(&rel_out))
						.await;
					send_json(
						out_tx,
						json!({
							"type": "file_result",
							"operation": "create",
							"requestId": request_id,
							"cwd": cwd_str,
							"path": rel_out,
							"ok": true,
							"version": outcome.version,
						}),
					);
				}
				Ok(Err(err)) => {
					send_json(
						out_tx,
						json!({
							"type": "file_result",
							"operation": "create",
							"requestId": request_id,
							"cwd": cwd_str,
							"path": rel_out,
							"ok": false,
							"error": err.to_string(),
						}),
					);
				}
				Err(_) => {}
			}
		}
		"search_files" => {
			let query = payload.get("query").and_then(|v| v.as_str()).unwrap_or("").to_string();
			let req_id = payload.get("reqId").and_then(|v| v.as_u64()).unwrap_or(0);
			let projects = vec![ProjectMemberRoot {
				name: current_cwd
					.file_name()
					.and_then(|s| s.to_str())
					.unwrap_or("workspace")
					.to_string(),
				cwd: current_cwd.display().to_string(),
			}];
			let cwd_str = current_cwd.display().to_string();
			let res = tokio::task::spawn_blocking(move || {
				search_workspace_files(&projects, &query, 120, 4000)
			})
			.await;
			if let Ok(found) = res {
				let results: Vec<Value> = found
					.files
					.into_iter()
					.map(|f| json!({ "path": f.path, "name": f.name, "type": f.entry_type }))
					.collect();
				send_json(
					out_tx,
					json!({
						"type": "search_files_result",
						"cwd": cwd_str,
						"reqId": req_id,
						"ok": true,
						"results": results,
						"truncated": found.truncated,
					}),
				);
			}
		}
		"search_content" => {
			let query = payload.get("query").and_then(|v| v.as_str()).unwrap_or("").to_string();
			let req_id = payload.get("reqId").and_then(|v| v.as_u64()).unwrap_or(0);
			let case_sensitive = payload.get("caseSensitive").and_then(|v| v.as_bool()).unwrap_or(false);
			let whole_word = payload.get("wholeWord").and_then(|v| v.as_bool()).unwrap_or(false);
			let regex = payload.get("regex").and_then(|v| v.as_bool()).unwrap_or(false);
			let include: Vec<String> = payload
				.get("include")
				.and_then(|v| v.as_array())
				.map(|arr| {
					arr.iter()
						.filter_map(|x| x.as_str().map(|s| s.to_string()))
						.collect()
				})
				.unwrap_or_default();
			let projects = vec![ProjectMemberRoot {
				name: current_cwd
					.file_name()
					.and_then(|s| s.to_str())
					.unwrap_or("workspace")
					.to_string(),
				cwd: current_cwd.display().to_string(),
			}];
			let cwd_str = current_cwd.display().to_string();
			let opts = CodeSearchOptions {
				query,
				case_sensitive,
				whole_word,
				regex,
				include,
				..Default::default()
			};
			let res = tokio::task::spawn_blocking(move || search_workspace_code(&projects, &opts)).await;
			if let Ok(found) = res {
				let matches: Vec<Value> = found
					.matches
					.into_iter()
					.map(|m| {
						json!({
							"path": m.path,
							"line": m.line,
							"column": m.column,
							"text": m.text,
							"ranges": m.ranges,
						})
					})
					.collect();
				send_json(
					out_tx,
					json!({
						"type": "search_content_result",
						"cwd": cwd_str,
						"reqId": req_id,
						"ok": found.error.is_none(),
						"matches": matches,
						"done": true,
						"truncated": found.truncated,
						"error": found.error,
					}),
				);
			}
		}
		"git_branch" => {
			emit_git_branch(state, &current_cwd, out_tx);
		}
		"scm_status" => {
			let req_id = payload.get("reqId").and_then(|v| v.as_u64()).unwrap_or(0);
			let scm = Arc::clone(&state.scm);
			let cwd = current_cwd.clone();
			let cwd_str = cwd.display().to_string();
			match tokio::task::spawn_blocking(move || scm.status(&cwd)).await {
				Ok(Ok(data)) => {
					let mut v = serde_json::to_value(data).unwrap_or_else(|_| json!({}));
					v["type"] = json!("scm_data");
					v["reqId"] = json!(req_id);
					v["cwd"] = json!(cwd_str);
					v["kind"] = json!("status");
					v["ok"] = json!(true);
					send_json(out_tx, v);
				}
				Ok(Err(err)) => {
					send_json(out_tx, json!({
						"type": "scm_data",
						"reqId": req_id,
						"cwd": cwd_str,
						"kind": "status",
						"ok": false,
						"error": err.to_string(),
					}));
				}
				Err(_) => {}
			}
		}
		"scm_diff" => {
			let req_id = payload.get("reqId").and_then(|v| v.as_u64()).unwrap_or(0);
			let scope = payload
				.get("scope")
				.and_then(|v| v.as_str())
				.unwrap_or("work")
				.to_string();
			let base = payload.get("base").and_then(|v| v.as_str()).map(|s| s.to_string());
			let scm = Arc::clone(&state.scm);
			let cwd = current_cwd.clone();
			let cwd_str = cwd.display().to_string();
			match tokio::task::spawn_blocking(move || scm.diff(&cwd, &scope, base.as_deref())).await {
				Ok(Ok(data)) => {
					let mut v = serde_json::to_value(data).unwrap_or_else(|_| json!({}));
					v["type"] = json!("scm_data");
					v["reqId"] = json!(req_id);
					v["cwd"] = json!(cwd_str);
					v["kind"] = json!("diff");
					v["ok"] = json!(true);
					send_json(out_tx, v);
				}
				Ok(Err(err)) => {
					send_json(out_tx, json!({
						"type": "scm_data",
						"reqId": req_id,
						"cwd": cwd_str,
						"kind": "diff",
						"ok": false,
						"error": err.to_string(),
					}));
				}
				Err(_) => {}
			}
		}
		"scm_commit" => {
			let req_id = payload.get("reqId").and_then(|v| v.as_u64()).unwrap_or(0);
			let hash = payload.get("hash").and_then(|v| v.as_str()).unwrap_or("").to_string();
			let scm = Arc::clone(&state.scm);
			let cwd = current_cwd.clone();
			let cwd_str = cwd.display().to_string();
			match tokio::task::spawn_blocking(move || scm.file_commit_diff(&cwd, &hash, None)).await {
				Ok(Ok(text)) => {
					send_json(out_tx, json!({
						"type": "scm_data",
						"reqId": req_id,
						"cwd": cwd_str,
						"kind": "commit",
						"ok": true,
						"text": text,
					}));
				}
				Ok(Err(err)) => {
					send_json(out_tx, json!({
						"type": "scm_data",
						"reqId": req_id,
						"cwd": cwd_str,
						"kind": "commit",
						"ok": false,
						"error": err.to_string(),
					}));
				}
				Err(_) => {}
			}
		}
		"terminal_list" => {
			let (ws_id, terms) = {
				let map = state.sessions.lock().unwrap();
				let ws_id = payload
					.get("workspaceId")
					.and_then(|v| v.as_str())
					.map(|s| s.to_string())
					.or_else(|| map.get(&client_id).map(|s| s.workspace_id.clone()))
					.unwrap_or_else(|| project_root_key(&current_cwd));
				let terms = map
					.get(&client_id)
					.map(|s| s.terminals_for(&ws_id))
					.unwrap_or_default();
				(ws_id, terms)
			};
			send_json(
				out_tx,
				json!({ "type": "terminal_list", "workspaceId": ws_id, "terminals": terms }),
			);
		}
		"terminal_create" => {
			let id = payload
				.get("terminalId")
				.or_else(|| payload.get("id"))
				.and_then(|v| v.as_str())
				.map(|s| s.to_string())
				.unwrap_or_else(|| Uuid::new_v4().to_string());
			let cols = payload.get("cols").and_then(|v| v.as_u64()).unwrap_or(80) as u16;
			let rows = payload.get("rows").and_then(|v| v.as_u64()).unwrap_or(24) as u16;
			let shell = payload.get("shell").and_then(|v| v.as_str()).map(|s| s.to_string());
			let title = payload
				.get("title")
				.and_then(|v| v.as_str())
				.map(|s| s.to_string())
				.unwrap_or_else(|| {
					current_cwd
						.file_name()
						.and_then(|s| s.to_str())
						.unwrap_or("shell")
						.to_string()
				});

			let (ws_id, default_term_cwd) = {
				let map = state.sessions.lock().unwrap();
				let sess = map.get(&client_id);
				let ws_id = payload
					.get("workspaceId")
					.and_then(|v| v.as_str())
					.map(|s| s.to_string())
					.or_else(|| sess.map(|s| s.workspace_id.clone()))
					.unwrap_or_else(|| project_root_key(&current_cwd));
				let fallback_cwd = sess
					.and_then(|s| s.workspace_root.as_deref().map(PathBuf::from))
					.filter(|p| p.is_dir())
					.unwrap_or_else(|| current_cwd.clone());
				(ws_id, fallback_cwd)
			};

			let cwd = match state.resolve_cwd(
				payload.get("cwd").and_then(|v| v.as_str()),
				&default_term_cwd,
				Some(&client_id),
			) {
				Ok(c) => c,
				Err(_) => {
					send_json(out_tx, json!({ "type": "notice", "level": "error", "text": "Forbidden terminal cwd" }));
					return;
				}
			};

			match state.pty.create(id.clone(), cwd.clone(), cols, rows, shell) {
				Ok(session) => {
					active_ptys.push(id.clone());
					let info = TerminalInfo {
						id: id.clone(),
						path_style: if cfg!(windows) { "powershell" } else { "posix" },
						cwd: cwd.display().to_string(),
						title,
						cols,
						rows,
						running: true,
						exit_code: None,
					};
					let list = {
						let mut map = state.sessions.lock().unwrap();
						let sess = map
							.entry(client_id.clone())
							.or_insert_with(|| ClientSession::new(current_cwd.clone()));
						let entry = sess.terminals.entry(ws_id.clone()).or_default();
						entry.retain(|t| t.id != id);
						entry.push(info);
						entry.clone()
					};
					send_json(
						out_tx,
						json!({ "type": "terminal_list", "workspaceId": ws_id, "terminals": list }),
					);

					let mut rx = session.subscribe();
					let tx_clone = out_tx.clone();
					let id_bg = id.clone();
					let ws_bg = ws_id.clone();
					tokio::spawn(async move {
						while let Ok(evt) = rx.recv().await {
							match evt {
								PtyEvent::Output(data) => {
									if tx_clone
										.send(
											json!({
												"type": "terminal_output",
												"workspaceId": ws_bg,
												"terminalId": id_bg,
												"data": data,
											})
											.to_string(),
										)
										.is_err()
									{
										break;
									}
								}
								PtyEvent::Exit(code) => {
									let _ = tx_clone.send(
										json!({
											"type": "terminal_exit",
											"workspaceId": ws_bg,
											"terminalId": id_bg,
											"exitCode": code,
										})
										.to_string(),
									);
									break;
								}
							}
						}
					});
				}
				Err(err) => {
					send_json(out_tx, json!({ "type": "notice", "level": "error", "text": err.to_string() }));
				}
			}
		}
		"terminal_input" => {
			if let (Some(id), Some(data)) = (
				payload.get("terminalId").or_else(|| payload.get("id")).and_then(|v| v.as_str()),
				payload.get("data").and_then(|v| v.as_str()),
			) {
				if let Some(session) = state.pty.get(id) {
					let _ = session.write(data.as_bytes());
				}
			}
		}
		"terminal_resize" => {
			if let Some(id) = payload.get("terminalId").or_else(|| payload.get("id")).and_then(|v| v.as_str()) {
				let cols = payload.get("cols").and_then(|v| v.as_u64()).unwrap_or(80) as u16;
				let rows = payload.get("rows").and_then(|v| v.as_u64()).unwrap_or(24) as u16;
				if let Some(session) = state.pty.get(id) {
					let _ = session.resize(cols, rows);
				}
				if let Ok(mut map) = state.sessions.lock() {
					if let Some(sess) = map.get_mut(&client_id) {
						for list in sess.terminals.values_mut() {
							if let Some(t) = list.iter_mut().find(|t| t.id == id) {
								t.cols = cols;
								t.rows = rows;
							}
						}
					}
				}
			}
		}
		"terminal_replay" => {
			if let Some(id) = payload.get("terminalId").or_else(|| payload.get("id")).and_then(|v| v.as_str()) {
				if let Some(session) = state.pty.get(id) {
					let snap = session.replay();
					let ws_id = payload.get("workspaceId").and_then(|v| v.as_str());
					send_json(
						out_tx,
						json!({
							"type": "terminal_output",
							"workspaceId": ws_id,
							"terminalId": id,
							"data": snap.data,
							"replay": true,
						}),
					);
				}
			}
		}
		"terminal_rename" => {
			if let (Some(id), Some(title)) = (
				payload.get("terminalId").and_then(|v| v.as_str()),
				payload.get("title").and_then(|v| v.as_str()),
			) {
				let updated = {
					let mut map = state.sessions.lock().unwrap();
					map.get_mut(&client_id).and_then(|sess| {
						for (ws_id, list) in sess.terminals.iter_mut() {
							if let Some(t) = list.iter_mut().find(|t| t.id == id) {
								t.title = title.to_string();
								return Some((ws_id.clone(), list.clone()));
							}
						}
						None
					})
				};
				if let Some((ws_id, list)) = updated {
					send_json(
						out_tx,
						json!({ "type": "terminal_list", "workspaceId": ws_id, "terminals": list }),
					);
				}
			}
		}
		"terminal_kill" => {
			if let Some(id) = payload.get("terminalId").or_else(|| payload.get("id")).and_then(|v| v.as_str()) {
				state.pty.kill(id);
				active_ptys.retain(|existing| existing != id);
				let updated = {
					let mut map = state.sessions.lock().unwrap();
					map.get_mut(&client_id).and_then(|sess| {
						for (ws_id, list) in sess.terminals.iter_mut() {
							let before = list.len();
							list.retain(|t| t.id != id);
							if list.len() != before {
								return Some((ws_id.clone(), list.clone()));
							}
						}
						None
					})
				};
				if let Some((ws_id, list)) = updated {
					send_json(
						out_tx,
						json!({ "type": "terminal_list", "workspaceId": ws_id, "terminals": list }),
					);
				}
			}
		}
		_ => {}
	}
}

// --------------------------------------------------------------------------
// SCM HTTP endpoints (/api/scm/* and /api/git/*)
// --------------------------------------------------------------------------

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ScmCwdQuery {
	cwd: Option<String>,
	client_id: Option<String>,
	token: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ScmDiffQuery {
	cwd: Option<String>,
	client_id: Option<String>,
	scope: Option<String>,
	base: Option<String>,
	token: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ScmFileQuery {
	cwd: Option<String>,
	client_id: Option<String>,
	path: String,
	limit: Option<usize>,
	token: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ScmCommitDiffQuery {
	cwd: Option<String>,
	client_id: Option<String>,
	hash: String,
	path: Option<String>,
	token: Option<String>,
}

async fn scm_status_handler(
	State(state): State<Arc<AppState>>,
	headers: HeaderMap,
	Query(q): Query<ScmCwdQuery>,
) -> Response {
	if !state.authorize_headers(&headers, q.token.as_deref()) {
		return (StatusCode::UNAUTHORIZED, Json(json!({ "error": "Unauthorized" }))).into_response();
	}
	let fallback = state.client_cwd(q.client_id.as_deref());
	let cwd = match state.resolve_cwd(q.cwd.as_deref(), &fallback, q.client_id.as_deref()) {
		Ok(c) => c,
		Err(code) => return (code, Json(json!({ "error": "Forbidden" }))).into_response(),
	};
	let scm = Arc::clone(&state.scm);
	match tokio::task::spawn_blocking(move || scm.status(&cwd)).await {
		Ok(Ok(data)) => Json(data).into_response(),
		Ok(Err(err)) => (StatusCode::BAD_REQUEST, Json(json!({ "error": err.to_string() }))).into_response(),
		Err(_) => (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": "scm status failed" }))).into_response(),
	}
}

async fn scm_diff_handler(
	State(state): State<Arc<AppState>>,
	headers: HeaderMap,
	Query(q): Query<ScmDiffQuery>,
) -> Response {
	if !state.authorize_headers(&headers, q.token.as_deref()) {
		return (StatusCode::UNAUTHORIZED, Json(json!({ "error": "Unauthorized" }))).into_response();
	}
	let fallback = state.client_cwd(q.client_id.as_deref());
	let cwd = match state.resolve_cwd(q.cwd.as_deref(), &fallback, q.client_id.as_deref()) {
		Ok(c) => c,
		Err(code) => return (code, Json(json!({ "error": "Forbidden" }))).into_response(),
	};
	let scope = q.scope.unwrap_or_else(|| "work".to_string());
	let base = q.base;
	let scm = Arc::clone(&state.scm);
	match tokio::task::spawn_blocking(move || scm.diff(&cwd, &scope, base.as_deref())).await {
		Ok(Ok(data)) => Json(data).into_response(),
		Ok(Err(err)) => (StatusCode::BAD_REQUEST, Json(json!({ "error": err.to_string() }))).into_response(),
		Err(_) => (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": "scm diff failed" }))).into_response(),
	}
}

async fn scm_blame_handler(
	State(state): State<Arc<AppState>>,
	headers: HeaderMap,
	Query(q): Query<ScmFileQuery>,
) -> Response {
	if !state.authorize_headers(&headers, q.token.as_deref()) {
		return (StatusCode::UNAUTHORIZED, Json(json!({ "error": "Unauthorized" }))).into_response();
	}
	let fallback = state.client_cwd(q.client_id.as_deref());
	let cwd = match state.resolve_cwd(q.cwd.as_deref(), &fallback, q.client_id.as_deref()) {
		Ok(c) => c,
		Err(code) => return (code, Json(json!({ "error": "Forbidden" }))).into_response(),
	};
	let resolved = match resolve_workspace_path(&cwd, &q.path) {
		Ok(r) if !r.rel.is_empty() && is_realpath_in_workspace(&cwd, &r.abs) => r.rel,
		_ => return (StatusCode::FORBIDDEN, Json(json!({ "error": "Path outside workspace" }))).into_response(),
	};
	let scm = Arc::clone(&state.scm);
	match tokio::task::spawn_blocking(move || scm.file_blame(&cwd, &resolved)).await {
		Ok(Ok(data)) => Json(data).into_response(),
		Ok(Err(err)) => (StatusCode::BAD_REQUEST, Json(json!({ "error": err.to_string() }))).into_response(),
		Err(_) => (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": "scm blame failed" }))).into_response(),
	}
}

async fn scm_history_handler(
	State(state): State<Arc<AppState>>,
	headers: HeaderMap,
	Query(q): Query<ScmFileQuery>,
) -> Response {
	if !state.authorize_headers(&headers, q.token.as_deref()) {
		return (StatusCode::UNAUTHORIZED, Json(json!({ "error": "Unauthorized" }))).into_response();
	}
	let fallback = state.client_cwd(q.client_id.as_deref());
	let cwd = match state.resolve_cwd(q.cwd.as_deref(), &fallback, q.client_id.as_deref()) {
		Ok(c) => c,
		Err(code) => return (code, Json(json!({ "error": "Forbidden" }))).into_response(),
	};
	let resolved = match resolve_workspace_path(&cwd, &q.path) {
		Ok(r) if !r.rel.is_empty() && is_realpath_in_workspace(&cwd, &r.abs) => r.rel,
		_ => return (StatusCode::FORBIDDEN, Json(json!({ "error": "Path outside workspace" }))).into_response(),
	};
	let limit = q.limit.unwrap_or(50);
	let scm = Arc::clone(&state.scm);
	match tokio::task::spawn_blocking(move || scm.file_history(&cwd, &resolved, limit)).await {
		Ok(Ok(data)) => Json(data).into_response(),
		Ok(Err(err)) => (StatusCode::BAD_REQUEST, Json(json!({ "error": err.to_string() }))).into_response(),
		Err(_) => (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": "scm history failed" }))).into_response(),
	}
}

async fn scm_commit_diff_handler(
	State(state): State<Arc<AppState>>,
	headers: HeaderMap,
	Query(q): Query<ScmCommitDiffQuery>,
) -> Response {
	if !state.authorize_headers(&headers, q.token.as_deref()) {
		return (StatusCode::UNAUTHORIZED, Json(json!({ "error": "Unauthorized" }))).into_response();
	}
	let fallback = state.client_cwd(q.client_id.as_deref());
	let cwd = match state.resolve_cwd(q.cwd.as_deref(), &fallback, q.client_id.as_deref()) {
		Ok(c) => c,
		Err(code) => return (code, Json(json!({ "error": "Forbidden" }))).into_response(),
	};
	let rel_path = match q.path.as_deref() {
		Some(p) if !p.is_empty() => match resolve_workspace_path(&cwd, p) {
			Ok(r) if !r.rel.is_empty() && is_realpath_in_workspace(&cwd, &r.abs) => Some(r.rel),
			_ => return (StatusCode::FORBIDDEN, Json(json!({ "error": "Path outside workspace" }))).into_response(),
		},
		_ => None,
	};
	let hash = q.hash;
	let hash_out = hash.clone();
	let scm = Arc::clone(&state.scm);
	match tokio::task::spawn_blocking(move || scm.file_commit_diff(&cwd, &hash, rel_path.as_deref())).await {
		Ok(Ok(patch)) => Json(json!({ "hash": hash_out, "patch": patch })).into_response(),
		Ok(Err(err)) => (StatusCode::BAD_REQUEST, Json(json!({ "error": err.to_string() }))).into_response(),
		Err(_) => (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": "scm commit diff failed" }))).into_response(),
	}
}

// --------------------------------------------------------------------------
// Language / LSP HTTP endpoints (/api/language/*)
// --------------------------------------------------------------------------

fn admit_json_client_req(
	state: &AppState,
	headers: &HeaderMap,
	body: &Value,
) -> Result<(String, PathBuf), Response> {
	if !origin_allowed(headers) || !state.authorize_headers(headers, None) {
		return Err((StatusCode::FORBIDDEN, Json(json!({ "ok": false, "error": "Forbidden" }))).into_response());
	}
	let client_id = body
		.get("clientId")
		.and_then(|v| v.as_str())
		.filter(|s| !s.is_empty())
		.unwrap_or("http-client")
		.to_string();
	let fallback_cwd = state.client_cwd(Some(&client_id));
	let cwd = state
		.resolve_cwd(body.get("cwd").and_then(|v| v.as_str()), &fallback_cwd, Some(&client_id))
		.map_err(|code| (code, Json(json!({ "ok": false, "error": "Workspace unavailable" }))).into_response())?;
	Ok((client_id, cwd))
}

fn parse_overlay(body: &Value) -> Option<OverlayInput> {
	body.get("overlay")
		.and_then(|v| serde_json::from_value::<OverlayInput>(v.clone()).ok())
}

async fn lang_status_handler(
	State(state): State<Arc<AppState>>,
	headers: HeaderMap,
	Json(body): Json<Value>,
) -> Response {
	let (_client_id, cwd) = match admit_json_client_req(&state, &headers, &body) {
		Ok(v) => v,
		Err(r) => return r,
	};
	let path = body.get("path").and_then(|v| v.as_str());
	let probe = body.get("probe").and_then(|v| v.as_bool()).unwrap_or(false);
	let ws_fallback = body.get("workspaceFallback").and_then(|v| v.as_bool()).unwrap_or(false);
	if probe {
		let (status, diagnostics) = state.lsp.probe(&cwd, path, ws_fallback).await;
		return Json(json!({ "ok": true, "status": status, "diagnostics": diagnostics })).into_response();
	}
	let status = state.lsp.get_status(&cwd, path, ws_fallback).await;
	let diagnostics = state.lsp.get_diagnostics(&cwd).await;
	Json(json!({ "ok": true, "status": status, "diagnostics": diagnostics })).into_response()
}

async fn lang_retry_handler(
	State(state): State<Arc<AppState>>,
	headers: HeaderMap,
	Json(body): Json<Value>,
) -> Response {
	let (_client_id, cwd) = match admit_json_client_req(&state, &headers, &body) {
		Ok(v) => v,
		Err(r) => return r,
	};
	let path = body.get("path").and_then(|v| v.as_str());
	let ws_fallback = body.get("workspaceFallback").and_then(|v| v.as_bool()).unwrap_or(false);
	let status = state.lsp.retry(&cwd, path, ws_fallback).await;
	let diagnostics = state.lsp.get_diagnostics(&cwd).await;
	Json(json!({ "ok": true, "status": status, "diagnostics": diagnostics })).into_response()
}

async fn lang_definition_handler(
	State(state): State<Arc<AppState>>,
	headers: HeaderMap,
	Json(body): Json<Value>,
) -> Response {
	let (client_id, cwd) = match admit_json_client_req(&state, &headers, &body) {
		Ok(v) => v,
		Err(r) => return r,
	};
	let Some(line) = body.get("line").and_then(|v| v.as_u64()).filter(|&n| n >= 1) else {
		return (StatusCode::BAD_REQUEST, Json(json!({ "ok": false, "error": "Invalid position" }))).into_response();
	};
	let Some(col) = body.get("col").and_then(|v| v.as_u64()).filter(|&n| n >= 1) else {
		return (StatusCode::BAD_REQUEST, Json(json!({ "ok": false, "error": "Invalid position" }))).into_response();
	};
	let path = body.get("path").and_then(|v| v.as_str());
	let token = body.get("token").and_then(|v| v.as_str());
	let overlay = parse_overlay(&body);
	Json(
		state
			.lsp
			.definition(&client_id, &cwd, path, token, line as usize, col as usize, overlay.as_ref())
			.await,
	)
	.into_response()
}

async fn lang_references_handler(
	State(state): State<Arc<AppState>>,
	headers: HeaderMap,
	Json(body): Json<Value>,
) -> Response {
	let (client_id, cwd) = match admit_json_client_req(&state, &headers, &body) {
		Ok(v) => v,
		Err(r) => return r,
	};
	let Some(line) = body.get("line").and_then(|v| v.as_u64()).filter(|&n| n >= 1) else {
		return (StatusCode::BAD_REQUEST, Json(json!({ "ok": false, "error": "Invalid position" }))).into_response();
	};
	let Some(col) = body.get("col").and_then(|v| v.as_u64()).filter(|&n| n >= 1) else {
		return (StatusCode::BAD_REQUEST, Json(json!({ "ok": false, "error": "Invalid position" }))).into_response();
	};
	let path = body.get("path").and_then(|v| v.as_str());
	let token = body.get("token").and_then(|v| v.as_str());
	let include_decl = body.get("includeDeclaration").and_then(|v| v.as_bool()).unwrap_or(true);
	let overlay = parse_overlay(&body);
	Json(
		state
			.lsp
			.references(
				&client_id,
				&cwd,
				path,
				token,
				line as usize,
				col as usize,
				include_decl,
				overlay.as_ref(),
			)
			.await,
	)
	.into_response()
}

async fn lang_hover_handler(
	State(state): State<Arc<AppState>>,
	headers: HeaderMap,
	Json(body): Json<Value>,
) -> Response {
	let (client_id, cwd) = match admit_json_client_req(&state, &headers, &body) {
		Ok(v) => v,
		Err(r) => return r,
	};
	let Some(line) = body.get("line").and_then(|v| v.as_u64()).filter(|&n| n >= 1) else {
		return (StatusCode::BAD_REQUEST, Json(json!({ "ok": false, "error": "Invalid position" }))).into_response();
	};
	let Some(col) = body.get("col").and_then(|v| v.as_u64()).filter(|&n| n >= 1) else {
		return (StatusCode::BAD_REQUEST, Json(json!({ "ok": false, "error": "Invalid position" }))).into_response();
	};
	let path = body.get("path").and_then(|v| v.as_str());
	let token = body.get("token").and_then(|v| v.as_str());
	let overlay = parse_overlay(&body);
	Json(
		state
			.lsp
			.hover(&client_id, &cwd, path, token, line as usize, col as usize, overlay.as_ref())
			.await,
	)
	.into_response()
}

async fn lang_symbols_handler(
	State(state): State<Arc<AppState>>,
	headers: HeaderMap,
	Json(body): Json<Value>,
) -> Response {
	let (client_id, cwd) = match admit_json_client_req(&state, &headers, &body) {
		Ok(v) => v,
		Err(r) => return r,
	};
	let path = body.get("path").and_then(|v| v.as_str());
	let token = body.get("token").and_then(|v| v.as_str());
	let overlay = parse_overlay(&body);
	Json(
		state
			.lsp
			.document_symbols(&client_id, &cwd, path, token, overlay.as_ref())
			.await,
	)
	.into_response()
}

async fn lang_workspace_symbols_handler(
	State(state): State<Arc<AppState>>,
	headers: HeaderMap,
	Json(body): Json<Value>,
) -> Response {
	let (client_id, cwd) = match admit_json_client_req(&state, &headers, &body) {
		Ok(v) => v,
		Err(r) => return r,
	};
	let query = body.get("query").and_then(|v| v.as_str()).unwrap_or("");
	let active_path = body.get("activePath").and_then(|v| v.as_str());
	Json(
		state
			.lsp
			.workspace_symbols(&client_id, &cwd, query, active_path)
			.await,
	)
	.into_response()
}

async fn lang_document_handler(
	State(state): State<Arc<AppState>>,
	headers: HeaderMap,
	Json(body): Json<Value>,
) -> Response {
	let (client_id, cwd) = match admit_json_client_req(&state, &headers, &body) {
		Ok(v) => v,
		Err(r) => return r,
	};
	let Some(token) = body.get("token").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) else {
		return (StatusCode::BAD_REQUEST, Json(json!({ "ok": false, "error": "Missing token" }))).into_response();
	};
	match state.lsp.read_external_document(&client_id, &cwd, token) {
		Some(doc) => Json(doc).into_response(),
		None => (StatusCode::NOT_FOUND, Json(json!({ "ok": false, "error": "External document unavailable or expired" }))).into_response(),
	}
}

async fn lang_format_handler(
	State(state): State<Arc<AppState>>,
	headers: HeaderMap,
	Json(body): Json<Value>,
) -> Response {
	let (client_id, cwd) = match admit_json_client_req(&state, &headers, &body) {
		Ok(v) => v,
		Err(r) => return r,
	};
	let Some(path) = body.get("path").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) else {
		return (StatusCode::BAD_REQUEST, Json(json!({ "ok": false, "error": "Invalid format request" }))).into_response();
	};
	let Some(text) = body.get("text").and_then(|v| v.as_str()) else {
		return (StatusCode::BAD_REQUEST, Json(json!({ "ok": false, "error": "Invalid format request" }))).into_response();
	};
	if text.len() > 512 * 1024 {
		return (StatusCode::BAD_REQUEST, Json(json!({ "ok": false, "error": "File too large to format" }))).into_response();
	}
	Json(state.lsp.format_document(&client_id, &cwd, path, text).await).into_response()
}

// --------------------------------------------------------------------------
// Python Run HTTP endpoints (/api/python/*)
// --------------------------------------------------------------------------

async fn py_interpreters_handler(
	State(state): State<Arc<AppState>>,
	headers: HeaderMap,
	Json(body): Json<Value>,
) -> Response {
	let (_client_id, cwd) = match admit_json_client_req(&state, &headers, &body) {
		Ok(v) => v,
		Err(r) => return r,
	};
	let py = Arc::clone(&state.python);
	match tokio::task::spawn_blocking(move || py.discover(&cwd)).await {
		Ok((interpreters, selected)) => {
			Json(json!({ "ok": true, "interpreters": interpreters, "selected": selected })).into_response()
		}
		Err(_) => (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "ok": false, "error": "discovery failed" }))).into_response(),
	}
}

async fn py_select_interpreter_handler(
	State(state): State<Arc<AppState>>,
	headers: HeaderMap,
	Json(body): Json<Value>,
) -> Response {
	let (_client_id, cwd) = match admit_json_client_req(&state, &headers, &body) {
		Ok(v) => v,
		Err(r) => return r,
	};
	let path = body
		.get("path")
		.and_then(|v| v.as_str())
		.map(|s| s.trim().to_string())
		.filter(|s| !s.is_empty());
	let py = Arc::clone(&state.python);
	match tokio::task::spawn_blocking(move || py.select(&cwd, path)).await {
		Ok(interp) => {
			let selected = interp.as_ref().map(|i| i.path.clone());
			Json(json!({ "ok": true, "selected": selected, "interpreter": interp })).into_response()
		}
		Err(_) => (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "ok": false, "error": "select failed" }))).into_response(),
	}
}

async fn py_run_handler(
	State(state): State<Arc<AppState>>,
	headers: HeaderMap,
	Json(body): Json<Value>,
) -> Response {
	let (client_id, cwd) = match admit_json_client_req(&state, &headers, &body) {
		Ok(v) => v,
		Err(r) => return r,
	};
	let Some(file_path) = body.get("path").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) else {
		return (StatusCode::BAD_REQUEST, Json(json!({ "ok": false, "error": "Missing path" }))).into_response();
	};
	let interp = body
		.get("interpreterPath")
		.and_then(|v| v.as_str())
		.map(|s| s.to_string());
	let stdin = body.get("stdin").and_then(|v| v.as_str()).map(|s| s.to_string());
	let close_stdin = body.get("closeStdin").and_then(|v| v.as_bool()).unwrap_or(true);
	let timeout_ms = body.get("timeoutMs").and_then(|v| v.as_u64());
	state.python.start_streaming_response(
		client_id,
		cwd,
		file_path.to_string(),
		interp,
		stdin,
		close_stdin,
		timeout_ms,
	)
}

async fn py_stdin_handler(
	State(state): State<Arc<AppState>>,
	headers: HeaderMap,
	Json(body): Json<Value>,
) -> Response {
	let (client_id, _cwd) = match admit_json_client_req(&state, &headers, &body) {
		Ok(v) => v,
		Err(r) => return r,
	};
	let Some(run_id) = body.get("runId").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) else {
		return (StatusCode::BAD_REQUEST, Json(json!({ "ok": false, "error": "Missing runId" }))).into_response();
	};
	let data = body.get("data").and_then(|v| v.as_str()).unwrap_or("");
	let eof = body.get("eof").and_then(|v| v.as_bool()).unwrap_or(false);
	let ok = state.python.write_stdin(&client_id, run_id, data, eof).await;
	Json(json!({ "ok": ok })).into_response()
}

async fn py_stop_handler(
	State(state): State<Arc<AppState>>,
	headers: HeaderMap,
	Json(body): Json<Value>,
) -> Response {
	let (client_id, _cwd) = match admit_json_client_req(&state, &headers, &body) {
		Ok(v) => v,
		Err(r) => return r,
	};
	let Some(run_id) = body.get("runId").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) else {
		return (StatusCode::BAD_REQUEST, Json(json!({ "ok": false, "error": "Missing runId" }))).into_response();
	};
	let ok = state.python.stop_run(&client_id, run_id);
	Json(json!({ "ok": ok })).into_response()
}
