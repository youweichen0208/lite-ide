import { mkdtempSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { WidgetStore } from "../../server/widgets/store.js";

let root = "";
let scope = "";
let store: WidgetStore;

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "lite-widget-store-"));
	scope = join(root, "scope");
	mkdirSync(scope, { recursive: true });
	store = new WidgetStore(join(root, "data"));
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("WidgetStore", () => {
	it("persists immutable versions and reopens the latest state", async () => {
		const created = await store.create(scope, { name: "Tasks", html: "<button>One</button>" });
		expect(created.currentVersion).toBe(1);
		expect(created.id).toMatch(/^[a-f0-9-]{36}$/);
		await store.write(scope, created.id, "<button>Two</button>");
		await store.changeState(scope, created.id, [{ op: "set", path: ["done"], value: true }]);

		const reopened = new WidgetStore(join(root, "data"));
		const latest = await reopened.read(scope, created.id);
		const old = await reopened.read(scope, created.id, 1);
		expect(latest.html).toBe("<button>Two</button>");
		expect(old.html).toBe("<button>One</button>");
		expect(await reopened.getState(scope, created.id)).toEqual({ revision: 1, value: { done: true } });
		expect((await reopened.list(scope))[0].name).toBe("Tasks");
	});

	it("keeps concurrent changes to different keys", async () => {
		const widget = await store.create(scope, { name: "Shared", html: "ok" });
		await Promise.all([
			store.changeState(scope, widget.id, [{ op: "set", path: ["a"], value: true }]),
			store.changeState(scope, widget.id, [{ op: "set", path: ["b"], value: true }]),
		]);
		expect((await store.getState(scope, widget.id)).value).toEqual({ a: true, b: true });
		expect((await store.getState(scope, widget.id)).revision).toBe(2);
	});

	it("supports exact edits and rollback as a new version", async () => {
		const widget = await store.create(scope, { name: "Canvas", html: "<p>red</p><p>red</p>" });
		await expect(store.edit(scope, widget.id, [{ old: "red", new: "blue" }])).rejects.toThrow(/exactly once/i);
		await store.write(scope, widget.id, "<p>red</p>");
		await store.edit(scope, widget.id, [{ old: "red", new: "blue" }]);
		expect((await store.read(scope, widget.id)).html).toBe("<p>blue</p>");
		const rolled = await store.rollback(scope, widget.id, 2);
		expect(rolled.currentVersion).toBe(4);
		expect((await store.read(scope, widget.id)).html).toBe("<p>red</p>");
	});

	it("isolates workspaces and rejects invalid identifiers", async () => {
		const other = join(root, "other");
		mkdirSync(other);
		const widget = await store.create(scope, { name: "Private", html: "secret" });
		await expect(store.list(other)).resolves.toEqual([]);
		await expect(store.read(other, widget.id)).rejects.toThrow(/not found/i);
		await expect(store.read(scope, "../../escape")).rejects.toThrow(/invalid/i);
		await expect(store.create(scope, { name: "Large", html: "x".repeat(2 * 1024 * 1024 + 1) })).rejects.toThrow(/2 MiB/i);
	});

	it("renames and deletes only the selected widget", async () => {
		const widget = await store.create(scope, { name: "Before", html: "ok" });
		await store.rename(scope, widget.id, "After");
		expect((await store.list(scope))[0].name).toBe("After");
		const manifestPath = store.manifestPath(scope, widget.id);
		await store.remove(scope, widget.id);
		await expect(store.read(scope, widget.id)).rejects.toThrow(/not found/i);
		expect(() => readFileSync(manifestPath)).toThrow(/ENOENT/);
	});
});
