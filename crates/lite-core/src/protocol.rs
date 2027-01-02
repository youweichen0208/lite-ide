use serde::{Deserialize, Serialize};

/// Locked wire protocol version matching `server/protocol-version.ts` & `web/src/protocol-version.ts`.
pub const PROTOCOL_VERSION: u32 = 99;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum FilePreviewKind {
	Text,
	Image,
	Video,
	Sqlite,
	None,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum FileEntryType {
	Dir,
	File,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FileEntry {
	pub name: String,
	pub path: String,
	#[serde(rename = "type")]
	pub entry_type: FileEntryType,
	#[serde(skip_serializing_if = "Option::is_none")]
	pub kind: Option<FilePreviewKind>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FileListingError {
	pub code: String,
	pub message: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FileListing {
	pub cwd: String,
	pub path: String,
	pub parent: Option<String>,
	pub entries: Vec<FileEntry>,
	#[serde(skip_serializing_if = "Option::is_none")]
	pub truncated: Option<bool>,
	#[serde(skip_serializing_if = "Option::is_none")]
	pub error: Option<FileListingError>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileContent {
	#[serde(skip_serializing_if = "Option::is_none")]
	pub request_id: Option<String>,
	pub cwd: String,
	pub path: String,
	pub name: String,
	pub text: String,
	#[serde(skip_serializing_if = "Option::is_none")]
	pub version: Option<String>,
	pub truncated: bool,
	pub binary: bool,
	pub kind: FilePreviewKind,
	pub lines: usize,
	pub size: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ContentSearchMatch {
	pub path: String,
	pub line: usize,
	pub column: usize,
	pub text: String,
	pub ranges: Vec<[usize; 2]>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceCodeMatch {
	pub project_cwd: String,
	pub project_name: String,
	pub path: String,
	pub line: usize,
	pub column: usize,
	pub text: String,
	pub ranges: Vec<[usize; 2]>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceFileMatch {
	pub project_cwd: String,
	pub project_name: String,
	pub path: String,
	pub name: String,
	#[serde(rename = "type")]
	pub entry_type: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProjectMemberRoot {
	pub cwd: String,
	pub name: String,
}
