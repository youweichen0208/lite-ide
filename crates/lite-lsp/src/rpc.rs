use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::Path;
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, Command};
use tokio::sync::{mpsc, oneshot};

pub type ServerRequestHandler = Arc<dyn Fn(&str, &Value) -> Value + Send + Sync>;

/// Async JSON-RPC 2.0 over stdio transport for Language Server Protocol processes.
pub struct LspRpcClient {
	pid: Option<u32>,
	next_id: AtomicU64,
	write_tx: mpsc::UnboundedSender<Vec<u8>>,
	pending: Arc<Mutex<HashMap<u64, oneshot::Sender<Result<Value, String>>>>>,
	closed: Arc<AtomicBool>,
	child: tokio::sync::Mutex<Option<Child>>,
}

impl LspRpcClient {
	pub fn spawn(
		command: &Path,
		args: &[String],
		cwd: &Path,
		env_map: &HashMap<String, String>,
		on_server_request: ServerRequestHandler,
	) -> Result<Self, String> {
		let mut cmd = Command::new(command);
		cmd.args(args)
			.current_dir(cwd)
			.env_clear()
			.envs(env_map)
			.stdin(Stdio::piped())
			.stdout(Stdio::piped())
			.stderr(Stdio::null())
			.kill_on_drop(true);

		let mut child = cmd
			.spawn()
			.map_err(|e| format!("failed to spawn {}: {e}", command.display()))?;
		let pid = child.id();

		let stdin = child.stdin.take().ok_or("LSP stdin unavailable")?;
		let stdout = child.stdout.take().ok_or("LSP stdout unavailable")?;

		let (write_tx, mut write_rx) = mpsc::unbounded_channel::<Vec<u8>>();
		let pending: Arc<Mutex<HashMap<u64, oneshot::Sender<Result<Value, String>>>>> =
			Arc::new(Mutex::new(HashMap::new()));
		let closed = Arc::new(AtomicBool::new(false));

		// Dedicated writer task
		let closed_w = Arc::clone(&closed);
		tokio::spawn(async move {
			let mut stdin = stdin;
			while let Some(frame) = write_rx.recv().await {
				if stdin.write_all(&frame).await.is_err() || stdin.flush().await.is_err() {
					break;
				}
			}
			closed_w.store(true, Ordering::Relaxed);
		});

		// Dedicated reader task parsing Content-Length LSP frames
		let pending_r = Arc::clone(&pending);
		let closed_r = Arc::clone(&closed);
		let write_tx_r = write_tx.clone();
		tokio::spawn(async move {
			let mut reader = BufReader::new(stdout);
			loop {
				let mut content_length: Option<usize> = None;
				let mut header_line = String::new();
				loop {
					header_line.clear();
					match reader.read_line(&mut header_line).await {
						Ok(0) => {
							content_length = None;
							break;
						}
						Ok(_) => {
							let trimmed = header_line.trim();
							if trimmed.is_empty() {
								break;
							}
							if let Some((k, v)) = trimmed.split_once(':') {
								if k.eq_ignore_ascii_case("content-length") {
									content_length = v.trim().parse::<usize>().ok();
								}
							}
						}
						Err(_) => {
							content_length = None;
							break;
						}
					}
				}

				let Some(len) = content_length else {
					break;
				};
				if len > 64 * 1024 * 1024 {
					break;
				}
				let mut body = vec![0u8; len];
				if reader.read_exact(&mut body).await.is_err() {
					break;
				}

				let Ok(msg) = serde_json::from_slice::<Value>(&body) else {
					continue;
				};

				let has_method = msg.get("method").and_then(|m| m.as_str()).is_some();
				let id_val = msg.get("id");

				if has_method {
					if let Some(id) = id_val {
						// Server-to-client request: reply immediately so LSP never blocks
						let method = msg["method"].as_str().unwrap_or("");
						let params = msg.get("params").unwrap_or(&Value::Null);
						let result = on_server_request(method, params);
						let reply = json!({
							"jsonrpc": "2.0",
							"id": id,
							"result": result,
						});
						let _ = write_tx_r.send(encode_lsp_frame(&reply));
					}
				} else if let Some(id_num) = id_val.and_then(|v| v.as_u64()) {
					let tx = pending_r.lock().ok().and_then(|mut map| map.remove(&id_num));
					if let Some(tx) = tx {
						if let Some(err) = msg.get("error") {
							let err_msg = err
								.get("message")
								.and_then(|m| m.as_str())
								.unwrap_or("LSP error")
								.to_string();
							let _ = tx.send(Err(err_msg));
						} else {
							let _ = tx.send(Ok(msg.get("result").cloned().unwrap_or(Value::Null)));
						}
					}
				}
			}

			closed_r.store(true, Ordering::Relaxed);
			if let Ok(mut map) = pending_r.lock() {
				for (_, tx) in map.drain() {
					let _ = tx.send(Err("LSP connection closed".to_string()));
				}
			}
		});

		Ok(Self {
			pid,
			next_id: AtomicU64::new(1),
			write_tx,
			pending,
			closed,
			child: tokio::sync::Mutex::new(Some(child)),
		})
	}

	pub fn pid(&self) -> Option<u32> {
		self.pid
	}

	pub fn is_closed(&self) -> bool {
		self.closed.load(Ordering::Relaxed)
	}

	pub fn notify(&self, method: &str, params: Value) -> Result<(), String> {
		if self.is_closed() {
			return Err("LSP connection closed".to_string());
		}
		let payload = json!({
			"jsonrpc": "2.0",
			"method": method,
			"params": params,
		});
		self.write_tx
			.send(encode_lsp_frame(&payload))
			.map_err(|_| "LSP writer closed".to_string())
	}

	pub async fn request(
		&self,
		method: &str,
		params: Value,
		timeout: Duration,
	) -> Result<Value, String> {
		if self.is_closed() {
			return Err("LSP connection closed".to_string());
		}
		let id = self.next_id.fetch_add(1, Ordering::Relaxed);
		let (tx, rx) = oneshot::channel();
		{
			let mut map = self
				.pending
				.lock()
				.map_err(|_| "pending map lock poisoned".to_string())?;
			map.insert(id, tx);
		}
		let payload = json!({
			"jsonrpc": "2.0",
			"id": id,
			"method": method,
			"params": params,
		});
		if self.write_tx.send(encode_lsp_frame(&payload)).is_err() {
			if let Ok(mut map) = self.pending.lock() {
				map.remove(&id);
			}
			return Err("LSP writer closed".to_string());
		}

		match tokio::time::timeout(timeout, rx).await {
			Ok(Ok(res)) => res,
			Ok(Err(_)) => Err("LSP request canceled".to_string()),
			Err(_) => {
				if let Ok(mut map) = self.pending.lock() {
					map.remove(&id);
				}
				Err(format!("LSP request timed out: {method}"))
			}
		}
	}

	pub async fn shutdown(&self) {
		if !self.is_closed() {
			let _ = self.request("shutdown", Value::Null, Duration::from_secs(2)).await;
			let _ = self.notify("exit", Value::Null);
		}
		self.closed.store(true, Ordering::Relaxed);
		let mut guard = self.child.lock().await;
		if let Some(ref mut child) = *guard {
			let _ = child.kill().await;
		}
		*guard = None;
	}
}

fn encode_lsp_frame(val: &Value) -> Vec<u8> {
	let body = serde_json::to_vec(val).unwrap_or_default();
	let header = format!("Content-Length: {}\r\n\r\n", body.len());
	let mut frame = Vec::with_capacity(header.len() + body.len());
	frame.extend_from_slice(header.as_bytes());
	frame.extend_from_slice(&body);
	frame
}
