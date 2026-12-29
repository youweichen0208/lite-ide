# Lite IDE 端到端验证与验收矩阵

本文档提供按改动领域划分的自动化测试命令、性能预算与人工/视觉验收清单，确保 Agent 交付与人类评审使用同一套客观标准。

> 凡依赖生产包 `dist/` / `web/dist/` 的浏览器与冒烟测试，执行前先运行 `npm run build`。自起服务测试统一通过 `tests/lib/isolated-server.mjs` 与 `tests/lib/test-env.mjs` 隔离端口（≥8900）与临时数据目录。

## 1. 分模块自动化验收矩阵

| 改动领域 | 核心覆盖内容 | 执行命令 |
| --- | --- | --- |
| **IDE 三栏布局 / 浮岛视觉 / Workspace 隔离 / 终端拖放、DECRQM 与全屏重放** | 无多余面板、260px/56px 侧栏、IDEA 文件树、外部启动 `LITE_IDE_CWD` 不泄漏且零误报终端通知、CM6 与内嵌 Markdown、雪景 PTY 回显、本地文件路径转义插入且不自动回车、Web 无完整路径通知、DECRQM 防假死、超过 200,000 字符的 alternate screen 收起/重开后内容与行位一致、Review 与设置弹窗、1440/1180/1024/768px 零溢出与零幽灵列、macOS `lite-desktop-darwin` 红绿灯避让 | `node tests/ide-three-column-layout-test.mjs` |
| **TypeScript LSP 与服务端安全** | `tsgo` 启动、`killPidTree`（17/7）与 `workspacePath`（13/4）跨文件引用、未保存 Overlay 与 `didClose` 还原、外部只读令牌 `(clientId, cwd)` 绑定与敏感路径拒绝 | `npx vitest run tests/unit/language-lsp.test.ts && node tests/language-typescript-test.mjs` |
| **前端代码导航与 Diff 槽交互** | F12 / ⌘+点击跳转定义、Go to Declaration or Usages、Back/Forward 导航栈、悬停文档、大纲、⌘P 符号搜索、实时未保存 Diff 标记与 `DiffHunkPopover` 回滚 | `npx vitest run tests/unit/code-navigation.test.ts tests/unit/file-diff-markers.test.ts && node tests/code-navigation-browser-test.mjs` |
| **Python 文件内运行与 Pyright LSP** | 解释器发现优先级、流式 stdout/stderr、Stdin 刷题输入、Traceback 跳转、死循环进程组强杀、512 KiB 截断、Pyright `didOpen` 同步与跨文件 F12/Hover/大纲 | `npx vitest run tests/unit/python-runner.test.ts tests/unit/python-lsp.test.ts && node tests/python-ide-browser-test.mjs` |
| **AI Widgets / 沙箱 / 共享状态 / Agent 工具** | 不可变版本与原子状态、双客户端同步、Workspace/Token/Origin 隔离、伪造帧与原型污染拒绝、真实 To-Do 和画布运行；真实模型另跑 live 测试 | `npm run test:widget`；真实提供商：`LITE_IDE_WIDGET_LIVE_TEST=1 npm run test:widget:live` |
| **文件缓存、SCM 与 Workspace 目录** | LRU 缓存淘汰与工作区切换失效、Workspace 持久化与成员隔离、SCM diff 解析 | `npx vitest run tests/unit/file-content-cache.test.ts tests/unit/project-workspaces.test.ts tests/unit/scm-diff.test.ts` |
| **设计令牌、协议与锁文件** | CSS 颜色/圆角设计令牌（0 errors / 0 warnings）、前后端协议版本 v99 同步、lockfile 完整性、测试隔离审计 | `npm run check:lockfile && npm run check:protocol && npm run check:testenv && npm run check:test-integrity && npm run check:design` |
| **全量单测、构建与冒烟套件** | Node 测试 + Vitest 全部单测 + Web/Server 生产构建 + 18 项隔离冒烟（含安全头、WS 畸形包、Token 泄漏、Workspace、SCM、TS LSP、Widget 安全、IDE 浏览器） | `npm run typecheck && npm test && npm run build && npm run test:ide-browser && npm run test:smoke` |

真实模型测试支持自定义提供商：将 `PI_CODING_AGENT_DIR` 指向含 Pi `models.json` 的隔离目录，在配置中用 `$ARK_API_KEY` 引用密钥，并设置 `LITE_IDE_WIDGET_MODEL=provider/model`。Live 测试仅显式透传该配置目录、`ARK_API_KEY` 与 `ANTHROPIC_API_KEY`；凭据不写入测试数据目录或截图。

## 2. 性能与内存回归基线

改动文件打开、缓存、编辑器渲染或 SCM 时，须对照以下基线复测：
- **已缓存文件切换**：`< 5 ms`，零「加载中…」闪烁。
- **首次打开常规文本/Markdown 文件**：`< 20 ms`（后端读盘 + SHA-256 `< 1 ms`）。
- **大文件（如 ~1 MB `web/src/styles.css`）**：`< 40 ms`，不得触发同步全文 `highlightLines()`；超过 `512 KiB` 只读截断态禁止向 LSP 推送未保存草稿。
- **生产轻量模式（`npm run start:prod`）**：浏览器 JS 堆保持低位，不常驻额外 Vite 开发服务器进程。

## 3. 人工与视觉验收清单（UI / 桌面 / 终端改动必查）

- **明暗双外观与断点**：实查 `1440px`、`1180px`、`768px` 浅色 + 暗色截图；三栏浮岛间距对称（`8px`），无水平滚动条、无裁切弹窗、无控件基线错位（顶栏按钮统一 `28px`）。
- Widget 视觉：`npm run build:web && node tests/widget-visual-test.mjs` 实查 1440/1180/768 的明暗截图、零水平溢出、可见画布和 AI 栏抽屉；Electron 桌面渲染同一 `tests/windows-rendering-test.mjs` 还覆盖 Widget 创建、点击和 opaque origin。
- **Electron macOS 桌面端（`npm run build && npm run dev:electron`）**：
  - 红绿灯与 Workspace 切换器、侧栏折叠按钮完全无碰撞；
  - 触发通知 Toast 时显示在底部浮层，不顶歪顶部栏；
  - 侧栏长项目名常态完整显示、悬浮才浮出 `+ / ↻ / ···`；
  - 连续新增/修改行在行号槽渲染为一条无断缝绿色竖条，点击可弹出 Diff 预览并一键还原；
  - 右侧雪景终端运行现代 TUI（如 `omp`）秒级渲染且输入正常无假死。
- **保存持久化**：修改代码或 Markdown 保存后，切换并重开文件核对磁盘内容一致。
