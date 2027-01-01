import { createHash } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { basename, extname, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isRealPathInWorkspace, workspacePath } from "../files-service.js";
import { resolvePythonInterpreter } from "../python-env.js";
import {
	buildPythonLspSettings,
	findPythonProjectConfig,
	spawnPythonLsp,
} from "./engines/python.js";
import {
	findTypeScriptProjectConfig,
	hasTypeScriptProjectConfig,
	spawnTypeScriptLsp,
	TYPESCRIPT_ENGINE_LABEL,
} from "./engines/typescript.js";
import { ExternalTokenStore } from "./external-tokens.js";
import {
	applyLspTextEdits,
	detectFormattingOptions,
	formatJsonDocument,
	formatPlainCodeWhitespace,
	formatPythonFallback,
	tryExternalPythonFormatter,
	type LspTextEdit,
} from "./format.js";
import { LspConnection, LspRequestAbortedError } from "./lsp-connection.js";
import type {
	ExternalDocumentPayload,
	LanguageDiagnostics,
	LanguageHover,
	LanguageId,
	LanguageLocation,
	LanguagePoolEntry,
	LanguageQueryResult,
	LanguageServerState,
	LanguageStatus,
	LanguageSymbol,
	LanguageWorkspaceSymbol,
	OverlayInput,
	TextRange,
} from "./types.js";

const DEFAULT_MAX_SERVERS = 3;
const IDLE_TIMEOUT_ACTIVE_MS = 10 * 60 * 1000;
const IDLE_TIMEOUT_INACTIVE_MS = 2 * 60 * 1000;
const OVERLAY_IDLE_MS = 30_000;
const REAPER_INTERVAL_MS = 60_000;

const TS_EXTENSIONS = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"]);
const PY_EXTENSIONS = new Set([".py", ".pyi"]);
const MAX_OPENED_DISK_DOCS = 32;

export function languageForPath(filePath: string): LanguageId | null {
	const ext = extname(filePath).toLowerCase();
	if (TS_EXTENSIONS.has(ext)) return "typescript";
	if (PY_EXTENSIONS.has(ext)) return "python";
	return null;
}

function lspLanguageIdForPath(filePath: string): string {
	const ext = extname(filePath).toLowerCase();
	switch (ext) {
		case ".tsx": return "typescriptreact";
		case ".jsx": return "javascriptreact";
		case ".js":
		case ".mjs":
		case ".cjs": return "javascript";
		case ".py":
		case ".pyi": return "python";
		default: return "typescript";
	}
}

export function canonicalWorkspaceDir(cwd: string): string {
	try {
		return realpathSync(cwd);
	} catch {
		return resolve(cwd);
	}
}

export function absPathToUri(absPath: string): string {
	return pathToFileURL(absPath).href;
}

export function uriToAbsPath(uri: string): string | null {
	if (!uri.startsWith("file://")) return null;
	try {
		return fileURLToPath(uri);
	} catch {
		return null;
	}
}

function isInsideCanonicalDir(absPath: string, canonicalDir: string): boolean {
	let real: string;
	try {
		real = realpathSync(absPath);
	} catch {
		real = resolve(absPath);
	}
	const rel = relative(canonicalDir, real);
	return rel === "" || (!rel.startsWith("..") && !rel.startsWith(sep) && !/^[A-Za-z]:/.test(rel));
}

function sha256(text: string): string {
	return createHash("sha256").update(text, "utf8").digest("hex");
}

interface OverlayEntry {
	clientId: string;
	uri: string;
	hash: string;
	text: string;
	version: number;
	timer: NodeJS.Timeout;
}

interface QueuedTask<T> {
	cancelKey?: string;
	abortController: AbortController;
	run: (signal: AbortSignal) => Promise<T>;
	resolve: (value: T) => void;
	reject: (err: Error) => void;
}

interface OpenedDiskDoc {
	mtimeMs: number;
	size: number;
	version: number;
	lastUsed: number;
}

interface ServerInstance {
	key: string;
	cwd: string;
	language: LanguageId;
	engineLabel?: string;
	pythonPath?: string | null;
	state: LanguageServerState;
	incompleteConfig: boolean;
	message?: string;
	connection: LspConnection | null;
	startPromise: Promise<LspConnection> | null;
	lastUsed: number;
	overlays: Map<string, OverlayEntry>;
	openedDiskDocs: Map<string, OpenedDiskDoc>;
	queue: QueuedTask<unknown>[];
	running: QueuedTask<unknown> | null;
}

interface LspPosition { line: number; character: number }
interface LspRange { start: LspPosition; end: LspPosition }
interface LspLocation { uri: string; range: LspRange }
interface LspLocationLink {
	originSelectionRange?: LspRange;
	targetUri: string;
	targetRange: LspRange;
	targetSelectionRange?: LspRange;
}
interface LspDocumentSymbol {
	name: string;
	detail?: string;
	kind: number;
	range: LspRange;
	selectionRange: LspRange;
	children?: LspDocumentSymbol[];
}
interface LspSymbolInformation {
	name: string;
	kind: number;
	containerName?: string;
	location: LspLocation;
}

function fromLspRange(range: LspRange): TextRange {
	return {
		line: range.start.line + 1,
		col: range.start.character + 1,
		endLine: range.end.line + 1,
		endCol: range.end.character + 1,
	};
}

function formatHoverContents(contents: unknown): string {
	if (!contents) return "";
	if (typeof contents === "string") return contents;
	if (Array.isArray(contents)) {
		return contents.map(formatHoverContents).filter(Boolean).join("\n\n");
	}
	if (typeof contents === "object") {
		const obj = contents as { kind?: string; value?: string; language?: string };
		if (typeof obj.value === "string") {
			if (typeof obj.language === "string") {
				return `\`\`\`${obj.language}\n${obj.value}\n\`\`\``;
			}
			return obj.value;
		}
	}
	return "";
}

function mapDocumentSymbols(raw: unknown): LanguageSymbol[] {
	if (!Array.isArray(raw)) return [];
	const out: LanguageSymbol[] = [];
	for (const item of raw) {
		if (!item || typeof item !== "object") continue;
		if ("selectionRange" in item && "range" in item) {
			const sym = item as LspDocumentSymbol;
			out.push({
				name: sym.name,
				detail: sym.detail,
				kind: sym.kind,
				...fromLspRange(sym.range),
				selectionLine: sym.selectionRange.start.line + 1,
				selectionCol: sym.selectionRange.start.character + 1,
				...(sym.children?.length ? { children: mapDocumentSymbols(sym.children) } : {}),
			});
		} else if ("location" in item) {
			const info = item as LspSymbolInformation;
			const range = fromLspRange(info.location.range);
			out.push({
				name: info.name,
				detail: info.containerName,
				kind: info.kind,
				...range,
				selectionLine: range.line,
				selectionCol: range.col,
			});
		}
	}
	return out;
}

export interface LanguageManagerOptions {
	dataDir?: string;
	pkgRoot?: string;
	maxServers?: number;
	idleTimeoutActiveMs?: number;
	idleTimeoutInactiveMs?: number;
	getActiveWorkspaces?: () => ReadonlySet<string>;
}

export class LanguageManager {
	private instances = new Map<string, ServerInstance>();
	private readonly tokens: ExternalTokenStore;
	private readonly maxServers: number;
	private readonly idleActiveMs: number;
	private readonly idleInactiveMs: number;
	private readonly pkgRoot?: string;
	private readonly getActiveWorkspaces?: () => ReadonlySet<string>;
	private reaper: NodeJS.Timeout;
	private disposed = false;

	constructor(options: LanguageManagerOptions = {}) {
		this.tokens = new ExternalTokenStore(options.dataDir);
		this.pkgRoot = options.pkgRoot;
		const envMax = Number.parseInt(process.env.LITE_IDE_LSP_MAX_SERVERS ?? "", 10);
		this.maxServers = Math.max(1, options.maxServers ?? (Number.isFinite(envMax) && envMax > 0 ? envMax : DEFAULT_MAX_SERVERS));
		this.idleActiveMs = options.idleTimeoutActiveMs ?? IDLE_TIMEOUT_ACTIVE_MS;
		this.idleInactiveMs = options.idleTimeoutInactiveMs ?? IDLE_TIMEOUT_INACTIVE_MS;
		this.getActiveWorkspaces = options.getActiveWorkspaces;
		this.reaper = setInterval(() => void this.reapIdle(), REAPER_INTERVAL_MS);
		this.reaper.unref();
	}

	private engineLabel(language: LanguageId, inst?: ServerInstance): string {
		if (inst?.engineLabel) return inst.engineLabel;
		if (language === "typescript") return TYPESCRIPT_ENGINE_LABEL;
		if (language === "python") return "Pyright";
		return language;
	}

	private configFileFor(canonicalCwd: string, language: LanguageId): string | null {
		if (language === "typescript") return findTypeScriptProjectConfig(canonicalCwd);
		if (language === "python") return findPythonProjectConfig(canonicalCwd);
		return null;
	}

	private resolveLanguage(cwd: string, relPath?: string, workspaceFallback = false): LanguageId | null {
		if (relPath) {
			const fileLang = languageForPath(relPath);
			if (fileLang) return fileLang;
			if (!workspaceFallback) return null;
		}
		return this.detectWorkspaceLanguage(cwd);
	}

	getStatus(cwd: string, relPath?: string, workspaceFallback = false): LanguageStatus {
		const language = this.resolveLanguage(cwd, relPath, workspaceFallback);
		if (!language) {
			return { supported: false, language: null, state: "unsupported" };
		}
		const canonicalCwd = canonicalWorkspaceDir(cwd);
		const instance = this.instances.get(this.instanceKey(canonicalCwd, language));
		const configFile = this.configFileFor(canonicalCwd, language);
		const incompleteConfig = language === "typescript" ? configFile === null : false;
		const engine = this.engineLabel(language, instance);
		if (!instance) {
			return { supported: true, language, state: "idle", engine, configFile, incompleteConfig, overlayCount: 0 };
		}
		return {
			supported: true,
			language,
			state: instance.state,
			engine,
			pid: instance.connection && !instance.connection.isClosed ? instance.connection.pid : undefined,
			configFile,
			incompleteConfig: instance.incompleteConfig,
			overlayCount: instance.overlays.size,
			...(instance.message ? { message: instance.message } : {}),
			canRetry: instance.state === "failed" || instance.state === "missing",
		};
	}

	getDiagnostics(cwd: string, latencyMs?: number): LanguageDiagnostics {
		const canonicalCwd = canonicalWorkspaceDir(cwd);
		const now = Date.now();
		const servers: LanguagePoolEntry[] = [];
		for (const inst of this.instances.values()) {
			if (inst.cwd !== canonicalCwd) continue;
			const livePid = inst.connection && !inst.connection.isClosed ? inst.connection.pid : undefined;
			servers.push({
				language: inst.language,
				engine: this.engineLabel(inst.language, inst),
				state: inst.state,
				...(livePid !== undefined ? { pid: livePid } : {}),
				configFile: this.configFileFor(canonicalCwd, inst.language),
				overlayCount: inst.overlays.size,
				idleSeconds: Math.max(0, Math.floor((now - inst.lastUsed) / 1000)),
				...(inst.message ? { message: inst.message } : {}),
			});
		}
		return {
			activeServers: this.activeServerCount(),
			maxServers: this.maxServers,
			...(latencyMs !== undefined ? { latencyMs } : {}),
			servers,
		};
	}

	async probe(cwd: string, relPath?: string, workspaceFallback = false): Promise<{ status: LanguageStatus; diagnostics: LanguageDiagnostics }> {
		const language = this.resolveLanguage(cwd, relPath, workspaceFallback);
		if (!language) {
			return {
				status: { supported: false, language: null, state: "unsupported" },
				diagnostics: this.getDiagnostics(cwd),
			};
		}
		const canonicalCwd = canonicalWorkspaceDir(cwd);
		const startedAt = Date.now();
		try {
			const conn = await this.ensureServer(canonicalCwd, language);
			// Lightweight live round-trip to verify the LSP responds right now.
			await conn.request("workspace/symbol", { query: "" }, { timeoutMs: 10_000 }).catch(() => null);
			const latencyMs = Math.max(1, Date.now() - startedAt);
			return {
				status: this.getStatus(canonicalCwd, relPath, workspaceFallback),
				diagnostics: this.getDiagnostics(canonicalCwd, latencyMs),
			};
		} catch {
			return {
				status: this.getStatus(canonicalCwd, relPath, workspaceFallback),
				diagnostics: this.getDiagnostics(canonicalCwd),
			};
		}
	}

	detectWorkspaceLanguage(cwd: string): LanguageId | null {
		const canonicalCwd = canonicalWorkspaceDir(cwd);
		for (const inst of this.instances.values()) {
			if (inst.cwd === canonicalCwd && (inst.state === "ready" || inst.state === "starting")) {
				return inst.language;
			}
		}
		if (
			existsSync(resolve(canonicalCwd, "tsconfig.json")) ||
			existsSync(resolve(canonicalCwd, "jsconfig.json")) ||
			existsSync(resolve(canonicalCwd, "package.json"))
		) {
			return "typescript";
		}
		if (findPythonProjectConfig(canonicalCwd)) {
			return "python";
		}
		return null;
	}

	/** Update the active Python interpreter for a workspace and notify any live Pyright instance. */
	setPythonInterpreter(cwd: string, pythonPath: string | null): void {
		const canonicalCwd = canonicalWorkspaceDir(cwd);
		const inst = this.instances.get(this.instanceKey(canonicalCwd, "python"));
		if (!inst) return;
		inst.pythonPath = pythonPath;
		if (inst.connection && !inst.connection.isClosed && inst.state === "ready") {
			inst.connection.notify("workspace/didChangeConfiguration", {
				settings: { python: buildPythonLspSettings(pythonPath) },
			});
		}
	}

	async retry(cwd: string, relPath?: string, workspaceFallback = false): Promise<LanguageStatus> {
		const language = this.resolveLanguage(cwd, relPath, workspaceFallback);
		if (!language) return { supported: false, language: null, state: "unsupported" };
		const canonicalCwd = canonicalWorkspaceDir(cwd);
		const key = this.instanceKey(canonicalCwd, language);
		const existing = this.instances.get(key);
		if (existing) {
			await this.shutdownInstance(existing);
			this.instances.delete(key);
		}
		try {
			await this.ensureServer(canonicalCwd, language);
		} catch {
			// Status reflects failure details.
		}
		return this.getStatus(canonicalCwd, relPath, workspaceFallback);
	}

	async definition(params: {
		clientId: string;
		cwd: string;
		path?: string;
		token?: string;
		line: number;
		col: number;
		overlay?: OverlayInput;
		signal?: AbortSignal;
	}): Promise<LanguageQueryResult<{ locations: LanguageLocation[] }>> {
		const target = this.resolveTarget(params.clientId, params.cwd, params.path, params.token);
		if (!target) return { ok: false, error: "Unsupported or invalid target" };
		return this.runInstanceQuery(target.canonicalCwd, target.language, {
			clientId: params.clientId,
			overlay: target.kind === "workspace" ? params.overlay : undefined,
			targetDoc: { uri: target.uri, absPath: target.absPath },
			signal: params.signal,
			run: async (conn, signal) => {
				const raw = await conn.request("textDocument/definition", {
					textDocument: { uri: target.uri },
					position: { line: Math.max(0, params.line - 1), character: Math.max(0, params.col - 1) },
				}, { signal, timeoutMs: 20_000 });
				const locations = await this.normalizeLocations(params.clientId, target.canonicalCwd, raw, true);
				return { locations };
			},
		});
	}

	async references(params: {
		clientId: string;
		cwd: string;
		path?: string;
		token?: string;
		line: number;
		col: number;
		includeDeclaration?: boolean;
		overlay?: OverlayInput;
		signal?: AbortSignal;
	}): Promise<LanguageQueryResult<{ locations: LanguageLocation[] }>> {
		const target = this.resolveTarget(params.clientId, params.cwd, params.path, params.token);
		if (!target) return { ok: false, error: "Unsupported or invalid target" };
		return this.runInstanceQuery(target.canonicalCwd, target.language, {
			clientId: params.clientId,
			overlay: target.kind === "workspace" ? params.overlay : undefined,
			targetDoc: { uri: target.uri, absPath: target.absPath },
			signal: params.signal,
			run: async (conn, signal) => {
				const raw = await conn.request("textDocument/references", {
					textDocument: { uri: target.uri },
					position: { line: Math.max(0, params.line - 1), character: Math.max(0, params.col - 1) },
					context: { includeDeclaration: params.includeDeclaration ?? true },
				}, { signal, timeoutMs: 30_000 });
				const locations = await this.normalizeLocations(params.clientId, target.canonicalCwd, raw, true);
				return { locations };
			},
		});
	}

	async hover(params: {
		clientId: string;
		cwd: string;
		path?: string;
		token?: string;
		line: number;
		col: number;
		overlay?: OverlayInput;
		signal?: AbortSignal;
	}): Promise<LanguageQueryResult<{ hover: LanguageHover | null }>> {
		const target = this.resolveTarget(params.clientId, params.cwd, params.path, params.token);
		if (!target) return { ok: false, error: "Unsupported or invalid target" };
		return this.runInstanceQuery(target.canonicalCwd, target.language, {
			clientId: params.clientId,
			cancelKey: `hover:${params.clientId}`,
			overlay: target.kind === "workspace" ? params.overlay : undefined,
			targetDoc: { uri: target.uri, absPath: target.absPath },
			signal: params.signal,
			run: async (conn, signal) => {
				const raw = await conn.request<{ contents?: unknown; range?: LspRange } | null>("textDocument/hover", {
					textDocument: { uri: target.uri },
					position: { line: Math.max(0, params.line - 1), character: Math.max(0, params.col - 1) },
				}, { signal, timeoutMs: 12_000 });
				if (!raw) return { hover: null };
				const markdown = formatHoverContents(raw.contents).trim();
				if (!markdown) return { hover: null };
				return {
					hover: {
						markdown,
						...(raw.range ? { range: fromLspRange(raw.range) } : {}),
					},
				};
			},
		});
	}

	async documentSymbols(params: {
		clientId: string;
		cwd: string;
		path?: string;
		token?: string;
		overlay?: OverlayInput;
		signal?: AbortSignal;
	}): Promise<LanguageQueryResult<{ symbols: LanguageSymbol[] }>> {
		const target = this.resolveTarget(params.clientId, params.cwd, params.path, params.token);
		if (!target) return { ok: false, error: "Unsupported or invalid target" };
		return this.runInstanceQuery(target.canonicalCwd, target.language, {
			clientId: params.clientId,
			cancelKey: `symbols:${params.clientId}:${target.uri}`,
			overlay: target.kind === "workspace" ? params.overlay : undefined,
			targetDoc: { uri: target.uri, absPath: target.absPath },
			signal: params.signal,
			run: async (conn, signal) => {
				const raw = await conn.request("textDocument/documentSymbol", {
					textDocument: { uri: target.uri },
				}, { signal, timeoutMs: 15_000 });
				return { symbols: mapDocumentSymbols(raw) };
			},
		});
	}

	async workspaceSymbols(params: {
		clientId: string;
		cwd: string;
		query: string;
		activePath?: string;
		signal?: AbortSignal;
	}): Promise<LanguageQueryResult<{ symbols: LanguageWorkspaceSymbol[] }>> {
		const canonicalCwd = canonicalWorkspaceDir(params.cwd);
		const language = (params.activePath ? languageForPath(params.activePath) : null) ?? this.detectWorkspaceLanguage(canonicalCwd);
		if (!language) {
			return {
				ok: true,
				symbols: [],
				status: { supported: false, language: null, state: "unsupported" },
			};
		}
		return this.runInstanceQuery(canonicalCwd, language, {
			clientId: params.clientId,
			cancelKey: `ws-symbols:${params.clientId}`,
			signal: params.signal,
			run: async (conn, signal) => {
				const raw = await conn.request("workspace/symbol", { query: params.query }, { signal, timeoutMs: 15_000 });
				const symbols: LanguageWorkspaceSymbol[] = [];
				if (Array.isArray(raw)) {
					for (const item of raw.slice(0, 120)) {
						if (!item || typeof item !== "object" || !("location" in item)) continue;
						const info = item as LspSymbolInformation;
						const mapped = await this.normalizeLocations(params.clientId, canonicalCwd, [info.location], false);
						if (!mapped.length) continue;
						symbols.push({
							name: info.name,
							containerName: info.containerName || undefined,
							kind: info.kind,
							location: mapped[0],
						});
					}
				}
				return { symbols };
			},
		});
	}

	async formatDocument(params: {
		clientId: string;
		cwd: string;
		path: string;
		text: string;
		signal?: AbortSignal;
	}): Promise<LanguageQueryResult<{ formatted: boolean; text: string }>> {
		const canonicalCwd = canonicalWorkspaceDir(params.cwd);
		const wp = workspacePath(canonicalCwd, params.path);
		if (!wp || !isRealPathInWorkspace(canonicalCwd, wp.abs)) {
			return { ok: false, error: "Invalid path" };
		}
		const ext = extname(wp.abs).toLowerCase();
		if (ext === ".json" || ext === ".jsonc") {
			return { ok: true, ...formatJsonDocument(params.text, wp.rel) };
		}
		if (ext === ".md" || ext === ".markdown") {
			return { ok: true, formatted: false, text: params.text };
		}
		if (TS_EXTENSIONS.has(ext)) {
			let realAbs = wp.abs;
			try { realAbs = realpathSync(wp.abs); } catch { /* ignore */ }
			const uri = absPathToUri(realAbs);
			const opts = detectFormattingOptions(params.text, wp.rel);
			const result = await this.runInstanceQuery(canonicalCwd, "typescript", {
				clientId: params.clientId,
				cancelKey: `format:${params.clientId}:${uri}`,
				overlay: { path: wp.rel, dirty: true, text: params.text },
				signal: params.signal,
				run: async (conn, signal) => {
					try {
						const raw = await conn.request<LspTextEdit[] | null>("textDocument/formatting", {
							textDocument: { uri },
							options: {
								tabSize: opts.tabSize,
								insertSpaces: opts.insertSpaces,
								trimTrailingWhitespace: true,
								insertFinalNewline: true,
							},
						}, { signal, timeoutMs: 3500 });
						let next = Array.isArray(raw) && raw.length > 0 ? applyLspTextEdits(params.text, raw) : params.text;
						if (next && !next.endsWith("\n")) next = `${next}${opts.eol}`;
						return { formatted: next !== params.text, text: next };
					} finally {
						const inst = this.instances.get(this.instanceKey(canonicalCwd, "typescript"));
						if (inst) this.closeOverlay(inst, uri);
					}
				},
			});
			if (result.ok) return result;
			return { ok: true, ...formatPlainCodeWhitespace(params.text, wp.rel) };
		}
		if (PY_EXTENSIONS.has(ext)) {
			const extFormatted = await tryExternalPythonFormatter(canonicalCwd, wp.rel, params.text, params.signal);
			if (extFormatted !== null) {
				return { ok: true, formatted: extFormatted !== params.text, text: extFormatted };
			}
			return { ok: true, ...formatPythonFallback(params.text) };
		}
		return { ok: true, ...formatPlainCodeWhitespace(params.text, wp.rel) };
	}

	async readExternalDocument(clientId: string, cwd: string, token: string): Promise<ExternalDocumentPayload | null> {
		return this.tokens.read(clientId, cwd, token);
	}

	notifyClose(clientId: string, cwd: string, relPath: string): void {
		const canonicalCwd = canonicalWorkspaceDir(cwd);
		const wp = workspacePath(canonicalCwd, relPath);
		if (!wp) return;
		const uri = absPathToUri(wp.abs);
		for (const inst of this.instances.values()) {
			if (inst.cwd !== canonicalCwd) continue;
			const overlay = inst.overlays.get(uri);
			if (overlay && overlay.clientId === clientId) {
				this.closeOverlay(inst, uri);
			}
		}
	}

	notifyFilesChanged(cwd: string, relOrAbsPaths?: string[]): void {
		const canonicalCwd = canonicalWorkspaceDir(cwd);
		const changes: { uri: string; type: number }[] = [];
		if (relOrAbsPaths && relOrAbsPaths.length > 0) {
			for (const p of relOrAbsPaths) {
				const abs = p.startsWith(sep) || /^[A-Za-z]:[\\/]/.test(p) ? p : resolve(canonicalCwd, p);
				const uri = absPathToUri(abs);
				changes.push({ uri, type: existsSync(abs) ? 2 : 3 });
			}
		} else {
			changes.push({ uri: absPathToUri(canonicalCwd), type: 2 });
		}

		for (const inst of this.instances.values()) {
			if (inst.cwd !== canonicalCwd || !inst.connection || inst.connection.isClosed) continue;
			for (const change of changes) {
				if (inst.overlays.has(change.uri)) {
					this.closeOverlay(inst, change.uri);
				}
				if (inst.openedDiskDocs.has(change.uri)) {
					inst.openedDiskDocs.delete(change.uri);
					inst.connection.notify("textDocument/didClose", { textDocument: { uri: change.uri } });
				}
			}
			inst.connection.notify("workspace/didChangeWatchedFiles", { changes });
		}
	}

	evictClient(clientId: string): void {
		this.tokens.evictClient(clientId);
		for (const inst of this.instances.values()) {
			for (const [uri, overlay] of [...inst.overlays.entries()]) {
				if (overlay.clientId === clientId) {
					this.closeOverlay(inst, uri);
				}
			}
		}
	}

	evictWorkspace(clientId: string, cwd: string): void {
		this.tokens.evictWorkspace(clientId, cwd);
		const canonicalCwd = canonicalWorkspaceDir(cwd);
		for (const inst of this.instances.values()) {
			if (inst.cwd !== canonicalCwd) continue;
			for (const [uri, overlay] of [...inst.overlays.entries()]) {
				if (overlay.clientId === clientId) {
					this.closeOverlay(inst, uri);
				}
			}
		}
	}

	async dispose(): Promise<void> {
		if (this.disposed) return;
		this.disposed = true;
		clearInterval(this.reaper);
		const list = [...this.instances.values()];
		this.instances.clear();
		await Promise.allSettled(list.map(inst => this.shutdownInstance(inst)));
	}

	/** Exposed for diagnostics & unit tests. */
	activeServerCount(): number {
		let count = 0;
		for (const inst of this.instances.values()) {
			if (inst.connection && !inst.connection.isClosed) count++;
		}
		return count;
	}

	private instanceKey(canonicalCwd: string, language: LanguageId): string {
		return `${language}\0${canonicalCwd}`;
	}

	private resolveTarget(
		clientId: string,
		cwd: string,
		relPath?: string,
		token?: string,
	): { kind: "workspace" | "external"; canonicalCwd: string; absPath: string; uri: string; language: LanguageId } | null {
		const canonicalCwd = canonicalWorkspaceDir(cwd);
		if (token) {
			const entry = this.tokens.resolveToken(clientId, canonicalCwd, token);
			if (!entry) return null;
			const language = languageForPath(entry.absPath);
			if (!language) return null;
			return {
				kind: "external",
				canonicalCwd,
				absPath: entry.absPath,
				uri: absPathToUri(entry.absPath),
				language,
			};
		}
		if (!relPath) return null;
		const wp = workspacePath(canonicalCwd, relPath);
		if (!wp || !isRealPathInWorkspace(canonicalCwd, wp.abs)) return null;
		const language = languageForPath(wp.abs);
		if (!language) return null;
		let realAbs = wp.abs;
		try { realAbs = realpathSync(wp.abs); } catch { /* unsaved or new file */ }
		return {
			kind: "workspace",
			canonicalCwd,
			absPath: realAbs,
			uri: absPathToUri(realAbs),
			language,
		};
	}

	private async runInstanceQuery<T>(
		canonicalCwd: string,
		language: LanguageId,
		options: {
			clientId: string;
			cancelKey?: string;
			overlay?: OverlayInput;
			targetDoc?: { uri: string; absPath: string };
			signal?: AbortSignal;
			run: (conn: LspConnection, signal: AbortSignal) => Promise<T>;
		},
	): Promise<LanguageQueryResult<T>> {
		if (this.disposed) return { ok: false, error: "Language manager disposed" };
		let instance: ServerInstance;
		try {
			instance = await this.getOrCreateInstance(canonicalCwd, language);
		} catch (err) {
			return {
				ok: false,
				error: err instanceof Error ? err.message : String(err),
				status: this.getStatus(canonicalCwd),
			};
		}

		// Pre-check overlay cache BEFORE enqueueing so missing dirty text fails fast with needText.
		const overlayCheck = this.prepareOverlaySpec(instance, options.clientId, canonicalCwd, options.overlay);
		if (overlayCheck?.kind === "needText") {
			return { ok: false, needText: true, path: overlayCheck.path };
		}
		if (overlayCheck?.kind === "invalid") {
			return { ok: false, error: "Invalid overlay path" };
		}

		try {
			const result = await this.enqueue<T>(instance, options.cancelKey, options.signal, async (signal) => {
				const conn = await this.ensureServer(canonicalCwd, language);
				instance.lastUsed = Date.now();
				this.applyOverlayIsolation(instance, conn, options.clientId, overlayCheck);
				if (language === "python" && options.targetDoc && !instance.overlays.has(options.targetDoc.uri)) {
					await this.ensureDiskDocOpen(instance, conn, options.targetDoc.uri, options.targetDoc.absPath);
				}
				return options.run(conn, signal);
			});
			return {
				ok: true,
				status: this.instanceToStatus(instance),
				...result,
			};
		} catch (err) {
			if (err instanceof LspRequestAbortedError) {
				return { ok: false, error: err.message, status: this.instanceToStatus(instance) };
			}
			return {
				ok: false,
				error: err instanceof Error ? err.message : String(err),
				status: this.instanceToStatus(instance),
			};
		}
	}

	private prepareOverlaySpec(
		instance: ServerInstance,
		clientId: string,
		canonicalCwd: string,
		overlay?: OverlayInput,
	): { kind: "clear"; uri: string } | { kind: "sync"; uri: string; relPath: string; hash: string; text: string } | { kind: "needText"; path: string } | { kind: "invalid" } | null {
		if (!overlay) return null;
		const wp = workspacePath(canonicalCwd, overlay.path);
		if (!wp || !isRealPathInWorkspace(canonicalCwd, wp.abs)) return { kind: "invalid" };
		let realAbs = wp.abs;
		try { realAbs = realpathSync(wp.abs); } catch { /* ignore */ }
		const uri = absPathToUri(realAbs);
		if (!overlay.dirty) {
			return { kind: "clear", uri };
		}
		const existing = instance.overlays.get(uri);
		if (overlay.text !== undefined) {
			const hash = overlay.hash || sha256(overlay.text);
			return { kind: "sync", uri, relPath: wp.rel, hash, text: overlay.text };
		}
		if (existing && existing.clientId === clientId && overlay.hash && existing.hash === overlay.hash) {
			return { kind: "sync", uri, relPath: wp.rel, hash: existing.hash, text: existing.text };
		}
		return { kind: "needText", path: overlay.path };
	}

	/**
	 * Guarantee leak-free overlay semantics:
	 * 1. Close every overlay belonging to ANY other client so concurrent windows never read each other's drafts.
	 * 2. If the active query says `dirty: false`, close our overlay so disk is authoritative.
	 * 3. If `dirty: true`, sync `didOpen`/`didChange` and arm a 30s idle auto-close timer.
	 */
	private applyOverlayIsolation(
		instance: ServerInstance,
		conn: LspConnection,
		clientId: string,
		spec: { kind: "clear"; uri: string } | { kind: "sync"; uri: string; relPath: string; hash: string; text: string } | null,
	): void {
		for (const [uri, entry] of [...instance.overlays.entries()]) {
			if (entry.clientId !== clientId) {
				this.closeOverlay(instance, uri);
			}
		}
		if (!spec) return;
		if (spec.kind === "clear") {
			if (instance.overlays.has(spec.uri)) this.closeOverlay(instance, spec.uri);
			return;
		}
		const existing = instance.overlays.get(spec.uri);
		if (existing && existing.clientId === clientId && existing.hash === spec.hash) {
			clearTimeout(existing.timer);
			existing.timer = setTimeout(() => this.closeOverlay(instance, spec.uri), OVERLAY_IDLE_MS);
			existing.timer.unref();
			return;
		}
		if (existing) {
			clearTimeout(existing.timer);
			const nextVersion = existing.version + 1;
			conn.notify("textDocument/didChange", {
				textDocument: { uri: spec.uri, version: nextVersion },
				contentChanges: [{ text: spec.text }],
			});
			existing.hash = spec.hash;
			existing.text = spec.text;
			existing.version = nextVersion;
			existing.timer = setTimeout(() => this.closeOverlay(instance, spec.uri), OVERLAY_IDLE_MS);
			existing.timer.unref();
			return;
		}
		if (instance.openedDiskDocs.has(spec.uri)) {
			instance.openedDiskDocs.delete(spec.uri);
			conn.notify("textDocument/didClose", { textDocument: { uri: spec.uri } });
		}
		conn.notify("textDocument/didOpen", {
			textDocument: {
				uri: spec.uri,
				languageId: lspLanguageIdForPath(spec.relPath),
				version: 1,
				text: spec.text,
			},
		});
		const timer = setTimeout(() => this.closeOverlay(instance, spec.uri), OVERLAY_IDLE_MS);
		timer.unref();
		instance.overlays.set(spec.uri, {
			clientId,
			uri: spec.uri,
			hash: spec.hash,
			text: spec.text,
			version: 1,
			timer,
		});
	}

	private closeOverlay(instance: ServerInstance, uri: string): void {
		const entry = instance.overlays.get(uri);
		if (!entry) return;
		clearTimeout(entry.timer);
		instance.overlays.delete(uri);
		if (instance.connection && !instance.connection.isClosed) {
			instance.connection.notify("textDocument/didClose", { textDocument: { uri } });
		}
	}

	/**
	 * Pyright requires `textDocument/didOpen` before answering hover/definition/references/symbols.
	 * Keep a small LRU of opened clean disk files synchronized with on-disk `mtimeMs` & `size`.
	 */
	private async ensureDiskDocOpen(
		instance: ServerInstance,
		conn: LspConnection,
		uri: string,
		absPath: string,
	): Promise<void> {
		let st: { mtimeMs: number; size: number };
		try {
			st = await stat(absPath);
		} catch {
			return;
		}
		const existing = instance.openedDiskDocs.get(uri);
		if (existing && existing.mtimeMs === st.mtimeMs && existing.size === st.size) {
			existing.lastUsed = Date.now();
			return;
		}
		let text: string;
		try {
			text = await readFile(absPath, "utf8");
		} catch {
			return;
		}
		if (existing) {
			const nextVersion = existing.version + 1;
			conn.notify("textDocument/didChange", {
				textDocument: { uri, version: nextVersion },
				contentChanges: [{ text }],
			});
			existing.mtimeMs = st.mtimeMs;
			existing.size = st.size;
			existing.version = nextVersion;
			existing.lastUsed = Date.now();
			return;
		}
		if (instance.openedDiskDocs.size >= MAX_OPENED_DISK_DOCS) {
			let oldestUri: string | null = null;
			let oldestTime = Infinity;
			for (const [docUri, doc] of instance.openedDiskDocs) {
				if (doc.lastUsed < oldestTime) {
					oldestTime = doc.lastUsed;
					oldestUri = docUri;
				}
			}
			if (oldestUri) {
				instance.openedDiskDocs.delete(oldestUri);
				conn.notify("textDocument/didClose", { textDocument: { uri: oldestUri } });
			}
		}
		conn.notify("textDocument/didOpen", {
			textDocument: {
				uri,
				languageId: lspLanguageIdForPath(absPath),
				version: 1,
				text,
			},
		});
		instance.openedDiskDocs.set(uri, {
			mtimeMs: st.mtimeMs,
			size: st.size,
			version: 1,
			lastUsed: Date.now(),
		});
	}

	private enqueue<T>(
		instance: ServerInstance,
		cancelKey: string | undefined,
		externalSignal: AbortSignal | undefined,
		run: (signal: AbortSignal) => Promise<T>,
	): Promise<T> {
		if (cancelKey) {
			// Abort any earlier queued or running task with the same cancelKey.
			if (instance.running?.cancelKey === cancelKey) {
				instance.running.abortController.abort();
			}
			for (let i = instance.queue.length - 1; i >= 0; i--) {
				if (instance.queue[i].cancelKey === cancelKey) {
					const [removed] = instance.queue.splice(i, 1);
					removed.abortController.abort();
					removed.reject(new LspRequestAbortedError());
				}
			}
		}

		return new Promise<T>((resolve, reject) => {
			const abortController = new AbortController();
			if (externalSignal) {
				if (externalSignal.aborted) {
					reject(new LspRequestAbortedError());
					return;
				}
				externalSignal.addEventListener("abort", () => abortController.abort(), { once: true });
			}
			const task: QueuedTask<T> = { cancelKey, abortController, run, resolve, reject };
			instance.queue.push(task as QueuedTask<unknown>);
			void this.drainQueue(instance);
		});
	}

	private async drainQueue(instance: ServerInstance): Promise<void> {
		if (instance.running) return;
		while (instance.queue.length > 0) {
			const next = instance.queue.shift()!;
			if (next.abortController.signal.aborted) {
				next.reject(new LspRequestAbortedError());
				continue;
			}
			instance.running = next;
			try {
				const result = await next.run(next.abortController.signal);
				next.resolve(result);
			} catch (err) {
				next.reject(err instanceof Error ? err : new Error(String(err)));
			} finally {
				instance.running = null;
			}
		}
	}

	private async getOrCreateInstance(canonicalCwd: string, language: LanguageId): Promise<ServerInstance> {
		const key = this.instanceKey(canonicalCwd, language);
		let inst = this.instances.get(key);
		if (!inst) {
			inst = {
				key,
				cwd: canonicalCwd,
				language,
				state: "idle",
				incompleteConfig: language === "typescript" ? !hasTypeScriptProjectConfig(canonicalCwd) : false,
				connection: null,
				startPromise: null,
				lastUsed: Date.now(),
				overlays: new Map(),
				openedDiskDocs: new Map(),
				queue: [],
				running: null,
			};
			this.instances.set(key, inst);
		}
		return inst;
	}

	private async ensureServer(canonicalCwd: string, language: LanguageId): Promise<LspConnection> {
		const inst = await this.getOrCreateInstance(canonicalCwd, language);
		if (inst.connection && !inst.connection.isClosed && inst.state === "ready") {
			inst.lastUsed = Date.now();
			return inst.connection;
		}
		if (inst.startPromise) return inst.startPromise;

		await this.enforcePoolLimit(inst.key);
		inst.state = "starting";
		inst.message = undefined;
		inst.incompleteConfig = language === "typescript" ? !hasTypeScriptProjectConfig(canonicalCwd) : false;

		inst.startPromise = (async () => {
			try {
				if (language === "python" && inst.pythonPath === undefined) {
					const resolvedPy = await resolvePythonInterpreter(canonicalCwd);
					inst.pythonPath = resolvedPy?.path ?? null;
				}
				const spawned = await this.spawnEngine(canonicalCwd, language);
				inst.engineLabel = spawned.engineLabel;
				const conn = new LspConnection(
					spawned.child,
					(code, signal, stderr) => {
						for (const overlay of inst.overlays.values()) clearTimeout(overlay.timer);
						inst.overlays.clear();
						inst.openedDiskDocs.clear();
						if (inst.connection === conn) {
							inst.connection = null;
							if (!this.disposed && inst.state !== "idle") {
								inst.state = "failed";
								inst.message = stderr || `LSP exited (code=${code}, signal=${signal})`;
							}
						}
					},
					(method, params) => {
						if (method !== "workspace/configuration") return undefined;
						const items = (params as { items?: Array<{ section?: string }> } | undefined)?.items;
						if (!Array.isArray(items)) return [];
						if (language === "python") {
							const pyCfg = buildPythonLspSettings(inst.pythonPath);
							return items.map((item) => {
								if (item?.section === "python") return pyCfg;
								if (item?.section === "python.analysis") return pyCfg.analysis;
								return {};
							});
						}
						return items.map(() => ({}));
					},
				);
				inst.connection = conn;

				const rootUri = absPathToUri(canonicalCwd);
				await conn.request("initialize", {
					processId: process.pid,
					clientInfo: { name: "lite-ide", version: "0.1.0" },
					rootUri,
					rootPath: canonicalCwd,
					workspaceFolders: [{ uri: rootUri, name: basename(canonicalCwd) || canonicalCwd }],
					capabilities: {
						workspace: {
							workspaceFolders: true,
							configuration: true,
							didChangeWatchedFiles: { dynamicRegistration: false },
							symbol: { symbolKind: { valueSet: Array.from({ length: 26 }, (_, i) => i + 1) } },
						},
						textDocument: {
							synchronization: { dynamicRegistration: false, didSave: false },
							hover: { contentFormat: ["markdown", "plaintext"] },
							definition: { linkSupport: true },
							references: {},
							documentSymbol: { hierarchicalDocumentSymbolSupport: true },
							formatting: { dynamicRegistration: false },
						},
					},
				}, { timeoutMs: 25_000 });
				conn.notify("initialized", {});
				if (language === "python") {
					conn.notify("workspace/didChangeConfiguration", {
						settings: { python: buildPythonLspSettings(inst.pythonPath) },
					});
				}
				inst.state = "ready";
				inst.lastUsed = Date.now();
				return conn;
			} catch (err) {
				const msg = err instanceof Error ? err.message : String(err);
				inst.state = msg.includes("missing") ? "missing" : "failed";
				inst.message = msg;
				if (inst.connection) {
					const conn = inst.connection;
					inst.connection = null;
					await conn.shutdown(500).catch(() => {});
				}
				throw err;
			} finally {
				inst.startPromise = null;
			}
		})();

		return inst.startPromise;
	}

	private async spawnEngine(canonicalCwd: string, language: LanguageId) {
		if (language === "typescript") {
			return {
				child: await spawnTypeScriptLsp(canonicalCwd, this.pkgRoot),
				engineLabel: TYPESCRIPT_ENGINE_LABEL,
			};
		}
		if (language === "python") {
			return spawnPythonLsp(canonicalCwd, this.pkgRoot);
		}
		throw new Error(`Language server for ${language} is not configured`);
	}

	private async enforcePoolLimit(excludeKey: string): Promise<void> {
		const live = [...this.instances.values()].filter(
			inst => inst.key !== excludeKey && ((inst.connection && !inst.connection.isClosed) || inst.startPromise),
		);
		while (live.length >= this.maxServers) {
			live.sort((a, b) => a.lastUsed - b.lastUsed);
			const victim = live.shift();
			if (!victim) break;
			await this.shutdownInstance(victim);
		}
	}

	private async reapIdle(): Promise<void> {
		if (this.disposed) return;
		const now = Date.now();
		const activeCwds = this.getActiveWorkspaces
			? new Set([...this.getActiveWorkspaces()].map(canonicalWorkspaceDir))
			: null;
		for (const inst of [...this.instances.values()]) {
			if (!inst.connection || inst.connection.isClosed || inst.running || inst.queue.length > 0) continue;
			const ttl = activeCwds && !activeCwds.has(inst.cwd) ? this.idleInactiveMs : this.idleActiveMs;
			if (now - inst.lastUsed >= ttl) {
				await this.shutdownInstance(inst);
			}
		}
	}

	private async shutdownInstance(inst: ServerInstance): Promise<void> {
		for (const overlay of inst.overlays.values()) clearTimeout(overlay.timer);
		inst.overlays.clear();
		inst.openedDiskDocs.clear();
		for (const task of inst.queue.splice(0)) {
			task.abortController.abort();
			task.reject(new LspRequestAbortedError("Language server shutting down"));
		}
		const conn = inst.connection;
		inst.connection = null;
		inst.state = "idle";
		if (conn && !conn.isClosed) {
			await conn.shutdown(1500);
		}
	}

	private instanceToStatus(inst: ServerInstance): LanguageStatus {
		const configFile = this.configFileFor(inst.cwd, inst.language);
		return {
			supported: true,
			language: inst.language,
			state: inst.state,
			engine: this.engineLabel(inst.language, inst),
			pid: inst.connection && !inst.connection.isClosed ? inst.connection.pid : undefined,
			configFile,
			incompleteConfig: inst.incompleteConfig,
			overlayCount: inst.overlays.size,
			...(inst.message ? { message: inst.message } : {}),
			canRetry: inst.state === "failed" || inst.state === "missing",
		};
	}

	private async normalizeLocations(
		clientId: string,
		canonicalCwd: string,
		raw: unknown,
		includePreview: boolean,
	): Promise<LanguageLocation[]> {
		if (!raw) return [];
		const items = Array.isArray(raw) ? raw : [raw];
		const out: LanguageLocation[] = [];
		const lineCache = new Map<string, string[] | null>();
		const seen = new Set<string>();

		const readPreview = async (absPath: string, line1Based: number): Promise<string | undefined> => {
			if (!includePreview) return undefined;
			let lines = lineCache.get(absPath);
			if (lines === undefined) {
				try {
					const text = await readFile(absPath, "utf8");
					lines = text.split(/\r?\n/);
				} catch {
					lines = null;
				}
				lineCache.set(absPath, lines);
			}
			const row = lines?.[line1Based - 1];
			return row !== undefined ? row.trim().slice(0, 240) : undefined;
		};

		for (const item of items) {
			if (!item || typeof item !== "object") continue;
			let uri: string | undefined;
			let range: LspRange | undefined;
			if ("targetUri" in item) {
				const link = item as LspLocationLink;
				uri = link.targetUri;
				range = link.targetSelectionRange ?? link.targetRange;
			} else if ("uri" in item && "range" in item) {
				const loc = item as LspLocation;
				uri = loc.uri;
				range = loc.range;
			}
			if (!uri || !range) continue;
			const abs = uriToAbsPath(uri);
			if (!abs) continue;
			const mapped = fromLspRange(range);
			const dedupe = `${abs}:${mapped.line}:${mapped.col}:${mapped.endLine}:${mapped.endCol}`;
			if (seen.has(dedupe)) continue;
			seen.add(dedupe);

			if (isInsideCanonicalDir(abs, canonicalCwd)) {
				let realAbs = abs;
				try { realAbs = realpathSync(abs); } catch { /* ignore */ }
				const rel = relative(canonicalCwd, realAbs).replaceAll("\\", "/");
				const isVendorDir =
					rel === "node_modules" || rel.startsWith("node_modules/") || rel.includes("/node_modules/") ||
					rel === ".venv" || rel.startsWith(".venv/") || rel.includes("/.venv/") ||
					rel === "venv" || rel.startsWith("venv/") || rel.includes("/venv/") ||
					rel.includes("/site-packages/");
				if (!isVendorDir) {
					const preview = await readPreview(realAbs, mapped.line);
					out.push({
						kind: "workspace",
						path: rel,
						name: basename(realAbs),
						...mapped,
						...(preview !== undefined ? { preview } : {}),
					});
					continue;
				}
			}
			const issued = this.tokens.issue(clientId, canonicalCwd, abs);
			if (!issued) continue; // Silently drop sensitive / disallowed external paths.
			const preview = await readPreview(abs, mapped.line);
			out.push({
				kind: "external",
				token: issued.token,
				displayPath: issued.displayPath,
				name: issued.name,
				...mapped,
				...(preview !== undefined ? { preview } : {}),
			});
		}
		return out;
	}
}
