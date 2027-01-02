pub mod protocol;
pub mod security;

pub use protocol::*;
pub use security::*;

use std::path::Path;

/// Workspace-scoped backend abstraction inspired by Winc's `winc-backend`.
/// Local filesystem implements this today; remote/SSH backends can plug in cleanly later.
pub trait WorkspaceBackend: Send + Sync {
	fn list_dir(&self, root: &Path, rel_path: &str) -> Result<FileListing, CoreError>;
	fn read_file(&self, root: &Path, rel_path: &str) -> Result<FileContent, CoreError>;
	fn write_file(
		&self,
		root: &Path,
		rel_path: &str,
		text: &str,
		expected_version: Option<&str>,
		force: bool,
	) -> Result<WriteOutcome, CoreError>;
	fn create_file(&self, root: &Path, rel_path: &str, text: &str) -> Result<WriteOutcome, CoreError>;
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WriteOutcome {
	pub version: String,
	pub size: usize,
}

#[derive(Debug, thiserror::Error)]
pub enum CoreError {
	#[error("path escapes workspace boundary")]
	PathEscape,
	#[error("path is outside allowed workspace or blocked by security policy")]
	Forbidden,
	#[error("file or directory not found: {0}")]
	NotFound(String),
	#[error("file already exists: {0}")]
	AlreadyExists(String),
	#[error("disk version conflict (expected {expected}, actual {actual})")]
	Conflict { expected: String, actual: String },
	#[error("invalid input: {0}")]
	InvalidInput(String),
	#[error("io error: {0}")]
	Io(#[from] std::io::Error),
}
