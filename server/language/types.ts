export type LanguageId = "typescript" | "python" | "java";

export type LanguageServerState =
	| "idle"
	| "starting"
	| "ready"
	| "missing"
	| "failed"
	| "unsupported";

export interface OverlayInput {
	path: string;
	dirty: boolean;
	hash?: string;
	text?: string;
}

export interface TextRange {
	line: number;
	col: number;
	endLine: number;
	endCol: number;
}

export interface WorkspaceLanguageLocation extends TextRange {
	kind: "workspace";
	path: string;
	name: string;
	preview?: string;
}

export interface ExternalLanguageLocation extends TextRange {
	kind: "external";
	token: string;
	displayPath: string;
	name: string;
	preview?: string;
}

export type LanguageLocation = WorkspaceLanguageLocation | ExternalLanguageLocation;

export interface LanguageSymbol extends TextRange {
	name: string;
	detail?: string;
	kind: number;
	selectionLine: number;
	selectionCol: number;
	children?: LanguageSymbol[];
}

export interface LanguageWorkspaceSymbol {
	name: string;
	containerName?: string;
	kind: number;
	location: LanguageLocation;
}

export interface LanguageHover {
	markdown: string;
	range?: TextRange;
}

export interface LanguageStatus {
	supported: boolean;
	language: LanguageId | null;
	state: LanguageServerState;
	engine?: string;
	pid?: number;
	configFile?: string | null;
	incompleteConfig?: boolean;
	overlayCount?: number;
	message?: string;
	canRetry?: boolean;
}

export interface LanguagePoolEntry {
	language: LanguageId;
	engine: string;
	state: LanguageServerState;
	pid?: number;
	configFile?: string | null;
	overlayCount: number;
	idleSeconds: number;
	message?: string;
}

export interface LanguageDiagnostics {
	activeServers: number;
	maxServers: number;
	latencyMs?: number;
	servers: LanguagePoolEntry[];
}

export interface ExternalDocumentPayload {
	ok: true;
	token: string;
	name: string;
	displayPath: string;
	text: string;
	truncated: boolean;
	readOnly: true;
}

export interface LanguageNeedTextResult {
	ok: false;
	needText: true;
	path: string;
}

export interface LanguageErrorResult {
	ok: false;
	needText?: false;
	error: string;
	status?: LanguageStatus;
}

export type LanguageQueryResult<T> =
	| ({ ok: true; status?: LanguageStatus } & T)
	| LanguageNeedTextResult
	| LanguageErrorResult;
