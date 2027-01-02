use axum::body::Body;
use axum::http::{header, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use lite_core::{is_realpath_in_workspace, resolve_workspace_path};
use serde::Serialize;
use serde_json::json;
use std::collections::HashMap;
use std::env;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::process::{ChildStdin, Command};
use tokio::sync::mpsc;
use uuid::Uuid;

const MAX_OUTPUT_BYTES: usize = 512 * 1024;
const DEFAULT_TIMEOUT_MS: u64 = 30_000;
const MAX_TIMEOUT_MS: u64 = 10 * 60 * 1000;

const SECRET_ENV_KEYS: &[&str] = &[
	"LITE_IDE_TOKEN",
	"LITE_IDE_DESKTOP_TOKEN",
	"ANTHROPIC_API_KEY",
	"OPENAI_API_KEY",
	"GEMINI_API_KEY",
	"GOOGLE_API_KEY",
	"OPENROUTER_API_KEY",
];

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PythonInterpreter {
	pub path: String,
	pub label: String,
	pub version: String,
	pub source: String,
}

struct ActiveRun {
	client_id: String,
	stdin: Option<ChildStdin>,
	stop_tx: Option<tokio::sync::oneshot::Sender<()>>,
}

#[derive(Default)]
pub struct PythonRunManager {
	selected: Mutex<HashMap<PathBuf, String>>,
	runs: Arc<Mutex<HashMap<String, ActiveRun>>>,
}

impl PythonRunManager {
	pub fn new() -> Self {
		Self::default()
	}

	pub fn discover(&self, cwd: &Path) -> (Vec<PythonInterpreter>, Option<String>) {
		let mut found: Vec<PythonInterpreter> = Vec::new();
		let mut seen = std::collections::HashSet::new();
		let bin_dir = if cfg!(windows) { "Scripts" } else { "bin" };
		let names: &[&str] = if cfg!(windows) {
			&["python.exe"]
		} else {
			&["python3", "python"]
		};

		let mut try_add = |cand: PathBuf, source: &str| {
			if !cand.is_file() {
				return;
			}
			let canonical = std::fs::canonicalize(&cand).unwrap_or(cand);
			let path_str = canonical.display().to_string();
			if !seen.insert(path_str.clone()) {
				return;
			}
			let version = probe_python_version(&canonical).unwrap_or_else(|| "Python".to_string());
			let label = format!("{version} ({source})");
			found.push(PythonInterpreter {
				path: path_str,
				label,
				version,
				source: source.to_string(),
			});
		};

		for venv in [".venv", "venv"] {
			for name in names {
				try_add(cwd.join(venv).join(bin_dir).join(name), venv);
			}
		}
		for env_key in ["VIRTUAL_ENV", "CONDA_PREFIX"] {
			if let Ok(prefix) = env::var(env_key) {
				for name in names {
					try_add(PathBuf::from(&prefix).join(bin_dir).join(name), env_key);
				}
			}
		}
		if let Some(path_var) = env::var_os("PATH") {
			for dir in env::split_paths(&path_var) {
				for name in names {
					try_add(dir.join(name), "PATH");
				}
			}
		}

		let key = std::fs::canonicalize(cwd).unwrap_or_else(|_| cwd.to_path_buf());
		let selected = self
			.selected
			.lock()
			.ok()
			.and_then(|m| m.get(&key).cloned())
			.or_else(|| found.first().map(|i| i.path.clone()));

		(found, selected)
	}

	pub fn select(&self, cwd: &Path, path: Option<String>) -> Option<PythonInterpreter> {
		let key = std::fs::canonicalize(cwd).unwrap_or_else(|_| cwd.to_path_buf());
		if let Ok(mut map) = self.selected.lock() {
			match path {
				Some(ref p) if !p.trim().is_empty() => {
					map.insert(key, p.trim().to_string());
				}
				_ => {
					map.remove(&key);
				}
			}
		}
		let (all, selected) = self.discover(cwd);
		selected.and_then(|sel| all.into_iter().find(|i| i.path == sel))
	}

	pub async fn write_stdin(&self, client_id: &str, run_id: &str, data: &str, eof: bool) -> bool {
		let mut stdin_opt = {
			let Ok(mut map) = self.runs.lock() else {
				return false;
			};
			let Some(run) = map.get_mut(run_id) else {
				return false;
			};
			if run.client_id != client_id {
				return false;
			}
			run.stdin.take()
		};

		let Some(mut stdin) = stdin_opt.take() else {
			return false;
		};
		let ok = stdin.write_all(data.as_bytes()).await.is_ok() && stdin.flush().await.is_ok();
		if !eof {
			if let Ok(mut map) = self.runs.lock() {
				if let Some(run) = map.get_mut(run_id) {
					run.stdin = Some(stdin);
				}
			}
		}
		ok
	}

	pub fn stop_run(&self, client_id: &str, run_id: &str) -> bool {
		let stop_tx = {
			let Ok(mut map) = self.runs.lock() else {
				return false;
			};
			let Some(run) = map.get_mut(run_id) else {
				return false;
			};
			if run.client_id != client_id {
				return false;
			}
			run.stop_tx.take()
		};
		if let Some(tx) = stop_tx {
			let _ = tx.send(());
			true
		} else {
			false
		}
	}

	pub fn start_streaming_response(
		self: &Arc<Self>,
		client_id: String,
		cwd: PathBuf,
		rel_path: String,
		interpreter_override: Option<String>,
		initial_stdin: Option<String>,
		close_stdin: bool,
		timeout_ms: Option<u64>,
	) -> Response {
		let resolved = match resolve_workspace_path(&cwd, &rel_path) {
			Ok(r) if !r.rel.is_empty() && is_realpath_in_workspace(&cwd, &r.abs) => r,
			_ => {
				return ndjson_error("Path outside workspace");
			}
		};
		if resolved
			.abs
			.extension()
			.and_then(|s| s.to_str())
			.map(|s| !s.eq_ignore_ascii_case("py"))
			.unwrap_or(true)
		{
			return ndjson_error("Only .py files can be executed");
		}
		if !resolved.abs.is_file() {
			return ndjson_error("Python file does not exist");
		}

		let (interpreters, selected) = self.discover(&cwd);
		let chosen_path = interpreter_override
			.filter(|s| !s.trim().is_empty())
			.or(selected);
		let Some(interp) = chosen_path.and_then(|p| {
			interpreters
				.iter()
				.find(|i| i.path == p)
				.cloned()
				.or_else(|| {
					let pb = PathBuf::from(&p);
					if pb.is_file() {
						Some(PythonInterpreter {
							path: p,
							label: "Python (custom)".to_string(),
							version: "Python".to_string(),
							source: "custom".to_string(),
						})
					} else {
						None
					}
				})
		}) else {
			return ndjson_error("No Python interpreter found on this machine");
		};

		let run_id = Uuid::new_v4().to_string();
		let timeout = Duration::from_millis(
			timeout_ms
				.unwrap_or(DEFAULT_TIMEOUT_MS)
				.clamp(1000, MAX_TIMEOUT_MS),
		);

		let (tx, rx) = mpsc::unbounded_channel::<Result<Vec<u8>, std::io::Error>>();
		let runs_map = Arc::clone(&self.runs);

		tokio::spawn(async move {
			let send_evt = |val: serde_json::Value| {
				let mut line = val.to_string().into_bytes();
				line.push(b'\n');
				let _ = tx.send(Ok(line));
			};

			let mut cmd = Command::new(&interp.path);
			cmd.arg("-u")
				.arg(&resolved.abs)
				.current_dir(&cwd)
				.stdin(Stdio::piped())
				.stdout(Stdio::piped())
				.stderr(Stdio::piped())
				.kill_on_drop(true);
			for secret in SECRET_ENV_KEYS {
				cmd.env_remove(secret);
			}
			cmd.env("PYTHONUNBUFFERED", "1")
				.env("PYTHONIOENCODING", "utf-8")
				.env("PYTHONDONTWRITEBYTECODE", "1")
				.env("TERM", "dumb");

			let mut child = match cmd.spawn() {
				Ok(c) => c,
				Err(e) => {
					send_evt(json!({ "type": "error", "message": format!("Failed to spawn Python: {e}") }));
					return;
				}
			};

			let command_str = format!("{} -u {}", interp.path, resolved.rel);
			send_evt(json!({
				"type": "start",
				"runId": run_id,
				"path": resolved.rel,
				"interpreter": interp,
				"command": command_str,
			}));

			let started_at = Instant::now();
			let mut stdin = child.stdin.take();
			if let (Some(ref mut s), Some(input)) = (&mut stdin, initial_stdin) {
				let _ = s.write_all(input.as_bytes()).await;
				let _ = s.flush().await;
			}
			if close_stdin {
				drop(stdin.take());
			}

			let (stop_tx, mut stop_rx) = tokio::sync::oneshot::channel::<()>();
			if let Ok(mut map) = runs_map.lock() {
				map.insert(
					run_id.clone(),
					ActiveRun {
						client_id,
						stdin,
						stop_tx: Some(stop_tx),
					},
				);
			}

			let stdout = child.stdout.take();
			let stderr = child.stderr.take();
			let (pipe_tx, mut pipe_rx) = mpsc::unbounded_channel::<(&'static str, Vec<u8>)>();

			if let Some(mut out) = stdout {
				let ptx = pipe_tx.clone();
				tokio::spawn(async move {
					let mut buf = [0u8; 4096];
					while let Ok(n) = out.read(&mut buf).await {
						if n == 0 {
							break;
						}
						if ptx.send(("stdout", buf[..n].to_vec())).is_err() {
							break;
						}
					}
				});
			}
			if let Some(mut err) = stderr {
				let ptx = pipe_tx.clone();
				tokio::spawn(async move {
					let mut buf = [0u8; 4096];
					while let Ok(n) = err.read(&mut buf).await {
						if n == 0 {
							break;
						}
						if ptx.send(("stderr", buf[..n].to_vec())).is_err() {
							break;
						}
					}
				});
			}
			drop(pipe_tx);

			let mut total_bytes = 0usize;
			let mut truncated = false;
			let mut stopped = false;
			let mut timed_out = false;
			let sleep = tokio::time::sleep(timeout);
			tokio::pin!(sleep);

			loop {
				tokio::select! {
					maybe_chunk = pipe_rx.recv() => {
						match maybe_chunk {
							Some((kind, bytes)) => {
								if !truncated {
									let remaining = MAX_OUTPUT_BYTES.saturating_sub(total_bytes);
									if bytes.len() > remaining {
										if remaining > 0 {
											let text = String::from_utf8_lossy(&bytes[..remaining]).into_owned();
											send_evt(json!({ "type": kind, "text": text }));
										}
										truncated = true;
										send_evt(json!({ "type": "truncated", "limitBytes": MAX_OUTPUT_BYTES }));
									} else {
										total_bytes += bytes.len();
										let text = String::from_utf8_lossy(&bytes).into_owned();
										send_evt(json!({ "type": kind, "text": text }));
									}
								}
							}
							None => break,
						}
					}
					_ = &mut stop_rx => {
						stopped = true;
						let _ = child.kill().await;
						break;
					}
					_ = &mut sleep => {
						timed_out = true;
						let _ = child.kill().await;
						break;
					}
				}
			}

			let exit_code = child
				.wait()
				.await
				.ok()
				.and_then(|s| s.code());
			if let Ok(mut map) = runs_map.lock() {
				map.remove(&run_id);
			}
			send_evt(json!({
				"type": "exit",
				"code": exit_code,
				"signal": serde_json::Value::Null,
				"durationMs": started_at.elapsed().as_millis() as u64,
				"timedOut": timed_out,
				"stopped": stopped,
			}));
		});

		let stream = futures_util::stream::unfold(rx, |mut rx| async {
			rx.recv().await.map(|item| (item, rx))
		});
		let mut resp = Response::new(Body::from_stream(stream));
		*resp.status_mut() = StatusCode::OK;
		resp.headers_mut().insert(
			header::CONTENT_TYPE,
			HeaderValue::from_static("application/x-ndjson; charset=utf-8"),
		);
		resp.headers_mut().insert(
			header::CACHE_CONTROL,
			HeaderValue::from_static("no-store, no-transform"),
		);
		resp
	}
}

fn ndjson_error(msg: &str) -> Response {
	let line = format!("{}\n", json!({ "type": "error", "message": msg }));
	let mut resp = (StatusCode::OK, line).into_response();
	resp.headers_mut().insert(
		header::CONTENT_TYPE,
		HeaderValue::from_static("application/x-ndjson; charset=utf-8"),
	);
	resp
}

fn probe_python_version(bin: &Path) -> Option<String> {
	let out = std::process::Command::new(bin)
		.arg("--version")
		.env("PYTHONDONTWRITEBYTECODE", "1")
		.stdin(Stdio::null())
		.stdout(Stdio::piped())
		.stderr(Stdio::piped())
		.output()
		.ok()?;
	let s = String::from_utf8_lossy(&out.stdout).trim().to_string();
	if !s.is_empty() {
		Some(s)
	} else {
		let e = String::from_utf8_lossy(&out.stderr).trim().to_string();
		if e.is_empty() { None } else { Some(e) }
	}
}
