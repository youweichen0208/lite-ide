# Lite IDE 项目指南

Lite IDE（`@youweichen/lite-ide`）是纯轻量 IDE 工作台（Web + Electron 桌面应用），采用 JetBrains IDEA Islands 三栏浮岛布局：左侧 Workspace 文件树与代码大纲、中间无 Tab 单文档编辑器（CodeMirror 6 + 富文本 Markdown + Python Run Console + Git Review/Blame/History）、右侧雪景极简 PTY 终端，并提供沙箱化 AI 协同 Widgets。WebSocket 协议锁定 **v99**，LSP、Python 运行和 Widgets 分别走独立 HTTP / WebSocket 路由。

## 上下文指针（按需读取）

- **架构拓扑、选型基准与安全/UI 规格**：改 LSP、Python 运行、性能优化、布局或桌面标题栏时先读 [ide-architecture.md](docs/ide-architecture.md)。
- **分模块 E2E 测试与视觉验收矩阵**：规划回归测试、核对性能预算或做发布验收时先读 [e2e-verification.md](docs/e2e-verification.md)。
- **桌面打包与三平台发布门禁**：改动构建、原生依赖或打包配置前先读 [.github/workflows/ci.yml](.github/workflows/ci.yml) 与 [.github/workflows/release-desktop.yml](.github/workflows/release-desktop.yml)。

## 核心契约与高频雷区

- **TypeScript / Python LSP 隔离与安全**：
  - TypeScript LSP 使用 `typescript-lsp`（`npm:typescript@7.1.2`，`tsgo --lsp --stdio`），**不可替换** `devDependencies` 中的 `typescript@5.9.3`（构建与 AST 校验脚本依赖 5.9 API）；根 `tsconfig.json` 保持无副作用 solution 引用，不改三份子配置；服务端主动向 `tsgo` 推 `didChangeWatchedFiles`。
  - Python LSP 使用内置 `pyright@1.1.414`（`server/language/engines/python.ts`），依赖 `openedDiskDocs` 维护 `didOpen` 磁盘同步及 `workspace/configuration` 回调返回选中解释器。
  - **无泄漏 Overlay 与外部只读令牌**：未保存草稿在切回干净态、保存、关闭、换客户端或空闲超时后必须发 `didClose` 还原磁盘权威；外部声明文件令牌绑定 `(clientId, cwd)`，颁发前 `realpath` 拒绝 `~/.lite-ide`、`~/.lite-ide-desktop`、`~/.pi`、`~/.ssh`、`DATA_DIR`、`.env*` 等敏感路径并白名单源码后缀。
  - **Electron 打包态子进程**：LSP 与 Python 子进程统一 `detached: true`、`windowsHide: true`，保留 `ELECTRON_RUN_AS_NODE=1`、剥离 `LITE_IDE_TOKEN` 等敏感变量，Python 探测注入 `PYTHONDONTWRITEBYTECODE=1`（防止往签名包内写 `.pyc` 破坏 macOS `codesign --deep`），退出时用 `killPidTree` 清理整棵进程树。
- **Python 文件内运行**：共享解释器优先级 `.venv` > `VIRTUAL_ENV`/`CONDA_PREFIX` > `uv` > 系统 `$PATH`；运行前自动保存脏草稿，`-u` + `PYTHONUNBUFFERED=1` 流式输出 NDJSON，上限 `512 KiB`，停止/超时按进程组（`-pid`）强杀。
- **性能与架构红线**：保持无 Tab 单文档模型、LRU 文件缓存（`web/src/file-content-cache.ts`）与 `requestId` 订阅（禁止回退单槽位 `fileContent`）；重型面板统一 `React.lazy` 拆分；禁止对 CM6/Markdown 跑同步 `highlightLines`；`FilesService.scmQuery("status")` 保留 1.5s 合并缓存；**不将 Node 后端重写为 Rust**（0.89ms 文件 I/O 非瓶颈，远期降内存路线仅限 Tauri 2 壳 / `gix`）。
- **界面、桌面端、Workspace 隔离与终端**：
  - 视觉基准为 IDEA Islands（`#ebedf0` 外框 + `#ffffff` 三浮岛 + 对称 `8px` 间距 + `40px` Web / `46px` macOS 顶栏 + 顶栏按钮统一 `28px` 基线），`web/src/styles.css` 仅用设计令牌（过 `npm run check:design`），文案同步 `web/src/i18n.tsx` 中英文。
  - `.ide-workbench-root > .notices` 必须保持底部居中 `position: fixed` 浮层，绝不占顶部文档流挤压 macOS 红绿灯（`x:18..70, y:17..29`）。
  - Workspace 严格隔离：`FilesPanel` 在已选 Workspace 下只渲染该 Workspace 成员，不混入外部 `cwd`；`LeftPanel` 启动/删项目后自动 `set_cwd` 对齐首个成员；`server/workbench-client.ts` 静默忽略已切走 `workspaceId` 的过期 `terminal_create`。终端从 `server/workspace-roots.ts` 维护的真实 Workspace 根目录启动，根目录同步成员项目链接并自动创建默认 `AGENTS.md`；旧 Workspace 下次准备时补齐（未手改的历史默认模板自动升级，用户自定义文件保留不覆盖），删除 Workspace 不删除该文件；同组切换项目复用终端，链接解析后的项目路径仍须通过 `TerminalManager.allowedRoots` 校验。
  - **生产终端防假死**：`web/vite.config.ts` **必须保留** `fixXtermDecrqmEnum()` 插件，防止 Rollup 裁剪 `@xterm/xterm` `requestMode` 导致 DECRQM TUI 假死。

## 按改动查入口

| 改动领域 | 先读文件与应保持的行为 |
| --- | --- |
| HTTP / WebSocket 协议 | `server/index.ts`、`server/workbench-client.ts`、`server/protocol.ts`、`web/src/types.ts`、`web/src/use-workbench.ts`；改 WS 协议同步更新 `server/protocol-version.ts` 与 `web/src/protocol-version.ts`。 |
| AI Widgets 与沙箱 | `server/widgets/{store,state,protocol,hub,routes,agent-session,agent-tools,agent-prompt}.ts`、`web/src/widgets/{use-widgets,frame-bridge}.ts`、`web/src/components/{WidgetStudio,WidgetFrame,WidgetAgentPanel,WidgetGallery,WidgetHost}.tsx`；核心 WS 保持 v99，Widget 使用 `/ws/widgets` v1；Agent 仅注册 `widget_*` 工具并禁用内置文件/Bash 工具及外部扩展。 |
| 多语言 LSP 与导航 | `server/language/manager.ts`、`lsp-connection.ts`、`external-tokens.ts`、`routes.ts`、`engines/{typescript,python}.ts`、`web/src/language-client.ts`、`code-navigation.ts`、`components/{CodeOutline,ReferencesPanel,LspStatusIndicator}.tsx`。 |
| 编辑器、Diff 槽与文件缓存 | `web/src/components/{CodeFileEditor,FilePreview,CodeWorkspace,RichMarkdownEditor}.tsx`、`web/src/{file-content-cache,file-diff-markers,code-editor-languages,file-document}.ts`、`server/files-service.ts`。 |
| Python 文件内运行 | `server/python-env.ts`、`server/python-runner.ts`、`web/src/python-runner-client.ts`、`web/src/components/PythonRunPanel.tsx`。 |
| Workspace 与文件树 | `web/src/components/{LeftPanel,FilesPanel,TopBar,FooterBar}.tsx`、`web/src/project-workspaces.ts`、`server/project-workspaces.ts`、`server/workspace-roots.ts`。 |
| 终端、SCM 与 Review | `server/terminals.ts`、`server/terminal-screen.ts`（alternate screen 快照重放）、`server/terminal-registry.ts`、`server/scm.ts`、`server/scm-review.ts`、`server/scm-operation.ts`、`web/src/components/{SnowyTerminalPane,TermXterm,ChangesPanel,FileGitHistoryPanel,ReviewActions}.tsx`、`web/vite.config.ts`。 |
| 桌面端、打包与 CLI | `electron/main.mjs`、`electron-builder.yml`、`bin/lite-ide.mjs`、`Dockerfile`、`web/src/styles.css`、`web/src/i18n.tsx`。 |

## 验证与提交前门禁

- **代码约定**：Node.js ≥22.19.0、ESM、Tab 缩进；安装依赖后必过 `npm run check:lockfile`；跨会话草稿存不入库的 `.scratch/<feature>/`。
- **高频针对性验收**（依赖 `dist/` 先 `npm run build`，完整矩阵见 [docs/e2e-verification.md](docs/e2e-verification.md)）：
  - Widget 沙箱 / 共享状态 / Agent 工具：`npm run test:widget`；真实模型按需 `LITE_IDE_WIDGET_LIVE_TEST=1 npm run test:widget:live`
  - 布局 / 浮岛 / Workspace 隔离 / 终端本地文件拖放与 DECRQM：`node tests/ide-three-column-layout-test.mjs`
  - 代码导航 / TS LSP：`node tests/language-typescript-test.mjs && node tests/code-navigation-browser-test.mjs`
  - Python 运行与 Pyright LSP：`npx vitest run tests/unit/python-runner.test.ts tests/unit/python-lsp.test.ts && node tests/python-ide-browser-test.mjs`
- **提交前全量门禁**：`npm run check:lockfile && npm run check:protocol && npm run check:testenv && npm run check:test-integrity && npm run typecheck && npm test && npm run build && npm run test:ide-browser && node tests/python-ide-browser-test.mjs && npm run test:smoke && git diff --check`
- **发布门禁**：`@youweichen/lite-ide` 版本同步 `package.json` 与 `package-lock.json`；三平台离线打包回归通过后才上传，**Windows 终端读写失败必须阻断发布**。
