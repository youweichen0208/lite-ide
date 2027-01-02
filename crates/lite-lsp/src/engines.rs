use std::collections::HashMap;
use std::env;
use std::path::{Path, PathBuf};

const SAFE_ENV_KEYS: &[&str] = &[
	"PATH",
	"HOME",
	"USERPROFILE",
	"HOMEDRIVE",
	"HOMEPATH",
	"APPDATA",
	"LOCALAPPDATA",
	"SystemRoot",
	"SYSTEMROOT",
	"COMSPEC",
	"PATHEXT",
	"TMPDIR",
	"TEMP",
	"TMP",
	"LANG",
	"LC_ALL",
	"LC_CTYPE",
];

pub const TYPESCRIPT_ENGINE_LABEL: &str = "TypeScript 7.1.2 (tsgo)";

#[derive(Debug, Clone)]
pub struct ResolvedEngine {
	pub command: PathBuf,
	pub args: Vec<String>,
	pub engine_label: String,
	pub extra_env: HashMap<String, String>,
}

/// Build a secret-free child environment for LSP processes:
/// preserves `ELECTRON_RUN_AS_NODE=1` and strips `LITE_IDE_TOKEN` & API keys.
pub fn build_safe_language_env(extra: &HashMap<String, String>) -> HashMap<String, String> {
	let mut out = HashMap::new();
	out.insert("ELECTRON_RUN_AS_NODE".to_string(), "1".to_string());
	for key in SAFE_ENV_KEYS {
		if let Ok(val) = env::var(key) {
			out.insert((*key).to_string(), val);
		}
	}
	for (k, v) in extra {
		out.insert(k.clone(), v.clone());
	}
	out
}

fn platform_ts_package_name() -> String {
	let os = if cfg!(target_os = "macos") {
		"darwin"
	} else if cfg!(target_os = "windows") {
		"win32"
	} else {
		"linux"
	};
	let arch = if cfg!(target_arch = "aarch64") {
		"arm64"
	} else if cfg!(target_arch = "x86_64") {
		"x64"
	} else {
		env::consts::ARCH
	};
	format!("typescript-{os}-{arch}")
}

fn exe_suffix() -> &'static str {
	if cfg!(windows) {
		".exe"
	} else {
		""
	}
}

fn search_node_modules_upward(start: &Path, rel_inside_nm: &str) -> Option<PathBuf> {
	let mut cur = Some(start);
	while let Some(dir) = cur {
		let candidate = dir.join("node_modules").join(rel_inside_nm);
		if candidate.is_file() {
			return Some(candidate);
		}
		cur = dir.parent();
	}
	None
}

fn find_on_path(names: &[&str], extra_dirs: &[PathBuf]) -> Option<PathBuf> {
	let mut dirs: Vec<PathBuf> = extra_dirs.to_vec();
	if let Some(path_var) = env::var_os("PATH") {
		dirs.extend(env::split_paths(&path_var));
	}
	for dir in dirs {
		for name in names {
			let cand = dir.join(name);
			if cand.is_file() {
				return Some(cand);
			}
		}
	}
	None
}

pub fn find_typescript_config(cwd: &Path) -> Option<String> {
	if cwd.join("tsconfig.json").is_file() {
		Some("tsconfig.json".to_string())
	} else if cwd.join("jsconfig.json").is_file() {
		Some("jsconfig.json".to_string())
	} else {
		None
	}
}

pub fn find_python_config(cwd: &Path) -> Option<String> {
	for name in ["pyrightconfig.json", "pyproject.toml", "setup.py", "requirements.txt"] {
		if cwd.join(name).is_file() {
			return Some(name.to_string());
		}
	}
	None
}

pub fn resolve_typescript_lsp(cwd: &Path, pkg_root: Option<&Path>) -> Result<ResolvedEngine, String> {
	let mem_limit = env::var("LITE_IDE_LSP_MEM_LIMIT").unwrap_or_else(|_| "768MiB".to_string());
	let mut extra_env = HashMap::new();
	extra_env.insert("GOMEMLIMIT".to_string(), mem_limit);

	let args = vec![
		"--lsp".to_string(),
		"--stdio".to_string(),
		"-clientProcessId".to_string(),
		std::process::id().to_string(),
	];

	if let Ok(explicit) = env::var("LITE_IDE_TSGO_BIN") {
		let p = PathBuf::from(explicit);
		if p.is_file() {
			return Ok(ResolvedEngine {
				command: p,
				args,
				engine_label: TYPESCRIPT_ENGINE_LABEL.to_string(),
				extra_env,
			});
		}
	}

	let plat_pkg = platform_ts_package_name();
	let rel = format!("@typescript/{plat_pkg}/lib/tsc{}", exe_suffix());

	let mut roots: Vec<PathBuf> = Vec::new();
	if let Some(root) = pkg_root {
		roots.push(root.to_path_buf());
	}
	if let Ok(env_root) = env::var("LITE_IDE_PKG_ROOT") {
		roots.push(PathBuf::from(env_root));
	}
	if let Ok(cur_dir) = env::current_dir() {
		roots.push(cur_dir);
	}
	roots.push(cwd.to_path_buf());

	for root in roots {
		if let Some(bin) = search_node_modules_upward(&root, &rel) {
			return Ok(ResolvedEngine {
				command: bin,
				args,
				engine_label: TYPESCRIPT_ENGINE_LABEL.to_string(),
				extra_env,
			});
		}
	}

	let path_names = if cfg!(windows) {
		&["tsgo.exe"][..]
	} else {
		&["tsgo"][..]
	};
	if let Some(bin) = find_on_path(path_names, &[]) {
		return Ok(ResolvedEngine {
			command: bin,
			args,
			engine_label: TYPESCRIPT_ENGINE_LABEL.to_string(),
			extra_env,
		});
	}

	Err("Bundled typescript-lsp (tsgo) native binary is missing".to_string())
}

pub fn resolve_python_interpreter(cwd: &Path) -> Option<String> {
	let bin_dir = if cfg!(windows) { "Scripts" } else { "bin" };
	let exe = if cfg!(windows) { "python.exe" } else { "python3" };
	let exe_alt = if cfg!(windows) { "python.exe" } else { "python" };

	for venv in [".venv", "venv"] {
		for name in [exe, exe_alt] {
			let cand = cwd.join(venv).join(bin_dir).join(name);
			if cand.is_file() {
				return Some(cand.display().to_string());
			}
		}
	}
	for env_key in ["VIRTUAL_ENV", "CONDA_PREFIX"] {
		if let Ok(prefix) = env::var(env_key) {
			for name in [exe, exe_alt] {
				let cand = PathBuf::from(&prefix).join(bin_dir).join(name);
				if cand.is_file() {
					return Some(cand.display().to_string());
				}
			}
		}
	}
	find_on_path(&[exe, exe_alt], &[]).map(|p| p.display().to_string())
}

pub fn resolve_python_lsp(cwd: &Path, pkg_root: Option<&Path>) -> Result<ResolvedEngine, String> {
	let mut extra_env = HashMap::new();
	extra_env.insert("PYTHONDONTWRITEBYTECODE".to_string(), "1".to_string());

	let venv_bins = if cfg!(windows) {
		vec![cwd.join(".venv").join("Scripts"), cwd.join("venv").join("Scripts")]
	} else {
		vec![cwd.join(".venv").join("bin"), cwd.join("venv").join("bin")]
	};
	let names = if cfg!(windows) {
		&["basedpyright-langserver.exe", "pyright-langserver.exe"][..]
	} else {
		&["basedpyright-langserver", "pyright-langserver"][..]
	};
	if let Some(ext) = find_on_path(names, &venv_bins) {
		let label = if ext
			.file_name()
			.and_then(|s| s.to_str())
			.map(|s| s.to_ascii_lowercase().contains("basedpyright"))
			.unwrap_or(false)
		{
			"basedpyright"
		} else {
			"Pyright"
		};
		return Ok(ResolvedEngine {
			command: ext,
			args: vec!["--stdio".to_string()],
			engine_label: label.to_string(),
			extra_env,
		});
	}

	let mut roots: Vec<PathBuf> = Vec::new();
	if let Some(root) = pkg_root {
		roots.push(root.to_path_buf());
	}
	if let Ok(env_root) = env::var("LITE_IDE_PKG_ROOT") {
		roots.push(PathBuf::from(env_root));
	}
	if let Ok(cur_dir) = env::current_dir() {
		roots.push(cur_dir);
	}
	roots.push(cwd.to_path_buf());

	for root in roots {
		if let Some(script) = search_node_modules_upward(&root, "pyright/langserver.index.js") {
			let node_names = if cfg!(windows) {
				&["node.exe"][..]
			} else {
				&["node"][..]
			};
			if let Some(node_bin) = find_on_path(node_names, &[]) {
				return Ok(ResolvedEngine {
					command: node_bin,
					args: vec![script.display().to_string(), "--stdio".to_string()],
					engine_label: "Pyright".to_string(),
					extra_env,
				});
			}
		}
	}

	Err("Python language server (pyright) is missing".to_string())
}
