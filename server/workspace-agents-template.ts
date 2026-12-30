export const WORKSPACE_AGENTS_TEMPLATE = `# Workspace 工程指南

本文件记录当前 Workspace 的长期工程契约；项目事实以实际代码与配置为准。

## 工程协作规范（Plan → TDD → Walkthrough）

### 1. Plan（动手前先对齐 Scope）
- 凡涉及跨模块需求、架构改动、性能优化或明显方案权衡，先读源码与项目文档；代码可查事实不问用户，业务问题最多 2 轮、每轮最多 3 题、总量最多 6 题，每题附推荐与一句理由。
- **只读审查**：只读计划阶段先在对话中审查 Plan；**未获确认不改代码**。唯一例外是用户提供**完整书面规格**并明确要求直接落地（含无人值守/分阶段明确契约），可简要交代 Plan 与 Test Seams 后实现。该例外仅免除等待用户批准，不免除先红后绿：首次修改业务源码前仍须先运行并观测到至少一次红灯测试。
- **批准后落盘**：用户批准后、首次代码或配置修改前，有 Artifact 目录时把**已批准 Plan** 写入该目录的 \`walkthrough.md\`（文件不存在则创建）。
- Plan 固定使用以下四节：
  - **Goal Description**：说清目标；排障或优化先给根因取证与实测依据。
  - **User Review Required**：用 \`IMPORTANT\` 列出待拍板决策并附推荐，用 \`WARNING\` 列出 Non-goals 与红线。
  - **Proposed Changes**：按模块列出编号的文件级 \`[NEW]\` / \`[MODIFY]\` / \`[DELETE]\` 意图改动，不贴大段伪代码。
  - **Verification Plan**：列出 3–6 条公开测试接缝（Test Seams），逐条写明抓什么、漏什么，附精确可运行的自动化命令与按需人工检查。

### 2. 实现、TDD 与验证铁律
- **竖向切片**：确认后拆成 2–4 个可独立验证的竖向切片，每个用户阶段最多 3 个红→绿循环。
- **保护工作区**：动手前先看 \`git status --short\`，完整保留用户未提交改动；未经要求不自动 commit 或 push。
- **先红后绿**：修 Bug 先按用户路径复现并写出能变红的回归测试，再修复并重跑同一路径变绿；新功能在公开边界写集成/单元测试。
- **验证经济性**：红灯与局部修复优先使用定向单测（单文件或定向过滤，如 \`-k\` / \`--test-name-pattern\`），同一轮修改完成后只跑一次全量回归；代码未变更时不重复跑全量。
- **真实证据**：严禁口头宣称“已通过”，每条验证结论必须来自本轮实际运行的命令与观测输出。
- **端到端与视觉验收**：改布局/样式须实查宽窄屏、明暗主题与真实截图/几何尺寸；改保存/持久化须重开核对磁盘状态；本地桌面/服务改动须重新构建并重启实测。

### 3. Walkthrough（改后交付可审查证据）
- **触发与节奏**：仅在真实代码或配置修改并完成验证后交付；纯只读、未确认 Plan、越界暂停不交付。多阶段任务的中间阶段只输出 3–5 行进展（已完成、实测命令与结果、下一步），最终阶段才输出完整报告。
- **单条自包含**：交付完整 Walkthrough 时（含多阶段任务的最终阶段），必须在同一条最终消息内自包含全部核心内容（\`Walkthrough\` 标题、改动总览、验证结果表、未验证盲区），不得拆分到多条消息或仅用简短完成摘要替代。
- **双档篇幅**：小改使用约 20–45 行轻量版；多阶段或复杂重构按 Phase 输出完整版。
- **改动总览**：按模块列出可点击文件链接，每项 1–2 句交代改了什么、解决什么问题。
- **验证结果表**：使用 \`检查项 | 命令 | 实测结果\`，只填真实通过数、耗时或关键输出，并明确列出未验证盲区。
- **视觉 / 性能证据**：按需附 UI 实测截图或几何检查结果、性能优化前后同条件量化对比。
- **统一交付落点**：完成实现与验证后，有 Artifact 目录时把 Walkthrough 追加到保存已批准 Plan 的**同一文件** \`walkthrough.md\`；同一任务后续修订更新该文件的 Plan 部分，后续实施结果继续写入该文件，不另建 \`plan.md\`、第二份 Walkthrough 或兼容别名。无 Artifact 目录时，Plan 与 Walkthrough 都在对话内交付，不向目标 Git 仓库写入临时任务文件。若 \`walkthrough.md\` 已存在且能确认属于当前任务，保留既有内容并更新对应部分；无法确认归属时不覆盖文件，改在对话交付并明确报告 Artifact 未落盘。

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
- 阶段性大迭代完成后，将长期有效的决策、坑点与 E2E 命令精炼回本文件，清理已过时的旧描述。
`;
