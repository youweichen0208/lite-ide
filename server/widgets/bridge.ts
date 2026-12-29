/**
 * Local socket Widget Bridge for external terminal agents (Claude Code, omp, pi, shell).
 *
 * Exposes the server's in-memory WidgetHub over a user-private local IPC channel
 * (mode-0600 Unix socket on POSIX, named pipe on Windows) without opening a network
 * port or ever exposing LITE_IDE_TOKEN. Each Workspace receives an isolated random
 * bridge token bound strictly to its canonical scopeRoot.
 */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { chmodSync, existsSync, realpathSync, rmSync } from "node:fs";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { WidgetHub } from "./hub.js";
import { assertWidgetHtml, assertWidgetName } from "./protocol.js";
import { assertWidgetStateOps } from "./state.js";
import type { WidgetEdit, WidgetStateOp } from "./types.js";

const ID_RE = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-5][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
const BRIDGE_IDLE_TIMEOUT_MS = 90_000;
const MAX_LINE_BYTES = 8 * 1024 * 1024;
const MAX_WAIT_MS = 60_000;

export type WidgetBridgeAction =
	| "list"
	| "make"
	| "read"
	| "write"
	| "edit"
	| "rename"
	| "rollback"
	| "delete"
	| "open"
	| "state"
	| "change_state"
	| "errors"
	| "frames"
	| "run";

interface BridgeRequest {
	id: string;
	token: string;
	action: WidgetBridgeAction;
	params?: Record<string, unknown>;
}

interface BridgeResponse {
	id: string;
	ok: boolean;
	result?: unknown;
	error?: string;
}

export interface WidgetBridgeOptions {
	hub: WidgetHub;
	dataDir: string;
	port: number;
	isQuiesced(): boolean;
	disposeWidgetAgent?(scopeRoot: string, widgetId: string): Promise<void>;
	socketPath?: string;
	/** Set false in pure unit tests that dispatch in-process without binding an OS socket. */
	listen?: boolean;
}

function canonicalScope(scopeRoot: string): string {
	try { return realpathSync.native(resolve(scopeRoot)); } catch { return resolve(scopeRoot); }
}

function defaultBridgePath(dataDir: string, port: number): string {
	if (process.platform === "win32") return `\\\\.\\pipe\\lite-ide-widgets-${port}-${process.pid}`;
	const preferred = join(dataDir, "lite-ide-widgets.sock");
	if (Buffer.byteLength(preferred, "utf8") < 100) return preferred;
	const hash = createHash("sha256").update(`${dataDir}:${port}`).digest("hex").slice(0, 12);
	const tmpBase = existsSync("/tmp") ? "/tmp" : tmpdir();
	return join(tmpBase, `lite-w-${hash}.sock`);
}

function requireWidgetId(value: unknown): string {
	if (typeof value !== "string" || !ID_RE.test(value)) throw new Error("Invalid widgetId");
	return value;
}

function optionalVersion(value: unknown): number | undefined {
	if (value === undefined) return undefined;
	if (!Number.isInteger(value) || (value as number) < 1) throw new Error("Invalid widget version");
	return value as number;
}

function requireEdits(value: unknown): WidgetEdit[] {
	if (!Array.isArray(value) || value.length < 1 || value.length > 100) {
		throw new Error("Widget edits must contain 1 to 100 replacements");
	}
	return value.map((entry) => {
		if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw new Error("Invalid widget edit");
		const item = entry as Record<string, unknown>;
		if (typeof item.old !== "string" || !item.old.length) throw new Error("Invalid edit old");
		if (typeof item.new !== "string") throw new Error("Invalid edit new");
		return { old: item.old, new: item.new };
	});
}

function requireStateOps(value: unknown): WidgetStateOp[] {
	assertWidgetStateOps(value);
	return value;
}

const MUTATING_ACTIONS = new Set<WidgetBridgeAction>([
	"make",
	"write",
	"edit",
	"rename",
	"rollback",
	"delete",
	"change_state",
]);

export class WidgetBridge {
	readonly socketPath: string;
	private readonly server: Server | null = null;
	private readonly scopeByToken = new Map<string, string>();
	private readonly tokenByScope = new Map<string, string>();
	private readonly sockets = new Set<Socket>();
	private closed = false;

	constructor(private readonly opts: WidgetBridgeOptions) {
		this.socketPath = opts.socketPath ?? defaultBridgePath(opts.dataDir, opts.port);
		if (opts.listen === false) return;
		if (process.platform !== "win32" && existsSync(this.socketPath)) {
			try { rmSync(this.socketPath); } catch { /* best-effort */ }
		}
		this.server = createServer((sock) => this.handleConnection(sock));
		this.server.on("error", (err: NodeJS.ErrnoException) => {
			console.warn(`[widget-bridge] socket error: ${err.message}`);
		});
		this.server.listen(this.socketPath, () => {
			if (process.platform !== "win32") {
				try { chmodSync(this.socketPath, 0o600); } catch { /* best-effort */ }
			}
		});
	}

	/** Issue or reuse a random bridge token bound exclusively to `scopeRoot`. */
	issueScopeToken(scopeRoot: string): string {
		const canonical = canonicalScope(scopeRoot);
		const existing = this.tokenByScope.get(canonical);
		if (existing) return existing;
		const token = randomBytes(24).toString("hex");
		this.tokenByScope.set(canonical, token);
		this.scopeByToken.set(token, canonical);
		return token;
	}

	/** In-process BridgeClientOptions for unit tests (runs the exact same request validator & auth). */
	inProcessClient(token: string): BridgeClientOptions {
		return {
			transport: async (action, params) => {
				const resp = await this.handleRequest({ id: randomUUID(), token, action, params });
				if (!resp.ok) throw new Error(resp.error || "Widget bridge request failed");
				return resp.result;
			},
		};
	}

	/** Environment variables injected into PTY terminals for a given Workspace root. */
	envForScope(scopeRoot: string, binPath?: string): Record<string, string> {
		return {
			LITE_IDE_WIDGET_BRIDGE: this.socketPath,
			LITE_IDE_WIDGET_TOKEN: this.issueScopeToken(scopeRoot),
			...(binPath ? { LITE_IDE_BIN: binPath } : {}),
		};
	}

	private handleConnection(sock: Socket): void {
		this.sockets.add(sock);
		let buf = "";
		const timer = setTimeout(() => sock.destroy(), BRIDGE_IDLE_TIMEOUT_MS);
		const send = (resp: BridgeResponse) => {
			if (!sock.destroyed && sock.writable) sock.write(JSON.stringify(resp) + "\n");
		};
		sock.on("data", (chunk) => {
			buf += chunk.toString("utf8");
			if (Buffer.byteLength(buf, "utf8") > MAX_LINE_BYTES) {
				send({ id: "overflow", ok: false, error: "Widget bridge payload exceeds limit" });
				sock.destroy();
				return;
			}
			let nl: number;
			while ((nl = buf.indexOf("\n")) >= 0) {
				const line = buf.slice(0, nl).trim();
				buf = buf.slice(nl + 1);
				if (!line) continue;
				timer.refresh();
				void this.dispatchLine(line, send);
			}
		});
		sock.on("error", () => { /* client vanished */ });
		sock.on("close", () => {
			clearTimeout(timer);
			this.sockets.delete(sock);
		});
	}

	private async dispatchLine(line: string, send: (resp: BridgeResponse) => void): Promise<void> {
		let req: BridgeRequest;
		try {
			req = JSON.parse(line) as BridgeRequest;
		} catch {
			send({ id: "invalid", ok: false, error: "Invalid JSON request" });
			return;
		}
		send(await this.handleRequest(req));
	}

	async handleRequest(req: BridgeRequest): Promise<BridgeResponse> {
		const id = typeof req?.id === "string" && req.id ? req.id : "unknown";
		try {
			if (!req || typeof req !== "object" || Array.isArray(req)) throw new Error("Invalid bridge request");
			const scopeRoot = typeof req.token === "string" ? this.scopeByToken.get(req.token) : undefined;
			if (!scopeRoot) throw new Error("Unauthorized widget bridge token");
			const result = await this.execute(scopeRoot, req.action, req.params ?? {});
			return { id, ok: true, result };
		} catch (error) {
			return { id, ok: false, error: error instanceof Error ? error.message : String(error) };
		}
	}

	private async execute(scopeRoot: string, action: WidgetBridgeAction, params: Record<string, unknown>): Promise<unknown> {
		const { hub } = this.opts;
		if (MUTATING_ACTIONS.has(action) && this.opts.isQuiesced()) {
			throw new Error("Widget service is paused");
		}
		switch (action) {
			case "list":
				return { widgets: await hub.list(scopeRoot) };
			case "make": {
				const name = assertWidgetName(params.name);
				const html = assertWidgetHtml(params.html);
				const widget = await hub.create(scopeRoot, { name, html });
				if (params.open !== false) hub.open(scopeRoot, widget.id);
				return { widget, version: widget.currentVersion };
			}
			case "read":
				return hub.read(scopeRoot, requireWidgetId(params.widgetId), optionalVersion(params.version));
			case "write":
				return hub.write(scopeRoot, requireWidgetId(params.widgetId), assertWidgetHtml(params.html));
			case "edit":
				return hub.edit(scopeRoot, requireWidgetId(params.widgetId), requireEdits(params.edits));
			case "rename":
				return hub.rename(scopeRoot, requireWidgetId(params.widgetId), assertWidgetName(params.name));
			case "rollback": {
				const version = optionalVersion(params.version);
				if (version === undefined) throw new Error("Invalid widget version");
				return hub.rollback(scopeRoot, requireWidgetId(params.widgetId), version);
			}
			case "delete": {
				const widgetId = requireWidgetId(params.widgetId);
				await this.opts.disposeWidgetAgent?.(scopeRoot, widgetId);
				await hub.remove(scopeRoot, widgetId);
				return { ok: true, widgetId };
			}
			case "open": {
				const widgetId = requireWidgetId(params.widgetId);
				await hub.read(scopeRoot, widgetId);
				hub.open(scopeRoot, widgetId);
				return { ok: true, widgetId };
			}
			case "state":
				return hub.store.getState(scopeRoot, requireWidgetId(params.widgetId));
			case "change_state":
				return hub.changeState(scopeRoot, requireWidgetId(params.widgetId), requireStateOps(params.ops));
			case "errors":
				return { errors: hub.errors(scopeRoot, requireWidgetId(params.widgetId)) };
			case "frames":
				return { frames: hub.frames(scopeRoot, requireWidgetId(params.widgetId)) };
			case "run": {
				const widgetId = requireWidgetId(params.widgetId);
				const code = typeof params.code === "string" ? params.code : "";
				const waitMs = typeof params.waitMs === "number" && Number.isFinite(params.waitMs)
					? Math.max(1, Math.min(MAX_WAIT_MS, Math.round(params.waitMs)))
					: 10_000;
				let frameId = typeof params.frameId === "string" && params.frameId ? params.frameId : "";
				if (!frameId) {
					const openFrames = hub.frames(scopeRoot, widgetId);
					const preferred = openFrames.find((frame) => frame.visible) ?? openFrames[0];
					if (!preferred) throw new Error("Widget frame is not open. Open Widget Studio in Lite IDE first.");
					frameId = preferred.frameId;
				}
				const value = await hub.run(scopeRoot, widgetId, frameId, code, waitMs);
				return { value, frameId };
			}
			default:
				throw new Error(`Unknown widget bridge action: ${String(action)}`);
		}
	}

	close(): void {
		if (this.closed) return;
		this.closed = true;
		for (const sock of this.sockets) sock.destroy();
		this.sockets.clear();
		this.server?.close();
		if (this.server && process.platform !== "win32" && existsSync(this.socketPath)) {
			try { rmSync(this.socketPath); } catch { /* best-effort */ }
		}
	}
}

export interface BridgeClientOptions {
	socketPath?: string;
	token?: string;
	timeoutMs?: number;
	transport?: (action: WidgetBridgeAction, params: Record<string, unknown>) => Promise<unknown>;
}

/** Send one request to the running Lite IDE Widget Bridge and await its JSON response. */
export function callWidgetBridge<T = unknown>(
	action: WidgetBridgeAction,
	params: Record<string, unknown> = {},
	opts: BridgeClientOptions = {},
): Promise<T> {
	if (opts.transport) return opts.transport(action, params) as Promise<T>;
	const socketPath = opts.socketPath ?? process.env.LITE_IDE_WIDGET_BRIDGE?.trim();
	const token = opts.token ?? process.env.LITE_IDE_WIDGET_TOKEN?.trim();
	if (!socketPath || !token) {
		return Promise.reject(
			new Error("Lite IDE Widget Bridge is not configured in this shell. Run inside a Lite IDE terminal (LITE_IDE_WIDGET_BRIDGE / LITE_IDE_WIDGET_TOKEN)."),
		);
	}
	const timeoutMs = opts.timeoutMs ?? 65_000;
	const id = randomUUID();
	return new Promise<T>((resolveFn, rejectFn) => {
		let settled = false;
		let buf = "";
		const sock = createConnection(socketPath);
		const timer = setTimeout(() => {
			if (settled) return;
			settled = true;
			sock.destroy();
			rejectFn(new Error("Widget bridge request timed out"));
		}, timeoutMs);
		const finish = (error: Error | null, result?: T) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			sock.end();
			if (error) rejectFn(error);
			else resolveFn(result as T);
		};
		sock.once("error", (err) => finish(new Error(`Cannot connect to Lite IDE Widget Bridge (${socketPath}): ${err.message}`)));
		sock.once("connect", () => {
			sock.write(JSON.stringify({ id, token, action, params }) + "\n");
		});
		sock.on("data", (chunk) => {
			buf += chunk.toString("utf8");
			let nl: number;
			while ((nl = buf.indexOf("\n")) >= 0) {
				const line = buf.slice(0, nl).trim();
				buf = buf.slice(nl + 1);
				if (!line) continue;
				let resp: BridgeResponse;
				try { resp = JSON.parse(line) as BridgeResponse; } catch { continue; }
				if (resp.id !== id && resp.id !== "invalid" && resp.id !== "overflow") continue;
				if (resp.ok) finish(null, resp.result as T);
				else finish(new Error(resp.error || "Widget bridge request failed"));
				return;
			}
		});
		sock.once("close", () => {
			if (!settled) finish(new Error("Widget bridge closed before responding"));
		});
	});
}
