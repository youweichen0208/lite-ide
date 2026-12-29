# Lite IDE

[English](#english) · [架构与选型](docs/ide-architecture.md) · [验收矩阵](docs/e2e-verification.md) · [许可协议](LICENSE)

**Lite IDE** 是一款纯轻量 Web + Electron IDE 工作台，采用 JetBrains IDEA Islands 三栏浮岛视觉设计：

- **左栏（Workspace 与大纲）**：多项目 Workspace 严格隔离、IDEA 风格文件树、文件搜索（`⌘P`）与符号大纲（Code Outline）。
- **中栏（无 Tab 单文档编辑器）**：CodeMirror 6 多语言代码编辑、ProseMirror 富文本 Markdown 编辑、LRU 文件缓存（已缓存切换 `< 5 ms`）、实时未保存 Diff 行号槽与一键回滚、Git Review / Blame / History。
- **内置代码智能（LSP）**：
  - **TypeScript / JavaScript**：内置 `typescript-lsp`（`tsgo 7.1.2` Go 原生二进制），冷启动定义跳转 `< 100 ms`；支持 F12 / `⌘+点击` 跳转定义、Go to Declaration or Usages、Hover 文档、跨文件引用面板、大纲与 `⌘P` 符号搜索。
  - **Python**：内置 `pyright` LSP 与项目解释器自动发现（`.venv` > `VIRTUAL_ENV`/`CONDA_PREFIX` > `uv` > `$PATH`）。
- **Python 文件内运行控制台**：顶栏 / 行号槽 `▶` / `⌃R` 一键运行当前脚本，NDJSON 流式输出、Stdin 复用与实时 `input()`、可点击 Traceback 跳行、进程组强杀。
- **右栏（雪景极简 PTY 终端）**：基于 `@xterm/xterm` 6 + `node-pty` 的高性能工作区终端，完整支持 DECRQM 现代 TUI。
- **AI 协同 Widgets**：用提示词生成 To-Do、白板和轻量画布工具；独立沙箱、不可变版本、跨客户端共享 JSON 状态与 Presence，AI 可读取/修改状态并在指定画布帧中运行代码。

---

## 快速开始

需要 **Node.js ≥ 22.19.0**（Linux 从源码构建 `node-pty` 时需要 Python、make 和 C++ 编译器）。

```sh
npm run check:lockfile
npm ci
npm run build
npm start
```

打开 `http://127.0.0.1:8787`。

- **开发模式（热重载）**：`npm run dev`
- **生产轻量模式**：`npm run start:prod`
- **Electron 桌面版**：先执行 `npm run build`，再执行 `npm run start:electron`
- **全局 CLI**：安装 `@youweichen/lite-ide` 后，可在任意目录运行：
  ```sh
  lite-ide --cwd /path/to/project --port 8787
  ```
  加 `--no-browser` 可仅启动服务端；支持 `lite-ide server install|status|restart|stop|uninstall` 注册系统后台服务。

---

## AI 协同 Widgets

首次使用 AI 生成前，先用 Pi 配置模型提供商或订阅：

```sh
pi auth login <provider>
```

在底栏点击 **Widgets**，输入示例提示词即可开始，例如：

- `创建一个待办清单，支持添加、勾选和删除任务`
- `创建一个多色白板，支持画笔、清空和导出 PNG`

生成后可继续要求 AI 添加/勾选任务、修复界面错误，或读取并操作白板。Widget 以单一 HTML 文档保存，支持版本回滚；沙箱不能读取宿主 DOM、Token、Cookie 或存储，导出文件需要用户确认。每个 Widget 的 HTML 版本、共享状态和 AI 会话均按 Workspace 隔离并存入 `LITE_IDE_DATA_DIR/widgets/`。

也可在 **粘贴 HTML 新建** 中直接运行自有 Widget。浏览器 SDK 提供 `lite.state`、`lite.presence`、`lite.send` 和 `lite.download`；Agent 仅获得 Widget 工具，不自动获得 Bash 或项目文件写入权限。

专项验证：

```sh
npm run test:widget
LITE_IDE_WIDGET_LIVE_TEST=1 npm run test:widget:live
```

第二条命令使用真实模型和 Pi 凭据，不进入离线 CI。可用 `LITE_IDE_WIDGET_MODEL=provider/model` 为 Lite IDE 单独指定模型（选项来自 `pi --list-models`），例如 `anthropic/claude-haiku-4-5`。

---

## 环境变量与数据目录

| 变量 / 路径 | 说明 |
| --- | --- |
| `PORT` | 监听端口（默认 `8787`） |
| `LITE_IDE_CWD` | 启动工作目录（默认当前目录） |
| `LITE_IDE_DATA_DIR` | 工作台数据目录（Web 默认 `~/.lite-ide`，桌面版默认 `~/.lite-ide-desktop`） |
| `LITE_IDE_HOST` | 监听地址（默认 `127.0.0.1`） |
| `LITE_IDE_ALLOW_HOSTS` / `LITE_IDE_ALLOW_ORIGINS` | 反向代理或自定义域名访问时的白名单 |
| `LITE_IDE_TOKEN` | 可选访问口令（公网或局域网暴露前务必设置） |
| `LITE_IDE_PRESERVE_PATH=1` | 保留启动时的 `PATH`，跳过平台附加目录探测 |
| `LITE_IDE_WIDGET_MODEL` | 可选 Widget 专用模型，格式 `provider/model`，选项来自 `pi --list-models` |
| `LITE_IDE_OFFLINE=1` | 离线模式：跳过自动更新检查与 Windows 备用 Shell 下载 |

---

## Docker 部署

```sh
docker compose up -d --build
```

默认仅绑定 `127.0.0.1:8787`，数据持久化在 `/data/lite-ide`。如需挂载宿主项目目录，在 [docker-compose.yml](docker-compose.yml) 中挂载 `/workspace`。

---

## 本地构建与全量验证

```sh
npm run check:lockfile
npm run check:protocol
npm run check:testenv
npm run check:test-integrity
npm run check:design
npm run typecheck
npm test
npm run build
npm run test:ide-browser
node tests/python-ide-browser-test.mjs
npm run test:smoke
```

更多模块级测试与桌面打包验收详见 [docs/e2e-verification.md](docs/e2e-verification.md)。

---

## English

**Lite IDE** is a lightweight Web & Electron IDE workbench designed around a JetBrains IDEA Islands three-column floating layout:

- **Workspace & Outline**: Strictly isolated multi-project workspaces, file tree, quick open (`Cmd/Ctrl+P`), and code outline.
- **Single-Document Editor**: CodeMirror 6 + rich ProseMirror Markdown editing, bounded LRU file cache (`< 5 ms` cached switches), live unsaved diff gutter with hunk revert, and Git Review / Blame / History.
- **Built-in Language Intelligence (LSP)**:
  - **TypeScript / JavaScript** powered by bundled native `tsgo` (`typescript@7.1.2`)
  - **Python** powered by bundled `pyright` with automatic virtualenv / `uv` / system interpreter discovery
- **Inline Python Runner**: Streaming NDJSON run console, reusable Stdin + live `input()`, clickable tracebacks, and process-group termination.
- **Integrated PTY Terminal**: Minimalist snow-themed `xterm.js` 6 + `node-pty` terminal per workspace.
- **AI Collaborative Widgets**: Prompt-generated to-do lists, whiteboards and lightweight canvas tools with sandboxed HTML, immutable versions, shared JSON state and AI-operated frames.

### Quick Start

Requires **Node.js >= 22.19.0**.

```sh
npm run check:lockfile
npm ci
npm run build
npm start
```

Open `http://127.0.0.1:8787`, or launch the desktop shell with `npm run start:electron`.
For CLI deployment, use `lite-ide --cwd /path/to/project --port 8787` or `docker compose up -d --build`.

### AI Widgets

Configure a provider with `pi auth login <provider>`, then open **Widgets** in the footer. Ask AI to create a to-do app or whiteboard, then keep prompting it to change tasks, fix errors or operate the canvas. Widget HTML versions, shared state and agent sessions are isolated per Workspace under `LITE_IDE_DATA_DIR/widgets/`.

Run `npm run test:widget` for offline verification. Set `LITE_IDE_WIDGET_LIVE_TEST=1` before `npm run test:widget:live` to exercise the configured real model. Override the model for Lite IDE with `LITE_IDE_WIDGET_MODEL=provider/model` (see `pi --list-models`).

For a custom provider, point `PI_CODING_AGENT_DIR` at a directory containing Pi's `models.json`, reference credentials with `$ENV_VAR`, and select its `provider/model`. The live test explicitly forwards `PI_CODING_AGENT_DIR`, `ARK_API_KEY`, and `ANTHROPIC_API_KEY` to its isolated server.

[Architecture](docs/ide-architecture.md) · [Verification Matrix](docs/e2e-verification.md) · [License](LICENSE)
