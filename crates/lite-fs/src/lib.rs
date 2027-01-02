use lite_core::{
	is_realpath_in_workspace, resolve_workspace_path, CoreError, FileContent, FileEntry,
	FileEntryType, FileListing, FilePreviewKind, WorkspaceBackend, WriteOutcome,
};
use notify::{Config, Event, RecommendedWatcher, RecursiveMode, Watcher};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::fs::{self, File};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::{mpsc, Mutex};
use std::time::UNIX_EPOCH;

pub const MAX_LIST_ENTRIES: usize = 1000;
pub const MAX_PREVIEW_BYTES: usize = 512 * 1024;
pub const MAX_READONLY_PREVIEW_BYTES: usize = 2 * 1024 * 1024;
const MAX_HEX_DUMP_BYTES: usize = 4096;
const HASH_CACHE_CAPACITY: usize = 512;

const IGNORED_ENTRIES: &[&str] = &[
	"node_modules",
	".git",
	".svn",
	".hg",
	"dist",
	".next",
	".nuxt",
	".cache",
	".venv",
	"venv",
	"__pycache__",
	"coverage",
	".lite-ide",
	".lite-ide-desktop",
	".DS_Store",
	"Thumbs.db",
];

#[derive(Debug, Clone, PartialEq, Eq)]
struct FileFingerprint {
	mtime_secs: u64,
	mtime_nanos: u32,
	len: u64,
}

#[derive(Debug, Clone)]
struct CachedHash {
	fp: FileFingerprint,
	sha256: String,
}

/// Local filesystem implementation of [`WorkspaceBackend`] with mtime+size SHA-256 caching
/// and strict workspace boundary + symlink realpath enforcement.
pub struct LocalFsBackend {
	hash_cache: Mutex<HashMap<PathBuf, CachedHash>>,
}

impl Default for LocalFsBackend {
	fn default() -> Self {
		Self::new()
	}
}

impl LocalFsBackend {
	pub fn new() -> Self {
		Self {
			hash_cache: Mutex::new(HashMap::with_capacity(64)),
		}
	}

	fn fingerprint(meta: &fs::Metadata) -> Option<FileFingerprint> {
		let modified = meta.modified().ok()?.duration_since(UNIX_EPOCH).ok()?;
		Some(FileFingerprint {
			mtime_secs: modified.as_secs(),
			mtime_nanos: modified.subsec_nanos(),
			len: meta.len(),
		})
	}

	fn cached_sha256(&self, abs: &Path, fp: &FileFingerprint) -> Option<String> {
		let cache = self.hash_cache.lock().ok()?;
		cache.get(abs).and_then(|entry| {
			if &entry.fp == fp {
				Some(entry.sha256.clone())
			} else {
				None
			}
		})
	}

	fn store_sha256(&self, abs: PathBuf, fp: FileFingerprint, sha256: String) {
		if let Ok(mut cache) = self.hash_cache.lock() {
			if cache.len() >= HASH_CACHE_CAPACITY {
				cache.clear();
			}
			cache.insert(abs, CachedHash { fp, sha256 });
		}
	}

	fn invalidate_sha256(&self, abs: &Path) {
		if let Ok(mut cache) = self.hash_cache.lock() {
			cache.remove(abs);
		}
	}

	fn compute_file_sha256(&self, abs: &Path) -> Result<String, CoreError> {
		let meta = fs::metadata(abs)?;
		let fp = Self::fingerprint(&meta);
		if let Some(ref fingerprint) = fp {
			if let Some(hit) = self.cached_sha256(abs, fingerprint) {
				return Ok(hit);
			}
		}
		let bytes = fs::read(abs)?;
		let digest = sha256_hex(&bytes);
		if let Some(fingerprint) = fp {
			self.store_sha256(abs.to_path_buf(), fingerprint, digest.clone());
		}
		Ok(digest)
	}
}

pub fn sha256_hex(bytes: &[u8]) -> String {
	let mut hasher = Sha256::new();
	hasher.update(bytes);
	let result = hasher.finalize();
	let mut out = String::with_capacity(64);
	for b in result {
		use std::fmt::Write as _;
		let _ = write!(&mut out, "{b:02x}");
	}
	out
}

pub fn is_ignored_entry(name: &str) -> bool {
	IGNORED_ENTRIES.contains(&name)
}

pub fn detect_preview_kind(name: &str) -> FilePreviewKind {
	let ext = Path::new(name)
		.extension()
		.and_then(|e| e.to_str())
		.map(|s| s.to_ascii_lowercase());
	match ext.as_deref() {
		Some("png" | "jpg" | "jpeg" | "gif" | "webp" | "svg" | "ico" | "bmp" | "avif") => {
			FilePreviewKind::Image
		}
		Some("mp4" | "webm" | "mov" | "mkv" | "ogg") => FilePreviewKind::Video,
		Some("db" | "sqlite" | "sqlite3") => FilePreviewKind::Sqlite,
		_ => FilePreviewKind::Text,
	}
}

fn format_hex_preview(bytes: &[u8]) -> String {
	let slice = &bytes[..bytes.len().min(MAX_HEX_DUMP_BYTES)];
	let mut out = String::new();
	for (idx, chunk) in slice.chunks(16).enumerate() {
		use std::fmt::Write as _;
		let _ = write!(&mut out, "{:08x}  ", idx * 16);
		for i in 0..16 {
			if let Some(b) = chunk.get(i) {
				let _ = write!(&mut out, "{b:02x} ");
			} else {
				out.push_str("   ");
			}
			if i == 7 {
				out.push(' ');
			}
		}
		out.push(' ');
		for &b in chunk {
			let ch = if (0x20..=0x7e).contains(&b) { b as char } else { '.' };
			out.push(ch);
		}
		out.push('\n');
	}
	out
}

fn decode_utf8_prefix(bytes: &[u8], truncated: bool) -> Result<String, ()> {
	if bytes.contains(&0) {
		return Err(());
	}
	match std::str::from_utf8(bytes) {
		Ok(s) => Ok(s.to_string()),
		Err(err) if truncated => {
			// A truncated read may split a multi-byte UTF-8 sequence at the tail.
			let valid_up_to = err.valid_up_to();
			if bytes.len().saturating_sub(valid_up_to) <= 3 && err.error_len().is_none() {
				Ok(std::str::from_utf8(&bytes[..valid_up_to])
					.unwrap_or("")
					.to_string())
			} else {
				Err(())
			}
		}
		Err(_) => Err(()),
	}
}

fn count_lines(text: &str) -> usize {
	if text.is_empty() {
		0
	} else {
		text.as_bytes().iter().filter(|&&b| b == b'\n').count() + 1
	}
}

impl WorkspaceBackend for LocalFsBackend {
	fn list_dir(&self, root: &Path, rel_path: &str) -> Result<FileListing, CoreError> {
		let resolved = resolve_workspace_path(root, rel_path)?;
		if !is_realpath_in_workspace(root, &resolved.abs) {
			return Err(CoreError::Forbidden);
		}
		if !resolved.abs.is_dir() {
			return Err(CoreError::NotFound(resolved.rel));
		}

		let mut entries = Vec::new();
		let mut truncated = false;
		let read_dir = fs::read_dir(&resolved.abs)?;
		for item in read_dir {
			let Ok(entry) = item else { continue };
			let name = entry.file_name().to_string_lossy().to_string();
			if is_ignored_entry(&name) {
				continue;
			}
			let Ok(ft) = entry.file_type() else { continue };
			let entry_abs = entry.path();
			let is_dir = if ft.is_symlink() {
				if !is_realpath_in_workspace(root, &entry_abs) {
					continue;
				}
				fs::metadata(&entry_abs).map(|m| m.is_dir()).unwrap_or(false)
			} else {
				ft.is_dir()
			};
			let entry_rel = if resolved.rel.is_empty() {
				name.clone()
			} else {
				format!("{}/{}", resolved.rel, name)
			};
			entries.push(FileEntry {
				name: name.clone(),
				path: entry_rel,
				entry_type: if is_dir {
					FileEntryType::Dir
				} else {
					FileEntryType::File
				},
				kind: if is_dir {
					None
				} else {
					Some(detect_preview_kind(&name))
				},
			});
			if entries.len() >= MAX_LIST_ENTRIES {
				truncated = true;
				break;
			}
		}

		entries.sort_by(|a, b| {
			let rank = |e: &FileEntry| match e.entry_type {
				FileEntryType::Dir => 0u8,
				FileEntryType::File => 1u8,
			};
			rank(a)
				.cmp(&rank(b))
				.then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
				.then_with(|| a.name.cmp(&b.name))
		});

		let parent = if resolved.rel.is_empty() {
			None
		} else {
			match resolved.rel.rsplit_once('/') {
				Some((p, _)) => Some(p.to_string()),
				None => Some(String::new()),
			}
		};

		Ok(FileListing {
			cwd: root.display().to_string(),
			path: resolved.rel,
			parent,
			entries,
			truncated: if truncated { Some(true) } else { None },
			error: None,
		})
	}

	fn read_file(&self, root: &Path, rel_path: &str) -> Result<FileContent, CoreError> {
		let resolved = resolve_workspace_path(root, rel_path)?;
		if !is_realpath_in_workspace(root, &resolved.abs) {
			return Err(CoreError::Forbidden);
		}
		let meta = fs::metadata(&resolved.abs)
			.map_err(|_| CoreError::NotFound(resolved.rel.clone()))?;
		if !meta.is_file() {
			return Err(CoreError::InvalidInput(format!(
				"not a regular file: {}",
				resolved.rel
			)));
		}

		let size = meta.len() as usize;
		let name = resolved
			.abs
			.file_name()
			.and_then(|s| s.to_str())
			.unwrap_or(&resolved.rel)
			.to_string();
		let kind = detect_preview_kind(&name);
		let cwd = root.display().to_string();

		if matches!(kind, FilePreviewKind::Image | FilePreviewKind::Video | FilePreviewKind::Sqlite) {
			return Ok(FileContent {
				request_id: None,
				cwd,
				path: resolved.rel,
				name,
				text: String::new(),
				version: None,
				truncated: false,
				binary: true,
				kind,
				lines: 0,
				size,
			});
		}

		let truncated = size > MAX_PREVIEW_BYTES;
		let to_read = size.min(MAX_PREVIEW_BYTES);
		let mut buf = Vec::with_capacity(to_read);
		{
			let file = File::open(&resolved.abs)?;
			file.take(to_read as u64).read_to_end(&mut buf)?;
		}

		match decode_utf8_prefix(&buf, truncated) {
			Ok(text) => {
				let version = if !truncated {
					let fp = Self::fingerprint(&meta);
					if let Some(ref fingerprint) = fp {
						if let Some(hit) = self.cached_sha256(&resolved.abs, fingerprint) {
							Some(hit)
						} else {
							let digest = sha256_hex(&buf);
							self.store_sha256(
								resolved.abs.clone(),
								fingerprint.clone(),
								digest.clone(),
							);
							Some(digest)
						}
					} else {
						Some(sha256_hex(&buf))
					}
				} else {
					None
				};
				let lines = count_lines(&text);
				Ok(FileContent {
					request_id: None,
					cwd,
					path: resolved.rel,
					name,
					text,
					version,
					truncated,
					binary: false,
					kind: FilePreviewKind::Text,
					lines,
					size,
				})
			}
			Err(()) => {
				let hex_text = format_hex_preview(&buf);
				let lines = count_lines(&hex_text);
				Ok(FileContent {
					request_id: None,
					cwd,
					path: resolved.rel,
					name,
					text: hex_text,
					version: None,
					truncated: size > MAX_HEX_DUMP_BYTES,
					binary: true,
					kind: FilePreviewKind::None,
					lines,
					size,
				})
			}
		}
	}

	fn write_file(
		&self,
		root: &Path,
		rel_path: &str,
		text: &str,
		expected_version: Option<&str>,
		force: bool,
	) -> Result<WriteOutcome, CoreError> {
		let resolved = resolve_workspace_path(root, rel_path)?;
		if !is_realpath_in_workspace(root, &resolved.abs) {
			return Err(CoreError::Forbidden);
		}
		if !force {
			if let Some(expected) = expected_version {
				if resolved.abs.exists() {
					let actual = self.compute_file_sha256(&resolved.abs)?;
					if actual != expected {
						return Err(CoreError::Conflict {
							expected: expected.to_string(),
							actual,
						});
					}
				}
			}
		}

		let bytes = text.as_bytes();
		if let Some(parent) = resolved.abs.parent() {
			if !parent.exists() {
				fs::create_dir_all(parent)?;
			}
		}

		// Atomic write via sibling temp file + rename when possible; fallback to direct write.
		let tmp_name = format!(
			".lite-ide-tmp-{}-{}",
			std::process::id(),
			std::time::SystemTime::now()
				.duration_since(UNIX_EPOCH)
				.map(|d| d.as_nanos())
				.unwrap_or(0)
		);
		let tmp_path = resolved
			.abs
			.parent()
			.map(|p| p.join(&tmp_name))
			.unwrap_or_else(|| resolved.abs.with_extension("tmp"));

		let write_res = (|| -> std::io::Result<()> {
			let mut f = File::create(&tmp_path)?;
			f.write_all(bytes)?;
			f.flush()?;
			drop(f);
			fs::rename(&tmp_path, &resolved.abs)
		})();

		if write_res.is_err() {
			let _ = fs::remove_file(&tmp_path);
			fs::write(&resolved.abs, bytes)?;
		}

		self.invalidate_sha256(&resolved.abs);
		let version = sha256_hex(bytes);
		if let Ok(meta) = fs::metadata(&resolved.abs) {
			if let Some(fp) = Self::fingerprint(&meta) {
				self.store_sha256(resolved.abs.clone(), fp, version.clone());
			}
		}

		Ok(WriteOutcome {
			version,
			size: bytes.len(),
		})
	}

	fn create_file(&self, root: &Path, rel_path: &str, text: &str) -> Result<WriteOutcome, CoreError> {
		let resolved = resolve_workspace_path(root, rel_path)?;
		if !is_realpath_in_workspace(root, &resolved.abs) {
			return Err(CoreError::Forbidden);
		}
		if resolved.abs.exists() {
			return Err(CoreError::AlreadyExists(resolved.rel));
		}
		if let Some(parent) = resolved.abs.parent() {
			fs::create_dir_all(parent)?;
		}
		let bytes = text.as_bytes();
		fs::write(&resolved.abs, bytes)?;
		let version = sha256_hex(bytes);
		if let Ok(meta) = fs::metadata(&resolved.abs) {
			if let Some(fp) = Self::fingerprint(&meta) {
				self.store_sha256(resolved.abs.clone(), fp, version.clone());
			}
		}
		Ok(WriteOutcome {
			version,
			size: bytes.len(),
		})
	}
}

/// Lightweight recursive workspace file watcher powered by `notify`.
pub struct WorkspaceWatcher {
	_watcher: RecommendedWatcher,
	pub rx: mpsc::Receiver<String>,
}

impl WorkspaceWatcher {
	pub fn start(root: &Path) -> Result<Self, notify::Error> {
		let (tx, rx) = mpsc::channel();
		let canonical_root = fs::canonicalize(root).unwrap_or_else(|_| root.to_path_buf());
		let mut watcher = RecommendedWatcher::new(
			move |res: Result<Event, notify::Error>| {
				let Ok(event) = res else { return };
				for path in event.paths {
					if let Ok(rel) = path.strip_prefix(&canonical_root) {
						let rel_str = rel
							.components()
							.map(|c| c.as_os_str().to_string_lossy().to_string())
							.collect::<Vec<_>>();
						if rel_str.iter().any(|part| is_ignored_entry(part) || part == "target") {
							continue;
						}
						if !rel_str.is_empty() {
							let _ = tx.send(rel_str.join("/"));
						}
					}
				}
			},
			Config::default(),
		)?;
		watcher.watch(root, RecursiveMode::Recursive)?;
		Ok(Self {
			_watcher: watcher,
			rx,
		})
	}
}

#[cfg(test)]
mod tests {
	use super::*;
	use std::env;

	fn temp_workspace(tag: &str) -> PathBuf {
		let dir = env::temp_dir().join(format!("lite-fs-test-{tag}-{}", std::process::id()));
		let _ = fs::remove_dir_all(&dir);
		fs::create_dir_all(&dir).unwrap();
		dir
	}

	#[test]
	fn list_read_write_conflict_and_create() {
		let root = temp_workspace("crud");
		let fs_backend = LocalFsBackend::new();

		let created = fs_backend
			.create_file(&root, "src/hello.ts", "export const x = 1;\n")
			.unwrap();
		assert_eq!(created.size, 20);
		assert!(matches!(
			fs_backend.create_file(&root, "src/hello.ts", "dup"),
			Err(CoreError::AlreadyExists(_))
		));

		let listing = fs_backend.list_dir(&root, "").unwrap();
		assert_eq!(listing.entries.len(), 1);
		assert_eq!(listing.entries[0].name, "src");
		assert_eq!(listing.entries[0].entry_type, FileEntryType::Dir);

		let content = fs_backend.read_file(&root, "src/hello.ts").unwrap();
		assert_eq!(content.text, "export const x = 1;\n");
		assert_eq!(content.version.as_deref(), Some(created.version.as_str()));
		assert!(!content.binary);
		assert!(!content.truncated);
		assert_eq!(content.lines, 2);

		// Conflict check rejects stale version
		assert!(matches!(
			fs_backend.write_file(&root, "src/hello.ts", "new", Some("bad-hash"), false),
			Err(CoreError::Conflict { .. })
		));

		// Matching version succeeds
		let updated = fs_backend
			.write_file(
				&root,
				"src/hello.ts",
				"export const x = 2;\n",
				Some(&created.version),
				false,
			)
			.unwrap();
		assert_ne!(updated.version, created.version);

		// Force overwrite ignores stale version
		let forced = fs_backend
			.write_file(&root, "src/hello.ts", "forced\n", Some("stale"), true)
			.unwrap();
		assert_eq!(forced.size, 7);

		let _ = fs::remove_dir_all(&root);
	}

	#[test]
	fn detects_binary_and_blocks_escape() {
		let root = temp_workspace("bin-sec");
		let fs_backend = LocalFsBackend::new();
		fs::write(root.join("blob.bin"), [0x00, 0x01, 0xde, 0xad, 0xbe, 0xef]).unwrap();

		let content = fs_backend.read_file(&root, "blob.bin").unwrap();
		assert!(content.binary);
		assert!(content.text.contains("dead beef") || content.text.contains("00 01 de ad be ef"));

		assert!(matches!(
			fs_backend.read_file(&root, "../etc/passwd"),
			Err(CoreError::PathEscape)
		));

		let _ = fs::remove_dir_all(&root);
	}
}
