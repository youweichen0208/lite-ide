import type { IncomingMessage } from "node:http";
import type { Express } from "express";
import { WebSocket } from "ws";
import { parseWidgetClientMessage } from "./protocol.js";
import type { WidgetConnection, WidgetHub } from "./hub.js";
import type { WidgetClientMessage, WidgetServerMessage } from "./types.js";

export interface WidgetWorkspaceClient {
	clientId: string;
	cwd: string;
	workspaceRoot: string | null;
	switchingWorkspace: boolean;
}

export interface WidgetAgentHost {
	prompt(scopeRoot: string, widgetId: string, text: string, clientId: string): Promise<void>;
	stop(scopeRoot: string, widgetId: string): Promise<void>;
	isRunning?(scopeRoot: string, widgetId: string): boolean;
	disposeWidget?(scopeRoot: string, widgetId: string): Promise<void>;
}

interface WidgetRouteDeps {
	hub: WidgetHub;
	originAllowed(req: IncomingMessage): boolean;
	getClient(clientId: string): WidgetWorkspaceClient | undefined;
	isQuiesced(): boolean;
	getAgent(): WidgetAgentHost | undefined;
}

function scopeRoot(client: WidgetWorkspaceClient): string {
	return client.workspaceRoot ?? client.cwd;
}

function activeClient(deps: WidgetRouteDeps, clientId: string): WidgetWorkspaceClient {
	const client = deps.getClient(clientId);
	if (!client || client.switchingWorkspace || !client.cwd) throw new Error("Workspace unavailable");
	return client;
}

export function installWidgetRoutes(app: Express, deps: WidgetRouteDeps): void {
	app.get("/api/widgets", (req, res) => {
		res.setHeader("Cache-Control", "no-store");
		if (!deps.originAllowed(req)) { res.status(403).json({ error: "Forbidden" }); return; }
		try {
			const clientId = typeof req.query.clientId === "string" ? req.query.clientId : "";
			const client = activeClient(deps, clientId);
			void deps.hub.list(scopeRoot(client)).then(widgets => res.json({ cwd: client.cwd, widgets })).catch(error => res.status(400).json({ error: error.message }));
		} catch (error) {
			res.status(409).json({ error: (error as Error).message });
		}
	});

	app.get("/api/widgets/:widgetId", (req, res) => {
		res.setHeader("Cache-Control", "no-store");
		if (!deps.originAllowed(req)) { res.status(403).json({ error: "Forbidden" }); return; }
		try {
			const clientId = typeof req.query.clientId === "string" ? req.query.clientId : "";
			const version = typeof req.query.version === "string" ? Number(req.query.version) : undefined;
			const client = activeClient(deps, clientId);
			void deps.hub.read(scopeRoot(client), req.params.widgetId, version).then(source => res.json({ cwd: client.cwd, source })).catch(error => res.status(400).json({ error: error.message }));
		} catch (error) {
			res.status(409).json({ error: (error as Error).message });
		}
	});
}

async function handleMessage(connection: WidgetConnection, msg: Exclude<WidgetClientMessage, { type: "hello" }>, deps: WidgetRouteDeps): Promise<void> {
	const { hub } = deps;
	if (msg.type === "ping") { connection.send({ type: "pong" }); return; }
	if (msg.type === "subscribe") {
		await hub.subscribe(connection, msg.widgetId, msg.frameId);
		if (deps.getAgent()?.isRunning?.(connection.scopeRoot, msg.widgetId)) {
			connection.send({ type: "agent_event", widgetId: msg.widgetId, event: { type: "agent_start" } });
		}
		return;
	}
	if (msg.type === "unsubscribe") { hub.unsubscribe(connection, msg.frameId); return; }
	if (msg.type === "presence") { hub.setPresence(connection, msg.widgetId, msg.frameId, msg.value, msg.visible); return; }
	if (msg.type === "frame_error") { hub.reportError(connection, msg.widgetId, msg.frameId, msg.message); return; }
	if (msg.type === "run_result") { hub.resolveRun(connection, msg); return; }
	if (msg.type === "agent_stop") { await deps.getAgent()?.stop(connection.scopeRoot, msg.widgetId); return; }
	if (msg.type === "agent_prompt") {
		if (deps.isQuiesced()) throw new Error("Widget service is paused");
		if (!deps.getAgent()) throw new Error("Widget agent is unavailable");
		await deps.getAgent()!.prompt(connection.scopeRoot, msg.widgetId, msg.text, connection.clientId);
		connection.send({ type: "widget_result", requestId: msg.requestId, ok: true });
		return;
	}
	if (deps.isQuiesced()) throw new Error("Widget service is paused");
	if (msg.type === "list") {
		connection.send({ type: "widget_list", requestId: msg.requestId, widgets: await hub.list(connection.scopeRoot) });
		return;
	}
	if (msg.type === "read") {
		connection.send({ type: "widget_source", requestId: msg.requestId, source: await hub.read(connection.scopeRoot, msg.widgetId, msg.version) });
		return;
	}
	if (msg.type === "create") {
		connection.send({ type: "widget_result", requestId: msg.requestId, ok: true, widget: await hub.create(connection.scopeRoot, { name: msg.name, html: msg.html }) });
		return;
	}
	if (msg.type === "write") {
		connection.send({ type: "widget_result", requestId: msg.requestId, ok: true, widget: await hub.write(connection.scopeRoot, msg.widgetId, msg.html) });
		return;
	}
	if (msg.type === "edit") {
		connection.send({ type: "widget_result", requestId: msg.requestId, ok: true, widget: await hub.edit(connection.scopeRoot, msg.widgetId, msg.edits) });
		return;
	}
	if (msg.type === "rename") {
		connection.send({ type: "widget_result", requestId: msg.requestId, ok: true, widget: await hub.rename(connection.scopeRoot, msg.widgetId, msg.name) });
		return;
	}
	if (msg.type === "rollback") {
		connection.send({ type: "widget_result", requestId: msg.requestId, ok: true, widget: await hub.rollback(connection.scopeRoot, msg.widgetId, msg.version) });
		return;
	}
	if (msg.type === "delete") {
		await deps.getAgent()?.disposeWidget?.(connection.scopeRoot, msg.widgetId);
		await hub.remove(connection.scopeRoot, msg.widgetId);
		connection.send({ type: "widget_result", requestId: msg.requestId, ok: true });
		return;
	}
	if (msg.type === "state_change") {
		connection.send({ type: "widget_result", requestId: msg.requestId, ok: true, state: await hub.changeFrameState(connection, msg.widgetId, msg.frameId, msg.ops) });
	}
}

export function handleWidgetSocket(ws: WebSocket, deps: WidgetRouteDeps): void {
	let connection: WidgetConnection | null = null;
	let client: WidgetWorkspaceClient | null = null;
	const send = (message: WidgetServerMessage) => {
		if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(message));
	};
	ws.on("error", () => { try { ws.close(); } catch { /* Already closed. */ } });
	ws.on("message", raw => {
		void (async () => {
			let parsed: unknown;
			try { parsed = JSON.parse(raw.toString()); } catch { return; }
			let msg: WidgetClientMessage;
			try { msg = parseWidgetClientMessage(parsed); }
			catch (error) {
				const requestId = parsed && typeof parsed === "object" && typeof (parsed as { requestId?: unknown }).requestId === "string" ? (parsed as { requestId: string }).requestId : "invalid";
				send({ type: "widget_result", requestId, ok: false, error: (error as Error).message });
				if (!connection) ws.close(4400, "invalid widget hello");
				return;
			}
			if (msg.type === "hello") {
				if (connection) return;
				client = activeClient(deps, msg.clientId);
				connection = { clientId: msg.clientId, scopeRoot: scopeRoot(client), send };
				deps.hub.connect(connection);
				send({ type: "ready", protocolVersion: 1 });
				const widgets = await deps.hub.list(connection.scopeRoot);
				send({ type: "widget_list", widgets });
				const lastOpened = deps.hub.lastOpened(connection.scopeRoot);
				if (lastOpened && widgets.some((widget) => widget.id === lastOpened)) {
					send({ type: "widget_open", widgetId: lastOpened });
				}
				return;
			}
			if (!connection || !client) return;
			const current = activeClient(deps, connection.clientId);
			if (current !== client || scopeRoot(current) !== connection.scopeRoot) {
				ws.close(4409, "workspace changed");
				return;
			}
			await handleMessage(connection, msg, deps);
		})().catch(error => {
			const parsed = (() => { try { return JSON.parse(raw.toString()) as { requestId?: unknown }; } catch { return null; } })();
			const requestId = typeof parsed?.requestId === "string" ? parsed.requestId : "unknown";
			send({ type: "widget_result", requestId, ok: false, error: error instanceof Error ? error.message : String(error) });
		});
	});
	ws.on("close", () => { if (connection) deps.hub.close(connection); });
}
