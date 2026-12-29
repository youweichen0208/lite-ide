import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createWidgetTools } from "../../server/widgets/agent-tools.js";
import { WidgetHub, type WidgetConnection } from "../../server/widgets/hub.js";
import { WidgetStore } from "../../server/widgets/store.js";
import type { WidgetServerMessage } from "../../server/widgets/types.js";

let root = "";
let hub: WidgetHub;
let store: WidgetStore;

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "lite-widget-tools-"));
	mkdirSync(join(root, "scope"));
	mkdirSync(join(root, "other"));
	store = new WidgetStore(join(root, "data"));
	hub = new WidgetHub(store);
});

afterEach(() => {
	hub.dispose();
	rmSync(root, { recursive: true, force: true });
});

function tools(scopeRoot = join(root, "scope"), currentWidgetId?: string) {
	return createWidgetTools(hub, { scopeRoot, currentWidgetId });
}

async function execute(toolList: ReturnType<typeof createWidgetTools>, name: string, params: Record<string, unknown>) {
	const tool = toolList.find(item => item.name === name);
	if (!tool) throw new Error(`Missing tool ${name}`);
	return tool.execute("test", params as never, undefined, undefined, {} as never);
}

describe("widget agent tools", () => {
	it("exposes only widget-scoped tools", () => {
		expect(tools().map(tool => tool.name).sort()).toEqual([
			"widget_change_state", "widget_edit", "widget_errors", "widget_frames", "widget_list", "widget_make", "widget_open", "widget_read", "widget_run", "widget_state", "widget_write",
		].sort());
	});

	it("makes, edits, reads and changes a widget in its workspace", async () => {
		const list = tools();
		const made = await execute(list, "widget_make", { name: "Tasks", html: "<p>red</p>" });
		const details = made.details as { widget: { id: string; currentVersion: number } };
		const scoped = tools(join(root, "scope"), details.widget.id);
		await execute(scoped, "widget_edit", { edits: [{ old: "red", new: "blue" }] });
		const source = await execute(scoped, "widget_read", {});
		const sourceContent = source.content[0];
		expect(sourceContent.type).toBe("text");
		if (sourceContent.type === "text") expect(sourceContent.text).toContain("blue");
		await execute(scoped, "widget_change_state", { ops: [{ op: "set", path: ["done"], value: true }] });
		const state = await execute(scoped, "widget_state", {});
		const stateContent = state.content[0];
		expect(stateContent.type).toBe("text");
		if (stateContent.type === "text") expect(stateContent.text).toContain('"done":true');
		await expect(execute(tools(join(root, "other"), details.widget.id), "widget_read", {})).rejects.toThrow(/not found/i);
	});

	it("rejects ambiguous exact edits without writing a version", async () => {
		const widget = await store.create(join(root, "scope"), { name: "Canvas", html: "red red" });
		const scoped = tools(join(root, "scope"), widget.id);
		await expect(execute(scoped, "widget_edit", { edits: [{ old: "red", new: "blue" }] })).rejects.toThrow(/exactly once/i);
		expect((await store.read(join(root, "scope"), widget.id)).widget.currentVersion).toBe(1);
	});

	it("runs in one open frame and maps image results for the model", async () => {
		const widget = await store.create(join(root, "scope"), { name: "Board", html: "ok" });
		const scoped = tools(join(root, "scope"), widget.id);
		await expect(execute(scoped, "widget_run", { frameId: randomUUID(), code: "return 1" })).rejects.toThrow(/not open/i);
		const messages: WidgetServerMessage[] = [];
		const connection: WidgetConnection = { clientId: randomUUID(), scopeRoot: join(root, "scope"), send: message => messages.push(message) };
		const frameId = randomUUID();
		await hub.subscribe(connection, widget.id, frameId);
		const pending = execute(scoped, "widget_run", { frameId, code: "return canvas.toDataURL()" });
		const run = messages.find(message => message.type === "widget_run");
		if (run?.type !== "widget_run") throw new Error("Missing run request");
		hub.resolveRun(connection, { type: "run_result", runId: run.runId, widgetId: widget.id, frameId, ok: true, value: { type: "image", mimeType: "image/png", data: "aGVsbG8=" } });
		const result = await pending;
		expect(result.content[0]).toEqual({ type: "image", mimeType: "image/png", data: "aGVsbG8=" });
	});
});
