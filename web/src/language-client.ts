import { withToken } from "./auth-token";
import { getClientId } from "./client-id";

export type LanguageId = "typescript" | "python" | "java";
export type LanguageServerState = "idle" | "starting" | "ready" | "missing" | "failed" | "unsupported";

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

export interface OverlayDraft {
	path: string;
	dirty: boolean;
	text?: string;
	truncated?: boolean;
}

export type ClientLanguageResult<T> =
	| ({ ok: true; status?: LanguageStatus } & T)
	| { ok: false; unavailable?: boolean; aborted?: boolean; error?: string; status?: LanguageStatus };

const NAVIGABLE_EXTENSIONS = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".py", ".pyi"]);

export function isNavigableCodePath(path: string | undefined): boolean {
	if (!path) return false;
	const lower = path.toLowerCase();
	const dot = lower.lastIndexOf(".");
	return dot >= 0 && NAVIGABLE_EXTENSIONS.has(lower.slice(dot));
}

let apiAvailable = true;
const listeners = new Set<() => void>();
const statusListeners = new Set<(status: LanguageStatus) => void>();

export function isLanguageApiAvailable(): boolean {
	return apiAvailable;
}

export function subscribeLanguageApiAvailable(listener: () => void): () => void {
	listeners.add(listener);
	return () => { listeners.delete(listener); };
}

export function subscribeLanguageStatusChange(listener: (status: LanguageStatus) => void): () => void {
	statusListeners.add(listener);
	return () => { statusListeners.delete(listener); };
}

function emitStatus(status: LanguageStatus | undefined) {
	if (!status) return;
	for (const listener of statusListeners) listener(status);
}

export function resetLanguageApiAvailability(): void {
	if (apiAvailable) return;
	apiAvailable = true;
	for (const listener of listeners) listener();
}

function markApiUnavailable() {
	if (!apiAvailable) return;
	apiAvailable = false;
	for (const listener of listeners) listener();
}

/** Deterministic fast content fingerprint (prefers SubtleCrypto SHA-256). */
async function hashText(text: string): Promise<string> {
	if (typeof crypto !== "undefined" && crypto.subtle) {
		const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
		return Array.from(new Uint8Array(buf), b => b.toString(16).padStart(2, "0")).join("");
	}
	let h1 = 0x811c9dc5;
	let h2 = 0x01000193;
	for (let i = 0; i < text.length; i++) {
		const c = text.charCodeAt(i);
		h1 = Math.imul(h1 ^ c, 0x01000193);
		h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b);
	}
	return `${(h1 >>> 0).toString(16)}-${(h2 >>> 0).toString(16)}-${text.length}`;
}

async function postLanguage<T>(
	endpoint: string,
	payload: Record<string, unknown>,
	signal?: AbortSignal,
): Promise<(T & { ok: true; status?: LanguageStatus }) | { ok: false; needText?: boolean; unavailable?: boolean; aborted?: boolean; error?: string; status?: LanguageStatus }> {
	if (!apiAvailable) return { ok: false, unavailable: true };
	try {
		const res = await fetch(withToken(endpoint), {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ clientId: getClientId(), ...payload }),
			signal,
		});
		const contentType = res.headers.get("content-type") ?? "";
		// Older servers return Express HTML 404 for unknown /api/language/* routes:
		// degrade silently without console errors or user-facing toasts.
		if (res.status === 404 && !contentType.includes("application/json")) {
			markApiUnavailable();
			return { ok: false, unavailable: true };
		}
		if (!contentType.includes("application/json")) {
			if (res.status === 404 || res.status === 405 || res.status === 501) {
				markApiUnavailable();
				return { ok: false, unavailable: true };
			}
			return { ok: false, error: `HTTP ${res.status}` };
		}
		const json = await res.json() as Record<string, unknown>;
		if (json.status && typeof json.status === "object") {
			emitStatus(json.status as LanguageStatus);
		}
		if (json.ok === true) {
			return json as T & { ok: true; status?: LanguageStatus };
		}
		return {
			ok: false,
			needText: json.needText === true,
			error: typeof json.error === "string" ? json.error : `HTTP ${res.status}`,
			status: json.status as LanguageStatus | undefined,
		};
	} catch (err) {
		if (err instanceof DOMException && err.name === "AbortError") {
			return { ok: false, aborted: true };
		}
		if (signal?.aborted) return { ok: false, aborted: true };
		return { ok: false, error: err instanceof Error ? err.message : String(err) };
	}
}

async function postWithOverlay<T>(
	endpoint: string,
	payload: Record<string, unknown>,
	overlay?: OverlayDraft,
	signal?: AbortSignal,
): Promise<ClientLanguageResult<T>> {
	if (!overlay || overlay.truncated) {
		return postLanguage<T>(endpoint, payload, signal);
	}
	if (!overlay.dirty) {
		return postLanguage<T>(endpoint, { ...payload, overlay: { path: overlay.path, dirty: false } }, signal);
	}
	const text = overlay.text ?? "";
	const hash = await hashText(text);
	const first = await postLanguage<T>(endpoint, {
		...payload,
		overlay: { path: overlay.path, dirty: true, hash },
	}, signal);
	if (!first.ok && first.needText) {
		return postLanguage<T>(endpoint, {
			...payload,
			overlay: { path: overlay.path, dirty: true, hash, text },
		}, signal);
	}
	return first;
}

export async function languageStatus(
	cwd: string,
	path?: string,
	signal?: AbortSignal,
	probe = false,
	workspaceFallback = false,
): Promise<ClientLanguageResult<{ status: LanguageStatus; diagnostics?: LanguageDiagnostics }>> {
	return postLanguage<{ status: LanguageStatus; diagnostics?: LanguageDiagnostics }>("/api/language/status", {
		cwd,
		...(path ? { path } : {}),
		...(probe ? { probe: true } : {}),
		...(workspaceFallback ? { workspaceFallback: true } : {}),
	}, signal);
}

export async function languageRetry(
	cwd: string,
	path?: string,
	workspaceFallback = false,
): Promise<ClientLanguageResult<{ status: LanguageStatus; diagnostics?: LanguageDiagnostics }>> {
	return postLanguage<{ status: LanguageStatus; diagnostics?: LanguageDiagnostics }>("/api/language/retry", {
		cwd,
		...(path ? { path } : {}),
		...(workspaceFallback ? { workspaceFallback: true } : {}),
	});
}

export async function languageDefinition(params: {
	cwd: string;
	path?: string;
	token?: string;
	line: number;
	col: number;
	overlay?: OverlayDraft;
	signal?: AbortSignal;
}): Promise<ClientLanguageResult<{ locations: LanguageLocation[] }>> {
	return postWithOverlay<{ locations: LanguageLocation[] }>("/api/language/definition", {
		cwd: params.cwd,
		...(params.path ? { path: params.path } : {}),
		...(params.token ? { token: params.token } : {}),
		line: params.line,
		col: params.col,
	}, params.overlay, params.signal);
}

export async function languageReferences(params: {
	cwd: string;
	path?: string;
	token?: string;
	line: number;
	col: number;
	overlay?: OverlayDraft;
	signal?: AbortSignal;
}): Promise<ClientLanguageResult<{ locations: LanguageLocation[] }>> {
	return postWithOverlay<{ locations: LanguageLocation[] }>("/api/language/references", {
		cwd: params.cwd,
		...(params.path ? { path: params.path } : {}),
		...(params.token ? { token: params.token } : {}),
		line: params.line,
		col: params.col,
	}, params.overlay, params.signal);
}

export async function languageHover(params: {
	cwd: string;
	path?: string;
	token?: string;
	line: number;
	col: number;
	overlay?: OverlayDraft;
	signal?: AbortSignal;
}): Promise<ClientLanguageResult<{ hover: LanguageHover | null }>> {
	return postWithOverlay<{ hover: LanguageHover | null }>("/api/language/hover", {
		cwd: params.cwd,
		...(params.path ? { path: params.path } : {}),
		...(params.token ? { token: params.token } : {}),
		line: params.line,
		col: params.col,
	}, params.overlay, params.signal);
}

export async function languageDocumentSymbols(params: {
	cwd: string;
	path?: string;
	token?: string;
	overlay?: OverlayDraft;
	signal?: AbortSignal;
}): Promise<ClientLanguageResult<{ symbols: LanguageSymbol[] }>> {
	return postWithOverlay<{ symbols: LanguageSymbol[] }>("/api/language/symbols", {
		cwd: params.cwd,
		...(params.path ? { path: params.path } : {}),
		...(params.token ? { token: params.token } : {}),
	}, params.overlay, params.signal);
}

export async function languageWorkspaceSymbols(params: {
	cwd: string;
	query: string;
	activePath?: string;
	signal?: AbortSignal;
}): Promise<ClientLanguageResult<{ symbols: LanguageWorkspaceSymbol[] }>> {
	return postLanguage<{ symbols: LanguageWorkspaceSymbol[] }>("/api/language/workspace-symbols", {
		cwd: params.cwd,
		query: params.query,
		...(params.activePath ? { activePath: params.activePath } : {}),
	}, params.signal);
}

export async function languageFormatDocument(params: {
	cwd: string;
	path: string;
	text: string;
	signal?: AbortSignal;
}): Promise<ClientLanguageResult<{ formatted: boolean; text: string }>> {
	return postLanguage<{ formatted: boolean; text: string }>("/api/language/format", {
		cwd: params.cwd,
		path: params.path,
		text: params.text,
	}, params.signal);
}

export async function languageExternalDocument(
	cwd: string,
	token: string,
	signal?: AbortSignal,
): Promise<ClientLanguageResult<ExternalDocumentPayload>> {
	return postLanguage<ExternalDocumentPayload>("/api/language/document", { cwd, token }, signal);
}

export function languageNotifyClose(cwd: string, path: string): void {
	if (!apiAvailable || !cwd || !path) return;
	void postLanguage<{ ok: true }>("/api/language/notify-close", { cwd, path });
}

/** Symbol kind short badge for Outline & Symbol Search (LSP SymbolKind 1..26). */
export function symbolKindLabel(kind: number): { short: string; tone: "type" | "fn" | "var" | "other" } {
	switch (kind) {
		case 5: return { short: "C", tone: "type" }; // Class
		case 6: return { short: "M", tone: "fn" }; // Method
		case 7: return { short: "P", tone: "var" }; // Property
		case 8: return { short: "F", tone: "var" }; // Field
		case 9: return { short: "c", tone: "fn" }; // Constructor
		case 10: return { short: "E", tone: "type" }; // Enum
		case 11: return { short: "I", tone: "type" }; // Interface
		case 12: return { short: "ƒ", tone: "fn" }; // Function
		case 13: return { short: "v", tone: "var" }; // Variable
		case 14: return { short: "k", tone: "var" }; // Constant
		case 2: case 3: case 4: return { short: "N", tone: "other" }; // Module / Namespace / Package
		case 22: return { short: "e", tone: "var" }; // EnumMember
		case 23: return { short: "S", tone: "type" }; // Struct
		case 26: return { short: "T", tone: "type" }; // TypeParameter
		default: return { short: "·", tone: "other" };
	}
}
