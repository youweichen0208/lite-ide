import { afterEach, describe, expect, it, vi } from "vitest";
import { existsSync, lstatSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { ProjectWorkspaceStore } from "../../server/project-workspaces.js";
import { projectPathHint, workspaceProjects, selectedProjectWorkspace, selectProjectWorkspace } from "../../web/src/project-workspaces.js";

it("shows only the parent and project for deep paths and preserves short paths and roots", () => {
	expect(projectPathHint("/Users/me/projects/lite-ide")).toBe("projects/lite-ide");
	expect(projectPathHint("C:\\Users\\me\\工作\\代码\\")).toBe("工作/代码");
	expect(projectPathHint("//server/share/folder/app/")).toBe("folder/app");
	expect(projectPathHint("/opt/demo")).toBe("/opt/demo");
	expect(projectPathHint("demo")).toBe("demo");
	expect(projectPathHint("/")).toBe("/");
	expect(projectPathHint("C:\\")).toBe("C:\\");
});

const roots: string[] = [];
function fixture() {
	const root = mkdtempSync(join(tmpdir(), "pi-workspaces-")); roots.push(root);
	const file = join(root, "data", "project-workspaces.json");
	return { root, file, store: new ProjectWorkspaceStore(file) };
}
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

describe("persistent project workspaces", () => {
	it("materializes a real Workspace root containing AGENTS.md and links to its member projects", () => {
		const { root, file, store } = fixture();
		const [a, b] = ["project-a", "project-b"].map(name => { const path = join(root, name); mkdirSync(path); return path; });
		const { workspaceId } = store.apply(0, { kind: "create", name: "Team" });
		store.apply(1, { kind: "add", id: workspaceId, path: a });
		store.apply(2, { kind: "add", id: workspaceId, path: b });
		const group = new ProjectWorkspaceStore(file).read().workspaces[0];
		expect(group.root).toBe(join(root, "data", "workspace-roots", "Team"));
		expect(readdirSync(group.root!)).toEqual(["AGENTS.md", "project-a", "project-b"]);
		expect(realpathSync(join(group.root!, "project-a"))).toBe(realpathSync(a));
		expect(lstatSync(join(group.root!, "project-b")).isSymbolicLink()).toBe(true);
		store.apply(3, { kind: "remove", id: workspaceId, path: a });
		expect(readdirSync(group.root!)).toEqual(["AGENTS.md", "project-b"]);
		expect(existsSync(a)).toBe(true);
	});

	it("atomically creates and persists an empty workspace", () => {
		const { file, store } = fixture();
		const result = store.apply(0, { kind: "create", name: "Team" });
		expect(result.catalog.revision).toBe(1);
		expect(result.catalog.workspaces).toEqual([{ id: result.workspaceId, name: "Team", paths: [], root: expect.any(String) }]);
		expect(new ProjectWorkspaceStore(file).read()).toEqual(result.catalog);
		const agents = readFileSync(join(result.catalog.workspaces[0].root!, "AGENTS.md"), "utf8");
		expect(agents).toContain("# Workspace 工程指南");
		expect(agents).toContain("## 工程协作规范（Plan → TDD → Walkthrough）");
		expect(agents).not.toContain("<项目名称>");
	});

	it("preserves a customized AGENTS.md and restores the default after deletion", () => {
		const { store } = fixture();
		const root = store.apply(0, { kind: "create", name: "Team" }).catalog.workspaces[0].root!;
		const agentsPath = join(root, "AGENTS.md");
		writeFileSync(agentsPath, "# Custom Workspace\n");
		store.prepareRoots(store.read());
		expect(readFileSync(agentsPath, "utf8")).toBe("# Custom Workspace\n");
		rmSync(agentsPath);
		store.prepareRoots(store.read());
		expect(readFileSync(agentsPath, "utf8")).toContain("# Workspace 工程指南");
	});

	it("does not resurrect deleted members when recreating a same-named workspace", () => {
		const { root, store } = fixture();
		const first = store.apply(0, { kind: "create", name: "Team" });
		store.apply(1, { kind: "add", id: first.workspaceId, path: root });
		store.apply(2, { kind: "delete", id: first.workspaceId });
		const recreated = store.apply(3, { kind: "create", name: "Team" });
		expect(recreated.workspaceId).not.toBe(first.workspaceId);
		expect(recreated.catalog.workspaces).toEqual([{ id: recreated.workspaceId, name: "Team", paths: [], root: expect.any(String) }]);
	});

	it("persists project aliases without changing paths, rejects stale renames, and clears removed aliases", () => {
		const { root, file, store } = fixture();
		const id = store.apply(0, { kind: "create", name: "Team" }).workspaceId;
		store.apply(1, { kind: "add", id, path: root });
		store.apply(2, { kind: "rename_project", id, path: root, name: "  开发项目  " });
		const group = new ProjectWorkspaceStore(file).read().workspaces[0];
		expect(group.projectNames?.[root]).toBe("开发项目");
		expect(group.paths).toEqual([root]);
		expect(existsSync(root)).toBe(true);
		expect(() => store.apply(2, { kind: "rename_project", id, path: root, name: "Stale" })).toThrow(/another window/);
		expect(() => store.apply(3, { kind: "rename_project", id, path: root, name: " " })).toThrow();
		expect(() => store.apply(3, { kind: "rename_project", id, path: join(root, "missing"), name: "Other" })).toThrow();
		store.apply(3, { kind: "remove", id, path: root });
		expect(store.read().workspaces[0].projectNames?.[root]).toBeUndefined();
	});

	it("keeps older members, permits shared membership, and deletes groups without touching evidence", () => {
		const { root, file, store } = fixture();
		const a = store.apply(0, { kind: "create", name: "  Work  " }).workspaceId;
		const b = store.apply(1, { kind: "create", name: "Personal" }).workspaceId;
		const paths = Array.from({ length: 25 }, (_, i) => join(root, `project-${i}`));
		for (const path of paths) { mkdirSync(path); writeFileSync(join(path, "history.jsonl"), "original"); store.apply(store.read().revision, { kind: "add", id: a, path }); }
		store.apply(store.read().revision, { kind: "add", id: b, path: paths[0] });
		const reopened = new ProjectWorkspaceStore(file);
		expect(reopened.read().workspaces[0].name).toBe("Work");
		expect(workspaceProjects([], reopened.read(), a, "")).toHaveLength(25);
		expect(workspaceProjects([], reopened.read(), a, "project-24").map((p) => p.path)).toEqual([paths[24]]);
		reopened.apply(reopened.read().revision, { kind: "remove", id: a, path: paths[0] });
		expect(reopened.read().workspaces).toEqual([
			{ id: a, name: "Work", paths: paths.slice(1), root: expect.any(String) },
			{ id: b, name: "Personal", paths: [paths[0]], root: expect.any(String) },
		]);
		expect(readFileSync(join(paths[0], "history.jsonl"), "utf8")).toBe("original");
		const workRoot = reopened.read().workspaces[0].root!;
		reopened.apply(reopened.read().revision, { kind: "delete", id: a });
		expect(reopened.read().workspaces).toEqual([{ id: b, name: "Personal", paths: [paths[0]], root: expect.any(String) }]);
		expect(readFileSync(join(workRoot, "AGENTS.md"), "utf8")).toContain("# Workspace 工程指南");
		for (const path of paths) expect(readFileSync(join(path, "history.jsonl"), "utf8")).toBe("original");
	});
	it("never imports recent projects without explicit workspace membership", () => {
		const recent = [{ path: "/old/project", firstAdded: 1, lastUsed: 2 }];
		expect(workspaceProjects(recent, null, "", "")).toEqual([]);
		expect(workspaceProjects(recent, {revision: 0, workspaces: []}, "", "")).toEqual([]);
		const catalog = {revision: 1, workspaces: [{id: "new", name: "New", paths: []}]};
		expect(workspaceProjects(recent, catalog, "new", "")).toEqual([]);
		expect(workspaceProjects(recent, catalog, "deleted", "")).toEqual([]);
	});

	it("rejects stale writes and invalid input without modifying the stored catalog", () => {
		const { root, file, store } = fixture();
		const id = store.apply(0, { kind: "create", name: "Team" }).workspaceId;
		const before = readFileSync(file, "utf8");
		expect(() => store.apply(0, { kind: "delete", id })).toThrow(/another window/);
		expect(() => store.apply(1, { kind: "create", name: "team" })).toThrow(/already exists/);
		expect(() => store.apply(1, { kind: "rename", id, name: "  " })).toThrow();
		expect(() => store.apply(1, { kind: "add", id, path: "relative" })).toThrow(/absolute/);
		expect(() => store.apply(1, { kind: "add", id, path: join(root, "missing") })).toThrow();
		expect(() => store.apply(1, { kind: "add", id, path: file })).toThrow(/directory/);
		expect(readFileSync(file, "utf8")).toBe(before);
		store.apply(1, { kind: "rename", id, name: "Engineering" });
		expect(store.read().workspaces[0].name).toBe("Engineering");
	});
	it("retains a corrupt catalog and does not acknowledge a failed write", () => {
		const { root, file, store } = fixture();
		mkdirSync(join(root, "data")); writeFileSync(file, "broken");
		expect(() => store.apply(0, { kind: "create", name: "Team" })).toThrow();
		expect(readFileSync(file, "utf8")).toBe("broken");
		rmSync(file); expect(store.read().revision).toBe(0);
		mkdirSync(file);
		expect(() => store.apply(0, { kind: "create", name: "Team" })).toThrow();
		expect(store.read()).toEqual({ revision: 0, workspaces: [] });
	});
	it("allows removing missing folders and protects returned snapshots from mutation", () => {
		const { root, store } = fixture();
		const id = store.apply(0, { kind: "create", name: "Team" }).workspaceId;
		const path = join(root, "gone"); mkdirSync(path);
		store.apply(1, { kind: "add", id, path }); rmSync(path, { recursive: true });
		store.read().workspaces[0].paths.length = 0;
		expect(store.read().workspaces[0].paths).toEqual([path]);
		store.apply(2, { kind: "remove", id, path });
		expect(store.read().workspaces[0].paths).toEqual([]); expect(existsSync(path)).toBe(false);
	});

	it("sees writes from another process sharing the same file", () => {
		const { file, store } = fixture();
		const other = new ProjectWorkspaceStore(file);
		expect(store.read().workspaces).toEqual([]);
		const id = other.apply(0, { kind: "create", name: "Shared" }).workspaceId;
		expect(store.read().workspaces.map((group) => group.id)).toEqual([id]);
		// The stale revision is rejected instead of overwriting the other app's change.
		expect(() => store.apply(0, { kind: "create", name: "Mine" })).toThrow(/another window/);
		store.apply(1, { kind: "rename", id, name: "Team" });
		expect(other.read().workspaces[0].name).toBe("Team");
	});

	it("merges an older per-app catalog once, combining same-named workspaces", () => {
		const { root, store } = fixture();
		const [a, b, c] = ["a", "b", "c"].map((name) => { const path = join(root, name); mkdirSync(path); return path; });
		const shared = store.apply(0, { kind: "create", name: "Work" }).workspaceId;
		store.apply(1, { kind: "add", id: shared, path: a });
		const legacyFile = join(root, "desktop", "project-workspaces.json");
		const legacy = new ProjectWorkspaceStore(legacyFile);
		const work = legacy.apply(0, { kind: "create", name: "work" }).workspaceId;
		legacy.apply(1, { kind: "add", id: work, path: a });
		legacy.apply(2, { kind: "add", id: work, path: b });
		const personal = legacy.apply(3, { kind: "create", name: "Personal" }).workspaceId;
		legacy.apply(4, { kind: "add", id: personal, path: c });
		store.importFrom(legacyFile);
		expect(store.read().workspaces).toEqual([
			{ id: shared, name: "Work", paths: [a, b], root: expect.any(String) },
			{ id: personal, name: "Personal", paths: [c], root: expect.any(String) },
		]);
		expect(existsSync(legacyFile)).toBe(false);
		expect(existsSync(`${legacyFile}.merged`)).toBe(true);
		const revision = store.read().revision;
		store.importFrom(legacyFile);
		expect(store.read().revision).toBe(revision);
	});
});


describe("window-local Workspace selection", () => {
	it("ignores another tab's preference writes until this window selects a group", () => {
		const storage = new Map<string, string>();
		vi.stubGlobal("localStorage", {
			getItem: (key: string) => storage.get(key) ?? null,
			setItem: (key: string, value: string) => storage.set(key, value),
		});
		try {
			selectProjectWorkspace("business");
			storage.set("lite-ide:project-workspace", "other");
			expect(selectedProjectWorkspace()).toBe("business");
			selectProjectWorkspace("other");
			expect(selectedProjectWorkspace()).toBe("other");
		} finally { selectProjectWorkspace(""); vi.unstubAllGlobals(); }
	});
});
