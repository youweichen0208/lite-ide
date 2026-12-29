import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentSession, AgentSessionEventListener, CreateAgentSessionOptions, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { WidgetAgentManager } from "../../server/widgets/agent-session.js";
import { WidgetHub, type WidgetConnection } from "../../server/widgets/hub.js";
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

	it("reports active work until the current prompt settles", async () => {
		const widget = await store.create(join(root, "scope"), { name: "Tasks", html: "ok" });
		let listener: AgentSessionEventListener | undefined;
		let finish = () => {};
		const session = {
			sessionFile: join(root, "session.jsonl"),
			subscribe: (next: AgentSessionEventListener) => { listener = next; return () => {}; },
			prompt: () => new Promise<void>(resolve => { finish = resolve; }),
			abort: async () => {},
			dispose: () => {},
		};
		const manager = new WidgetAgentManager(hub, {
			modelRuntime: {} as ModelRuntime,
			createSession: async () => ({ session: session as unknown as AgentSession, extensionsResult: {} as never }),
		});
		await manager.prompt(join(root, "scope"), widget.id, "Build", randomUUID());
		expect(manager.isRunning(join(root, "scope"), widget.id)).toBe(true);
		await expect(manager.prompt(join(root, "scope"), widget.id, "Concurrent", randomUUID())).rejects.toThrow(/already running/i);
		listener?.({ type: "agent_settled", aborted: false });
		finish();
		await vi.waitFor(() => expect(manager.isRunning(join(root, "scope"), widget.id)).toBe(false));
		await manager.dispose();
	});
});
