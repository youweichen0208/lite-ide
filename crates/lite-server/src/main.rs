use lite_server::{build_router, AppState, ServerConfig};
use std::env;
use std::net::SocketAddr;
use std::path::PathBuf;
use tokio::net::TcpListener;

#[tokio::main]
async fn main() {
	let host = env::var("LITE_IDE_HOST")
		.or_else(|_| env::var("HOST"))
		.unwrap_or_else(|_| "127.0.0.1".to_string());
	let port: u16 = env::var("PORT")
		.ok()
		.and_then(|v| v.parse().ok())
		.unwrap_or(8787);
	let root_cwd = env::var("LITE_IDE_CWD")
		.map(PathBuf::from)
		.unwrap_or_else(|_| env::current_dir().unwrap_or_else(|_| PathBuf::from(".")));

	let mut config = ServerConfig::new(root_cwd);
	config.host = host.clone();
	config.port = port;
	config.auth_token = env::var("LITE_IDE_TOKEN").ok().filter(|s| !s.is_empty());
	config.pkg_root = env::var("LITE_IDE_PKG_ROOT")
		.map(PathBuf::from)
		.ok()
		.or_else(|| Some(config.root_cwd.clone()));
	config.workspaces_file = env::var("LITE_IDE_WORKSPACES_FILE").map(PathBuf::from).ok();

	// Auto-discover web/dist next to cwd or executable if present.
	let candidate_dist = env::var("LITE_IDE_WEB_DIST")
		.map(PathBuf::from)
		.ok()
		.or_else(|| {
			let local = config.root_cwd.join("web").join("dist");
			if local.is_dir() {
				Some(local)
			} else {
				None
			}
		});
	config.web_dist = candidate_dist;

	let state = AppState::new(config);
	let app = build_router(state.clone());

	let bind_addr = format!("{host}:{port}");
	let listener = TcpListener::bind(&bind_addr)
		.await
		.unwrap_or_else(|e| panic!("failed to bind {bind_addr}: {e}"));
	let actual: SocketAddr = listener.local_addr().expect("local_addr");

	println!("⚡ lite-ide — lightweight IDE workbench (rust)");
	println!("  http://{actual}/");

	let state_shutdown = state.clone();
	let watch_stdin = env::var("LITE_IDE_EXIT_ON_STDIN_EOF")
		.map(|v| v == "1" || v.eq_ignore_ascii_case("true"))
		.unwrap_or(false);

	axum::serve(listener, app)
		.with_graceful_shutdown(async move {
			wait_for_shutdown(watch_stdin).await;
			state_shutdown.pty.kill_all();
			state_shutdown.lsp.shutdown_all().await;
		})
		.await
		.expect("server error");
}

async fn wait_for_shutdown(watch_stdin: bool) {
	let ctrl_c = async {
		let _ = tokio::signal::ctrl_c().await;
	};

	#[cfg(unix)]
	let sigterm = async {
		if let Ok(mut sig) = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()) {
			sig.recv().await;
		} else {
			std::future::pending::<()>().await;
		}
	};
	#[cfg(not(unix))]
	let sigterm = std::future::pending::<()>();

	let stdin_eof = async move {
		if !watch_stdin {
			std::future::pending::<()>().await;
			return;
		}
		use tokio::io::AsyncReadExt;
		let mut stdin = tokio::io::stdin();
		let mut buf = [0u8; 64];
		loop {
			match stdin.read(&mut buf).await {
				Ok(0) | Err(_) => break,
				Ok(_) => {}
			}
		}
	};

	tokio::select! {
		_ = ctrl_c => {}
		_ = sigterm => {}
		_ = stdin_eof => {}
	}
}
