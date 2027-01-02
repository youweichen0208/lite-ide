use futures_util::{SinkExt, StreamExt};
use lite_server::{build_router, AppState, ServerConfig};
use serde_json::{json, Value};
use std::fs;
use std::net::SocketAddr;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;
use tokio::net::TcpListener;
use tokio_tungstenite::tungstenite::Message;

static TEST_DIR_SEQ: AtomicU64 = AtomicU64::new(1);

async fn spawn_test_server() -> (SocketAddr, std::path::PathBuf) {
	let seq = TEST_DIR_SEQ.fetch_add(1, Ordering::Relaxed);
	let dir = std::env::temp_dir().join(format!(
		"lite-server-it-{}-{seq}",
		std::process::id(),
	));
	let _ = fs::remove_dir_all(&dir);
	fs::create_dir_all(dir.join("src")).unwrap();
	fs::write(
		dir.join("src/app.ts"),
		"export const PROTOCOL_VERSION = 99;\nexport function greet() { return 'hi'; }\n",
	)
	.unwrap();

	let config = ServerConfig::new(dir.clone());
	let state = AppState::new(config);
	let app = build_router(state);

	let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
	let addr = listener.local_addr().unwrap();
	tokio::spawn(async move {
		let _ = axum::serve(listener, app).await;
	});
	(addr, dir)
}

#[tokio::test]
async fn http_health_file_search_and_security() {
	let (addr, dir) = spawn_test_server().await;
	let client = reqwest::Client::new();

	// 1. Health endpoint
	let health: Value = client
		.get(format!("http://{addr}/api/health"))
		.send()
		.await
		.unwrap()
		.json()
		.await
		.unwrap();
	assert_eq!(health["ok"], true);
	assert_eq!(health["backend"], "rust");
	assert_eq!(health["protocolVersion"], 99);

	// 2. Raw file read + path traversal block
	let ok_file = client
		.get(format!("http://{addr}/api/file?path=src/app.ts"))
		.send()
		.await
		.unwrap();
	assert_eq!(ok_file.status(), 200);
	assert!(ok_file.text().await.unwrap().contains("PROTOCOL_VERSION"));

	let escaped = client
		.get(format!("http://{addr}/api/file?path=../etc/passwd"))
		.send()
		.await
		.unwrap();
	assert_eq!(escaped.status(), 403);

	// 3. Workspace code & file search
	let code_res: Value = client
		.post(format!("http://{addr}/api/workspace-search"))
		.json(&json!({
			"mode": "code",
			"query": "PROTOCOL_VERSION",
			"caseSensitive": true,
			"wholeWord": true,
		}))
		.send()
		.await
		.unwrap()
		.json()
		.await
		.unwrap();
	assert_eq!(code_res["ok"], true, "code_res={code_res}");
	assert_eq!(code_res["matches"].as_array().unwrap().len(), 1, "code_res={code_res}");
	assert_eq!(code_res["matches"][0]["path"], "src/app.ts");

	let file_res: Value = client
		.post(format!("http://{addr}/api/workspace-search"))
		.json(&json!({
			"mode": "file",
			"query": "app.ts",
		}))
		.send()
		.await
		.unwrap()
		.json()
		.await
		.unwrap();
	assert_eq!(file_res["ok"], true);
	assert_eq!(file_res["files"][0]["path"], "src/app.ts");

	let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn ws_v99_file_roundtrip_and_pty_echo() {
	let (addr, dir) = spawn_test_server().await;
	let (mut ws, _) = tokio_tungstenite::connect_async(format!("ws://{addr}/ws"))
		.await
		.unwrap();

	// 1. Frontend WS v99 hello handshake -> ready + snapshot + terminal_list + projects + git_branch
	ws.send(Message::Text(
		json!({ "type": "hello", "clientId": "ws-it-client", "protocolVersion": 99 })
			.to_string()
			.into(),
	))
	.await
	.unwrap();

	let mut saw_ready = false;
	let mut saw_snapshot = false;
	for _ in 0..5 {
		let frame = ws.next().await.unwrap().unwrap();
		let v: Value = serde_json::from_str(frame.to_text().unwrap()).unwrap();
		if v["type"] == "ready" {
			assert_eq!(v["protocolVersion"], 99);
			saw_ready = true;
		}
		if v["type"] == "snapshot" {
			assert!(v["state"]["cwd"].is_string());
			saw_snapshot = true;
		}
	}
	assert!(saw_ready && saw_snapshot, "expected ready and snapshot frames");

	// 2. read_file with requestId preservation
	ws.send(Message::Text(
		json!({ "type": "read_file", "path": "src/app.ts", "requestId": "req-42" })
			.to_string()
			.into(),
	))
	.await
	.unwrap();
	let read_resp: Value =
		serde_json::from_str(ws.next().await.unwrap().unwrap().to_text().unwrap()).unwrap();
	assert_eq!(read_resp["type"], "file_content");
	assert_eq!(read_resp["requestId"], "req-42");
	let version = read_resp["version"].as_str().unwrap().to_string();

	// 3. write_file with matching SHA-256 version -> file_result { operation: "write", ok: true }
	ws.send(Message::Text(
		json!({
			"type": "write_file",
			"path": "src/app.ts",
			"text": "export const PROTOCOL_VERSION = 99;\n// updated\n",
			"expectedVersion": version,
			"requestId": "save-1",
		})
		.to_string()
		.into(),
	))
	.await
	.unwrap();
	let save_resp: Value =
		serde_json::from_str(ws.next().await.unwrap().unwrap().to_text().unwrap()).unwrap();
	assert_eq!(save_resp["type"], "file_result");
	assert_eq!(save_resp["operation"], "write");
	assert_eq!(save_resp["ok"], true);

	// 4. Spawn real PTY over WebSocket & echo marker
	let shell = if cfg!(windows) { None } else { Some("/bin/sh") };
	ws.send(Message::Text(
		json!({
			"type": "terminal_create",
			"terminalId": "ws-term-1",
			"cols": 80,
			"rows": 24,
			"shell": shell,
		})
		.to_string()
		.into(),
	))
	.await
	.unwrap();

	ws.send(Message::Text(
		json!({
			"type": "terminal_input",
			"terminalId": "ws-term-1",
			"data": "echo WS_RUST_PTY_OK\nexit\n",
		})
		.to_string()
		.into(),
	))
	.await
	.unwrap();

	let mut saw_list = false;
	let mut pty_out = String::new();
	let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
	while tokio::time::Instant::now() < deadline {
		match tokio::time::timeout(Duration::from_millis(300), ws.next()).await {
			Ok(Some(Ok(Message::Text(txt)))) => {
				let v: Value = serde_json::from_str(&txt).unwrap();
				if v["type"] == "terminal_list"
					&& v["terminals"]
						.as_array()
						.map(|arr| arr.iter().any(|t| t["id"] == "ws-term-1"))
						.unwrap_or(false)
				{
					saw_list = true;
				}
				if v["type"] == "terminal_output" && v["terminalId"] == "ws-term-1" {
					if let Some(d) = v["data"].as_str() {
						pty_out.push_str(d);
					}
					if pty_out.contains("WS_RUST_PTY_OK") && saw_list {
						break;
					}
				}
			}
			_ => {}
		}
	}

	assert!(saw_list, "expected terminal_list containing ws-term-1");
	assert!(
		pty_out.contains("WS_RUST_PTY_OK"),
		"expected WS_RUST_PTY_OK in terminal_output, got: {pty_out:?}"
	);

	let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn http_scm_and_lsp_end_to_end() {
	let repo_root = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
		.parent()
		.unwrap()
		.parent()
		.unwrap()
		.to_path_buf();

	let seq = TEST_DIR_SEQ.fetch_add(1, Ordering::Relaxed);
	let dir = std::env::temp_dir().join(format!("lite-server-scm-lsp-{}-{seq}", std::process::id()));
	let _ = fs::remove_dir_all(&dir);
	fs::create_dir_all(dir.join("src")).unwrap();
	fs::write(
		dir.join("tsconfig.json"),
		r#"{"compilerOptions":{"target":"ES2022","module":"ESNext","strict":true,"noEmit":true},"include":["src"]}"#,
	)
	.unwrap();
	fs::write(
		dir.join("src/util.ts"),
		"export function doubleNum(n: number): number {\n\treturn n * 2;\n}\n",
	)
	.unwrap();
	fs::write(
		dir.join("src/index.ts"),
		"import { doubleNum } from \"./util\";\nexport const answer = doubleNum(21);\n",
	)
	.unwrap();

	// Initialize git repo & commit
	for args in [
		&["init", "-b", "main"][..],
		&["add", "."][..],
		&["commit", "-m", "init scm-lsp test"][..],
	] {
		let out = std::process::Command::new("git")
			.args(args)
			.current_dir(&dir)
			.env("GIT_AUTHOR_NAME", "Tester")
			.env("GIT_AUTHOR_EMAIL", "tester@example.com")
			.env("GIT_COMMITTER_NAME", "Tester")
			.env("GIT_COMMITTER_EMAIL", "tester@example.com")
			.output()
			.unwrap();
		assert!(out.status.success());
	}
	fs::write(dir.join("src/untracked.ts"), "export const x = 1;\n").unwrap();

	let mut config = ServerConfig::new(dir.clone());
	config.pkg_root = Some(repo_root.clone());
	let state = AppState::new(config);
	let state_cleanup = state.clone();
	let app = build_router(state);

	let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
	let addr = listener.local_addr().unwrap();
	tokio::spawn(async move {
		let _ = axum::serve(listener, app).await;
	});

	let client = reqwest::Client::new();

	// 1. SCM status + blame + history
	let status: Value = client
		.get(format!("http://{addr}/api/scm/status"))
		.send()
		.await
		.unwrap()
		.json()
		.await
		.unwrap();
	assert_eq!(status["notRepo"], false);
	assert_eq!(status["branch"], "main");
	assert!(status["files"]
		.as_array()
		.unwrap()
		.iter()
		.any(|f| f["path"] == "src/untracked.ts" && f["x"] == "?"));

	let blame: Value = client
		.get(format!("http://{addr}/api/scm/blame?path=src/util.ts"))
		.send()
		.await
		.unwrap()
		.json()
		.await
		.unwrap();
	assert_eq!(blame["tracked"], true);
	assert_eq!(blame["lines"][0]["author"], "Tester");

	// 2. LSP definition & hover over HTTP /api/language/*
	let def: Value = client
		.post(format!("http://{addr}/api/language/definition"))
		.json(&json!({
			"clientId": "it-client",
			"path": "src/index.ts",
			"line": 2,
			"col": 25,
		}))
		.send()
		.await
		.unwrap()
		.json()
		.await
		.unwrap();
	assert_eq!(def["ok"], true, "def={def}");
	assert_eq!(def["locations"][0]["path"], "src/util.ts");
	assert_eq!(def["locations"][0]["line"], 1);

	let hov: Value = client
		.post(format!("http://{addr}/api/language/hover"))
		.json(&json!({
			"clientId": "it-client",
			"path": "src/index.ts",
			"line": 2,
			"col": 25,
		}))
		.send()
		.await
		.unwrap()
		.json()
		.await
		.unwrap();
	assert_eq!(hov["ok"], true, "hov={hov}");
	assert!(hov["hover"]["markdown"]
		.as_str()
		.unwrap_or("")
		.contains("doubleNum"));

	// 3. /api/workspace-search mode="symbol" wired to live tsgo LSP
	let sym_res: Value = client
		.post(format!("http://{addr}/api/workspace-search"))
		.json(&json!({
			"clientId": "it-client",
			"mode": "symbol",
			"query": "doubleNum",
		}))
		.send()
		.await
		.unwrap()
		.json()
		.await
		.unwrap();
	assert_eq!(sym_res["ok"], true, "sym_res={sym_res}");
	assert_eq!(sym_res["supported"], true);
	assert!(sym_res["symbols"]
		.as_array()
		.unwrap()
		.iter()
		.any(|s| s["name"] == "doubleNum"));

	state_cleanup.lsp.shutdown_all().await;
	let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn http_python_run_ndjson_stream() {
	let (addr, dir) = spawn_test_server().await;
	fs::write(dir.join("hello.py"), "print('RUST_PY_RUN_OK', 6 * 7)\n").unwrap();
	let client = reqwest::Client::new();

	let body = client
		.post(format!("http://{addr}/api/python/run"))
		.json(&json!({
			"clientId": "py-it",
			"path": "hello.py",
		}))
		.send()
		.await
		.unwrap()
		.text()
		.await
		.unwrap();

	let events: Vec<Value> = body
		.lines()
		.filter(|l| !l.trim().is_empty())
		.map(|l| serde_json::from_str(l).unwrap())
		.collect();
	assert!(events.iter().any(|e| e["type"] == "start"), "events={events:?}");
	assert!(
		events.iter().any(|e| e["type"] == "stdout"
			&& e["text"].as_str().unwrap_or("").contains("RUST_PY_RUN_OK 42")),
		"events={events:?}"
	);
	assert!(
		events.iter().any(|e| e["type"] == "exit" && e["code"] == 0),
		"events={events:?}"
	);

	let _ = fs::remove_dir_all(&dir);
}
