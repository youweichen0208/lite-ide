import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WidgetHub, type WidgetConnection } from "../../server/widgets/hub.js";
import { WidgetStore } from "../../server/widgets/store.js";
import type { WidgetServerMessage } from "../../server/widgets/types.js";

let root = "";
let store: WidgetStore;
let hub: WidgetHub;

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "lite-widget-hub-"));
	mkdirSync(join(root, "scope"));
	store = new WidgetStore(join(root, "data"));
	hub = new WidgetHub(store);
});

afterEach(() => {
	hub.dispose();
	rmSync(root, { recursive: true, force: true });
});

function connection(clientId = randomUUID()): WidgetConnection & { messages: WidgetServerMessage[] } {
	const messages: WidgetServerMessage[] = [];
	return { clientId, scopeRoot: join(root, "scope"), send: message => messages.push(message), messages };
}

describe("WidgetHub", () => {
	it("shares state only with subscribed frames in the same widget", async () => {
		const widget = await store.create(join(root, "scope"), { name: "Tasks", html: "ok" });
		const a = connection();
		const b = connection();
		const frameA = randomUUID();
		const frameB = randomUUID();
		await hub.subscribe(a, widget.id, frameA);
		await hub.subscribe(b, widget.id, frameB);
		await hub.changeState(a.scopeRoot, widget.id, [{ op: "set", path: ["done"], value: true }]);
		expect(a.messages.some(message => message.type === "widget_state" && message.state.revision === 1)).toBe(true);
		expect(b.messages.some(message => message.type === "widget_state" && message.state.revision === 1)).toBe(true);
	});

	it("tracks presence and removes it on disconnect", async () => {
		const widget = await store.create(join(root, "scope"), { name: "Board", html: "ok" });
		const a = connection();
		const b = connection();
		const frameA = randomUUID();
		const frameB = randomUUID();
		await hub.subscribe(a, widget.id, frameA);
		await hub.subscribe(b, widget.id, frameB);
		hub.setPresence(a, widget.id, frameA, { x: 10 }, true);
		expect(hub.frames(a.scopeRoot, widget.id)).toHaveLength(2);
		hub.close(a);
		expect(hub.frames(a.scopeRoot, widget.id)).toHaveLength(1);
		expect(b.messages.at(-1)).toMatchObject({ type: "widget_presence" });
	});

	it("routes a run request to one frame and resolves its result", async () => {
		const widget = await store.create(join(root, "scope"), { name: "Board", html: "ok" });
		const a = connection();
		const frameId = randomUUID();
		await hub.subscribe(a, widget.id, frameId);
		const pending = hub.run(a.scopeRoot, widget.id, frameId, "return { ok: true }");
		const run = a.messages.find(message => message.type === "widget_run");
		expect(run).toMatchObject({ type: "widget_run", frameId });
		if (run?.type !== "widget_run") throw new Error("Missing run message");
		hub.resolveRun(a, { type: "run_result", runId: run.runId, widgetId: widget.id, frameId, ok: true, value: { ok: true } });
		await expect(pending).resolves.toEqual({ ok: true });
	});

	it("rejects a run when the frame closes", async () => {
		const widget = await store.create(join(root, "scope"), { name: "Board", html: "ok" });
		const a = connection();
		const frameId = randomUUID();
		await hub.subscribe(a, widget.id, frameId);
		const pending = hub.run(a.scopeRoot, widget.id, frameId, "return 1", 50);
		hub.close(a);
		await expect(pending).rejects.toThrow(/closed/i);
	});
});
