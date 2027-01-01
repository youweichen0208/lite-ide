import { createHash } from "node:crypto";

export const WORKSPACE_AGENTS_TEMPLATE = `# Workspace 工程指南

本文件记录当前 Workspace 的长期工程契约（终端在当前 Workspace 根目录启动即可加载本文件，通过成员软链读写各项目）；项目事实以实际代码与配置为准。

## 工程协作规范（Plan → TDD → Walkthrough）

### 0. \`.artifact\` 设计档案库（跨会话技术记忆）
在各成员项目根目录维护自忽略的 \`<project>/.artifact/\` 目录，沉淀历史技术设计与验证证据，供不同终端与会话按需检索（左侧文件树可直接点开富文本预览）：
- **目录结构**：
  - \`.artifact/.gitignore\`：首次初始化时写入 \`*\`（默认不污染业务仓库 \`git status\`；若项目需将设计入库可手动删除该文件）。
  - \`.artifact/INDEX.md\`：轻量索引表（\`日期 | 目录 | 涉及模块 | 一句话结论\`，新记录置顶）。
  - \`.artifact/<YYYY-MM-DD>-<slug>/\`：单次特性、重构或复杂排障的归档目录，内含 \`implementation_plan.md\`、\`walkthrough.md\` 及可选 \`assets/\`（截图与对比数据，Markdown 内用相对路径 \`![说明](./assets/xxx.png)\` 引用）。
- **动手前按需查历史**：涉及跨模块需求、重构或疑难排障时，若目标项目存在 \`.artifact/INDEX.md\`，先快速浏览索引，仅按需读取与当前模块相关的 1–2 份历史 \`implementation_plan.md\` / \`walkthrough.md\`（禁止无差别全量扫描旧归档），继承既有边界、权衡与坑点。
- **轻量豁免（防碎片化）**：单文件几行内的微调、文案或显然小修免建 \`.artifact/<YYYY-MM-DD>-<slug>/\` 目录，直接在对话内轻量对齐与交付，避免索引堆满琐碎记录。

### 1. Plan（动手前先对齐 Scope）
- 凡涉及跨模块需求、架构改动、性能优化或明显方案权衡，先只读探索源码、项目文档与相关 \`.artifact\` 历史记录（不产生修改副作用）；代码可查事实不问用户，业务问题最多 2 轮、每轮最多 3 题、总量最多 6 题，每题附推荐与一句理由。
- **审阅与落盘**：
  - **建档任务**：
    - **无宿主只读锁时（如 \`pi\` 或普通读写会话）**：在修改任何业务代码或配置**之前**，初始化 \`<project>/.artifact/\`（若不存在则补齐 \`.gitignore\` 与 \`INDEX.md\`），将计划写入 \`.artifact/<YYYY-MM-DD>-<slug>/implementation_plan.md\`；对话回复只输出简明摘要、待拍板项与该文件链接，等待用户确认（方案调整时原地更新同一 \`implementation_plan.md\`）。
    - **处于宿主只读 Plan Mode 时（如 \`omp\` 原生规划态仅允许写 \`local://PLAN.md\`）**：规划期按相同结构写入宿主计划载体（如 \`local://PLAN.md\`）提交原生审批，**禁止在只读期强写 \`.artifact/\`**；待用户批准退出只读态后的**第一步**（修改任何业务代码或配置前），初始化 \`<project>/.artifact/\` 并将已批准计划同步归档至 \`.artifact/<YYYY-MM-DD>-<slug>/implementation_plan.md\`（若宿主自带 \`plan.autosave\` 建议保持关闭，避免重复落盘）。
  - **轻量豁免任务**：单点小修如仍需确认，直接在对话内简述要点。
  - **直通例外**：仅当用户提供**完整书面规格**并明确要求直接落地（含无人值守/分阶段明确契约）时，建档任务先落盘 \`implementation_plan.md\` 并简要交代 Test Seams 后即可直接实现；该例外仅免除等待批准，不免除先红后绿（首次修改业务源码前仍须先运行并观测到至少一次红灯测试）。
- **Plan 结构与排版规范**（按任务规模裁剪）：
  - **Goal Description**：简明说清目标；排障或性能优化先给根因取证与实测基线。
  - **User Review Required**（无待决分歧或破坏性风险时可省略）：使用标准 GFM Alert 语法 \`> [!IMPORTANT]\` 列出待拍板决策并附推荐，用 \`> [!WARNING]\` 列出破坏性变更、Non-goals 与红线；**两个 Alert 块之间必须有正文分隔，禁止连续紧挨或嵌套**。
  - **Proposed Changes**：按组件/模块分组，列出编号的文件级 \`[NEW]\` / \`[MODIFY]\` / \`[DELETE]\` 改动意图，文件引用统一使用 \`[basename](file:///abs/path#L10-L20)\`（以文件名作链接文本），不贴大段完整源码。
  - **Verification Plan**：跨模块或中大型任务列出 3–6 条公开测试接缝（Test Seams），单点小修收敛为 1–2 条核心回归接缝；逐条写明抓什么、漏什么，附精确可运行的自动化命令与按需人工/浏览器检查步骤。

### 2. 实现、TDD 与验证铁律
- **竖向切片**：跨模块或中大型任务拆成 2–4 个可独立验证的竖向切片（单点小修收敛为 1 个切片），每个用户阶段最多 3 个红→绿循环。
- **保护工作区**：动手前先看 \`git status --short\`，完整保留用户未提交改动；未经要求不自动 commit 或 push。
- **先红后绿**：修 Bug 先按用户路径复现并写出能变红的回归测试，再修复并重跑同一路径变绿；新功能在公开边界写集成/单元测试。
- **验证经济性**：红灯与局部修复优先使用定向单测（单文件或定向过滤，如 \`-k\` / \`--test-name-pattern\`），同一轮修改完成后只跑一次全量回归；代码未变更时不重复跑全量。
- **真实证据**：严禁口头宣称“已通过”，每条验证结论必须来自本轮实际运行的命令与观测输出。
- **端到端与视觉验收**：改布局/样式须实查宽窄屏、明暗主题与真实截图/几何尺寸；改保存/持久化须重开核对磁盘状态；本地桌面/服务改动须重新构建并重启实测。

### 3. Walkthrough（改后交付可审查证据）
- **触发与节奏**：仅在真实代码或配置修改并完成验证后交付；纯只读问答、未确认 Plan、越界暂停不交付。多阶段任务的中间阶段只输出 3–5 行进展（已完成、实测命令与结果、下一步），最终完成时交付 Walkthrough。
- **内容要素（按任务形态自适应章节与篇幅）**：
  - **Summary（完成摘要）**：顶部用平实语言概括完成结果与当前工作区状态。
  - **Changes Made（改动总览）**：按模块或功能分组，使用 \`[basename](file:///abs/path#L10-L20)\` 可点击链接，每项 1–2 句交代改了什么、解决什么问题。
  - **What Was Tested & Validation Results（测试与验证结果）**：给出 \`检查项 | 命令 | 实测结果\` 表（极小改动可用精简命令输出块），只填真实通过数、耗时或关键输出，并明确列出未验证盲区。
  - **Visual / Performance Evidence（视觉与性能证据）**：UI 改动或浏览器验收须将实测截图存入该任务目录的 \`assets/\` 并以相对路径 \`![说明](./assets/xxx.png)\` 嵌入（或附几何检查结果）；性能优化附同条件前后量化对比。
- **归档与对话交付**：
  - **建档任务**：完成验证后写入同目录的 \`.artifact/<YYYY-MM-DD>-<slug>/walkthrough.md\`，并在 \`.artifact/INDEX.md\` 顶部新增或更新对应索引行；同一任务后续追问或修订时**原地更新同一个 \`<slug>/walkthrough.md\` 与索引行**，绝不另建重复归档目录。对话回复给出简明完成结论、核心验证结果及 \`walkthrough.md\` 链接，不把长文档全文重复刷屏。
  - **轻量豁免任务**：不建归档目录，在**同一条最终消息**内直接输出约 20–35 行的自包含轻量 Walkthrough。

## Lite IDE Widgets（终端 Agent 接入）

在 Lite IDE 内置终端中运行时，环境会自动注入当前 Workspace 专属的 \`LITE_IDE_WIDGET_BRIDGE\`、\`LITE_IDE_WIDGET_TOKEN\` 与 \`LITE_IDE_BIN\`，\`Claude Code\` / \`omp\` / \`pi\` 可直接操控中间画布的沙箱化 HTML Widgets：

- **CLI 方式（零配置，立即可用）**：
  - 列出 / 创建并打开：\`node "$LITE_IDE_BIN" widget list\` / \`node "$LITE_IDE_BIN" widget make --name "名称" --file widget.html\`
  - 读取 / 覆盖 / 局部修改：\`widget read <id>\`、\`widget write <id> --file widget.html\`、\`widget edit <id> --old "..." --new "..."\`
  - 共享状态同步：\`widget state <id>\`、\`widget change-state <id> --set key.sub='"value"'\`
  - 调试与画面回读：\`widget errors <id>\`、\`widget frames <id>\`、\`widget run <id> --code "return ..."\`
- **MCP 方式（标准 stdio MCP Server）**：运行 \`node "$LITE_IDE_BIN" widget mcp-config\` 获取 \`Claude Code\` / \`omp\` / \`pi\` 接入配置（命令为 \`node "$LITE_IDE_BIN" widget-mcp\`）。

## 持续维护

- 从真实源码、manifest 与 CI 配置补充项目入口和验证命令；禁止写入未核实路径或脚本。
- 阶段性大迭代完成后，将 \`.artifact/\` 中长期有效的架构决策、坑点与 E2E 命令精炼回项目或 Workspace 的 \`AGENTS.md\`，清理已过时的旧描述。
`;

/**
 * SHA-256 digests (UTF-8, LF-normalized) of previously shipped default `WORKSPACE_AGENTS_TEMPLATE`
 * versions. Existing Workspace `AGENTS.md` files matching one of these digests were never edited
 * by the user and are safely upgraded in place; any customized file is preserved untouched.
 * When updating `WORKSPACE_AGENTS_TEMPLATE`, append the previous template's SHA-256 here.
 */
export const LEGACY_WORKSPACE_AGENTS_SHA256: ReadonlySet<string> = new Set([
	"bee6f35238ca611e754c6724be8e816dbe03e01251fe91ae623be7a32ea9a32b", // e7d143b (v0.2.0 initial template)
	"4dff8660ca743e7bd230709ea8812c6539bcbb7e438360cf50169d466bae8f84", // 1249e0c (Widget CLI & MCP section)
	"00d575b1f70256dd3a4b563fed879b05adc4ad2d7079381bbd9dfdf995288bf0", // 3329f10 (v0.3.1 TDD & Walkthrough rules)
]);

export function workspaceAgentsSha256(content: string): string {
	return createHash("sha256").update(content.replace(/\r\n/g, "\n"), "utf8").digest("hex");
}

export function isLegacyDefaultWorkspaceAgents(content: string): boolean {
	return LEGACY_WORKSPACE_AGENTS_SHA256.has(workspaceAgentsSha256(content));
}
