import { afterEach, describe, expect, it, vi } from "vitest";
import { existsSync, lstatSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { ProjectWorkspaceStore } from "../../server/project-workspaces.js";
import { LEGACY_WORKSPACE_AGENTS_SHA256, WORKSPACE_AGENTS_TEMPLATE, workspaceAgentsSha256 } from "../../server/workspace-agents-template.js";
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
		expect(agents).toBe(WORKSPACE_AGENTS_TEMPLATE);
		expect(agents).toMatch(/^# Workspace 工程约定\n/);
		expect(agents).toContain("`.artifact/INDEX.md`");
		expect(agents).toContain('`node "$LITE_IDE_BIN" widget --help`');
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
		expect(readFileSync(agentsPath, "utf8")).toBe(WORKSPACE_AGENTS_TEMPLATE);
	});

	it("upgrades unmodified legacy default AGENTS.md (LF and CRLF) while preserving user edits", () => {
		expect(LEGACY_WORKSPACE_AGENTS_SHA256.has(workspaceAgentsSha256(WORKSPACE_AGENTS_TEMPLATE))).toBe(false);
		const legacyV020 = `# Workspace 工程指南

本文件记录当前 Workspace 的长期工程契约；项目事实以实际代码与配置为准。

## 工程协作规范（Plan → TDD → Walkthrough）

### 1. Plan（动手前先对齐 Scope）
- 凡涉及跨模块需求、架构改动、性能优化或明显方案权衡，先读源码与项目文档；代码可查事实不问用户，业务问题最多 2 轮、每轮最多 3 题、总量最多 6 题，每题附推荐与一句理由。
- **只读审查**：只读计划阶段先在对话中审查 Plan；**未获确认不改代码**。唯一例外是用户提供**完整书面规格**并明确要求直接落地（含无人值守/分阶段明确契约），可简要交代 Plan 与 Test Seams 后实现。
- **批准后落盘**：用户批准后、首次代码或配置修改前，有 Artifact 目录时把**已批准 Plan** 写入该目录的 \`walkthrough.md\`（文件不存在则创建）。
- Plan 固定使用以下四节：
  - **Goal Description**：说清目标；排障或优化先给根因取证与实测依据。
  - **User Review Required**：用 \`IMPORTANT\` 列出待拍板决策并附推荐，用 \`WARNING\` 列出 Non-goals 与红线。
  - **Proposed Changes**：按模块列出文件级 \`[NEW]\` / \`[MODIFY]\` / \`[DELETE]\` 意图改动，不贴大段伪代码。
  - **Verification Plan**：列出 3–6 条公开测试接缝（Test Seams），逐条写明抓什么、漏什么，附精确可运行的自动化命令与按需人工检查。

### 2. 实现、TDD 与验证铁律
- **竖向切片**：确认后拆成 2–4 个可独立验证的竖向切片，每个用户阶段最多 3 个红→绿循环。
- **保护工作区**：动手前先看 \`git status --short\`，完整保留用户未提交改动；未经要求不自动 commit 或 push。
- **先红后绿**：修 Bug 先按用户路径复现并写出能变红的回归测试，再修复并重跑同一路径变绿；新功能在公开边界写集成/单元测试。
- **真实证据**：严禁口头宣称“已通过”，每条验证结论必须来自本轮实际运行的命令与观测输出。
- **端到端与视觉验收**：改布局/样式须实查宽窄屏、明暗主题与真实截图/几何尺寸；改保存/持久化须重开核对磁盘状态；本地桌面/服务改动须重新构建并重启实测。

### 3. Walkthrough（改后交付可审查证据）
- **触发与节奏**：仅在真实代码或配置修改并完成验证后交付；纯只读、未确认 Plan、越界暂停不交付。多阶段任务的中间阶段只输出 3–5 行进展（已完成、实测命令与结果、下一步），最终阶段才输出完整报告。
- **双档篇幅**：小改使用约 20–45 行轻量版；多阶段或复杂重构按 Phase 输出完整版。
- **改动总览**：按模块列出可点击文件链接，每项 1–2 句交代改了什么、解决什么问题。
- **验证结果表**：使用 \`检查项 | 命令 | 实测结果\`，只填真实通过数、耗时或关键输出，并明确列出未验证盲区。
- **视觉 / 性能证据**：按需附 UI 实测截图或几何检查结果、性能优化前后同条件量化对比。
- **统一交付落点**：完成实现与验证后，有 Artifact 目录时把 Walkthrough 追加到保存已批准 Plan 的**同一文件** \`walkthrough.md\`；同一任务后续修订更新该文件的 Plan 部分，后续实施结果继续写入该文件，不另建 \`plan.md\`、第二份 Walkthrough 或兼容别名。无 Artifact 目录时，Plan 与 Walkthrough 都在对话内交付，不向目标 Git 仓库写入临时任务文件。若 \`walkthrough.md\` 已存在且能确认属于当前任务，保留既有内容并更新对应部分；无法确认归属时不覆盖文件，改在对话交付并明确报告 Artifact 未落盘。

## 持续维护

- 从真实源码、manifest 与 CI 配置补充项目入口和验证命令；禁止写入未核实路径或脚本。
- 阶段性大迭代完成后，将长期有效的决策、坑点与 E2E 命令精炼回本文件，清理已过时的旧描述。
`;
		expect(LEGACY_WORKSPACE_AGENTS_SHA256.has(workspaceAgentsSha256(legacyV020))).toBe(true);
		const { store } = fixture();
		const root = store.apply(0, { kind: "create", name: "Team" }).catalog.workspaces[0].root!;
		const agentsPath = join(root, "AGENTS.md");
		// LF legacy default upgrades cleanly
		writeFileSync(agentsPath, legacyV020, "utf8");
		store.prepareRoots(store.read());
		expect(readFileSync(agentsPath, "utf8")).toBe(WORKSPACE_AGENTS_TEMPLATE);
		// CRLF legacy default upgrades cleanly
		writeFileSync(agentsPath, legacyV020.replace(/\n/g, "\r\n"), "utf8");
		store.prepareRoots(store.read());
		expect(readFileSync(agentsPath, "utf8")).toBe(WORKSPACE_AGENTS_TEMPLATE);
		// User-customized legacy file is preserved untouched
		const customized = `${legacyV020}\n- 团队自定义规则\n`;
		writeFileSync(agentsPath, customized, "utf8");
		store.prepareRoots(store.read());
		expect(readFileSync(agentsPath, "utf8")).toBe(customized);
	});

	it("upgrades the unmodified 80274b3 default but leaves a slightly edited copy alone", () => {
		const previous = readFileSync(new URL("../fixtures/workspace-agents-80274b3.md", import.meta.url), "utf8").replace(/\r\n/g, "\n");
		const { store } = fixture();
		const agentsPath = join(store.apply(0, { kind: "create", name: "Team" }).catalog.workspaces[0].root!, "AGENTS.md");
		for (const shipped of [previous, previous.replace(/\n/g, "\r\n")]) {
			writeFileSync(agentsPath, shipped, "utf8");
			store.prepareRoots(store.read());
			expect(readFileSync(agentsPath, "utf8")).toBe(WORKSPACE_AGENTS_TEMPLATE);
		}
		const edited = previous.replace("最多 2 轮", "最多 3 轮");
		expect(edited).not.toBe(previous);
		writeFileSync(agentsPath, edited, "utf8");
		store.prepareRoots(store.read());
		expect(readFileSync(agentsPath, "utf8")).toBe(edited);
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
		expect(readFileSync(join(workRoot, "AGENTS.md"), "utf8")).toBe(WORKSPACE_AGENTS_TEMPLATE);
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
