pub mod engines;
pub mod rpc;
pub mod types;

pub use types::*;

use engines::{
	build_safe_language_env, find_python_config, find_typescript_config,
	resolve_python_interpreter, resolve_python_lsp, resolve_typescript_lsp,
};
use lite_core::{is_realpath_in_workspace, resolve_workspace_path, validate_external_readonly_path};
use lite_fs::sha256_hex;
use rpc::{LspRpcClient, ServerRequestHandler};
use serde_json::{json, Value};
use std::collections::{HashMap, VecDeque};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::sync::Mutex as AsyncMutex;
use url::Url;
use uuid::Uuid;

const MAX_SERVERS: usize = 3;
const MAX_OPENED_DISK_DOCS: usize = 32;
const OVERLAY_IDLE_SECS: u64 = 30;
const REQUEST_TIMEOUT: Duration = Duration::from_secs(12);
const MAX_EXTERNAL_DOC_BYTES: usize = 512 * 1024;

pub fn language_for_path(file_path: &str) -> Option<LanguageId> {
	let ext = Path::new(file_path)
		.extension()
		.and_then(|s| s.to_str())
		.map(|s| s.to_ascii_lowercase())?;
	match ext.as_str() {
		"ts" | "tsx" | "mts" | "cts" | "js" | "jsx" | "mjs" | "cjs" => Some(LanguageId::Typescript),
		"py" | "pyi" => Some(LanguageId::Python),
		_ => None,
	}
}

fn lsp_language_id_for_path(file_path: &str) -> &'static str {
	let ext = Path::new(file_path)
		.extension()
		.and_then(|s| s.to_str())
		.map(|s| s.to_ascii_lowercase());
	match ext.as_deref() {
		Some("tsx") => "typescriptreact",
		Some("jsx") => "javascriptreact",
		Some("js" | "mjs" | "cjs") => "javascript",
		Some("py" | "pyi") => "python",
		_ => "typescript",
	}
}

pub fn abs_path_to_uri(abs: &Path) -> Result<String, String> {
	Url::from_file_path(abs)
		.map(|u| u.to_string())
		.map_err(|_| format!("cannot convert path to file URI: {}", abs.display()))
}

pub fn uri_to_abs_path(uri: &str) -> Option<PathBuf> {
	let parsed = Url::parse(uri).ok()?;
	if parsed.scheme() != "file" {
		return None;
	}
	parsed.to_file_path().ok()
}

struct ExternalTokenEntry {
	client_id: String,
	cwd: PathBuf,
	abs_path: PathBuf,
	display_path: String,
	name: String,
}

#[derive(Default)]
struct ExternalTokenStore {
	by_token: HashMap<String, ExternalTokenEntry>,
	by_key: HashMap<(String, PathBuf, PathBuf), String>,
}

impl ExternalTokenStore {
	fn issue(
		&mut self,
		client_id: &str,
		cwd: &Path,
		raw_abs: &Path,
		data_dir: Option<&Path>,
	) -> Option<(String, String, String)> {
		let real = validate_external_readonly_path(raw_abs, data_dir).ok()?;
		let canonical_cwd = fs::canonicalize(cwd).unwrap_or_else(|_| cwd.to_path_buf());
		let key = (client_id.to_string(), canonical_cwd.clone(), real.clone());
		if let Some(existing) = self.by_key.get(&key) {
			if let Some(entry) = self.by_token.get(existing) {
				return Some((
					existing.clone(),
					entry.display_path.clone(),
					entry.name.clone(),
				));
			}
		}

		let name = real
			.file_name()
			.and_then(|s| s.to_str())
			.unwrap_or("external")
			.to_string();
		let display_path = real.display().to_string();
		let token = Uuid::new_v4().to_string();

		if self.by_token.len() > 256 {
			self.by_token.clear();
			self.by_key.clear();
		}
		self.by_key.insert(key, token.clone());
		self.by_token.insert(
			token.clone(),
			ExternalTokenEntry {
				client_id: client_id.to_string(),
				cwd: canonical_cwd,
				abs_path: real,
				display_path: display_path.clone(),
				name: name.clone(),
			},
		);
		Some((token, display_path, name))
	}

	fn resolve(&self, client_id: &str, cwd: &Path, token: &str) -> Option<(PathBuf, String, String)> {
		let canonical_cwd = fs::canonicalize(cwd).unwrap_or_else(|_| cwd.to_path_buf());
		let entry = self.by_token.get(token)?;
		if entry.client_id != client_id || entry.cwd != canonical_cwd {
			return None;
		}
		Some((
			entry.abs_path.clone(),
			entry.display_path.clone(),
			entry.name.clone(),
		))
	}

	fn evict_client(&mut self, client_id: &str) {
		self.by_token.retain(|_, v| v.client_id != client_id);
		self.by_key.retain(|k, _| k.0 != client_id);
	}
}

struct OverlayState {
	client_id: String,
	hash: String,
	version: i32,
	touched_at: Instant,
}

struct LspServerEntry {
	language: LanguageId,
	engine_label: String,
	config_file: Option<String>,
	state: LanguageServerState,
	message: Option<String>,
	rpc: Option<Arc<LspRpcClient>>,
	overlays: HashMap<String, OverlayState>,
	opened_disk_docs: VecDeque<String>,
	last_used: Instant,
}

impl LspServerEntry {
	fn to_status(&self) -> LanguageStatus {
		LanguageStatus {
			supported: true,
			language: Some(self.language),
			state: self.state,
			engine: Some(self.engine_label.clone()),
			pid: self.rpc.as_ref().and_then(|r| r.pid()),
			config_file: self.config_file.clone(),
			incomplete_config: Some(self.config_file.is_none()),
			overlay_count: Some(self.overlays.len()),
			message: self.message.clone(),
			can_retry: Some(matches!(
				self.state,
				LanguageServerState::Failed | LanguageServerState::Missing
			)),
		}
	}

	fn sync_overlay(
		&mut self,
		client_id: &str,
		uri: &str,
		file_path: &str,
		overlay: Option<&OverlayInput>,
	) -> Result<(), String> {
		// Reap stale overlays before syncing
		let stale_uris: Vec<String> = self
			.overlays
			.iter()
			.filter(|(_, o)| o.touched_at.elapsed().as_secs() >= OVERLAY_IDLE_SECS)
			.map(|(u, _)| u.clone())
			.collect();
		for u in stale_uris {
			self.close_overlay(&u);
		}

		let Some(rpc) = self.rpc.clone() else {
			return Err("LSP server not running".to_string());
		};

		let Some(ov) = overlay else {
			return Ok(());
		};

		if !ov.dirty {
			// Returning to clean state MUST send didClose so disk remains authoritative.
			self.close_overlay(uri);
			return Ok(());
		}

		let text = ov
			.text
			.as_deref()
			.ok_or_else(|| "dirty overlay requires text".to_string())?;
		let hash = ov
			.hash
			.clone()
			.unwrap_or_else(|| sha256_hex(text.as_bytes()));

		if let Some(existing) = self.overlays.get_mut(uri) {
			if existing.client_id != client_id {
				// Switching owning client closes old draft first
				self.close_overlay(uri);
			} else if existing.hash == hash {
				existing.touched_at = Instant::now();
				return Ok(());
			} else {
				existing.version += 1;
				existing.hash = hash;
				existing.touched_at = Instant::now();
				let ver = existing.version;
				let _ = rpc.notify(
					"textDocument/didChange",
					json!({
						"textDocument": { "uri": uri, "version": ver },
						"contentChanges": [{ "text": text }],
					}),
				);
				return Ok(());
			}
		}

		// If previously opened as a clean disk doc, close first so didOpen has clean version=1
		if self.opened_disk_docs.iter().any(|u| u == uri) {
			let _ = rpc.notify(
				"textDocument/didClose",
				json!({ "textDocument": { "uri": uri } }),
			);
			self.opened_disk_docs.retain(|u| u != uri);
		}

		let lang_id = lsp_language_id_for_path(file_path);
		rpc.notify(
			"textDocument/didOpen",
			json!({
				"textDocument": {
					"uri": uri,
					"languageId": lang_id,
					"version": 1,
					"text": text,
				}
			}),
		)?;
		self.overlays.insert(
			uri.to_string(),
			OverlayState {
				client_id: client_id.to_string(),
				hash,
				version: 1,
				touched_at: Instant::now(),
			},
		);
		Ok(())
	}

	fn close_overlay(&mut self, uri: &str) {
		if self.overlays.remove(uri).is_some() {
			if let Some(ref rpc) = self.rpc {
				let _ = rpc.notify(
					"textDocument/didClose",
					json!({ "textDocument": { "uri": uri } }),
				);
			}
		}
	}

	fn ensure_disk_doc_opened(&mut self, uri: &str, abs: &Path, file_path: &str) {
		if self.overlays.contains_key(uri) {
			return;
		}
		if self.opened_disk_docs.iter().any(|u| u == uri) {
			return;
		}
		let Some(ref rpc) = self.rpc else { return };
		let Ok(text) = fs::read_to_string(abs) else { return };
		if self.opened_disk_docs.len() >= MAX_OPENED_DISK_DOCS {
			if let Some(evicted) = self.opened_disk_docs.pop_front() {
				let _ = rpc.notify(
					"textDocument/didClose",
					json!({ "textDocument": { "uri": evicted } }),
				);
			}
		}
		let lang_id = lsp_language_id_for_path(file_path);
		if rpc
			.notify(
				"textDocument/didOpen",
				json!({
					"textDocument": {
						"uri": uri,
						"languageId": lang_id,
						"version": 1,
						"text": text,
					}
				}),
			)
			.is_ok()
		{
			self.opened_disk_docs.push_back(uri.to_string());
		}
	}

	fn notify_files_changed(&mut self, changed_uris: &[String]) {
		// Close overlays & stale opened disk docs for saved/changed files
		for uri in changed_uris {
			self.close_overlay(uri);
			if self.opened_disk_docs.iter().any(|u| u == uri) {
				if let Some(ref rpc) = self.rpc {
					let _ = rpc.notify(
						"textDocument/didClose",
						json!({ "textDocument": { "uri": uri } }),
					);
				}
				self.opened_disk_docs.retain(|u| u != uri);
			}
		}
		if let Some(ref rpc) = self.rpc {
			if !changed_uris.is_empty() {
				let changes: Vec<Value> = changed_uris
					.iter()
					.map(|u| json!({ "uri": u, "type": 2 }))
					.collect();
				let _ = rpc.notify(
					"workspace/didChangeWatchedFiles",
					json!({ "changes": changes }),
				);
			}
		}
	}

	fn evict_client_overlays(&mut self, client_id: &str) {
		let uris: Vec<String> = self
			.overlays
			.iter()
			.filter(|(_, o)| o.client_id == client_id)
			.map(|(u, _)| u.clone())
			.collect();
		for u in uris {
			self.close_overlay(&u);
		}
	}
}

/// Native Rust multi-language LSP manager (tsgo + Pyright) with zero-leak overlay tracking,
/// external read-only token isolation, and bounded server pool eviction.
pub struct LanguageManager {
	pkg_root: Option<PathBuf>,
	data_dir: Option<PathBuf>,
	pool: AsyncMutex<HashMap<(PathBuf, LanguageId), LspServerEntry>>,
	tokens: Mutex<ExternalTokenStore>,
}

impl LanguageManager {
	pub fn new(pkg_root: Option<PathBuf>, data_dir: Option<PathBuf>) -> Self {
		Self {
			pkg_root,
			data_dir,
			pool: AsyncMutex::new(HashMap::new()),
			tokens: Mutex::new(ExternalTokenStore::default()),
		}
	}

	fn canonical_cwd(cwd: &Path) -> PathBuf {
		fs::canonicalize(cwd).unwrap_or_else(|_| cwd.to_path_buf())
	}

	fn pick_language(cwd: &Path, path: Option<&str>, workspace_fallback: bool) -> Option<LanguageId> {
		if let Some(p) = path {
			if let Some(lang) = language_for_path(p) {
				return Some(lang);
			}
		}
		if workspace_fallback {
			if find_typescript_config(cwd).is_some() {
				return Some(LanguageId::Typescript);
			}
			if find_python_config(cwd).is_some() {
				return Some(LanguageId::Python);
			}
		}
		None
	}

	pub async fn get_status(
		&self,
		cwd: &Path,
		path: Option<&str>,
		workspace_fallback: bool,
	) -> LanguageStatus {
		let canonical = Self::canonical_cwd(cwd);
		let Some(lang) = Self::pick_language(&canonical, path, workspace_fallback) else {
			return LanguageStatus {
				supported: false,
				language: None,
				state: LanguageServerState::Unsupported,
				engine: None,
				pid: None,
				config_file: None,
				incomplete_config: None,
				overlay_count: None,
				message: None,
				can_retry: None,
			};
		};

		let pool = self.pool.lock().await;
		if let Some(entry) = pool.get(&(canonical.clone(), lang)) {
			return entry.to_status();
		}

		let config_file = match lang {
			LanguageId::Typescript => find_typescript_config(&canonical),
			LanguageId::Python => find_python_config(&canonical),
			LanguageId::Java => None,
		};
		LanguageStatus {
			supported: true,
			language: Some(lang),
			state: LanguageServerState::Idle,
			engine: Some(match lang {
				LanguageId::Typescript => engines::TYPESCRIPT_ENGINE_LABEL.to_string(),
				LanguageId::Python => "Pyright".to_string(),
				LanguageId::Java => "JDTLS".to_string(),
			}),
			pid: None,
			config_file: config_file.clone(),
			incomplete_config: Some(config_file.is_none()),
			overlay_count: Some(0),
			message: None,
			can_retry: Some(false),
		}
	}

	pub async fn get_diagnostics(&self, cwd: &Path) -> LanguageDiagnostics {
		let canonical = Self::canonical_cwd(cwd);
		let pool = self.pool.lock().await;
		let servers: Vec<LanguagePoolEntry> = pool
			.iter()
			.filter(|((c, _), _)| c == &canonical)
			.map(|(_, e)| LanguagePoolEntry {
				language: e.language,
				engine: e.engine_label.clone(),
				state: e.state,
				pid: e.rpc.as_ref().and_then(|r| r.pid()),
				config_file: e.config_file.clone(),
				overlay_count: e.overlays.len(),
				idle_seconds: e.last_used.elapsed().as_secs(),
				message: e.message.clone(),
			})
			.collect();
		LanguageDiagnostics {
			active_servers: pool.len(),
			max_servers: MAX_SERVERS,
			latency_ms: None,
			servers,
		}
	}

	async fn ensure_server(
		&self,
		cwd: &Path,
		lang: LanguageId,
	) -> Result<LanguageStatus, LanguageStatus> {
		let canonical = Self::canonical_cwd(cwd);
		let key = (canonical.clone(), lang);

		{
			let mut pool = self.pool.lock().await;
			if let Some(entry) = pool.get_mut(&key) {
				if entry.state == LanguageServerState::Ready
					&& entry.rpc.as_ref().map(|r| !r.is_closed()).unwrap_or(false)
				{
					entry.last_used = Instant::now();
					return Ok(entry.to_status());
				}
			}
			// Enforce bounded pool size via LRU eviction
			if pool.len() >= MAX_SERVERS && !pool.contains_key(&key) {
				if let Some(lru_key) = pool
					.iter()
					.min_by_key(|(_, e)| e.last_used)
					.map(|(k, _)| k.clone())
				{
					if let Some(evicted) = pool.remove(&lru_key) {
						if let Some(rpc) = evicted.rpc {
							rpc.shutdown().await;
						}
					}
				}
			}
		}

		let config_file = match lang {
			LanguageId::Typescript => find_typescript_config(&canonical),
			LanguageId::Python => find_python_config(&canonical),
			LanguageId::Java => None,
		};

		let resolved = match lang {
			LanguageId::Typescript => resolve_typescript_lsp(&canonical, self.pkg_root.as_deref()),
			LanguageId::Python => resolve_python_lsp(&canonical, self.pkg_root.as_deref()),
			LanguageId::Java => Err("Java LSP not configured".to_string()),
		};

		let engine = match resolved {
			Ok(e) => e,
			Err(msg) => {
				let entry = LspServerEntry {
					language: lang,
					engine_label: format!("{lang:?}"),
					config_file,
					state: LanguageServerState::Missing,
					message: Some(msg),
					rpc: None,
					overlays: HashMap::new(),
					opened_disk_docs: VecDeque::new(),
					last_used: Instant::now(),
				};
				let status = entry.to_status();
				self.pool.lock().await.insert(key, entry);
				return Err(status);
			}
		};

		let env_map = build_safe_language_env(&engine.extra_env);
		let python_path = if lang == LanguageId::Python {
			resolve_python_interpreter(&canonical)
		} else {
			None
		};

		let handler: ServerRequestHandler = Arc::new(move |method, params| {
			if method == "workspace/configuration" {
				let count = params
					.get("items")
					.and_then(|v| v.as_array())
					.map(|a| a.len())
					.unwrap_or(1);
				if lang == LanguageId::Python {
					let mut py_cfg = json!({
						"analysis": {
							"autoSearchPaths": true,
							"useLibraryCodeForTypes": true,
							"diagnosticMode": "openFilesOnly"
						}
					});
					if let Some(ref p) = python_path {
						py_cfg["pythonPath"] = json!(p);
					}
					return Value::Array(vec![py_cfg; count]);
				}
				return Value::Array(vec![Value::Null; count]);
			}
			Value::Null
		});

		let rpc = match LspRpcClient::spawn(
			&engine.command,
			&engine.args,
			&canonical,
			&env_map,
			handler,
		) {
			Ok(c) => Arc::new(c),
			Err(msg) => {
				let entry = LspServerEntry {
					language: lang,
					engine_label: engine.engine_label,
					config_file,
					state: LanguageServerState::Failed,
					message: Some(msg),
					rpc: None,
					overlays: HashMap::new(),
					opened_disk_docs: VecDeque::new(),
					last_used: Instant::now(),
				};
				let status = entry.to_status();
				self.pool.lock().await.insert(key, entry);
				return Err(status);
			}
		};

		let root_uri = abs_path_to_uri(&canonical).unwrap_or_else(|_| "file:///".to_string());
		let folder_name = canonical
			.file_name()
			.and_then(|s| s.to_str())
			.unwrap_or("workspace");
		let init_params = json!({
			"processId": std::process::id(),
			"rootUri": root_uri,
			"workspaceFolders": [{ "uri": root_uri, "name": folder_name }],
			"capabilities": {
				"textDocument": {
					"definition": { "linkSupport": true },
					"references": {},
					"hover": { "contentFormat": ["markdown", "plaintext"] },
					"documentSymbol": { "hierarchicalDocumentSymbolSupport": true },
					"formatting": {}
				},
				"workspace": {
					"symbol": {},
					"configuration": true,
					"didChangeWatchedFiles": { "dynamicRegistration": false }
				}
			}
		});

		if let Err(err) = rpc.request("initialize", init_params, Duration::from_secs(15)).await {
			rpc.shutdown().await;
			let entry = LspServerEntry {
				language: lang,
				engine_label: engine.engine_label,
				config_file,
				state: LanguageServerState::Failed,
				message: Some(err),
				rpc: None,
				overlays: HashMap::new(),
				opened_disk_docs: VecDeque::new(),
				last_used: Instant::now(),
			};
			let status = entry.to_status();
			self.pool.lock().await.insert(key, entry);
			return Err(status);
		}
		let _ = rpc.notify("initialized", json!({}));

		let entry = LspServerEntry {
			language: lang,
			engine_label: engine.engine_label,
			config_file,
			state: LanguageServerState::Ready,
			message: None,
			rpc: Some(rpc),
			overlays: HashMap::new(),
			opened_disk_docs: VecDeque::new(),
			last_used: Instant::now(),
		};
		let status = entry.to_status();
		self.pool.lock().await.insert(key, entry);
		Ok(status)
	}

	pub async fn probe(
		&self,
		cwd: &Path,
		path: Option<&str>,
		workspace_fallback: bool,
	) -> (LanguageStatus, LanguageDiagnostics) {
		let canonical = Self::canonical_cwd(cwd);
		let status = match Self::pick_language(&canonical, path, workspace_fallback) {
			Some(lang) => match self.ensure_server(&canonical, lang).await {
				Ok(s) | Err(s) => s,
			},
			None => self.get_status(&canonical, path, workspace_fallback).await,
		};
		let diag = self.get_diagnostics(&canonical).await;
		(status, diag)
	}

	pub async fn retry(
		&self,
		cwd: &Path,
		path: Option<&str>,
		workspace_fallback: bool,
	) -> LanguageStatus {
		let canonical = Self::canonical_cwd(cwd);
		let Some(lang) = Self::pick_language(&canonical, path, workspace_fallback) else {
			return self.get_status(&canonical, path, workspace_fallback).await;
		};
		let old_rpc = {
			let mut pool = self.pool.lock().await;
			pool.remove(&(canonical.clone(), lang)).and_then(|e| e.rpc)
		};
		if let Some(rpc) = old_rpc {
			rpc.shutdown().await;
		}
		match self.ensure_server(&canonical, lang).await {
			Ok(s) | Err(s) => s,
		}
	}

	fn resolve_target(
		&self,
		client_id: &str,
		cwd: &Path,
		path: Option<&str>,
		token: Option<&str>,
	) -> Result<(PathBuf, String, LanguageId), String> {
		let canonical = Self::canonical_cwd(cwd);
		if let Some(tok) = token.filter(|s| !s.is_empty()) {
			let store = self.tokens.lock().map_err(|_| "token lock poisoned")?;
			let (abs, display, _) = store
				.resolve(client_id, &canonical, tok)
				.ok_or_else(|| "External document unavailable or expired".to_string())?;
			let lang = language_for_path(&display)
				.ok_or_else(|| "Unsupported language".to_string())?;
			let uri = abs_path_to_uri(&abs)?;
			return Ok((abs, uri, lang));
		}

		let rel = path
			.filter(|s| !s.is_empty())
			.ok_or_else(|| "Missing path or token".to_string())?;
		let resolved = resolve_workspace_path(&canonical, rel).map_err(|e| e.to_string())?;
		if !is_realpath_in_workspace(&canonical, &resolved.abs) {
			return Err("Path outside workspace".to_string());
		}
		let lang = language_for_path(&resolved.rel)
			.ok_or_else(|| "Unsupported language".to_string())?;
		let real_abs = fs::canonicalize(&resolved.abs).unwrap_or(resolved.abs);
		let uri = abs_path_to_uri(&real_abs)?;
		Ok((real_abs, uri, lang))
	}

	fn convert_location(
		&self,
		client_id: &str,
		canonical_cwd: &Path,
		raw: &Value,
	) -> Option<LanguageLocation> {
		// Supports both Location { uri, range } and LocationLink { targetUri, targetSelectionRange }
		let (uri, range_val) = if let Some(target_uri) = raw.get("targetUri").and_then(|v| v.as_str()) {
			(
				target_uri,
				raw.get("targetSelectionRange").or_else(|| raw.get("targetRange"))?,
			)
		} else {
			(raw.get("uri")?.as_str()?, raw.get("range")?)
		};

		let abs = uri_to_abs_path(uri)?;
		let real = fs::canonicalize(&abs).unwrap_or(abs);
		let range = parse_lsp_range(range_val)?;
		let preview = read_line_preview(&real, range.line);

		if let Ok(rel_path) = real.strip_prefix(canonical_cwd) {
			let rel = rel_path
				.components()
				.map(|c| c.as_os_str().to_string_lossy().to_string())
				.collect::<Vec<_>>()
				.join("/");
			let name = rel.rsplit('/').next().unwrap_or(&rel).to_string();
			return Some(LanguageLocation::Workspace {
				path: rel,
				name,
				line: range.line,
				col: range.col,
				end_line: range.end_line,
				end_col: range.end_col,
				preview,
			});
		}

		let mut store = self.tokens.lock().ok()?;
		let (token, display_path, name) =
			store.issue(client_id, canonical_cwd, &real, self.data_dir.as_deref())?;
		Some(LanguageLocation::External {
			token,
			display_path,
			name,
			line: range.line,
			col: range.col,
			end_line: range.end_line,
			end_col: range.end_col,
			preview,
		})
	}

	async fn prepare_rpc_and_doc(
		&self,
		client_id: &str,
		cwd: &Path,
		path: Option<&str>,
		token: Option<&str>,
		overlay: Option<&OverlayInput>,
	) -> Result<(Arc<LspRpcClient>, PathBuf, String, LanguageStatus), Value> {
		let canonical = Self::canonical_cwd(cwd);
		let (abs, uri, lang) = self
			.resolve_target(client_id, &canonical, path, token)
			.map_err(|e| json!({ "ok": false, "error": e }))?;

		if let Some(ov) = overlay {
			if ov.dirty && ov.text.is_none() {
				// Check if server already holds this exact hash
				let has_hash = {
					let pool = self.pool.lock().await;
					pool.get(&(canonical.clone(), lang))
						.and_then(|e| e.overlays.get(&uri))
						.map(|o| Some(o.hash.as_str()) == ov.hash.as_deref())
						.unwrap_or(false)
				};
				if !has_hash {
					return Err(json!({
						"ok": false,
						"needText": true,
						"path": ov.path,
					}));
				}
			}
		}

		let status = self
			.ensure_server(&canonical, lang)
			.await
			.map_err(|st| json!({ "ok": false, "error": st.message.clone().unwrap_or_else(|| "LSP unavailable".into()), "status": st }))?;

		let mut pool = self.pool.lock().await;
		let entry = pool
			.get_mut(&(canonical.clone(), lang))
			.ok_or_else(|| json!({ "ok": false, "error": "LSP entry missing" }))?;

		let file_hint = path.unwrap_or_else(|| abs.to_str().unwrap_or("file.ts"));
		if let Err(err) = entry.sync_overlay(client_id, &uri, file_hint, overlay) {
			return Err(json!({ "ok": false, "error": err, "status": status }));
		}
		entry.ensure_disk_doc_opened(&uri, &abs, file_hint);
		entry.last_used = Instant::now();
		let rpc = entry
			.rpc
			.clone()
			.ok_or_else(|| json!({ "ok": false, "error": "LSP connection missing" }))?;
		let updated_status = entry.to_status();
		Ok((rpc, canonical, uri, updated_status))
	}

	pub async fn definition(
		&self,
		client_id: &str,
		cwd: &Path,
		path: Option<&str>,
		token: Option<&str>,
		line: usize,
		col: usize,
		overlay: Option<&OverlayInput>,
	) -> Value {
		let (rpc, canonical, uri, status) =
			match self.prepare_rpc_and_doc(client_id, cwd, path, token, overlay).await {
				Ok(v) => v,
				Err(err_json) => return err_json,
			};

		let params = json!({
			"textDocument": { "uri": uri },
			"position": { "line": line.saturating_sub(1), "character": col.saturating_sub(1) },
		});
		match rpc.request("textDocument/definition", params, REQUEST_TIMEOUT).await {
			Ok(val) => {
				let items: Vec<&Value> = if let Some(arr) = val.as_array() {
					arr.iter().collect()
				} else if val.is_object() {
					vec![&val]
				} else {
					Vec::new()
				};
				let locations: Vec<LanguageLocation> = items
					.into_iter()
					.filter_map(|item| self.convert_location(client_id, &canonical, item))
					.collect();
				json!({ "ok": true, "locations": locations, "status": status })
			}
			Err(err) => json!({ "ok": false, "error": err, "status": status }),
		}
	}

	pub async fn references(
		&self,
		client_id: &str,
		cwd: &Path,
		path: Option<&str>,
		token: Option<&str>,
		line: usize,
		col: usize,
		include_declaration: bool,
		overlay: Option<&OverlayInput>,
	) -> Value {
		let (rpc, canonical, uri, status) =
			match self.prepare_rpc_and_doc(client_id, cwd, path, token, overlay).await {
				Ok(v) => v,
				Err(err_json) => return err_json,
			};

		let params = json!({
			"textDocument": { "uri": uri },
			"position": { "line": line.saturating_sub(1), "character": col.saturating_sub(1) },
			"context": { "includeDeclaration": include_declaration },
		});
		match rpc.request("textDocument/references", params, REQUEST_TIMEOUT).await {
			Ok(val) => {
				let locations: Vec<LanguageLocation> = val
					.as_array()
					.map(|arr| {
						arr.iter()
							.filter_map(|item| self.convert_location(client_id, &canonical, item))
							.collect()
					})
					.unwrap_or_default();
				json!({ "ok": true, "locations": locations, "status": status })
			}
			Err(err) => json!({ "ok": false, "error": err, "status": status }),
		}
	}

	pub async fn hover(
		&self,
		client_id: &str,
		cwd: &Path,
		path: Option<&str>,
		token: Option<&str>,
		line: usize,
		col: usize,
		overlay: Option<&OverlayInput>,
	) -> Value {
		let (rpc, _canonical, uri, status) =
			match self.prepare_rpc_and_doc(client_id, cwd, path, token, overlay).await {
				Ok(v) => v,
				Err(err_json) => return err_json,
			};

		let params = json!({
			"textDocument": { "uri": uri },
			"position": { "line": line.saturating_sub(1), "character": col.saturating_sub(1) },
		});
		match rpc.request("textDocument/hover", params, REQUEST_TIMEOUT).await {
			Ok(val) => {
				let hover = parse_lsp_hover(&val);
				json!({ "ok": true, "hover": hover, "status": status })
			}
			Err(err) => json!({ "ok": false, "error": err, "status": status }),
		}
	}

	pub async fn document_symbols(
		&self,
		client_id: &str,
		cwd: &Path,
		path: Option<&str>,
		token: Option<&str>,
		overlay: Option<&OverlayInput>,
	) -> Value {
		let (rpc, _canonical, uri, status) =
			match self.prepare_rpc_and_doc(client_id, cwd, path, token, overlay).await {
				Ok(v) => v,
				Err(err_json) => return err_json,
			};

		let params = json!({ "textDocument": { "uri": uri } });
		match rpc
			.request("textDocument/documentSymbol", params, REQUEST_TIMEOUT)
			.await
		{
			Ok(val) => {
				let symbols = val
					.as_array()
					.map(|arr| arr.iter().filter_map(parse_document_symbol).collect::<Vec<_>>())
					.unwrap_or_default();
				json!({ "ok": true, "symbols": symbols, "status": status })
			}
			Err(err) => json!({ "ok": false, "error": err, "status": status }),
		}
	}

	pub async fn workspace_symbols(
		&self,
		client_id: &str,
		cwd: &Path,
		query: &str,
		active_path: Option<&str>,
	) -> Value {
		let canonical = Self::canonical_cwd(cwd);
		let Some(lang) = Self::pick_language(&canonical, active_path, true) else {
			let status = self.get_status(&canonical, active_path, true).await;
			return json!({ "ok": true, "symbols": [], "status": status });
		};
		let status = match self.ensure_server(&canonical, lang).await {
			Ok(s) => s,
			Err(st) => {
				return json!({
					"ok": false,
					"error": st.message.clone().unwrap_or_else(|| "LSP unavailable".into()),
					"status": st,
				});
			}
		};
		let rpc = {
			let mut pool = self.pool.lock().await;
			let Some(entry) = pool.get_mut(&(canonical.clone(), lang)) else {
				return json!({ "ok": false, "error": "LSP entry missing" });
			};
			entry.last_used = Instant::now();
			entry.rpc.clone()
		};
		let Some(rpc) = rpc else {
			return json!({ "ok": false, "error": "LSP connection missing" });
		};
		match rpc
			.request("workspace/symbol", json!({ "query": query }), REQUEST_TIMEOUT)
			.await
		{
			Ok(val) => {
				let symbols: Vec<LanguageWorkspaceSymbol> = val
					.as_array()
					.map(|arr| {
						arr.iter()
							.filter_map(|item| {
								let name = item.get("name")?.as_str()?.to_string();
								let kind = item.get("kind")?.as_u64()? as u32;
								let container_name = item
									.get("containerName")
									.and_then(|v| v.as_str())
									.map(|s| s.to_string());
								let loc = self.convert_location(
									client_id,
									&canonical,
									item.get("location")?,
								)?;
								Some(LanguageWorkspaceSymbol {
									name,
									container_name,
									kind,
									location: loc,
								})
							})
							.collect()
					})
					.unwrap_or_default();
				json!({ "ok": true, "symbols": symbols, "status": status })
			}
			Err(err) => json!({ "ok": false, "error": err, "status": status }),
		}
	}

	pub async fn format_document(
		&self,
		client_id: &str,
		cwd: &Path,
		path: &str,
		text: &str,
	) -> Value {
		let overlay = OverlayInput {
			path: path.to_string(),
			dirty: true,
			hash: Some(sha256_hex(text.as_bytes())),
			text: Some(text.to_string()),
		};
		let (rpc, canonical, uri, status) =
			match self.prepare_rpc_and_doc(client_id, cwd, Some(path), None, Some(&overlay)).await {
				Ok(v) => v,
				Err(err_json) => return err_json,
			};

		let use_spaces = !text.contains("\n\t");
		let params = json!({
			"textDocument": { "uri": uri },
			"options": {
				"tabSize": 4,
				"insertSpaces": use_spaces,
			}
		});
		let res = rpc
			.request("textDocument/formatting", params, REQUEST_TIMEOUT)
			.await;

		// Close temporary formatting overlay immediately so disk remains authoritative
		if let Some(lang) = language_for_path(path) {
			let mut pool = self.pool.lock().await;
			if let Some(entry) = pool.get_mut(&(canonical, lang)) {
				entry.close_overlay(&uri);
			}
		}

		match res {
			Ok(val) => {
				let formatted = apply_lsp_text_edits(text, &val);
				let changed = formatted != text;
				json!({
					"ok": true,
					"text": formatted,
					"changed": changed,
					"formatter": status.engine,
					"status": status,
				})
			}
			Err(err) => json!({ "ok": false, "error": err, "status": status }),
		}
	}

	pub fn read_external_document(
		&self,
		client_id: &str,
		cwd: &Path,
		token: &str,
	) -> Option<ExternalDocumentPayload> {
		let canonical = Self::canonical_cwd(cwd);
		let (abs, display_path, name) = {
			let store = self.tokens.lock().ok()?;
			store.resolve(client_id, &canonical, token)?
		};
		let real = validate_external_readonly_path(&abs, self.data_dir.as_deref()).ok()?;
		let bytes = fs::read(&real).ok()?;
		let truncated = bytes.len() > MAX_EXTERNAL_DOC_BYTES;
		let slice = &bytes[..bytes.len().min(MAX_EXTERNAL_DOC_BYTES)];
		let text = String::from_utf8_lossy(slice).into_owned();
		Some(ExternalDocumentPayload {
			ok: true,
			token: token.to_string(),
			name,
			display_path,
			text,
			truncated,
			read_only: true,
		})
	}

	pub async fn notify_files_changed(&self, cwd: &Path, rel_paths: &[String]) {
		let canonical = Self::canonical_cwd(cwd);
		let uris: Vec<String> = rel_paths
			.iter()
			.filter_map(|rel| {
				let resolved = resolve_workspace_path(&canonical, rel).ok()?;
				let real = fs::canonicalize(&resolved.abs).unwrap_or(resolved.abs);
				abs_path_to_uri(&real).ok()
			})
			.collect();
		let mut pool = self.pool.lock().await;
		for ((entry_cwd, _), entry) in pool.iter_mut() {
			if entry_cwd == &canonical {
				entry.notify_files_changed(&uris);
			}
		}
	}

	pub async fn evict_client(&self, client_id: &str) {
		if let Ok(mut store) = self.tokens.lock() {
			store.evict_client(client_id);
		}
		let mut pool = self.pool.lock().await;
		for (_, entry) in pool.iter_mut() {
			entry.evict_client_overlays(client_id);
		}
	}

	pub async fn shutdown_all(&self) {
		let rpcs: Vec<Arc<LspRpcClient>> = {
			let mut pool = self.pool.lock().await;
			pool.drain().filter_map(|(_, e)| e.rpc).collect()
		};
		for rpc in rpcs {
			rpc.shutdown().await;
		}
	}
}

fn parse_lsp_range(val: &Value) -> Option<TextRange> {
	let start = val.get("start")?;
	let end = val.get("end")?;
	Some(TextRange {
		line: start.get("line")?.as_u64()? as usize + 1,
		col: start.get("character")?.as_u64()? as usize + 1,
		end_line: end.get("line")?.as_u64()? as usize + 1,
		end_col: end.get("character")?.as_u64()? as usize + 1,
	})
}

fn parse_lsp_hover(val: &Value) -> Option<LanguageHover> {
	if val.is_null() {
		return None;
	}
	let contents = val.get("contents")?;
	let markdown = extract_hover_markdown(contents);
	if markdown.trim().is_empty() {
		return None;
	}
	let range = val.get("range").and_then(parse_lsp_range);
	Some(LanguageHover { markdown, range })
}

fn extract_hover_markdown(val: &Value) -> String {
	if let Some(s) = val.as_str() {
		return s.to_string();
	}
	if let Some(obj) = val.as_object() {
		if let Some(v) = obj.get("value").and_then(|x| x.as_str()) {
			if let Some(lang) = obj.get("language").and_then(|x| x.as_str()) {
				return format!("```{lang}\n{v}\n```");
			}
			return v.to_string();
		}
	}
	if let Some(arr) = val.as_array() {
		return arr
			.iter()
			.map(extract_hover_markdown)
			.filter(|s| !s.is_empty())
			.collect::<Vec<_>>()
			.join("\n\n");
	}
	String::new()
}

fn parse_document_symbol(val: &Value) -> Option<LanguageSymbol> {
	let name = val.get("name")?.as_str()?.to_string();
	let kind = val.get("kind")?.as_u64()? as u32;
	let detail = val
		.get("detail")
		.and_then(|v| v.as_str())
		.map(|s| s.to_string());

	let range = if let Some(r) = val.get("range") {
		parse_lsp_range(r)?
	} else {
		parse_lsp_range(val.get("location")?.get("range")?)?
	};
	let sel = val
		.get("selectionRange")
		.and_then(parse_lsp_range)
		.unwrap_or(range);
	let children = val.get("children").and_then(|c| c.as_array()).map(|arr| {
		arr.iter()
			.filter_map(parse_document_symbol)
			.collect::<Vec<_>>()
	});

	Some(LanguageSymbol {
		name,
		detail,
		kind,
		line: range.line,
		col: range.col,
		end_line: range.end_line,
		end_col: range.end_col,
		selection_line: sel.line,
		selection_col: sel.col,
		children: children.filter(|v| !v.is_empty()),
	})
}

fn read_line_preview(abs: &Path, one_based_line: usize) -> Option<String> {
	let content = fs::read_to_string(abs).ok()?;
	let line = content.lines().nth(one_based_line.saturating_sub(1))?;
	let trimmed = line.trim();
	if trimmed.is_empty() {
		None
	} else {
		Some(trimmed.chars().take(160).collect())
	}
}

fn apply_lsp_text_edits(text: &str, edits_val: &Value) -> String {
	let Some(arr) = edits_val.as_array() else {
		return text.to_string();
	};
	if arr.is_empty() {
		return text.to_string();
	}

	// Build line start byte offsets
	let mut line_starts = vec![0usize];
	for (idx, b) in text.bytes().enumerate() {
		if b == b'\n' {
			line_starts.push(idx + 1);
		}
	}

	let pos_to_byte = |line: usize, utf16_col: usize| -> usize {
		let line_start = *line_starts.get(line).unwrap_or(&text.len());
		let line_end = *line_starts.get(line + 1).unwrap_or(&text.len());
		let slice = &text[line_start..line_end];
		let mut u16_acc = 0usize;
		for (byte_off, ch) in slice.char_indices() {
			if u16_acc >= utf16_col {
				return line_start + byte_off;
			}
			u16_acc += ch.len_utf16();
		}
		line_end
	};

	let mut parsed: Vec<(usize, usize, String)> = arr
		.iter()
		.filter_map(|e| {
			let range = e.get("range")?;
			let s = range.get("start")?;
			let en = range.get("end")?;
			let start = pos_to_byte(
				s.get("line")?.as_u64()? as usize,
				s.get("character")?.as_u64()? as usize,
			);
			let end = pos_to_byte(
				en.get("line")?.as_u64()? as usize,
				en.get("character")?.as_u64()? as usize,
			);
			let new_text = e.get("newText")?.as_str()?.to_string();
			Some((start, end, new_text))
		})
		.collect();

	// Apply in reverse offset order so earlier offsets remain valid
	parsed.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| b.1.cmp(&a.1)));
	let mut out = text.to_string();
	for (start, end, replacement) in parsed {
		if start <= end && end <= out.len() {
			out.replace_range(start..end, &replacement);
		}
	}
	out
}

#[cfg(test)]
mod tests {
	use super::*;

	#[tokio::test]
	async fn tsgo_real_definition_hover_symbols_and_zero_leak_overlay() {
		let repo_root = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
			.parent()
			.unwrap()
			.parent()
			.unwrap()
			.to_path_buf();

		// Skip gracefully only if tsgo binary is absent in a stripped CI environment
		if resolve_typescript_lsp(&repo_root, Some(&repo_root)).is_err() {
			return;
		}

		let dir = std::env::temp_dir().join(format!("lite-lsp-tsgo-{}", std::process::id()));
		let _ = fs::remove_dir_all(&dir);
		fs::create_dir_all(dir.join("src")).unwrap();
		fs::write(
			dir.join("tsconfig.json"),
			r#"{"compilerOptions":{"target":"ES2022","module":"ESNext","strict":true,"noEmit":true},"include":["src"]}"#,
		)
		.unwrap();
		fs::write(
			dir.join("src/math.ts"),
			"export function addNumbers(a: number, b: number): number {\n\treturn a + b;\n}\n",
		)
		.unwrap();
		fs::write(
			dir.join("src/main.ts"),
			"import { addNumbers } from \"./math\";\nexport const total = addNumbers(2, 3);\n",
		)
		.unwrap();

		let mgr = LanguageManager::new(Some(repo_root), None);
		let client_id = "test-client";

		// 1. Go to definition: `addNumbers` on line 2 col 24 -> src/math.ts line 1
		let def = mgr
			.definition(client_id, &dir, Some("src/main.ts"), None, 2, 24, None)
			.await;
		assert_eq!(def["ok"], true, "def={def}");
		let locs = def["locations"].as_array().unwrap();
		assert!(!locs.is_empty(), "expected definition locations, got {def}");
		assert_eq!(locs[0]["kind"], "workspace");
		assert_eq!(locs[0]["path"], "src/math.ts");
		assert_eq!(locs[0]["line"], 1);

		// 2. Hover on `addNumbers` returns signature
		let hov = mgr
			.hover(client_id, &dir, Some("src/main.ts"), None, 2, 24, None)
			.await;
		assert_eq!(hov["ok"], true, "hov={hov}");
		assert!(
			hov["hover"]["markdown"]
				.as_str()
				.unwrap_or("")
				.contains("addNumbers"),
			"expected addNumbers in hover: {hov}"
		);

		// 3. Document symbols on src/math.ts
		let syms = mgr
			.document_symbols(client_id, &dir, Some("src/math.ts"), None, None)
			.await;
		assert_eq!(syms["ok"], true, "syms={syms}");
		assert!(syms["symbols"]
			.as_array()
			.unwrap()
			.iter()
			.any(|s| s["name"] == "addNumbers"));

		// 4. Dirty overlay resolves unsaved symbol, then clean overlay closes it (zero-leak!)
		let dirty_text = "import { addNumbers } from \"./math\";\nexport const unsavedVal = addNumbers(10, 20);\n";
		let dirty_ov = OverlayInput {
			path: "src/main.ts".to_string(),
			dirty: true,
			hash: None,
			text: Some(dirty_text.to_string()),
		};
		let ov_hov = mgr
			.hover(client_id, &dir, Some("src/main.ts"), None, 2, 16, Some(&dirty_ov))
			.await;
		assert_eq!(ov_hov["ok"], true, "ov_hov={ov_hov}");
		assert!(ov_hov["hover"]["markdown"]
			.as_str()
			.unwrap_or("")
			.contains("unsavedVal"));
		assert_eq!(ov_hov["status"]["overlayCount"], 1);

		let clean_ov = OverlayInput {
			path: "src/main.ts".to_string(),
			dirty: false,
			hash: None,
			text: None,
		};
		let clean_hov = mgr
			.hover(client_id, &dir, Some("src/main.ts"), None, 2, 15, Some(&clean_ov))
			.await;
		assert_eq!(clean_hov["ok"], true);
		assert_eq!(clean_hov["status"]["overlayCount"], 0);

		mgr.shutdown_all().await;
		let _ = fs::remove_dir_all(&dir);
	}

	#[tokio::test]
	async fn pyright_real_definition_and_hover() {
		let repo_root = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
			.parent()
			.unwrap()
			.parent()
			.unwrap()
			.to_path_buf();

		if resolve_python_lsp(&repo_root, Some(&repo_root)).is_err() {
			return;
		}

		let dir = std::env::temp_dir().join(format!("lite-lsp-pyright-{}", std::process::id()));
		let _ = fs::remove_dir_all(&dir);
		fs::create_dir_all(&dir).unwrap();
		fs::write(
			dir.join("helper.py"),
			"def greet_user(name: str) -> str:\n    return f'hello {name}'\n",
		)
		.unwrap();
		fs::write(
			dir.join("app.py"),
			"from helper import greet_user\nmsg = greet_user('world')\n",
		)
		.unwrap();

		let mgr = LanguageManager::new(Some(repo_root), None);
		let client_id = "py-test-client";

		let def = mgr
			.definition(client_id, &dir, Some("app.py"), None, 2, 10, None)
			.await;
		assert_eq!(def["ok"], true, "py def={def}");
		let locs = def["locations"].as_array().unwrap();
		assert!(!locs.is_empty(), "expected pyright definition, got {def}");
		assert_eq!(locs[0]["kind"], "workspace");
		assert_eq!(locs[0]["path"], "helper.py");
		assert_eq!(locs[0]["line"], 1);

		let hov = mgr
			.hover(client_id, &dir, Some("app.py"), None, 2, 10, None)
			.await;
		assert_eq!(hov["ok"], true, "py hov={hov}");
		assert!(
			hov["hover"]["markdown"]
				.as_str()
				.unwrap_or("")
				.contains("greet_user"),
			"expected greet_user in pyright hover: {hov}"
		);

		mgr.shutdown_all().await;
		let _ = fs::remove_dir_all(&dir);
	}
}
