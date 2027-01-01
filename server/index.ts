/**
 * Lean IDE & Terminal workbench server entry.
 *
 * Serves:
 * - Static frontend (`web/dist`) in production (Vite serves `:5173` in dev)
 * - WebSocket `/ws` for workspace files, Git review, search, and PTY terminals
 * - WebSocket `/ws/widgets` v1 for sandboxed HTML widgets, shared state and AI collaboration
 * - HTTP `/api/language/*` for LSP code intelligence
 * - HTTP `/api/file`, `/api/sqlite`, `/api/markdown-image`, `/api/scm-operation`, `/api/scm-review`, `/api/widgets/*`, `/api/health`
 */
import { existsSync, mkdirSync } from "node:fs";
import { stat } from "node:fs/promises";
import { createServer, type IncomingMessage } from "node:http";
import { createConnection } from "node:net";
import { basename, delimiter, dirname, join, resolve } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import express from "express";
import compression from "compression";
import { WebSocket, WebSocketServer } from "ws";

import { PROTOCOL_VERSION } from "./protocol-version.js";
import { appVersion } from "./app-version.js";
import { ensureMacosShellPath } from "./shell-path.js";
import { ensureWindowsBash, windowsBashDir } from "./ensure-bash.js";
import { isValidClientId } from "./client-id.js";
import { securityHeaders } from "./security-headers.js";
import { needsTokenCookie, tokenCookie, tokenMatches } from "./token-auth.js";
import { createOriginPolicy } from "./origin-policy.js";
import { ClientStateStore } from "./client-state.js";
import { clientIdleMsFromEnv } from "./client-eviction.js";
import { ProjectWorkspaceStore } from "./project-workspaces.js";
import { workspacePath, isRealPathInWorkspace, onWorkspaceFileSaved } from "./files-service.js";
import { previewKind } from "./text-sniff.js";
import { readSqlitePreview } from "./sqlite-preview.js";
import { saveMarkdownImage, saveMarkdownScreenshot } from "./markdown-images.js";
import { scmOperation } from "./scm-operation.js";
import { scmReview } from "./scm-review.js";
import { scmFileBlame, scmFileCommitDiff, scmFileHistory } from "./scm.js";
import { startControlServer } from "./control-socket.js";
import { LanguageManager } from "./language/manager.js";
import { installLanguageRoutes } from "./language/routes.js";
import { installWorkspaceSearchRoutes } from "./workspace-search.js";
import { installPythonRoutes, PythonRunManager } from "./python-runner.js";
import { TerminalRegistry } from "./terminal-registry.js";
import { WorkbenchClient, type SendFn } from "./workbench-client.js";
import { WidgetHub } from "./widgets/hub.js";
import { WidgetStore } from "./widgets/store.js";
import { handleWidgetSocket, installWidgetRoutes } from "./widgets/routes.js";
import { WidgetAgentManager } from "./widgets/agent-session.js";
import { WidgetBridge } from "./widgets/bridge.js";
import type { ClientMessage, ServerMessage } from "./protocol.js";

const PORT = Number(process.env.PORT ?? 8787);
const CWD = resolve(process.env.LITE_IDE_CWD ?? process.cwd());
const DATA_DIR = resolve(process.env.LITE_IDE_DATA_DIR ?? join(homedir(), ".lite-ide"));
mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });

const HOST = process.env.LITE_IDE_HOST ?? "127.0.0.1";
const ALLOW_HOSTS = (process.env.LITE_IDE_ALLOW_HOSTS ?? "")
	.split(",")
	.map((s) => s.trim().toLowerCase())
	.filter(Boolean);
const ALLOW_ORIGINS = (process.env.LITE_IDE_ALLOW_ORIGINS ?? "")
	.split(",")
	.map((s) => s.trim().toLowerCase())
	.filter(Boolean);
const AUTH_TOKEN = process.env.LITE_IDE_TOKEN?.trim() ?? "";
delete process.env.LITE_IDE_TOKEN;

const preservePath = process.env.LITE_IDE_PRESERVE_PATH === "1";
if (process.platform === "win32" && !preservePath) {
	process.env.PATH = `${windowsBashDir()}${delimiter}${process.env.PATH ?? ""}`;
	if (process.env.LITE_IDE_OFFLINE !== "1") void ensureWindowsBash();
}
if (!preservePath) ensureMacosShellPath();

const RESTART_CHILD_ENV = "LITE_IDE_RESTART_CHILD";

const here = dirname(fileURLToPath(import.meta.url));
function resolvePkgRoot(): string {
	if (process.env.LITE_IDE_PKG_ROOT) return process.env.LITE_IDE_PKG_ROOT;
	const candidates = [
		resolve(here, ".."),
		resolve(here, "..", ".."),
		resolve(here, "..", "..", ".."),
	];
	for (const c of candidates) {
		if (existsSync(join(c, "package.json"))) return c;
	}
	return candidates[0];
}
const pkgRoot = resolvePkgRoot();
const APP_VERSION = appVersion(pkgRoot);
const webDist = join(pkgRoot, "web", "dist");

const originPolicy = createOriginPolicy({
	bindHost: HOST,
	allowHosts: ALLOW_HOSTS,
	allowOrigins: ALLOW_ORIGINS,
});
const originAllowed = (req: IncomingMessage) => originPolicy(req.headers);

const app = express();
app.use(express.json({ limit: "10mb" }));
app.use(securityHeaders);

function requestTokens(req: { headers: IncomingMessage["headers"]; url?: string }): string[] {
	const out: string[] = [];
	const auth = req.headers.authorization;
	if (typeof auth === "string" && auth.startsWith("Bearer ")) out.push(auth.slice(7).trim());
	const header = req.headers["x-lite-ide-token"];
	if (typeof header === "string") out.push(header.trim());
	try {
		const q = new URL(req.url ?? "/", "http://localhost").searchParams.get("token");
		if (q) out.push(q.trim());
	} catch { /* ignore malformed url */ }
	const cookie = req.headers.cookie;
	if (typeof cookie === "string") {
		for (const part of cookie.split(";")) {
			const [k, ...rest] = part.trim().split("=");
			if (k === "lite_ide_token") out.push(rest.join("=").trim());
		}
	}
	return out.filter(Boolean);
}

function tokenOk(req: Parameters<typeof requestTokens>[0]): boolean {
	return tokenMatches(requestTokens(req), AUTH_TOKEN);
}

if (AUTH_TOKEN) {
	app.use((req, res, next) => {
		const authenticated = tokenOk(req);
		if (authenticated || req.path === "/api/health") {
			if (authenticated && needsTokenCookie(req.headers.cookie, AUTH_TOKEN)) {
				const https = (req.socket as { encrypted?: boolean }).encrypted === true || req.headers["x-forwarded-proto"] === "https";
				res.setHeader("Set-Cookie", tokenCookie(AUTH_TOKEN, https));
			}
			next();
			return;
		}
		res.status(401).send("unauthorized: LITE_IDE_TOKEN required (?token=…)");
	});
}

const clientStateStore = new ClientStateStore(join(DATA_DIR, "client-state.json"));
const localWorkspacesFile = join(DATA_DIR, "project-workspaces.json");
const workspacesFile = process.env.LITE_IDE_WORKSPACES_FILE?.trim()
	? resolve(process.env.LITE_IDE_WORKSPACES_FILE.trim())
	: localWorkspacesFile;
const projectWorkspaces = new ProjectWorkspaceStore(workspacesFile);
if (workspacesFile !== localWorkspacesFile) {
	projectWorkspaces.importFrom(localWorkspacesFile);
}
const clientsById = new Map<string, WorkbenchClient>();
const workspaceSubscribers = new Set<SendFn>();
let quiesced = false;
let quiescedSince: number | undefined;
let shuttingDown = false;

const widgetHub = new WidgetHub(new WidgetStore(DATA_DIR));
const widgetAgent = new WidgetAgentManager(widgetHub);
const widgetBridge = new WidgetBridge({
	hub: widgetHub,
	dataDir: DATA_DIR,
	port: PORT,
	isQuiesced: () => quiesced,
	disposeWidgetAgent: (scopeRoot, widgetId) => widgetAgent.disposeWidget(scopeRoot, widgetId),
});
const cliBinPath = join(pkgRoot, "bin", "lite-ide.mjs");

const terminalRegistry = new TerminalRegistry(
	(key) => (msg) => {
		const tagged: ServerMessage = "workspaceId" in msg ? msg : { ...msg, workspaceId: key } as ServerMessage;
		for (const client of clientsById.values()) {
			client.broadcastIfWorkspace(key, tagged);
		}
	},
	(key) => widgetBridge.envForScope(key, existsSync(cliBinPath) ? cliBinPath : undefined),
);

const languageMgr = new LanguageManager({
	dataDir: DATA_DIR,
	pkgRoot,
	getActiveWorkspaces: () => {
		const active = new Set<string>();
		for (const client of clientsById.values()) {
			if (client.cwd) active.add(client.cwd);
		}
		return active;
	},
});
const pythonRunner = new PythonRunManager();

onWorkspaceFileSaved((cwd, absPath) => {
	languageMgr.notifyFilesChanged(cwd, [absPath]);
});

const unwatchWorkspaces = projectWorkspaces.watch((catalog) => {
	try {
		const prepared = projectWorkspaces.prepareRoots(catalog);
		for (const subscriber of workspaceSubscribers) subscriber({ type: "project_workspaces", catalog: prepared });
	} catch { /* Retry materialization on the next catalog request. */ }
});

const service = {
	quiesceInfo: () => ({ quiesced, quiescedSince }),
	quiesce: () => {
		if (!quiesced) {
			quiesced = true;
			quiescedSince = Date.now();
		}
	},
	unquiesce: () => {
		quiesced = false;
		quiescedSince = undefined;
	},
	serviceStatus: () => {
		let connectedClients = 0;
		for (const client of clientsById.values()) connectedClients += client.connectedCount;
		return {
			pid: process.pid,
			version: APP_VERSION,
			cwd: CWD,
			quiesced,
			quiescedSince,
			connectedClients,
			clientSessions: clientsById.size,
			activeConversations: 0,
			pendingMessages: 0,
		};
	},
};

const workspaceClient = (clientId: string) => clientsById.get(clientId);

app.get("/api/health", (_req, res) => {
	res.json({ ok: true, version: APP_VERSION, pid: process.pid });
});

installLanguageRoutes(app, {
	manager: languageMgr,
	originAllowed,
	getClient: (clientId) => workspaceClient(clientId),
	isQuiesced: () => quiesced,
});

installWorkspaceSearchRoutes(app, {
	originAllowed,
	getClient: (clientId) => workspaceClient(clientId),
	isQuiesced: () => quiesced,
	languageMgr,
});

installPythonRoutes(app, {
	runner: pythonRunner,
	originAllowed,
	getClient: (clientId) => workspaceClient(clientId),
	isQuiesced: () => quiesced,
	onInterpreterSelected: (cwd, pythonPath) => {
		languageMgr.setPythonInterpreter(cwd, pythonPath);
	},
});

installWidgetRoutes(app, {
	hub: widgetHub,
	originAllowed,
	getClient: (clientId) => workspaceClient(clientId),
	isQuiesced: () => quiesced,
	getAgent: () => widgetAgent,
});

app.get("/api/sqlite", async (req, res) => {
	res.setHeader("Cache-Control", "no-store");
	if (!originAllowed(req)) { res.status(403).json({ error: "Forbidden" }); return; }
	const { clientId, cwd, path, requestId, table, offset = "0" } = req.query;
	if (![clientId, cwd, path, requestId, offset].every((value) => typeof value === "string") || (table !== undefined && typeof table !== "string")) {
		res.status(400).json({ error: "Invalid request" }); return;
	}
	const cs = workspaceClient(clientId as string);
	const identity = { requestId, cwd, path };
	if (!cs || cs.switchingWorkspace || cs.cwd !== cwd) { res.status(409).json({ ...identity, error: "Workspace unavailable" }); return; }
	const controller = new AbortController();
	res.once("close", () => controller.abort());
	try {
		const data = await readSqlitePreview({ cwd: cwd as string, path: path as string, table: table as string | undefined, offset: Number(offset) }, controller.signal);
		if (controller.signal.aborted) return;
		if (cs.switchingWorkspace || cs.cwd !== cwd) { res.status(409).json({ ...identity, error: "Workspace changed" }); return; }
		res.json({ ...identity, data });
	} catch (error) {
		if (!controller.signal.aborted) res.status(400).json({ ...identity, error: (error as Error).message });
	}
});

app.get("/api/git/blame", async (req, res) => {
	res.setHeader("Cache-Control", "no-store");
	if (!originAllowed(req)) { res.status(403).json({ error: "Forbidden" }); return; }
	const { clientId, cwd, path } = req.query;
	if (![clientId, cwd, path].every((value) => typeof value === "string")) {
		res.status(400).json({ error: "Invalid request" }); return;
	}
	const cs = workspaceClient(clientId as string);
	if (!cs || cs.switchingWorkspace || cs.cwd !== cwd) { res.status(409).json({ error: "Workspace unavailable" }); return; }
	try {
		const wp = workspacePath(cwd as string, path as string);
		if (!wp || !wp.rel || !(await isRealPathInWorkspace(cwd as string, wp.abs))) {
			res.status(403).json({ error: "Path outside workspace" }); return;
		}
		const data = await scmFileBlame(cwd as string, wp.rel);
		if (cs.switchingWorkspace || cs.cwd !== cwd) { res.status(409).json({ error: "Workspace changed" }); return; }
		res.json(data);
	} catch (error) {
		res.status(400).json({ error: error instanceof Error ? error.message : String(error) });
	}
});

app.get("/api/git/file-history", async (req, res) => {
	res.setHeader("Cache-Control", "no-store");
	if (!originAllowed(req)) { res.status(403).json({ error: "Forbidden" }); return; }
	const { clientId, cwd, path, limit } = req.query;
	if (![clientId, cwd, path].every((value) => typeof value === "string")) {
		res.status(400).json({ error: "Invalid request" }); return;
	}
	const cs = workspaceClient(clientId as string);
	if (!cs || cs.switchingWorkspace || cs.cwd !== cwd) { res.status(409).json({ error: "Workspace unavailable" }); return; }
	try {
		const wp = workspacePath(cwd as string, path as string);
		if (!wp || !wp.rel || !(await isRealPathInWorkspace(cwd as string, wp.abs))) {
			res.status(403).json({ error: "Path outside workspace" }); return;
		}
		const data = await scmFileHistory(cwd as string, wp.rel, typeof limit === "string" ? Number(limit) : 50);
		if (cs.switchingWorkspace || cs.cwd !== cwd) { res.status(409).json({ error: "Workspace changed" }); return; }
		res.json(data);
	} catch (error) {
		res.status(400).json({ error: error instanceof Error ? error.message : String(error) });
	}
});

app.get("/api/git/commit-diff", async (req, res) => {
	res.setHeader("Cache-Control", "no-store");
	if (!originAllowed(req)) { res.status(403).json({ error: "Forbidden" }); return; }
	const { clientId, cwd, hash, path } = req.query;
	if (![clientId, cwd, hash].every((value) => typeof value === "string") || (path !== undefined && typeof path !== "string")) {
		res.status(400).json({ error: "Invalid request" }); return;
	}
	const cs = workspaceClient(clientId as string);
	if (!cs || cs.switchingWorkspace || cs.cwd !== cwd) { res.status(409).json({ error: "Workspace unavailable" }); return; }
	try {
		let relPath: string | undefined;
		if (typeof path === "string" && path.length > 0) {
			const wp = workspacePath(cwd as string, path);
			if (!wp || !wp.rel || !(await isRealPathInWorkspace(cwd as string, wp.abs))) {
				res.status(403).json({ error: "Path outside workspace" }); return;
			}
			relPath = wp.rel;
		}
		const patch = await scmFileCommitDiff(cwd as string, hash as string, relPath);
		if (cs.switchingWorkspace || cs.cwd !== cwd) { res.status(409).json({ error: "Workspace changed" }); return; }
		res.json({ hash, patch });
	} catch (error) {
		res.status(400).json({ error: error instanceof Error ? error.message : String(error) });
	}
});

app.post(["/api/scm-operation", "/api/scm-review"], async (req, res) => {
	if (!originAllowed(req) || !req.is("application/json")) { res.status(403).json({ error: "Forbidden" }); return; }
	const { clientId, cwd, action, branch } = req.body ?? {};
	if (![clientId, cwd, action].every((value) => typeof value === "string")) { res.status(400).json({ error: "Invalid request" }); return; }
	const cs = workspaceClient(clientId);
	const admit = () => !!cs && !cs.switchingWorkspace && cs.cwd === cwd && !quiesced;
	if (!admit()) { res.status(409).json({ error: "Workspace unavailable" }); return; }
	try {
		if (req.path === "/api/scm-review") {
			const result = await scmReview(cwd, req.body, () => admit() && !res.destroyed && workspaceClient(clientId) === cs);
			res.status(result.error ? 400 : 200).json({ cwd, ...result });
		} else {
			const text = await scmOperation(cwd, action, branch, admit);
			languageMgr.notifyFilesChanged(cwd);
			res.json({ cwd, text });
		}
	} catch (error) {
		res.status(400).json({ cwd, error: (error as Error).message });
	}
});

app.post("/api/markdown-image", (req, res) => {
	if (!originAllowed(req) || !req.is("application/json")) { res.status(403).json({ error: "Forbidden" }); return; }
	const { clientId, cwd, path, data } = req.body ?? {};
	if (![clientId, cwd, path, data].every((value) => typeof value === "string")) { res.status(400).json({ error: "Invalid request" }); return; }
	const cs = workspaceClient(clientId);
	if (!cs || cs.switchingWorkspace || cs.cwd !== cwd || quiesced) { res.status(409).json({ error: "Workspace unavailable" }); return; }
	try { res.json({ path: saveMarkdownImage(cwd, path, data) }); }
	catch (error) { res.status(400).json({ error: (error as Error).message }); }
});

app.post("/api/markdown-screenshot", (req, res) => {
	res.setHeader("Cache-Control", "no-store");
	if (!originAllowed(req) || !req.is("application/json")) { res.status(403).json({ error: "Forbidden" }); return; }
	const { clientId, cwd, docPath, dataBase64, basename: baseName, suggestedName } = req.body ?? {};
	if (![clientId, cwd, docPath, dataBase64].every((value) => typeof value === "string")) {
		res.status(400).json({ error: "Invalid request" }); return;
	}
	const cs = workspaceClient(clientId);
	if (!cs || cs.switchingWorkspace || cs.cwd !== cwd || quiesced) {
		res.status(409).json({ error: "Workspace unavailable" }); return;
	}
	try {
		const saved = saveMarkdownScreenshot(cwd, docPath, dataBase64, {
			basename: typeof baseName === "string" ? baseName : undefined,
			suggestedName: typeof suggestedName === "string" ? suggestedName : undefined,
		});
		cs.broadcast({ type: "file_changed", cwd, path: saved.dirRel });
		res.json({ ok: true, relativePath: saved.relativePath });
	} catch (error) {
		res.status(400).json({ ok: false, error: (error as Error).message });
	}
});

app.get("/api/file", async (req, res) => {
	if (!originAllowed(req)) { res.status(403).end("Forbidden"); return; }
	try {
		const raw = typeof req.query.path === "string" ? req.query.path : "";
		const cid = typeof req.query.clientId === "string" ? req.query.clientId : "";
		const cs = cid ? workspaceClient(cid) : undefined;
		if (!cs) { res.status(403).end("unknown client"); return; }
		const targetCwd = typeof req.query.cwd === "string" && req.query.cwd ? resolve(req.query.cwd) : cs.cwd;
		if (cs.switchingWorkspace || !cs.isAllowedProjectCwd(targetCwd)) { res.status(409).end("workspace changed"); return; }
		const wp = workspacePath(targetCwd, raw);
		if (!wp || !isRealPathInWorkspace(targetCwd, wp.abs)) {
			res.status(400).end("path outside workspace");
			return;
		}
		const name = basename(wp.abs);
		const kind = previewKind(name);
		const isDownload = req.query.download === "1";
		if (!isDownload && kind !== "image" && kind !== "video") {
			res.status(400).end("not a previewable media file");
			return;
		}
		const st = await stat(wp.abs);
		if (!st.isFile()) { res.status(400).end("not a file"); return; }
		if (isDownload) res.download(wp.abs, name);
		else res.sendFile(wp.abs);
	} catch {
		res.status(404).end("not found");
	}
});

app.use(compression());
if (existsSync(webDist)) {
	app.use(express.static(webDist, {
		index: false,
		setHeaders: (res, filePath) => {
			if (filePath.endsWith(".html")) res.setHeader("Cache-Control", "no-store");
		},
	}));
	app.get(/^\/(?!api(?:\/|$)|ws(?:\/|$)).*$/, (_req, res) => {
		res.setHeader("Cache-Control", "no-store");
		res.sendFile(join(webDist, "index.html"));
	});
}

const httpServer = createServer(app);
const wss = new WebSocketServer({
	noServer: true,
	maxPayload: 16 * 1024 * 1024,
});
const widgetWss = new WebSocketServer({
	noServer: true,
	maxPayload: 4 * 1024 * 1024,
});

httpServer.on("upgrade", (req, socket, head) => {
	const url = new URL(req.url ?? "/", "http://localhost");
	if (url.pathname !== "/ws" && url.pathname !== "/ws/widgets") {
		socket.destroy();
		return;
	}
	if (!originAllowed(req)) {
		socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
		socket.destroy();
		return;
	}
	if (AUTH_TOKEN && !tokenOk(req)) {
		socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
		socket.destroy();
		return;
	}
	if (url.pathname === "/ws/widgets") {
		widgetWss.handleUpgrade(req, socket, head, (ws) => widgetWss.emit("connection", ws, req));
		return;
	}
	wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req));
});

const heartbeatTimer = setInterval(() => {
	const frame = JSON.stringify({ type: "heartbeat" });
	for (const ws of [...wss.clients, ...widgetWss.clients]) {
		if (ws.readyState === WebSocket.OPEN) {
			ws.ping();
			ws.send(frame);
		}
	}
}, 10_000);
heartbeatTimer.unref();

const CLIENT_IDLE_MS = clientIdleMsFromEnv(process.env.LITE_IDE_CLIENT_IDLE_MINUTES);
const clientReaper = setInterval(() => {
	const now = Date.now();
	for (const [id, client] of clientsById) {
		if (client.connectedCount === 0 && client.lastDetachedAt > 0 && now - client.lastDetachedAt > CLIENT_IDLE_MS) {
			client.close();
			clientsById.delete(id);
			languageMgr.evictClient(id);
		}
	}
	terminalRegistry.reap();
}, 60_000);
clientReaper.unref();

process.on("unhandledRejection", (reason) => {
	console.error("[server] unhandled rejection:", reason instanceof Error ? reason.stack ?? reason.message : reason);
});

wss.on("connection", (ws) => {
	let clientId: string | null = null;
	let closed = false;
	let phase: "hello" | "blocked" | "attached" = "hello";

	ws.on("error", (err) => {
		console.error(`[ws] socket error${clientId ? ` (${clientId})` : ""}:`, err.message);
		try { ws.close(); } catch { /* ignore */ }
	});

	const send: SendFn = (msg) => {
		if (closed || ws.readyState !== WebSocket.OPEN) return;
		ws.send(JSON.stringify(msg));
	};

	ws.on("message", (raw) => {
		let msg: ClientMessage;
		try {
			msg = JSON.parse(raw.toString()) as ClientMessage;
		} catch {
			return;
		}
		if (!msg || typeof msg !== "object" || typeof msg.type !== "string" || phase === "blocked") return;

		if (msg.type === "hello") {
			if (msg.clientId !== undefined && msg.clientId !== "" && !isValidClientId(msg.clientId)) {
				ws.close(4400, "invalid clientId");
				return;
			}
			const cid = msg.clientId || randomUUID();
			if (clientId && clientId !== cid) { ws.close(4400, "client identity changed"); return; }
			if (phase !== "hello") return;
			send({ type: "ready", clientId: cid, serverVersion: APP_VERSION, protocolVersion: PROTOCOL_VERSION });
			if (msg.protocolVersion !== PROTOCOL_VERSION) {
				phase = "blocked";
				return;
			}
			let client = clientsById.get(cid);
			if (!client) {
				if (quiesced) {
					closed = true;
					ws.close(4403, "quiesced");
					return;
				}
				client = new WorkbenchClient({
					clientId: cid,
					initialCwd: CWD,
					stateStore: clientStateStore,
					terminals: terminalRegistry,
					workspaces: projectWorkspaces,
					isQuiesced: () => quiesced,
					onCwdChange: () => {
						languageMgr.evictClient(cid);
					},
				});
				clientsById.set(cid, client);
			}
			clientId = cid;
			phase = "attached";
			workspaceSubscribers.add(send);
			send({ type: "project_workspaces", catalog: projectWorkspaces.prepareRoots(projectWorkspaces.read()) });
			client.attach(send);
			return;
		}

		if (phase !== "attached" || !clientId) return;

		if (msg.type === "list_project_workspaces") {
			workspaceSubscribers.add(send);
			send({ type: "project_workspaces", catalog: projectWorkspaces.prepareRoots(projectWorkspaces.read()) });
			return;
		}

		const client = clientsById.get(clientId);
		if (!client) return;
		if (msg.type === "project_workspace_action") {
			if (typeof msg.requestId !== "string" || !msg.requestId || msg.requestId.length > 200) {
				send({ type: "project_workspace_result", requestId: String(msg.requestId ?? ""), ok: false, error: "Invalid request ID" });
				return;
			}
			try {
				const result = projectWorkspaces.apply(msg.revision, msg.action);
				const prepared = projectWorkspaces.prepareRoots(result.catalog);
				workspaceSubscribers.add(send);
				for (const subscriber of workspaceSubscribers) {
					subscriber({ type: "project_workspaces", catalog: prepared });
				}
				send({ type: "project_workspace_result", requestId: msg.requestId, ok: true, workspaceId: result.workspaceId });
			} catch (error) {
				try { send({ type: "project_workspaces", catalog: projectWorkspaces.prepareRoots(projectWorkspaces.read()) }); } catch { /* ignore */ }
				send({ type: "project_workspace_result", requestId: msg.requestId, ok: false, error: error instanceof Error ? error.message : String(error) });
			}
			return;
		}

		void client.handle(msg, send).catch((err) => {
			console.error(`[ws] handler for "${msg.type}" threw:`, err instanceof Error ? err.stack ?? err.message : err);
			send({ type: "notice", level: "error", text: `请求处理失败（${msg.type}）：${err instanceof Error ? err.message : String(err)}` });
		});
	});

	ws.on("close", () => {
		closed = true;
		workspaceSubscribers.delete(send);
		if (clientId) clientsById.get(clientId)?.detach(send);
	});
});

if (process.env[RESTART_CHILD_ENV] === "1") {
	const deadline = Date.now() + 20_000;
	const portFree = () => new Promise<boolean>((resolveFn) => {
		const sock = createConnection({ port: PORT, host: "127.0.0.1" });
		sock.once("connect", () => { sock.destroy(); resolveFn(false); });
		sock.once("error", () => resolveFn(true));
		sock.setTimeout(500, () => { sock.destroy(); resolveFn(false); });
	});
	while (Date.now() < deadline) {
		if (await portFree()) break;
		await new Promise((r) => setTimeout(r, 300));
	}
}

httpServer.listen(PORT, HOST, () => {
	console.log("");
	console.log("  ⚡ lite-ide — lightweight IDE workbench");
	console.log(`    http://localhost:${PORT}`);
	console.log(`    workspace : ${CWD}`);
	console.log(`    web dist  : ${webDist}${existsSync(webDist) ? "" : " (missing)"}`);
	console.log(`    bind      : ${HOST}:${PORT}`);
	console.log("");
});

const stopControl = startControlServer({ service, dataDir: DATA_DIR, port: PORT });

widgetWss.on("connection", (ws) => handleWidgetSocket(ws, {
	hub: widgetHub,
	originAllowed,
	getClient: (clientId) => workspaceClient(clientId),
	isQuiesced: () => quiesced,
	getAgent: () => widgetAgent,
}));

async function shutdown(): Promise<void> {
	if (shuttingDown) return;
	shuttingDown = true;
	console.log("\nshutting down…");
	clearInterval(heartbeatTimer);
	clearInterval(clientReaper);
	stopControl();
	widgetBridge.close();
	unwatchWorkspaces();
	pythonRunner.dispose();
	await widgetAgent.dispose();
	widgetHub.dispose();
	terminalRegistry.closeAll();
	await languageMgr.dispose();
	for (const client of clientsById.values()) client.close();
	clientsById.clear();
	widgetWss.close();
	wss.close();
	httpServer.close();
	process.exit(0);
}
process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());
