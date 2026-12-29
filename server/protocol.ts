/**
 * Wire protocol for the IDE workbench (Files, Code Editor + LSP, Git Review, Terminal).
 *
 * Pure TypeScript types only — `web/src/types.ts` re-exports this file directly
 * via `export type * from "../../server/protocol"`.
 */

export type { ReviewCommand, ReviewFile, ReviewInfo, ReviewResult } from "./scm-review-types.js";

export interface ScmOperationRequest {
	clientId: string;
	cwd: string;
	action: "switch" | "push" | "pull";
	branch?: string;
}

export interface ScmOperationResult {
	cwd?: string;
	text?: string;
	error?: string;
}

export type FilePreviewKind = "text" | "image" | "video" | "sqlite" | "none";

export interface FileEntry {
	name: string;
	path: string;
	type: "dir" | "file";
	kind?: FilePreviewKind;
}

export interface FileListing {
	cwd: string;
	path: string;
	parent: string | null;
	entries: FileEntry[];
	truncated?: boolean;
	error?: { code: "missing" | "denied" | "not_directory" | "unavailable"; message: string };
}

export interface FileContent {
	requestId?: string;
	cwd: string;
	path: string;
	name: string;
	text: string;
	version?: string;
	truncated: boolean;
	binary: boolean;
	kind: FilePreviewKind;
	lines: number;
	size: number;
}

export interface SqlitePreviewTable {
	name: string;
	type: "table" | "view";
}

export interface SqlitePreviewColumn {
	name: string;
	type: string;
	primaryKey: number;
}

export interface SqliteCell {
	kind: "null" | "blob" | "number" | "text";
	value: string;
	truncated?: boolean;
}

export interface SqlitePreviewData {
	tables: SqlitePreviewTable[];
	tablesTruncated: boolean;
	table: string | null;
	schema: string;
	columns: SqlitePreviewColumn[];
	columnsTruncated: boolean;
	rows: SqliteCell[][];
	offset: number;
	pageSize: number;
	hasMore: boolean;
	queryError?: string;
}

export interface FileSearchResult {
	path: string;
	name: string;
	type: "dir" | "file";
}

export interface ContentSearchMatch {
	path: string;
	line: number;
	column: number;
	text: string;
	ranges: [number, number][];
}

export interface DirBrowse {
	path: string;
	parent: string | null;
	dirs: string[];
	truncated?: boolean;
	drives?: string[];
}

export interface ProjectSummary {
	path: string;
	lastUsed: number;
	firstAdded?: number;
	lastConversationAt?: number;
	conversationCount?: number;
}

export interface ProjectWorkspace {
	id: string;
	name: string;
	paths: string[];
	/** Real app-managed directory containing links to member projects. */
	root?: string;
	projectNames?: Record<string, string>;
}

export interface ProjectWorkspaceCatalog {
	revision: number;
	workspaces: ProjectWorkspace[];
}

export type ProjectWorkspaceAction =
	| { kind: "create"; name: string }
	| { kind: "rename"; id: string; name: string }
	| { kind: "delete"; id: string }
	| { kind: "add"; id: string; path: string }
	| { kind: "remove"; id: string; path: string }
	| { kind: "rename_project"; id: string; path: string; name: string };

export interface ScmFileEntry {
	path: string;
	x: string;
	y: string;
}

export interface ScmBranchEntry {
	name: string;
	current: boolean;
	remote?: string | boolean;
}

export interface ScmCommitEntry {
	hash: string;
	shortHash: string;
	author: string;
	date: string;
	subject: string;
	decorations: string;
	graph: string;
}

export type ScmScope = "work" | "branch";

export interface ScmWorktree {
	path: string;
	branch?: string;
	head?: string;
	detached?: boolean;
	bare?: boolean;
	current?: boolean;
	locked?: string;
	prunable?: string;
}

export interface CommandDef {
	name: string;
	command: string;
	cwd?: string;
}

export type TerminalPathStyle = "posix" | "powershell" | "cmd";

export interface TerminalInfo {
	id: string;
	pathStyle: TerminalPathStyle;
	cwd: string;
	title: string;
	cols: number;
	rows: number;
	running: boolean;
	exitCode: number | null;
	command?: CommandDef;
}

export interface UiState {
	cwd: string;
	workspaceId: string | null;
	workspaceRoot: string | null;
	rev: number;
}

export type ClientMessage =
	| { type: "hello"; clientId?: string; protocolVersion?: number }
	| { type: "ping" }
	| { type: "set_cwd"; path: string; requestId?: string; source?: "ui"; workspaceRoot?: string }
	| { type: "list_projects" }
	| { type: "remove_project"; path: string }
	| { type: "list_project_workspaces" }
	| { type: "project_workspace_action"; revision: number; requestId: string; action: ProjectWorkspaceAction }
	| { type: "browse_dirs"; path?: string }
	| { type: "list_files"; path?: string }
	| { type: "read_file"; path: string; requestId?: string; cwd?: string }
	| { type: "write_file"; path: string; text: string; requestId?: string; cwd?: string; expectedVersion?: string; force?: boolean }
	| { type: "create_file"; path: string; kind: "file" | "directory"; requestId?: string; cwd?: string }
	| { type: "search_files"; query: string; reqId: number }
	| { type: "search_content"; query: string; reqId: number; caseSensitive?: boolean; wholeWord?: boolean; regex?: boolean; include?: string[] }
	| { type: "path_complete"; input: string }
	| { type: "git_branch" }
	| { type: "scm_status"; reqId: number; scope?: ScmScope; base?: string }
	| { type: "scm_filediff"; reqId: number; path: string; staged?: boolean; scope?: ScmScope; base?: string }
	| { type: "scm_diff"; reqId: number; scope?: ScmScope; base?: string }
	| { type: "scm_history"; reqId: number; limit?: number; skip?: number }
	| { type: "scm_commit"; reqId: number; hash: string }
	| { type: "terminal_create"; terminalId?: string; workspaceId?: string; cwd?: string; cols?: number; rows?: number; title?: string; command?: CommandDef }
	| { type: "terminal_input"; terminalId: string; workspaceId?: string; data: string }
	| { type: "terminal_resize"; terminalId: string; workspaceId?: string; cols: number; rows: number }
	| { type: "terminal_kill"; terminalId: string; workspaceId?: string }
	| { type: "terminal_replay"; terminalId: string; workspaceId?: string }
	| { type: "terminal_rename"; terminalId: string; workspaceId?: string; title: string }
	| { type: "terminal_list"; workspaceId?: string };

export type ServerMessage =
	| { type: "ready"; clientId: string; serverVersion: string; protocolVersion: number }
	| { type: "pong" }
	| { type: "snapshot"; state: UiState }
	| { type: "cwd_result"; ok: boolean; cwd: string; requestId?: string; error?: string }
	| { type: "notice"; level: "info" | "warning" | "error"; text: string }
	| { type: "projects"; projects: ProjectSummary[] }
	| { type: "project_workspaces"; catalog: ProjectWorkspaceCatalog }
	| { type: "project_workspace_result"; requestId: string; ok: boolean; workspaceId?: string; error?: string }
	| { type: "dir_browse"; path: string; parent: string | null; dirs: string[]; truncated?: boolean; drives?: string[] }
	| { type: "files"; cwd: string; path: string; parent: string | null; entries: FileEntry[]; truncated?: boolean; error?: FileListing["error"] }
	| { type: "file_changed"; cwd?: string; path: string }
	| ({ type: "file_content" } & FileContent)
	| { type: "file_result"; operation: "read" | "write" | "create"; requestId?: string; cwd: string; path: string; ok: boolean; version?: string; conflict?: boolean; error?: string }
	| { type: "search_files_result"; cwd: string; reqId: number; ok: boolean; results: FileSearchResult[]; truncated?: boolean }
	| { type: "search_content_result"; cwd?: string; reqId: number; ok?: boolean; matches: ContentSearchMatch[]; done: boolean; truncated?: boolean; error?: string }
	| { type: "path_completions"; completions: { name: string; path: string; type: "dir" | "file" }[] }
	| { type: "git_branch"; cwd: string; branch: string | null; detached?: boolean; notRepo?: boolean }
	| {
		type: "scm_data";
		reqId: number;
		cwd: string;
		kind: "status" | "filediff" | "diff" | "history" | "commit";
		ok: boolean;
		error?: string;
		notRepo?: boolean;
		branch?: string | null;
		detached?: boolean;
		ahead?: number;
		behind?: number;
		upstream?: string | null;
		upstreamGone?: boolean;
		base?: string;
		files?: ScmFileEntry[];
		branches?: ScmBranchEntry[];
		stats?: Record<string, [number, number]>;
		worktrees?: ScmWorktree[];
		worktreesError?: string;
		history?: ScmCommitEntry[];
		stagedText?: string;
		worktreeText?: string;
		untracked?: boolean;
		untrackedText?: string;
		untrackedKind?: "text" | "binary" | "directory";
		untrackedTruncated?: boolean;
		text?: string;
		omittedUntracked?: number;
		reducedContext?: boolean;
	}
	| { type: "scm_changed" }
	| { type: "terminal_list"; workspaceId?: string; terminals: TerminalInfo[] }
	| { type: "terminal_output"; workspaceId?: string; terminalId: string; data: string; replay?: boolean }
	| { type: "terminal_exit"; workspaceId?: string; terminalId: string; exitCode: number | null };
