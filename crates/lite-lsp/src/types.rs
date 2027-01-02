use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum LanguageId {
	Typescript,
	Python,
	Java,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum LanguageServerState {
	Idle,
	Starting,
	Ready,
	Missing,
	Failed,
	Unsupported,
}

#[derive(Debug, Clone, Deserialize)]
pub struct OverlayInput {
	pub path: String,
	pub dirty: bool,
	pub hash: Option<String>,
	pub text: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TextRange {
	pub line: usize,
	pub col: usize,
	pub end_line: usize,
	pub end_col: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum LanguageLocation {
	#[serde(rename_all = "camelCase")]
	Workspace {
		path: String,
		name: String,
		line: usize,
		col: usize,
		end_line: usize,
		end_col: usize,
		#[serde(skip_serializing_if = "Option::is_none")]
		preview: Option<String>,
	},
	#[serde(rename_all = "camelCase")]
	External {
		token: String,
		display_path: String,
		name: String,
		line: usize,
		col: usize,
		end_line: usize,
		end_col: usize,
		#[serde(skip_serializing_if = "Option::is_none")]
		preview: Option<String>,
	},
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LanguageSymbol {
	pub name: String,
	#[serde(skip_serializing_if = "Option::is_none")]
	pub detail: Option<String>,
	pub kind: u32,
	pub line: usize,
	pub col: usize,
	pub end_line: usize,
	pub end_col: usize,
	pub selection_line: usize,
	pub selection_col: usize,
	#[serde(skip_serializing_if = "Option::is_none")]
	pub children: Option<Vec<LanguageSymbol>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LanguageWorkspaceSymbol {
	pub name: String,
	#[serde(skip_serializing_if = "Option::is_none")]
	pub container_name: Option<String>,
	pub kind: u32,
	pub location: LanguageLocation,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LanguageHover {
	pub markdown: String,
	#[serde(skip_serializing_if = "Option::is_none")]
	pub range: Option<TextRange>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LanguageStatus {
	pub supported: bool,
	pub language: Option<LanguageId>,
	pub state: LanguageServerState,
	#[serde(skip_serializing_if = "Option::is_none")]
	pub engine: Option<String>,
	#[serde(skip_serializing_if = "Option::is_none")]
	pub pid: Option<u32>,
	#[serde(skip_serializing_if = "Option::is_none")]
	pub config_file: Option<String>,
	#[serde(skip_serializing_if = "Option::is_none")]
	pub incomplete_config: Option<bool>,
	#[serde(skip_serializing_if = "Option::is_none")]
	pub overlay_count: Option<usize>,
	#[serde(skip_serializing_if = "Option::is_none")]
	pub message: Option<String>,
	#[serde(skip_serializing_if = "Option::is_none")]
	pub can_retry: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LanguagePoolEntry {
	pub language: LanguageId,
	pub engine: String,
	pub state: LanguageServerState,
	#[serde(skip_serializing_if = "Option::is_none")]
	pub pid: Option<u32>,
	#[serde(skip_serializing_if = "Option::is_none")]
	pub config_file: Option<String>,
	pub overlay_count: usize,
	pub idle_seconds: u64,
	#[serde(skip_serializing_if = "Option::is_none")]
	pub message: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LanguageDiagnostics {
	pub active_servers: usize,
	pub max_servers: usize,
	#[serde(skip_serializing_if = "Option::is_none")]
	pub latency_ms: Option<u64>,
	pub servers: Vec<LanguagePoolEntry>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExternalDocumentPayload {
	pub ok: bool,
	pub token: String,
	pub name: String,
	pub display_path: String,
	pub text: String,
	pub truncated: bool,
	pub read_only: bool,
}
