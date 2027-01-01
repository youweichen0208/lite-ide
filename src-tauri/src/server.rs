use std::env;
use std::fs;
use std::io::{BufRead, BufReader};
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{mpsc, Mutex};
use std::thread;
use std::time::{Duration, Instant};
use uuid::Uuid;

#[cfg(unix)]
use std::os::unix::fs::PermissionsExt;
#[cfg(unix)]
use std::os::unix::process::CommandExt;

pub struct ServerHandle {
	pub port: u16,
	pub token: String,
	pub client_id: String,
	child: Mutex<Option<Child>>,
}

impl ServerHandle {
	pub fn start(resource_dir: Option<PathBuf>) -> Result<Self, String> {
		let pkg_root = resolve_pkg_root(resource_dir)?;
		let server_entry = pkg_root.join("dist").join("server").join("index.js");
		if !server_entry.is_file() {
			return Err(format!(
				"Cannot find server entry at {}. Run `npm run build` first.",
				server_entry.display()
			));
		}

		let node_bin = resolve_node_binary(&pkg_root)?;
		let data_dir = resolve_data_dir()?;
		ensure_dir(&data_dir)?;
		let client_id = load_or_create_client_id(&data_dir)?;
		let token = format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple());
		let port = find_free_port()?;

		let mut cmd = Command::new(&node_bin);
		cmd.arg(&server_entry)
			.current_dir(&pkg_root)
			.stdin(Stdio::null())
			.stdout(Stdio::piped())
			.stderr(Stdio::piped())
			.env("PORT", port.to_string())
			.env("LITE_IDE_HOST", "127.0.0.1")
			.env("LITE_IDE_TOKEN", &token)
			.env("LITE_IDE_DATA_DIR", &data_dir)
			.env("LITE_IDE_DESKTOP_CLIENT_ID", &client_id)
			.env("LITE_IDE_NO_BROWSER", "1")
			.env("LITE_IDE_PKG_ROOT", &pkg_root)
			.env("PYTHONDONTWRITEBYTECODE", "1");

		if env::var_os("LITE_IDE_DATA_DIR").is_none() {
			if let Some(home) = home_dir() {
				cmd.env(
					"LITE_IDE_WORKSPACES_FILE",
					home.join(".lite-ide").join("project-workspaces.json"),
				);
			}
		}

		// GUI-launched macOS .app bundles inherit a minimal PATH; prepend standard user toolchains.
		#[cfg(target_os = "macos")]
		{
			let existing = env::var("PATH").unwrap_or_default();
			let mut parts: Vec<String> = Vec::new();
			if let Some(node_parent) = Path::new(&node_bin).parent() {
				parts.push(node_parent.display().to_string());
			}
			for extra in [
				"/opt/homebrew/opt/node@22/bin",
				"/opt/homebrew/bin",
				"/usr/local/bin",
				"/usr/bin",
				"/bin",
				"/usr/sbin",
				"/sbin",
			] {
				if !parts.iter().any(|p| p == extra) {
					parts.push(extra.to_string());
				}
			}
			if !existing.is_empty() {
				parts.push(existing);
			}
			cmd.env("PATH", parts.join(":"));
		}

		#[cfg(unix)]
		{
			cmd.process_group(0);
		}

		let mut child = cmd
			.spawn()
			.map_err(|e| format!("Failed to spawn Node server ({}): {e}", node_bin.display()))?;

		let stdout = child
			.stdout
			.take()
			.ok_or_else(|| "Failed to capture server stdout".to_string())?;
		let stderr = child.stderr.take();

		let (tx, rx) = mpsc::channel::<Result<(), String>>();
		let tx_out = tx.clone();
		thread::spawn(move || {
			let mut ready = false;
			let mut tail = String::new();
			let reader = BufReader::new(stdout);
			for line in reader.lines().map_while(Result::ok) {
				eprintln!("[lite-server] {line}");
				if !ready {
					tail.push_str(&line);
					tail.push('\n');
					if tail.len() > 4096 {
						let cut = tail.len() - 4096;
						tail.drain(..cut);
					}
					if line.contains("⚡ lite-ide") || line.contains("http://localhost") || line.contains("http://127.0.0.1") {
						ready = true;
						let _ = tx_out.send(Ok(()));
					}
				}
			}
			if !ready {
				let _ = tx_out.send(Err(format!("Server exited before ready. Output:\n{tail}")));
			}
		});

		if let Some(stderr) = stderr {
			thread::spawn(move || {
				let reader = BufReader::new(stderr);
				for line in reader.lines().map_while(Result::ok) {
					eprintln!("[lite-server:err] {line}");
				}
			});
		}

		let deadline = Duration::from_secs(30);
		match rx.recv_timeout(deadline) {
			Ok(Ok(())) => Ok(Self {
				port,
				token,
				client_id,
				child: Mutex::new(Some(child)),
			}),
			Ok(Err(msg)) => {
				terminate_child(&mut child);
				Err(msg)
			}
			Err(_) => {
				terminate_child(&mut child);
				Err("Timed out waiting for Lite IDE server readiness banner (30s)".to_string())
			}
		}
	}

	pub fn url(&self) -> String {
		format!("http://127.0.0.1:{}/?token={}", self.port, self.token)
	}

	pub fn stop(&self) {
		if let Ok(mut guard) = self.child.lock() {
			if let Some(mut child) = guard.take() {
				terminate_child(&mut child);
			}
		}
	}
}

impl Drop for ServerHandle {
	fn drop(&mut self) {
		self.stop();
	}
}

fn terminate_child(child: &mut Child) {
	#[cfg(unix)]
	{
		let pid = child.id() as libc::pid_t;
		if pid > 0 {
			unsafe {
				libc::kill(-pid, libc::SIGTERM);
			}
			let start = Instant::now();
			while start.elapsed() < Duration::from_millis(1500) {
				if let Ok(Some(_)) = child.try_wait() {
					return;
				}
				thread::sleep(Duration::from_millis(30));
			}
			unsafe {
				libc::kill(-pid, libc::SIGKILL);
			}
		}
	}
	let _ = child.kill();
	let _ = child.wait();
}

fn find_free_port() -> Result<u16, String> {
	let listener = TcpListener::bind("127.0.0.1:0")
		.map_err(|e| format!("Failed to bind ephemeral port: {e}"))?;
	let port = listener
		.local_addr()
		.map_err(|e| format!("Failed to inspect local_addr: {e}"))?
		.port();
	drop(listener);
	Ok(port)
}

fn home_dir() -> Option<PathBuf> {
	env::var_os("HOME")
		.or_else(|| env::var_os("USERPROFILE"))
		.map(PathBuf::from)
}

fn resolve_data_dir() -> Result<PathBuf, String> {
	if let Some(explicit) = env::var_os("LITE_IDE_DATA_DIR") {
		let p = PathBuf::from(explicit);
		if !p.as_os_str().is_empty() {
			return Ok(p);
		}
	}
	home_dir()
		.map(|h| h.join(".lite-ide-desktop"))
		.ok_or_else(|| "Cannot determine user home directory".to_string())
}

fn ensure_dir(path: &Path) -> Result<(), String> {
	fs::create_dir_all(path)
		.map_err(|e| format!("Failed to create directory {}: {e}", path.display()))?;
	#[cfg(unix)]
	{
		let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o700));
	}
	Ok(())
}

fn load_or_create_client_id(data_dir: &Path) -> Result<String, String> {
	let file = data_dir.join("client-id");
	if let Ok(existing) = fs::read_to_string(&file) {
		let trimmed = existing.trim();
		if !trimmed.is_empty() {
			return Ok(trimmed.to_string());
		}
	}
	let id = Uuid::new_v4().to_string();
	let _ = fs::write(&file, format!("{id}\n"));
	Ok(id)
}

fn has_server_bundle(dir: &Path) -> bool {
	dir.join("dist").join("server").join("index.js").is_file()
		&& dir.join("web").join("dist").join("index.html").is_file()
}

fn resolve_pkg_root(resource_dir: Option<PathBuf>) -> Result<PathBuf, String> {
	let mut candidates: Vec<PathBuf> = Vec::new();
	if let Some(explicit) = env::var_os("LITE_IDE_PKG_ROOT") {
		candidates.push(PathBuf::from(explicit));
	}
	if let Some(res) = resource_dir {
		candidates.push(res.join("app"));
		candidates.push(res);
	}
	if let Ok(exe) = env::current_exe() {
		for ancestor in exe.ancestors().take(6) {
			candidates.push(ancestor.to_path_buf());
		}
	}
	let manifest_parent = Path::new(env!("CARGO_MANIFEST_DIR"))
		.parent()
		.map(Path::to_path_buf);
	if let Some(root) = manifest_parent {
		candidates.push(root);
	}
	if let Ok(cwd) = env::current_dir() {
		candidates.push(cwd);
	}
	for candidate in candidates {
		if has_server_bundle(&candidate) {
			return Ok(candidate);
		}
	}
	Err("Could not locate Lite IDE dist/server/index.js and web/dist".to_string())
}

fn resolve_node_binary(pkg_root: &Path) -> Result<PathBuf, String> {
	if let Some(explicit) = env::var_os("LITE_IDE_NODE_PATH") {
		let p = PathBuf::from(explicit);
		if p.is_file() {
			return Ok(p);
		}
	}
	let bundled = pkg_root.join("runtime").join("node");
	if bundled.is_file() {
		return Ok(bundled);
	}
	for candidate in [
		"/opt/homebrew/opt/node@22/bin/node",
		"/opt/homebrew/bin/node",
		"/usr/local/bin/node",
	] {
		let p = PathBuf::from(candidate);
		if p.is_file() {
			return Ok(p);
		}
	}
	Ok(PathBuf::from("node"))
}
