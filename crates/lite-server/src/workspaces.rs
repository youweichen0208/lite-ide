use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::env;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};
use uuid::Uuid;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectWorkspace {
	pub id: String,
	pub name: String,
	pub paths: Vec<String>,
	#[serde(skip_serializing_if = "Option::is_none")]
	pub root: Option<String>,
	#[serde(skip_serializing_if = "Option::is_none")]
	pub project_names: Option<HashMap<String, String>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProjectWorkspaceCatalog {
	pub revision: u64,
	pub workspaces: Vec<ProjectWorkspace>,
}

impl Default for ProjectWorkspaceCatalog {
	fn default() -> Self {
		Self {
			revision: 0,
			workspaces: Vec::new(),
		}
	}
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectSummary {
	pub path: String,
	pub last_used: u64,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ProjectWorkspaceAction {
	Create { name: String },
	Rename { id: String, name: String },
	Delete { id: String },
	Add { id: String, path: String },
	Remove { id: String, path: String },
	RenameProject { id: String, path: String, name: String },
}

#[derive(Debug, Clone, Serialize)]
pub struct DirBrowse {
	pub path: String,
	pub parent: Option<String>,
	pub dirs: Vec<String>,
	#[serde(skip_serializing_if = "Option::is_none")]
	pub truncated: Option<bool>,
}

pub struct WorkspaceCatalogStore {
	file_path: PathBuf,
	roots_dir: PathBuf,
	lock: Mutex<()>,
}

impl WorkspaceCatalogStore {
	pub fn new(file_path: PathBuf) -> Self {
		let roots_dir = file_path
			.parent()
			.map(|p| p.join("workspace-roots"))
			.unwrap_or_else(|| PathBuf::from(".lite-ide-workspace-roots"));
		Self {
			file_path,
			roots_dir,
			lock: Mutex::new(()),
		}
	}

	pub fn default_file_path() -> PathBuf {
		if let Ok(explicit) = env::var("LITE_IDE_WORKSPACES_FILE") {
			if !explicit.trim().is_empty() {
				return PathBuf::from(explicit);
			}
		}
		if let Ok(data_dir) = env::var("LITE_IDE_DATA_DIR") {
			if !data_dir.trim().is_empty() {
				return PathBuf::from(data_dir).join("project-workspaces.json");
			}
		}
		let home = env::var_os("HOME")
			.or_else(|| env::var_os("USERPROFILE"))
			.map(PathBuf::from)
			.unwrap_or_else(|| PathBuf::from("."));
		home.join(".lite-ide").join("project-workspaces.json")
	}

	pub fn read_prepared(&self) -> ProjectWorkspaceCatalog {
		let _guard = self.lock.lock().ok();
		let mut cat = self.read_raw();
		for ws in &mut cat.workspaces {
			let root_dir = self.roots_dir.join(&ws.id);
			if fs::create_dir_all(&root_dir).is_ok() {
				ws.root = Some(root_dir.display().to_string());
			}
		}
		cat
	}

	fn read_raw(&self) -> ProjectWorkspaceCatalog {
		let Ok(content) = fs::read_to_string(&self.file_path) else {
			return ProjectWorkspaceCatalog::default();
		};
		serde_json::from_str(&content).unwrap_or_default()
	}

	fn write_raw(&self, catalog: &ProjectWorkspaceCatalog) -> Result<(), String> {
		if let Some(parent) = self.file_path.parent() {
			fs::create_dir_all(parent).map_err(|e| e.to_string())?;
		}
		let text = serde_json::to_string_pretty(catalog).map_err(|e| e.to_string())?;
		let tmp = self.file_path.with_extension("json.tmp");
		fs::write(&tmp, text.as_bytes()).map_err(|e| e.to_string())?;
		fs::rename(&tmp, &self.file_path).map_err(|e| e.to_string())?;
		Ok(())
	}

	pub fn apply(
		&self,
		revision: u64,
		action: ProjectWorkspaceAction,
	) -> Result<(ProjectWorkspaceCatalog, String), String> {
		let _guard = self.lock.lock().map_err(|_| "catalog lock poisoned")?;
		let mut cat = self.read_raw();
		if revision != cat.revision {
			return Err("Workspace changed in another window. Refresh and retry.".to_string());
		}

		let ws_id = match action {
			ProjectWorkspaceAction::Create { name } => {
				let trimmed = name.trim();
				if trimmed.is_empty() {
					return Err("Workspace name cannot be empty".to_string());
				}
				if cat
					.workspaces
					.iter()
					.any(|w| w.name.eq_ignore_ascii_case(trimmed))
				{
					return Err("Workspace name already exists".to_string());
				}
				let id = Uuid::new_v4().to_string();
				cat.workspaces.push(ProjectWorkspace {
					id: id.clone(),
					name: trimmed.to_string(),
					paths: Vec::new(),
					root: None,
					project_names: None,
				});
				id
			}
			ProjectWorkspaceAction::Rename { id, name } => {
				let trimmed = name.trim();
				if trimmed.is_empty() {
					return Err("Workspace name cannot be empty".to_string());
				}
				if cat
					.workspaces
					.iter()
					.any(|w| w.id != id && w.name.eq_ignore_ascii_case(trimmed))
				{
					return Err("Workspace name already exists".to_string());
				}
				let ws = cat
					.workspaces
					.iter_mut()
					.find(|w| w.id == id)
					.ok_or_else(|| "Workspace no longer exists".to_string())?;
				ws.name = trimmed.to_string();
				id
			}
			ProjectWorkspaceAction::Delete { id } => {
				let before = cat.workspaces.len();
				cat.workspaces.retain(|w| w.id != id);
				if cat.workspaces.len() == before {
					return Err("Workspace no longer exists".to_string());
				}
				id
			}
			ProjectWorkspaceAction::Add { id, path } => {
				let abs = fs::canonicalize(&path).unwrap_or_else(|_| PathBuf::from(&path));
				if !abs.is_dir() {
					return Err(format!("Directory does not exist: {path}"));
				}
				let abs_str = abs.display().to_string();
				let ws = cat
					.workspaces
					.iter_mut()
					.find(|w| w.id == id)
					.ok_or_else(|| "Workspace no longer exists".to_string())?;
				if !ws.paths.iter().any(|p| p == &abs_str) {
					ws.paths.push(abs_str);
				}
				id
			}
			ProjectWorkspaceAction::Remove { id, path } => {
				let ws = cat
					.workspaces
					.iter_mut()
					.find(|w| w.id == id)
					.ok_or_else(|| "Workspace no longer exists".to_string())?;
				ws.paths.retain(|p| p != &path);
				if let Some(ref mut names) = ws.project_names {
					names.remove(&path);
				}
				id
			}
			ProjectWorkspaceAction::RenameProject { id, path, name } => {
				let trimmed = name.trim();
				if trimmed.is_empty() {
					return Err("Project name cannot be empty".to_string());
				}
				let ws = cat
					.workspaces
					.iter_mut()
					.find(|w| w.id == id)
					.ok_or_else(|| "Workspace no longer exists".to_string())?;
				ws.project_names
					.get_or_insert_with(HashMap::new)
					.insert(path, trimmed.to_string());
				id
			}
		};

		cat.revision += 1;
		self.write_raw(&cat)?;
		for ws in &mut cat.workspaces {
			let root_dir = self.roots_dir.join(&ws.id);
			if fs::create_dir_all(&root_dir).is_ok() {
				ws.root = Some(root_dir.display().to_string());
			}
		}
		Ok((cat, ws_id))
	}
}

pub fn now_millis() -> u64 {
	SystemTime::now()
		.duration_since(UNIX_EPOCH)
		.map(|d| d.as_millis() as u64)
		.unwrap_or(0)
}

pub fn browse_directories(raw_path: Option<&str>, fallback: &Path) -> DirBrowse {
	let target = match raw_path.filter(|s| !s.trim().is_empty()) {
		Some(p) => PathBuf::from(p),
		None => fallback.to_path_buf(),
	};
	let resolved = fs::canonicalize(&target).unwrap_or(target);
	let mut dirs = Vec::new();
	let mut truncated = false;
	if let Ok(entries) = fs::read_dir(&resolved) {
		for item in entries.flatten() {
			let Ok(ft) = item.file_type() else { continue };
			if !ft.is_dir() {
				continue;
			}
			let name = item.file_name().to_string_lossy().to_string();
			if name.starts_with('.') {
				continue;
			}
			dirs.push(name);
			if dirs.len() >= 300 {
				truncated = true;
				break;
			}
		}
	}
	dirs.sort_by(|a, b| a.to_lowercase().cmp(&b.to_lowercase()));
	let parent = resolved.parent().map(|p| p.display().to_string());
	DirBrowse {
		path: resolved.display().to_string(),
		parent,
		dirs,
		truncated: if truncated { Some(true) } else { None },
	}
}
