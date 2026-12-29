import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import type { WidgetStore } from "./store.js";
import {
	MAX_WIDGET_RUN_BYTES,
	type WidgetEdit,
	type JsonObject,
	type WidgetFrameInfo,
	type WidgetMeta,
	type WidgetPresence,
	type WidgetRunValue,
	type WidgetServerMessage,
	type WidgetClientMessage,
	type WidgetSource,
	type WidgetStateOp,
	type WidgetStateSnapshot,
} from "./types.js";

export interface WidgetConnection {
	clientId: string;
	scopeRoot: string;
	send(message: WidgetServerMessage): void;
}

interface FrameRecord extends WidgetFrameInfo {
	connection: WidgetConnection;
	scopeRoot: string;
}

interface PendingRun {
	connection: WidgetConnection;
	frameId: string;
	widgetId: string;
	scopeRoot: string;
	resolve(value: WidgetRunValue): void;
	reject(error: Error): void;
	timer: ReturnType<typeof setTimeout>;
}

function sameScope(a: string, b: string): boolean {
	try { return realpathSync(a) === realpathSync(b); } catch { return a === b; }
}

export class WidgetHub {
	private readonly connections = new Set<WidgetConnection>();
	private readonly frameRecords = new Map<string, FrameRecord>();
	private readonly pendingRuns = new Map<string, PendingRun>();
	private readonly frameErrors = new Map<string, string[]>();
	private readonly lastOpenedByScope = new Map<string, string>();

	constructor(readonly store: WidgetStore) {}

	private scopeKey(scopeRoot: string): string {
		try { return realpathSync(scopeRoot); } catch { return scopeRoot; }
	}

	private errorKey(scopeRoot: string, widgetId: string): string {
		return `${this.scopeKey(scopeRoot)}\0${widgetId}`;
	}

	private people(scopeRoot: string, widgetId: string): WidgetPresence[] {
		return [...this.frameRecords.values()]
			.filter(frame => sameScope(frame.scopeRoot, scopeRoot) && frame.widgetId === widgetId)
			.map(({ frameId, clientId, since, visible, value }) => ({ frameId, clientId, since, visible, value }));
	}

	private sendPresence(scopeRoot: string, widgetId: string): void {
		const people = this.people(scopeRoot, widgetId);
		for (const frame of this.frameRecords.values()) {
			if (sameScope(frame.scopeRoot, scopeRoot) && frame.widgetId === widgetId) frame.connection.send({ type: "widget_presence", widgetId, people });
		}
	}

	private async broadcastList(scopeRoot: string): Promise<void> {
		const widgets = await this.store.list(scopeRoot);
		for (const connection of this.connections) {
			if (sameScope(connection.scopeRoot, scopeRoot)) connection.send({ type: "widget_list", widgets });
		}
	}

	list(scopeRoot: string): Promise<WidgetMeta[]> {
		return this.store.list(scopeRoot);
	}

	read(scopeRoot: string, widgetId: string, version?: number): Promise<WidgetSource> {
		return this.store.read(scopeRoot, widgetId, version);
	}

	async create(scopeRoot: string, input: { name: string; html: string }): Promise<WidgetMeta> {
		const widget = await this.store.create(scopeRoot, input);
		await this.broadcastList(scopeRoot);
		return widget;
	}

	async write(scopeRoot: string, widgetId: string, html: string): Promise<WidgetMeta> {
		const widget = await this.store.write(scopeRoot, widgetId, html);
		this.frameErrors.delete(this.errorKey(scopeRoot, widgetId));
		for (const frame of this.frameRecords.values()) {
			if (sameScope(frame.scopeRoot, scopeRoot) && frame.widgetId === widgetId) {
				frame.version = widget.currentVersion;
				frame.connection.send({ type: "widget_version", widgetId, widget });
			}
		}
		await this.broadcastList(scopeRoot);
		return widget;
	}

	async edit(scopeRoot: string, widgetId: string, edits: WidgetEdit[]): Promise<WidgetMeta> {
		const widget = await this.store.edit(scopeRoot, widgetId, edits);
		this.frameErrors.delete(this.errorKey(scopeRoot, widgetId));
		for (const frame of this.frameRecords.values()) {
			if (sameScope(frame.scopeRoot, scopeRoot) && frame.widgetId === widgetId) {
				frame.version = widget.currentVersion;
				frame.connection.send({ type: "widget_version", widgetId, widget });
			}
		}
		await this.broadcastList(scopeRoot);
		return widget;
	}

	async rollback(scopeRoot: string, widgetId: string, version: number): Promise<WidgetMeta> {
		const widget = await this.store.rollback(scopeRoot, widgetId, version);
		for (const frame of this.frameRecords.values()) {
			if (sameScope(frame.scopeRoot, scopeRoot) && frame.widgetId === widgetId) {
				frame.version = widget.currentVersion;
				frame.connection.send({ type: "widget_version", widgetId, widget });
			}
		}
		await this.broadcastList(scopeRoot);
		return widget;
	}

	async rename(scopeRoot: string, widgetId: string, name: string): Promise<WidgetMeta> {
		const widget = await this.store.rename(scopeRoot, widgetId, name);
		await this.broadcastList(scopeRoot);
		return widget;
	}

	async remove(scopeRoot: string, widgetId: string): Promise<void> {
		await this.store.remove(scopeRoot, widgetId);
		for (const [frameId, frame] of this.frameRecords) {
			if (sameScope(frame.scopeRoot, scopeRoot) && frame.widgetId === widgetId) this.frameRecords.delete(frameId);
		}
		for (const [runId, pending] of this.pendingRuns) {
			if (sameScope(pending.scopeRoot, scopeRoot) && pending.widgetId === widgetId) {
				clearTimeout(pending.timer);
				pending.reject(new Error("Widget deleted"));
				this.pendingRuns.delete(runId);
			}
		}
		this.frameErrors.delete(this.errorKey(scopeRoot, widgetId));
		const key = this.scopeKey(scopeRoot);
		if (this.lastOpenedByScope.get(key) === widgetId) this.lastOpenedByScope.delete(key);
		for (const connection of this.connections) {
			if (sameScope(connection.scopeRoot, scopeRoot)) connection.send({ type: "widget_deleted", widgetId });
		}
		await this.broadcastList(scopeRoot);
	}

	connect(connection: WidgetConnection): void {
		this.connections.add(connection);
	}

	async subscribe(connection: WidgetConnection, widgetId: string, frameId: string): Promise<void> {
		const source = await this.store.read(connection.scopeRoot, widgetId);
		this.connections.add(connection);
		const previous = this.frameRecords.get(frameId);
		if (previous && previous.connection !== connection) throw new Error("Widget frame is already subscribed by another client");
		if (previous) {
			this.frameRecords.delete(frameId);
			this.sendPresence(previous.scopeRoot, previous.widgetId);
		}
		this.frameRecords.set(frameId, {
			connection,
			clientId: connection.clientId,
			scopeRoot: connection.scopeRoot,
			widgetId,
			frameId,
			version: source.version,
			since: Date.now(),
			visible: true,
			value: null,
		});
		connection.send({ type: "widget_state", widgetId, state: await this.store.getState(connection.scopeRoot, widgetId) });
		this.sendPresence(connection.scopeRoot, widgetId);
	}

	unsubscribe(connection: WidgetConnection, frameId: string): void {
		const frame = this.frameRecords.get(frameId);
		if (!frame || frame.connection !== connection) return;
		this.frameRecords.delete(frameId);
		this.sendPresence(frame.scopeRoot, frame.widgetId);
	}

	private frame(connection: WidgetConnection, widgetId: string, frameId: string): FrameRecord {
		const frame = this.frameRecords.get(frameId);
		if (!frame || frame.connection !== connection || frame.widgetId !== widgetId || !sameScope(frame.scopeRoot, connection.scopeRoot)) throw new Error("Widget frame is not subscribed");
		return frame;
	}

	setPresence(connection: WidgetConnection, widgetId: string, frameId: string, value: WidgetPresence["value"], visible: boolean): void {
		const frame = this.frame(connection, widgetId, frameId);
		frame.value = value;
		frame.visible = visible;
		this.sendPresence(connection.scopeRoot, widgetId);
	}

	reportError(connection: WidgetConnection, widgetId: string, frameId: string, message: string): void {
		this.frame(connection, widgetId, frameId);
		const key = this.errorKey(connection.scopeRoot, widgetId);
		const existing = this.frameErrors.get(key) ?? [];
		if (!existing.includes(message)) this.frameErrors.set(key, [...existing, message].slice(0, 20));
		for (const frame of this.frameRecords.values()) {
			if (sameScope(frame.scopeRoot, connection.scopeRoot) && frame.widgetId === widgetId) {
				frame.connection.send({ type: "agent_event", widgetId, event: { type: "error", error: message } });
			}
		}
	}

	errors(scopeRoot: string, widgetId: string): string[] {
		return this.frameErrors.get(this.errorKey(scopeRoot, widgetId)) ?? [];
	}

	async changeState(scopeRoot: string, widgetId: string, ops: WidgetStateOp[]): Promise<WidgetStateSnapshot> {
		const state = await this.store.changeState(scopeRoot, widgetId, ops);
		for (const frame of this.frameRecords.values()) {
			if (sameScope(frame.scopeRoot, scopeRoot) && frame.widgetId === widgetId) frame.connection.send({ type: "widget_state", widgetId, state });
		}
		return state;
	}

	changeFrameState(connection: WidgetConnection, widgetId: string, frameId: string, ops: WidgetStateOp[]): Promise<WidgetStateSnapshot> {
		this.frame(connection, widgetId, frameId);
		return this.changeState(connection.scopeRoot, widgetId, ops);
	}

	frames(scopeRoot: string, widgetId: string): WidgetFrameInfo[] {
		return [...this.frameRecords.values()]
			.filter(frame => sameScope(frame.scopeRoot, scopeRoot) && frame.widgetId === widgetId)
			.map(({ connection: _connection, ...frame }) => frame);
	}

	open(scopeRoot: string, widgetId: string): void {
		this.lastOpenedByScope.set(this.scopeKey(scopeRoot), widgetId);
		for (const connection of this.connections) {
			if (sameScope(connection.scopeRoot, scopeRoot)) connection.send({ type: "widget_open", widgetId });
		}
	}

	lastOpened(scopeRoot: string): string | undefined {
		return this.lastOpenedByScope.get(this.scopeKey(scopeRoot));
	}

	emitAgent(scopeRoot: string, widgetId: string, event: JsonObject): void {
		for (const connection of this.connections) {
			if (sameScope(connection.scopeRoot, scopeRoot)) connection.send({ type: "agent_event", widgetId, event });
		}
	}

	run(scopeRoot: string, widgetId: string, frameId: string, code: string, waitMs = 10_000): Promise<WidgetRunValue> {
		const frame = this.frameRecords.get(frameId);
		if (!frame || frame.widgetId !== widgetId || !sameScope(frame.scopeRoot, scopeRoot)) return Promise.reject(new Error("Widget frame is not open"));
		if (!code || Buffer.byteLength(code, "utf8") > 64 * 1024) return Promise.reject(new Error("Invalid widget run code"));
		const timeout = Math.max(1, Math.min(60_000, waitMs));
		const runId = randomUUID();
		return new Promise<WidgetRunValue>((resolve, reject) => {
			const timer = setTimeout(() => {
				this.pendingRuns.delete(runId);
				reject(new Error("Widget run timed out"));
			}, timeout);
			this.pendingRuns.set(runId, { connection: frame.connection, frameId, widgetId, scopeRoot, resolve, reject, timer });
			frame.connection.send({ type: "widget_run", runId, widgetId, frameId, code });
		});
	}

	resolveRun(connection: WidgetConnection, message: Extract<WidgetClientMessage, { type: "run_result" }>): void {
		const pending = this.pendingRuns.get(message.runId);
		if (!pending || pending.connection !== connection || pending.widgetId !== message.widgetId || pending.frameId !== message.frameId) return;
		this.frame(connection, message.widgetId, message.frameId);
		clearTimeout(pending.timer);
		this.pendingRuns.delete(message.runId);
		if (message.ok) {
			if (message.value !== undefined && Buffer.byteLength(JSON.stringify(message.value), "utf8") > MAX_WIDGET_RUN_BYTES) pending.reject(new Error("Widget run result exceeds 1 MiB"));
			else pending.resolve(message.value ?? null);
		} else {
			pending.reject(new Error(message.error || "Widget run failed"));
		}
	}

	close(connection: WidgetConnection): void {
		this.connections.delete(connection);
		const affected: [string, string][] = [];
		for (const [frameId, frame] of this.frameRecords) {
			if (frame.connection === connection) {
				affected.push([frame.scopeRoot, frame.widgetId]);
				this.frameRecords.delete(frameId);
			}
		}
		for (const [scopeRoot, widgetId] of affected) this.sendPresence(scopeRoot, widgetId);
		for (const [runId, pending] of this.pendingRuns) {
			if (pending.connection === connection) {
				clearTimeout(pending.timer);
				pending.reject(new Error("Widget frame closed"));
				this.pendingRuns.delete(runId);
			}
		}
	}

	dispose(): void {
		for (const connection of [...this.connections]) this.close(connection);
		for (const [runId, pending] of this.pendingRuns) {
			clearTimeout(pending.timer);
			pending.reject(new Error("Widget service stopped"));
			this.pendingRuns.delete(runId);
		}
		this.frameRecords.clear();
		this.frameErrors.clear();
		this.lastOpenedByScope.clear();
	}
}
