import { EventEmitter } from "node:events";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import type { AgentSession, AgentSessionEventListener, CreateAgentSessionOptions, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { WidgetAgentManager } from "../../server/widgets/agent-session.js";
import { WidgetHub, type WidgetConnection } from "../../server/widgets/hub.js";
import { handleWidgetSocket } from "../../server/widgets/routes.js";
import { WidgetStore } from "../../server/widgets/store.js";
import type { WidgetServerMessage } from "../../server/widgets/types.js";

let root = "";
let hub: WidgetHub;
let store: WidgetStore;

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "lite-widget-agent-"));
	mkdirSync(join(root, "scope"));
	store = new WidgetStore(join(root, "data"));
	hub = new WidgetHub(store);
});

afterEach(() => {
	hub.dispose();
	rmSync(root, { recursive: true, force: true });
});

describe("WidgetAgentManager", () => {
	it("creates a restricted persistent session and forwards normalized streaming events", async () => {
		const widget = await store.create(join(root, "scope"), { name: "Tasks", html: "ok" });
		const messages: WidgetServerMessage[] = [];
		const connection: WidgetConnection = { clientId: randomUUID(), scopeRoot: join(root, "scope"), send: message => messages.push(message) };
		await hub.subscribe(connection, widget.id, randomUUID());
		let options: CreateAgentSessionOptions | undefined;
		let listener: AgentSessionEventListener | undefined;
		const session = {
			sessionFile: join(root, "session.jsonl"),
			subscribe: vi.fn((next: AgentSessionEventListener) => { listener = next; return () => {}; }),
			prompt: vi.fn(async () => {
				listener?.({ type: "agent_start" });
				listener?.({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "Built" } } as never);
				listener?.({ type: "tool_execution_start", toolName: "widget_write" } as never);
				listener?.({ type: "agent_settled", aborted: false });
			}),
			abort: vi.fn(async () => {}),
			dispose: vi.fn(),
		};
		const manager = new WidgetAgentManager(hub, {
			modelRuntime: {} as ModelRuntime,
			createSession: async input => {
				options = input;
				return { session: session as unknown as AgentSession, extensionsResult: {} as never };
			},
		});
		try {
			await manager.prompt(join(root, "scope"), widget.id, "Build a to-do app", connection.clientId);
			await vi.waitFor(() => expect(messages.some(message => message.type === "agent_event" && JSON.stringify(message.event).includes("agent_settled"))).toBe(true));
			expect(options?.noTools).toBe("builtin");
			expect(options?.customTools?.every(tool => tool.name.startsWith("widget_"))).toBe(true);
			expect(options?.tools?.every(name => name.startsWith("widget_"))).toBe(true);
			expect(options?.resourceLoader?.getSystemPrompt()).toContain(widget.id);
			expect(options?.resourceLoader?.getExtensions().extensions).toEqual([]);
			expect(options?.sessionManager).toBeDefined();
			expect(messages.some(message => message.type === "agent_event" && JSON.stringify(message.event).includes("text_delta"))).toBe(true);
			expect(messages.some(message => message.type === "agent_event" && JSON.stringify(message.event).includes("widget_write"))).toBe(true);
			expect(store.getAgentSessionFile(join(root, "scope"), widget.id)).toBe(join(root, "session.jsonl"));
			await manager.prompt(join(root, "scope"), widget.id, "Add a task", connection.clientId);
			expect(session.prompt).toHaveBeenCalledTimes(2);
		} finally {
			await manager.dispose();
		}
		expect(session.dispose).toHaveBeenCalledOnce();
	});

	it("surfaces assistant provider errors even when prompt settles normally", async () => {
		const widget = await store.create(join(root, "scope"), { name: "Tasks", html: "ok" });
		const messages: WidgetServerMessage[] = [];
		const connection: WidgetConnection = { clientId: randomUUID(), scopeRoot: join(root, "scope"), send: message => messages.push(message) };
		await hub.subscribe(connection, widget.id, randomUUID());
		let listener: AgentSessionEventListener | undefined;
		const session = {
			sessionFile: join(root, "session.jsonl"),
			subscribe: (next: AgentSessionEventListener) => { listener = next; return () => {}; },
			prompt: async () => {
				listener?.({ type: "message_end", message: { role: "assistant", errorMessage: "No API key available" } } as never);
				listener?.({ type: "agent_settled", aborted: false });
			},
			abort: async () => {},
			dispose: () => {},
		};
		const manager = new WidgetAgentManager(hub, {
			modelRuntime: {} as ModelRuntime,
			createSession: async () => ({ session: session as unknown as AgentSession, extensionsResult: {} as never }),
		});
		await manager.prompt(join(root, "scope"), widget.id, "Build", connection.clientId);
		await vi.waitFor(() => {
			const serialized = JSON.stringify(messages);
			expect(serialized).toContain("agent_error");
			expect(serialized).toContain("pi auth login");
		});
		await manager.dispose();
	});

	it("keeps each prompt active until its own promise finishes", async () => {
		const scope = join(root, "scope");
		const widget = await store.create(scope, { name: "Tasks", html: "ok" });
		const messages: WidgetServerMessage[] = [];
		const connection: WidgetConnection = { clientId: randomUUID(), scopeRoot: scope, send: message => messages.push(message) };
		await hub.subscribe(connection, widget.id, randomUUID());
		let listener: AgentSessionEventListener | undefined;
		const finishes: (() => void)[] = [];
		const session = {
			sessionFile: join(root, "session.jsonl"),
			subscribe: (next: AgentSessionEventListener) => { listener = next; return () => {}; },
			prompt: () => new Promise<void>(resolve => { finishes.push(resolve); }),
			abort: async () => {},
			dispose: () => {},
		};
		const manager = new WidgetAgentManager(hub, {
			modelRuntime: {} as ModelRuntime,
			createSession: async () => ({ session: session as unknown as AgentSession, extensionsResult: {} as never }),
		});
		try {
			await manager.prompt(scope, widget.id, "First", connection.clientId);
			listener?.({ type: "agent_start" });
			listener?.({ type: "agent_settled", aborted: false });
			expect(manager.isRunning(scope, widget.id)).toBe(true);
			await expect(manager.prompt(scope, widget.id, "Second", connection.clientId)).rejects.toThrow(/already running/i);
			finishes[0]();
			await vi.waitFor(() => expect(manager.isRunning(scope, widget.id)).toBe(false));
			expect(messages.filter(message => message.type === "agent_event" && JSON.stringify(message.event).includes("agent_settled"))).toHaveLength(1);
			await manager.prompt(scope, widget.id, "Second", connection.clientId);
			listener?.({ type: "agent_start" });
			listener?.({ type: "agent_settled", aborted: false });
			expect(manager.isRunning(scope, widget.id)).toBe(true);
			finishes[1]();
			await vi.waitFor(() => expect(manager.isRunning(scope, widget.id)).toBe(false));
			expect(messages.filter(message => message.type === "agent_event" && JSON.stringify(message.event).includes("agent_settled"))).toHaveLength(2);
		} finally {
			for (const finish of finishes) finish();
			await manager.dispose();
		}
	});

	it("emits agent_start only when subscribing to a running widget and never synthesizes agent_settled when idle", async () => {
		const scope = join(root, "scope");
		const widget = await store.create(scope, { name: "Board", html: "ok" });
		let running = false;
		const clientId = randomUUID();
		const client = { clientId, cwd: scope, workspaceRoot: null, switchingWorkspace: false };
		const sent: WidgetServerMessage[] = [];
		const socket = Object.assign(new EventEmitter(), {
			readyState: WebSocket.OPEN,
			send: (raw: string) => { sent.push(JSON.parse(raw) as WidgetServerMessage); },
			close: vi.fn(),
		});
		handleWidgetSocket(socket as unknown as WebSocket, {
			hub,
			originAllowed: () => true,
			getClient: id => (id === clientId ? client : undefined),
			isQuiesced: () => false,
			getAgent: () => ({
				prompt: async () => {},
				stop: async () => {},
				isRunning: () => running,
			}),
		});
		socket.emit("message", JSON.stringify({ type: "hello", clientId, protocolVersion: 1 }));
		await vi.waitFor(() => expect(sent.some(message => message.type === "ready")).toBe(true));

		socket.emit("message", JSON.stringify({ type: "subscribe", widgetId: widget.id, frameId: randomUUID() }));
		await vi.waitFor(() => expect(sent.some(message => message.type === "widget_state")).toBe(true));
		expect(sent.filter(message => message.type === "agent_event")).toEqual([]);

		running = true;
		sent.length = 0;
		socket.emit("message", JSON.stringify({ type: "subscribe", widgetId: widget.id, frameId: randomUUID() }));
		await vi.waitFor(() => expect(sent.some(message => message.type === "agent_event")).toBe(true));
		expect(sent.filter(message => message.type === "agent_event")).toEqual([
			{ type: "agent_event", widgetId: widget.id, event: { type: "agent_start" } },
		]);
		socket.emit("close");
	});
});
