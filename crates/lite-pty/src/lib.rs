use portable_pty::{native_pty_system, Child, CommandBuilder, MasterPty, PtySize};
use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use tokio::sync::broadcast;

const MAX_SCROLLBACK_BYTES: usize = 200_000;
const BROADCAST_CAPACITY: usize = 256;

const STRIPPED_ENV_KEYS: &[&str] = &[
	"LITE_IDE_TOKEN",
	"LITE_IDE_DESKTOP_TOKEN",
	"LITE_IDE_AUTH_TOKEN",
];

#[derive(Debug, thiserror::Error)]
pub enum PtyError {
	#[error("pty spawn failed: {0}")]
	Spawn(String),
	#[error("pty io error: {0}")]
	Io(#[from] std::io::Error),
	#[error("terminal not found: {0}")]
	NotFound(String),
	#[error("terminal write failed: {0}")]
	Write(String),
	#[error("terminal resize failed: {0}")]
	Resize(String),
}

#[derive(Debug, Clone)]
pub enum PtyEvent {
	Output(String),
	Exit(u32),
}

#[derive(Debug, Clone)]
pub struct ReplaySnapshot {
	pub data: String,
	pub alternate_screen: bool,
}

struct ScreenMirror {
	parser: vt100::Parser,
	scrollback: Vec<u8>,
}

impl ScreenMirror {
	fn new(rows: u16, cols: u16) -> Self {
		Self {
			parser: vt100::Parser::new(rows.max(1), cols.max(1), 0),
			scrollback: Vec::with_capacity(8192),
		}
	}

	fn process(&mut self, bytes: &[u8]) {
		self.parser.process(bytes);
		if !self.parser.screen().alternate_screen() {
			self.scrollback.extend_from_slice(bytes);
			if self.scrollback.len() > MAX_SCROLLBACK_BYTES {
				let excess = self.scrollback.len() - MAX_SCROLLBACK_BYTES;
				self.scrollback.drain(..excess);
			}
		}
	}

	fn resize(&mut self, rows: u16, cols: u16) {
		self.parser.set_size(rows.max(1), cols.max(1));
	}

	fn snapshot(&self) -> ReplaySnapshot {
		let screen = self.parser.screen();
		if screen.alternate_screen() {
			let formatted = screen.contents_formatted();
			ReplaySnapshot {
				data: String::from_utf8_lossy(&formatted).into_owned(),
				alternate_screen: true,
			}
		} else {
			ReplaySnapshot {
				data: String::from_utf8_lossy(&self.scrollback).into_owned(),
				alternate_screen: false,
			}
		}
	}
}

pub struct PtySession {
	pub id: String,
	pub cwd: PathBuf,
	master: Mutex<Box<dyn MasterPty + Send>>,
	writer: Mutex<Box<dyn Write + Send>>,
	child: Mutex<Box<dyn Child + Send + Sync>>,
	mirror: Arc<Mutex<ScreenMirror>>,
	tx: broadcast::Sender<PtyEvent>,
	exited: Arc<AtomicBool>,
}

impl PtySession {
	pub fn write(&self, data: &[u8]) -> Result<(), PtyError> {
		let mut writer = self
			.writer
			.lock()
			.map_err(|_| PtyError::Write("writer lock poisoned".into()))?;
		writer.write_all(data)?;
		writer.flush()?;
		Ok(())
	}

	pub fn resize(&self, cols: u16, rows: u16) -> Result<(), PtyError> {
		let cols = cols.clamp(2, 500);
		let rows = rows.clamp(1, 200);
		{
			let master = self
				.master
				.lock()
				.map_err(|_| PtyError::Resize("master lock poisoned".into()))?;
			master
				.resize(PtySize {
					rows,
					cols,
					pixel_width: 0,
					pixel_height: 0,
				})
				.map_err(|e| PtyError::Resize(e.to_string()))?;
		}
		if let Ok(mut mirror) = self.mirror.lock() {
			mirror.resize(rows, cols);
		}
		Ok(())
	}

	pub fn replay(&self) -> ReplaySnapshot {
		match self.mirror.lock() {
			Ok(mirror) => mirror.snapshot(),
			Err(_) => ReplaySnapshot {
				data: String::new(),
				alternate_screen: false,
			},
		}
	}

	pub fn subscribe(&self) -> broadcast::Receiver<PtyEvent> {
		self.tx.subscribe()
	}

	pub fn is_exited(&self) -> bool {
		self.exited.load(Ordering::Relaxed)
	}

	pub fn kill(&self) {
		self.exited.store(true, Ordering::Relaxed);
		if let Ok(mut child) = self.child.lock() {
			let _ = child.kill();
		}
	}
}

pub struct PtyManager {
	sessions: Mutex<HashMap<String, Arc<PtySession>>>,
}

impl Default for PtyManager {
	fn default() -> Self {
		Self::new()
	}
}

impl PtyManager {
	pub fn new() -> Self {
		Self {
			sessions: Mutex::new(HashMap::new()),
		}
	}

	pub fn create(
		&self,
		id: String,
		cwd: PathBuf,
		cols: u16,
		rows: u16,
		shell_override: Option<String>,
	) -> Result<Arc<PtySession>, PtyError> {
		let cols = cols.clamp(2, 500);
		let rows = rows.clamp(1, 200);

		let pty_system = native_pty_system();
		let pair = pty_system
			.openpty(PtySize {
				rows,
				cols,
				pixel_width: 0,
				pixel_height: 0,
			})
			.map_err(|e| PtyError::Spawn(e.to_string()))?;

		let shell = shell_override.unwrap_or_else(default_shell);
		let mut cmd = CommandBuilder::new(&shell);
		cmd.cwd(&cwd);
		for key in STRIPPED_ENV_KEYS {
			cmd.env_remove(key);
		}
		cmd.env("TERM", "xterm-256color");
		cmd.env("COLORTERM", "truecolor");

		let child = pair
			.slave
			.spawn_command(cmd)
			.map_err(|e| PtyError::Spawn(e.to_string()))?;
		drop(pair.slave);

		let mut reader = pair
			.master
			.try_clone_reader()
			.map_err(|e| PtyError::Spawn(e.to_string()))?;
		let writer = pair
			.master
			.take_writer()
			.map_err(|e| PtyError::Spawn(e.to_string()))?;

		let mirror = Arc::new(Mutex::new(ScreenMirror::new(rows, cols)));
		let (tx, _rx) = broadcast::channel(BROADCAST_CAPACITY);
		let exited = Arc::new(AtomicBool::new(false));

		let mirror_bg = Arc::clone(&mirror);
		let tx_bg = tx.clone();
		let exited_bg = Arc::clone(&exited);
		let thread_name = format!("lite-pty-{}", &id[..id.len().min(12)]);
		let _ = std::thread::Builder::new()
			.name(thread_name)
			.spawn(move || {
				let mut buf = [0u8; 8192];
				loop {
					match reader.read(&mut buf) {
						Ok(0) => break,
						Ok(n) => {
							let slice = &buf[..n];
							if let Ok(mut guard) = mirror_bg.lock() {
								guard.process(slice);
							}
							let text = String::from_utf8_lossy(slice).into_owned();
							let _ = tx_bg.send(PtyEvent::Output(text));
						}
						Err(_) => break,
					}
				}
				exited_bg.store(true, Ordering::Relaxed);
				let _ = tx_bg.send(PtyEvent::Exit(0));
			});

		let session = Arc::new(PtySession {
			id: id.clone(),
			cwd,
			master: Mutex::new(pair.master),
			writer: Mutex::new(writer),
			child: Mutex::new(child),
			mirror,
			tx,
			exited,
		});

		if let Ok(mut map) = self.sessions.lock() {
			map.insert(id, Arc::clone(&session));
		}
		Ok(session)
	}

	pub fn get(&self, id: &str) -> Option<Arc<PtySession>> {
		self.sessions.lock().ok()?.get(id).cloned()
	}

	pub fn kill(&self, id: &str) -> bool {
		let removed = self.sessions.lock().ok().and_then(|mut m| m.remove(id));
		if let Some(session) = removed {
			session.kill();
			true
		} else {
			false
		}
	}

	pub fn kill_all(&self) {
		if let Ok(mut map) = self.sessions.lock() {
			for (_, session) in map.drain() {
				session.kill();
			}
		}
	}
}

impl Drop for PtyManager {
	fn drop(&mut self) {
		self.kill_all();
	}
}

fn default_shell() -> String {
	#[cfg(windows)]
	{
		std::env::var("COMSPEC").unwrap_or_else(|_| "powershell.exe".to_string())
	}
	#[cfg(not(windows))]
	{
		std::env::var("SHELL").unwrap_or_else(|_| "/bin/sh".to_string())
	}
}

#[cfg(test)]
mod tests {
	use super::*;
	use std::time::Duration;

	#[tokio::test]
	async fn spawns_real_pty_streams_output_and_mirrors_screen() {
		let mgr = PtyManager::new();
		let cwd = std::env::temp_dir();
		let shell = if cfg!(windows) {
			None
		} else {
			Some("/bin/sh".to_string())
		};
		let session = mgr
			.create("test-pty-1".to_string(), cwd, 80, 24, shell)
			.unwrap();
		let mut rx = session.subscribe();

		session.write(b"echo LITE_PTY_OK\nexit\n").unwrap();

		let mut combined = String::new();
		let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
		while tokio::time::Instant::now() < deadline {
			match tokio::time::timeout(Duration::from_millis(250), rx.recv()).await {
				Ok(Ok(PtyEvent::Output(chunk))) => {
					combined.push_str(&chunk);
					if combined.contains("LITE_PTY_OK") {
						break;
					}
				}
				Ok(Ok(PtyEvent::Exit(_))) => break,
				_ => {}
			}
		}

		assert!(
			combined.contains("LITE_PTY_OK"),
			"expected LITE_PTY_OK in PTY stream, got: {combined:?}"
		);
		let snap = session.replay();
		assert!(snap.data.contains("LITE_PTY_OK"));
		assert!(!snap.alternate_screen);

		session.resize(100, 30).unwrap();
		mgr.kill("test-pty-1");
	}
}
