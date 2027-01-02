use crate::CoreError;
use std::env;
use std::fs;
use std::path::{Component, Path, PathBuf};

const ALLOWED_EXTERNAL_EXTS: &[&str] = &[
	"ts", "tsx", "mts", "cts", "js", "jsx", "mjs", "cjs", "d.ts", "py", "pyi", "rs", "go", "java",
	"kt", "c", "h", "cpp", "hpp", "cc", "json", "md",
];

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedWorkspacePath {
	pub abs: PathBuf,
	pub rel: String,
}

/// Normalize a path lexically without hitting the filesystem (matches `path.resolve` semantics).
fn normalize_lexical(path: &Path) -> PathBuf {
	let mut out = PathBuf::new();
	for comp in path.components() {
		match comp {
			Component::Prefix(p) => out.push(p.as_os_str()),
			Component::RootDir => out.push(comp.as_os_str()),
			Component::CurDir => {}
			Component::ParentDir => {
				if !out.pop() {
					out.push(comp.as_os_str());
				}
			}
			Component::Normal(s) => out.push(s),
		}
	}
	out
}

/// Resolve a workspace-relative path against `root`, refusing traversal (`..` escapes) and
/// normalizing separators to `/` for the wire protocol.
pub fn resolve_workspace_path(root: &Path, raw: &str) -> Result<ResolvedWorkspacePath, CoreError> {
	let base = normalize_lexical(root);
	let joined = if raw.is_empty() {
		base.clone()
	} else {
		let cleaned = raw.replace('\\', "/");
		let candidate = Path::new(&cleaned);
		if candidate.is_absolute() {
			normalize_lexical(candidate)
		} else {
			normalize_lexical(&base.join(candidate))
		}
	};

	let rel_path = joined.strip_prefix(&base).map_err(|_| CoreError::PathEscape)?;
	let mut parts: Vec<String> = Vec::new();
	for comp in rel_path.components() {
		match comp {
			Component::Normal(s) => parts.push(s.to_string_lossy().to_string()),
			Component::CurDir => {}
			_ => return Err(CoreError::PathEscape),
		}
	}
	Ok(ResolvedWorkspacePath {
		abs: joined,
		rel: parts.join("/"),
	})
}

/// Symlink-aware containment check: a symlink inside `root` pointing outside must be rejected.
/// Missing paths are allowed through so callers can report NotFound or create new files safely
/// (after checking the nearest existing ancestor).
pub fn is_realpath_in_workspace(root: &Path, abs: &Path) -> bool {
	let Ok(real_root) = fs::canonicalize(root) else {
		return false;
	};
	if let Ok(real_target) = fs::canonicalize(abs) {
		return real_target.starts_with(&real_root);
	}
	// Walk up to the nearest existing ancestor and verify it stays inside `real_root`.
	let mut cur = abs.parent();
	while let Some(ancestor) = cur {
		if let Ok(real_ancestor) = fs::canonicalize(ancestor) {
			return real_ancestor.starts_with(&real_root);
		}
		cur = ancestor.parent();
	}
	false
}

/// Guard for external read-only declaration files (mirrors `server/language/external-tokens.ts`):
/// resolves symlinks via `canonicalize`, rejects sensitive directories (`~/.lite-ide`,
/// `~/.lite-ide-desktop`, `~/.pi`, `~/.ssh`, `DATA_DIR`, `.env*`), and enforces source suffix allowlist.
pub fn validate_external_readonly_path(path: &Path, data_dir: Option<&Path>) -> Result<PathBuf, CoreError> {
	let real = fs::canonicalize(path).map_err(|_| CoreError::NotFound(path.display().to_string()))?;
	if !real.is_file() {
		return Err(CoreError::Forbidden);
	}
	if let Some(name) = real.file_name().and_then(|n| n.to_str()) {
		let lower = name.to_lowercase();
		if lower == ".env" || lower.starts_with(".env.") {
			return Err(CoreError::Forbidden);
		}
		let allowed_ext = ALLOWED_EXTERNAL_EXTS
			.iter()
			.any(|ext| lower.ends_with(&format!(".{ext}")));
		if !allowed_ext {
			return Err(CoreError::Forbidden);
		}
	} else {
		return Err(CoreError::Forbidden);
	}

	if let Some(home) = env::var_os("HOME")
		.or_else(|| env::var_os("USERPROFILE"))
		.map(PathBuf::from)
	{
		for sensitive in [".lite-ide", ".lite-ide-desktop", ".pi", ".ssh"] {
			let blocked = home.join(sensitive);
			if let Ok(real_blocked) = fs::canonicalize(&blocked) {
				if real.starts_with(&real_blocked) {
					return Err(CoreError::Forbidden);
				}
			} else if real.starts_with(&blocked) {
				return Err(CoreError::Forbidden);
			}
		}
	}

	if let Some(dir) = data_dir {
		let real_data = fs::canonicalize(dir).unwrap_or_else(|_| dir.to_path_buf());
		if real.starts_with(&real_data) {
			return Err(CoreError::Forbidden);
		}
	}

	Ok(real)
}

#[cfg(test)]
mod tests {
	use super::*;
	use std::fs;

	#[test]
	fn blocks_parent_traversal_and_allows_nested_paths() {
		let root = Path::new("/tmp/lite-ide-workspace");
		let ok = resolve_workspace_path(root, "src/components/App.tsx").unwrap();
		assert_eq!(ok.rel, "src/components/App.tsx");
		assert_eq!(ok.abs, PathBuf::from("/tmp/lite-ide-workspace/src/components/App.tsx"));

		assert!(matches!(resolve_workspace_path(root, "../secret.txt"), Err(CoreError::PathEscape)));
		assert!(matches!(resolve_workspace_path(root, "src/../../etc/passwd"), Err(CoreError::PathEscape)));
		assert!(matches!(resolve_workspace_path(root, "/etc/passwd"), Err(CoreError::PathEscape)));
	}

	#[test]
	fn blocks_env_and_non_source_external_paths() {
		let dir = env::temp_dir().join(format!("lite-core-sec-{}", std::process::id()));
		let _ = fs::remove_dir_all(&dir);
		fs::create_dir_all(&dir).unwrap();

		let env_file = dir.join(".env.local");
		fs::write(&env_file, "SECRET=1\n").unwrap();
		assert!(matches!(validate_external_readonly_path(&env_file, None), Err(CoreError::Forbidden)));

		let pem_file = dir.join("key.pem");
		fs::write(&pem_file, "PRIVATE").unwrap();
		assert!(matches!(validate_external_readonly_path(&pem_file, None), Err(CoreError::Forbidden)));

		let dts_file = dir.join("index.d.ts");
		fs::write(&dts_file, "export declare const x: number;\n").unwrap();
		assert!(validate_external_readonly_path(&dts_file, None).is_ok());
		assert!(matches!(validate_external_readonly_path(&dts_file, Some(&dir)), Err(CoreError::Forbidden)));

		let _ = fs::remove_dir_all(&dir);
	}
}
