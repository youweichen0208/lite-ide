import { createHash } from "node:crypto";

export const WORKSPACE_AGENTS_TEMPLATE = `# Workspace 工程约定

## 工作方式
- **中断时机**：涉及异步、排队或连接时，测试要覆盖开始前、等待中、进行中三种中断。
- **停下确认**：改动会影响共享数据或其他使用方，或有未定事项会改变公开约定时，先给方案等我确认；其余直接做完。

## 计划与总结
跨模块需求、架构调整、性能优化或复杂排障才建档，小修不建。

- 目录：改动所在 Git 仓库根目录下的 \`.artifact/<YYYY-MM-DD>-<slug>/\`，截图放 \`assets/\`。首次创建时写 \`.artifact/.gitignore\`（内容为 \`*\`）。
- 索引：\`.artifact/INDEX.md\`，新记录置顶：\`日期 | 目录 | 模块 | 一句话结论\`。动手前先查索引，只读相关记录。
- 改代码前写 \`implementation_plan.md\`，验证后写 \`walkthrough.md\`。原生 Plan Mode 的计划用同样格式，批准后原样存入。
- 后续修改追加到原 \`walkthrough.md\`，不另建目录。

格式：中文；结论在前；对比和验证用表格，关键数字加粗；区分**实测**与**预估**；已有文件写成 \`[文件名](file:///绝对路径)\`；无内容的章节省略；新功能没有可测基线时，省略根因表和前后对比表。

**\`implementation_plan.md\`** 依次为：
1. \`Goal Description\`：目标；现状与根因表（维度、实测现状、真正原因、预期收益）；核心结论，架构变化附 mermaid 现状/目标图。
2. 方案对比与取舍：对比表标出推荐项，写明采用和不采用什么。
3. \`User Review Required\`：\`> [!IMPORTANT]\` 写待拍板决策和推荐，\`> [!WARNING]\` 写 Non-goals、破坏性变更和风险。
4. \`Open Questions\`：给 A/B/C 选项并标出推荐。
5. \`Proposed Changes\`：按可独立交付和回滚的 Phase 分组，文件标 \`[NEW]\` / \`[MODIFY]\` / \`[DELETE]\`，写改动意图和预期效果。
6. \`Verification Plan\`：验收表（指标、基线、各阶段目标）、测试命令、人工验收步骤。

**\`walkthrough.md\`** 依次为：
1. 改动总览：按 Phase 或模块列出文件、改动和解决的问题。
2. 实测前后对比表：改造前、改造后、变化；注明环境和测量方法，逐项对照计划目标。
3. 关键发现：用 \`> [!IMPORTANT]\` 写明被实测推翻的判断及后续影响。
4. 验证结果表：检查项、命令、实测结果；只列实际执行过的命令，数字照抄输出。
5. 未验证盲区。

## Lite IDE Widgets
需要操作中间画布时，运行 \`node "$LITE_IDE_BIN" widget --help\` 查看用法。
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
	"6c1e212ed717f1578cccd149f514481c045007cce64e34fce0281a1621b63870", // 80274b3 (.artifact archive workflow)
]);

export function workspaceAgentsSha256(content: string): string {
	return createHash("sha256").update(content.replace(/\r\n/g, "\n"), "utf8").digest("hex");
}

export function isLegacyDefaultWorkspaceAgents(content: string): boolean {
	return LEGACY_WORKSPACE_AGENTS_SHA256.has(workspaceAgentsSha256(content));
}
