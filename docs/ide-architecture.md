# Lite IDE 架构与关键决策

本文档由多轮设计方案、基准调研与 37 轮迭代验收蒸馏而成，供修改 LSP、Python 运行、性能优化、布局或桌面端时按需查阅。

## 1. 系统拓扑

```mermaid
flowchart LR
  subgraph Web["Web / Electron 渲染层（React + CodeMirror 6 + Xterm 6）"]
    LP["LeftPanel + FilesPanel\nWorkspace 严格隔离 + IDEA 文件树 + CodeOutline"]
    ED["CodeFileEditor (CM6) / RichMarkdownEditor\n无 Tab 单文档 + LRU 缓存 + 实时 Diff Gutter"]
    PYUI["PythonRunPanel\nIDEA Run Console + Stdin + Traceback 跳转"]
    WID["WidgetStudio + WidgetFrame\nSandboxed HTML + Shared State + AI Tools"]
    TERM["SnowyTerminalPane + TermXterm\n冬日雪景 Canvas + 单 PTY"]
  end

  subgraph Server["Node 服务端（Express + WS v99 + 独立 HTTP 路由）"]
    WC["WorkbenchClient (WS v99)\n文件读写 / Watch / SCM / 终端 / Workspace"]
    LSP["server/language/ (/api/language/*)\nLanguageManager (LRU≤3) + 无泄漏 Overlay + ExternalTokens"]
    PYR["server/python-runner.ts (/api/python/*)\nNDJSON 流式执行 + python-env 解释器发现"]
    WSR["server/widgets/ (/api/widgets/* + /ws/widgets v1)\nVersion Store + Live Hub + Restricted Pi Agent"]
    TSGO["typescript-lsp (tsgo 7.1.2)"]
    PYRT["pyright 1.1.414 (bundled)"]
    PTY["node-pty + ripgrep (rg) + git"]
    WC --> PTY
    LSP --> TSGO & PYRT
  end

  LP & ED & TERM <--> WC
  ED & LP --> LSP
  PYUI --> PYR
  WID <--> WSR
```

- **协议边界**：核心 WebSocket 保持 **v99**；LSP（`/api/language/*`）与 Python 运行（`/api/python/*`）全部走独立 HTTP 路由（复用 `originAllowed`、JSON Content-Type、`withToken`、`clientId` 与 `!switchingWorkspace && cwd === req.cwd` 校验），连旧服务端返回 404/非 JSON 时前端静默降级不抛错。Widgets 使用独立 `/ws/widgets` v1 与 `/api/widgets/*`，不改变核心握手。

---

## 2. 关键架构决策与实测基准

### 2.1 TypeScript LSP 选型：`tsgo`（`typescript@7.1.2`）+ 根 `tsconfig.json`

同等真仓实测（含 solution 风格根 `tsconfig.json`，不改动三份子配置、不加 `composite`、零多余 `.d.ts`/`.tsbuildinfo`）：

| 指标 | 方案 A（`ts 5.9.3` + `tsls 5.3.0`，禁用 syntax server） | 方案 B（`typescript-lsp: npm:typescript@7.1.2` `tsgo`） | 选型结论 |
| --- | --- | --- | --- |
| 冷启动 `definition` | `985 ms` | **`89 ms`（-91%）** | 选方案 B |
| 进程树内存 RSS | `1,249 MB` | **`500 MB`（-60%）** | 选方案 B |
| `killPidTree` 跨文件引用 | 17 处 / 7 文件（`45 ms`） | 17 处 / 7 文件（**`3 ms`**） | 选方案 B |
| 恶意 `tsconfig` 插件免疫 | 依赖配置禁用 | Go 原生进程物理不可执行 JS 插件 | 选方案 B |

**必须保留的配套约束**：
- `typescript@7.1.2` 不提供 `ts.createSourceFile` 等 JS AST API，因此 `typescript@5.9.3` 必须保留在 `devDependencies` 服务 `tsc` 与校验脚本，`typescript-lsp` 以 npm 别名并行安装。
- `tsgo` 不自动监听磁盘变更，须由服务端在 `FilesService.writeFile` 与 `/api/scm-operation` 成功后主动推送 `workspace/didChangeWatchedFiles`。

### 2.2 性能剖析与「不重写 Rust 后端」决策

实测剖析结论：
- Node 后端读盘 + SHA-256 仅 **`0.57–0.89 ms`**（连 940 KB `styles.css` 也 `< 1 ms`），后端 I/O **不是瓶颈**；
- 真正的卡顿来自前端无缓存重建、单槽位 `fileContent` 竞态、空跑同步 `highlightLines()`、每次切文件触发 5 个 `git` 子进程风暴与未分包的重型编辑器依赖。

**架构落地方案**：
1. 已落地：`web/src/file-content-cache.ts`（40 文件 / 16 MiB 有界 LRU 缓存，切文件 `< 5 ms` 零白屏）、`requestId` 文件消息订阅、移除无用同步 `highlightLines()`、`React.lazy` 懒加载 `RichMarkdownEditor` / `ChangesPanel` / `SettingsModal` / `FileGitHistoryPanel` / `PythonRunPanel` / `SqlitePreview`、服务端 `scmQuery("status")` 1.5s 合并缓存与 `readFile` SHA-256 缓存、生产轻量启动脚本 `npm run start:prod`。
2. **Rust 长期定位**：不重写 Node HTTP/WS 后端（省 `< 1 ms` 且重做 Windows ConPTY 成本极高）；未来仅当明确追求「整机桌面内存 `< 100 MB`」或「10 万+ 文件仓零 `git` 子进程」时，再立项用 **Tauri 2（替换 Electron Chromium 壳）** 或 `gix` 原生 Git 插件。

### 2.3 Python LSP（内置 Pyright）与文件内运行控制台

- **共享解释器发现（`server/python-env.ts`）**：优先级 `.venv`/`venv`/`env` > `VIRTUAL_ENV`/`CONDA_PREFIX` > `uv` 托管高版本 Python > 系统 `$PATH`；按工作区缓存 30s 并以 `realpathSync` 去重。
- **Pyright 协议兼容（`server/language/engines/python.ts` & `manager.ts`）**：
  - 优先工作区 `.venv` / `$PATH` 的 `basedpyright-langserver`/`pyright-langserver`，默认回退内置 `node_modules/pyright/langserver.index.js`（由当前 Node + `ELECTRON_RUN_AS_NODE=1` 启动）。
  - 与 `tsgo` 不同，Pyright 必须先收到 `textDocument/didOpen` 才会响应查询；`ServerInstance.openedDiskDocs` 负责按 `mtimeMs` 同步磁盘打开态，并在进入脏草稿 overlay 时平滑切换。
  - `LspConnection` 响应 Pyright 主动发起的 `workspace/configuration`，用户切换解释器时实时推送 `workspace/didChangeConfiguration`。
- **Python Run Console（`server/python-runner.ts` & `PythonRunPanel.tsx`）**：
  - 支持顶栏 `▶`、行号槽 `if __name__ == "__main__":` 绿色矢量 `▶`、快捷键 `⌃R` / `⌘⇧R`；运行前自动保存脏草稿。
  - `POST /api/python/run` 输出 `application/x-ndjson` 流（`start`/`stdout`/`stderr`/`truncated`/`exit`），上限 `512 KiB`，默认 `30s` 超时可切不限时，支持刷题 Stdin 复用框、实时 `input()` 输入条、可点击 Traceback 跳行与 `-pid` 进程组强杀。

---

## 3. 安全、进程与构建红线

1. **无泄漏 LSP Overlay**：每个请求携带 `{ path, dirty, hash?, text? }`；服务端未知 `hash` 时返回 `needText: true` 补传全文；遇到 `dirty: false`、文件保存、关闭、其他客户端查询或 30s 空闲超时，立即发 `didClose` 释放内存草稿。
2. **外部只读声明令牌（`server/language/external-tokens.ts`）**：高熵随机 token，绑定 `(clientId, cwd)` 且 LRU 有界；颁发前强制 `realpathSync` 校验——拒绝 `~/.lite-ide/`、`~/.lite-ide-desktop/`、`~/.pi/`、`~/.ssh/`、`DATA_DIR`、`.env*`，仅放行源码/声明后缀（`.d.ts`/`.ts`/`.js`/`.pyi`/`.py`/`.java` 等），读取上限 `2 MiB`。
3. **打包态环境变量与签名**：剥离 `LITE_IDE_TOKEN` 及凭据变量；保留 `ELECTRON_RUN_AS_NODE=1`；Python 探测与执行始终注入 `PYTHONDONTWRITEBYTECODE=1` 避免污染 macOS 已签名应用包；所有子进程 `detached: true` + `killPidTree` 兜底。
4. **生产终端防假死（`web/vite.config.ts` `fixXtermDecrqmEnum`）**：`@xterm/xterm@6.0.0/lib/xterm.mjs` 的 `InputHandler.requestMode` 在 Rollup 生产打包中会裁掉未赋值局部声明 `let r;` 但保留 `void 0 || (i = {})`，运行 `omp` 等发送 DECRQM 的 TUI 时抛出 `ReferenceError: i is not defined` 锁死写入队列。必须保留 `fixXtermDecrqmEnum()` 构建插件。
5. **终端本地文件拖放**：Electron 通过 preload 的 `webUtils.getPathForFile()` 获取 OS-backed `File` 的绝对路径，Web 使用 `text/uri-list`；无法取得完整路径时只提示，不猜文件名或上传内容。`terminal_list` 公开实际 shell 的 `pathStyle`，前端按 POSIX、PowerShell 或 cmd 规则转义并插入当前 PTY，多路径以单个空格分隔，不自动回车；控制字符及 cmd 展开字符明确拒绝。
6. **Widget 沙箱与 Agent 最小权限**：Widget 是单一 HTML 文档，通过不带 `allow-same-origin` 的 `srcDoc` iframe 运行；CSP 禁止网络连接、表单和对象嵌入，宿主仅接受来源窗口、Widget ID、帧 ID 和大小均匹配的消息。HTML/状态/运行结果上限分别为 2 MiB/1 MiB/1 MiB，Presence 4 KiB，下载 32 MiB 且必须宿主确认。`/ws/widgets` v1 独立承载版本、状态、Presence 和 Agent 事件，复用 Origin/Token/clientId/Workspace 校验。Pi `customTools` 仅注册 `widget_*`，禁用内置文件/Bash 工具与外部扩展；模型通过 `widget_frames` + `widget_run` 操作指定在线帧，可返回 JSON 或有界 PNG/JPEG。

---

## 4. UI、桌面端与交互规格

- **JetBrains IDEA Islands 浮岛骨架**：外框 `#ebedf0`（暗色同步令牌）、三张纯白 `#ffffff` 圆角卡片、对称 `8px` 间距；左侧统一 `260px`（收起 `56px` 窄轨，`< 1180px` 转浮层抽屉零幽灵占位）；顶栏 Web `40px` / macOS Electron `46px`，顶栏所有控件统一 `28px` 高度与 `3px` 间距；脏态「保存」采用与雪景呼应的冰蓝轻胶囊。
- **macOS Electron 标题栏防撞**：`titleBarStyle: "hidden"` 红绿灯固定在 `(x: 18..70, y: 17..29)`；Workspace 切换器 `padding-left: 78px`；`.project-panel-toggle` 禁止 `position: fixed`；`.ide-workbench-root > .notices` 固定为底部居中 `position: fixed` 浮层 Toast，绝不挤压顶部栏。
- **Workspace 严格隔离**：`FilesPanel` 在已选 Workspace（`workspaceProjects !== undefined`）下严格只渲染成员目录，不混入外部 `cwd`；`LeftPanel` 自动把越界 `cwd` 对齐到 `selectedGroup.paths[0]`；`workbench-client.ts` 静默忽略已切走 `workspaceId` 的过期 `terminal_create`。
- **Workspace 根终端**：`server/workspace-roots.ts` 在 Workspace 数据目录下维护真实根目录和成员项目链接，并以排他写入自动创建静态默认 `AGENTS.md`；新 Workspace 立即生成，旧 Workspace 下次准备时补齐，用户删除后重建，已有内容（包括空文件与自定义内容）不覆盖。终端初始 `cwd` 是该根目录，因此 `ls` 列出 `AGENTS.md` 与成员项目。文件/LSP/SCM 继续使用真实项目 `cwd`；同组项目切换复用同一终端槽，PTY 初始目录及命令目录必须位于根目录或 `allowedRoots` 成员项目内。同步和删除 Workspace 只移除根目录中的链接，项目目录、`AGENTS.md` 与用户创建的其他普通文件不动，因此非空根目录保留，同名重建复用既有文件。
- **全屏 TUI 重放**：`server/terminal-screen.ts` 使用 `@xterm/headless` 以 `scrollback: 0` 镜像每个 PTY 的当前屏幕与 resize。普通 shell 仍重放有界原始输出；alternate screen 则通过 `@xterm/addon-serialize` 重建当前屏幕、光标位置、终端模式与光标可见性，避免超过 200,000 字符后从截断 ANSI 流中间恢复导致丢字或错位。快照沿用既有 `terminal_output(replay: true)`，核心协议保持 v99；终端重启、关闭及 Registry 回收时同步释放镜像。
- **IDEA 代码导航**：捕获阶段全局 Back/Forward（macOS `⌃⌘←/→`、`⌃⌘` 横向滚轮/横滑、`⌘[/]`、`⌘⌥←/→`、`Ctrl+Alt+←/→`、`Alt+←/→`、`Ctrl+-`、鼠标侧键 3/4）；`F12` / `⌘+Click` 支持「Go to Declaration or Usages」（在声明处点击弹出或直跳引用处），多目标弹出 IDEA 风格「选择定义」列表。
- **实时 Diff Gutter 与回滚浮层**：`web/src/file-diff-markers.ts` 实时对比已保存基线与未保存草稿；点击红三角 `▸` 或绿竖条弹出 `DiffHunkPopover` 查看删除/改前内容、复制或一键可撤销回滚；相邻新增/修改行通过 `.join-bottom`（`border-radius: 0` + `height: calc(100% + 1px); margin-bottom: -1px`）无缝连成整条绿色竖条。
