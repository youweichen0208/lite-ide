/**
 * Lite IDE Electron desktop main process.
 *
 * Architecture:
 *   - Forks a hidden Node server child process (`ELECTRON_RUN_AS_NODE=1`) using
 *     Electron's bundled Node runtime (`node-pty` rebuilt for Electron ABI).
 *   - Loads `http://127.0.0.1:{PORT}` in the main BrowserWindow once ready.
 *   - Tray: closing the window hides to tray; Quit cleanly stops the server child.
 *   - Auto-updater: `electron-updater` + GitHub Releases (explicit user action).
 *
 * Key contracts with `server/index.ts`:
 *   - Readiness banner: server stdout prints "⚡ lite-ide".
 *   - `LITE_IDE_PKG_ROOT`: tells server where `web/dist` lives.
 *   - `LITE_IDE_DATA_DIR`: desktop defaults to `~/.lite-ide-desktop` while sharing
 *     workspace catalog `~/.lite-ide/project-workspaces.json` with CLI mode.
 */

import { app, BrowserWindow, Tray, Menu, nativeImage, dialog, ipcMain, shell, screen } from "electron";
import { randomUUID } from "node:crypto";
import { fork } from "node:child_process";
import { createServer } from "node:net";
import { existsSync, mkdirSync } from "node:fs";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createAppUpdater } from "./app-updater.mjs";
import { desktopClientId } from "./client-identity.mjs";
import { agentRuntimeEnvironment, desktopServerExecutable } from "./agent-runtime-env.mjs";
import { desktopServerToken, desktopWindowUrl } from "./server-auth.mjs";
// electron-updater is a CJS package; destructure from default export under Node ESM.
import electronUpdaterPkg from "electron-updater";
const { autoUpdater } = electronUpdaterPkg;

const resolvePath = (p, base) => (base ? resolve(base, p) : resolve(p));
const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, "..");
const dataDir = resolvePath(
	process.env.LITE_IDE_DATA_DIR || join(process.env.HOME || process.env.USERPROFILE || app.getPath("home"), ".lite-ide-desktop"),
);
const explicitUserData = app.commandLine.getSwitchValue("user-data-dir");
if (explicitUserData) app.setPath("userData", resolvePath(explicitUserData, dataDir));
const isDev = !app.isPackaged || !!process.env.DEV;

// ── State ──
/** @type {BrowserWindow | null} */
let mainWindow = null;
/** @type {Set<BrowserWindow>} */
const windows = new Set();
// macOS animates into page fullscreen; leaving before enter-full-screen strands the page in fullscreen.
/** @type {Map<BrowserWindow, boolean>} */
const fullscreenSettling = new Map();
/** Per-window close guard handshake (`lite-window-close-ready` / `-result`). */
/** @type {Map<BrowserWindow, { ready: boolean; approved: boolean; pending: { id: string; timer: NodeJS.Timeout; resolve?: (allow: boolean) => void } | null }>} */
const closeGuards = new Map();
/** @type {Tray | null} */
let tray = null;
/** @type {import("node:child_process").ChildProcess | null} */
let serverProcess = null;
let isQuitting = false;
let serverPort = 0;
// One secret per launch, kept across server restarts so the open window stays authorized.
let serverToken = desktopServerToken();
let quitApproved = false;
let quitPending = null;
const frozenWindows = new Set();
let quitLeaseTimer;
let clientId;

// ── Paths ──

function getServerPath() {
	return join(ROOT, "dist", "server", "index.js");
}

function getPkgRoot() {
	return ROOT;
}

// ── Port ──

async function findFreePort() {
	return new Promise((resolvePort, rejectPort) => {
		const srv = createServer();
		srv.listen(0, "127.0.0.1", () => {
			const port = /** @type {import("node:net").AddressInfo} */ (srv.address()).port;
			srv.close(() => resolvePort(port));
		});
		srv.on("error", rejectPort);
	});
}

// ── Server child process ──

async function startServer(reusePort) {
	serverPort = reusePort || await findFreePort();
	const serverPath = getServerPath();

	if (!existsSync(serverPath)) {
		dialog.showErrorBox(
			"Lite IDE 启动失败",
			`找不到 server 入口：${serverPath}\n\n请先执行 npm run build，然后重试。`,
		);
		app.quit();
		return;
	}

	mkdirSync(dataDir, { recursive: true, mode: 0o700 });

	const serverExecutable = app.isPackaged ? desktopServerExecutable() : process.execPath;
	serverProcess = fork(serverPath, [], {
		execPath: serverExecutable,
		windowsHide: true,
		env: {
			...agentRuntimeEnvironment(getPkgRoot(), dataDir, serverExecutable),
			PORT: String(serverPort),
			LITE_IDE_HOST: "127.0.0.1",
			LITE_IDE_TOKEN: serverToken,
			LITE_IDE_DATA_DIR: dataDir,
			// Share workspace catalog with CLI mode (~/.lite-ide); keep isolated when tests set LITE_IDE_DATA_DIR.
			...(process.env.LITE_IDE_DATA_DIR ? {} : { LITE_IDE_WORKSPACES_FILE: join(process.env.HOME || process.env.USERPROFILE || "~", ".lite-ide", "project-workspaces.json") }),
			LITE_IDE_DESKTOP_CLIENT_ID: clientId,
			LITE_IDE_NO_BROWSER: "1",
			LITE_IDE_PKG_ROOT: getPkgRoot(),
			ELECTRON_RUN_AS_NODE: "1",
		},
		stdio: ["ignore", "pipe", "pipe", "ipc"],
		serialization: "json",
	});

	let serverOut = "";
	serverProcess.stdout?.on("data", (chunk) => {
		const text = chunk.toString();
		serverOut = (serverOut + text).slice(-64 * 1024);
		process.stdout.write(`[server] ${text}`);
	});
	serverProcess.stderr?.on("data", (chunk) => {
		const text = chunk.toString();
		serverOut = (serverOut + text).slice(-64 * 1024);
		process.stderr.write(`[server:err] ${text}`);
	});

	// Wait for readiness banner ("⚡ lite-ide" in server/index.ts).
	await new Promise((resolvePromise, rejectPromise) => {
		const timeout = setTimeout(() => {
			rejectPromise(
				new Error(`Server 启动超时（30s）。最后输出：\n${serverOut.slice(-500)}`),
			);
		}, 30_000);

		const checkOutput = (chunk) => {
			const text = chunk.toString();
			if (text.includes("⚡ lite-ide") || text.includes("http://localhost")) {
				clearTimeout(timeout);
				serverProcess.stdout?.removeListener("data", checkOutput);
				resolvePromise(undefined);
			}
		};

		serverProcess.stdout?.on("data", checkOutput);
		serverProcess.on("error", (err) => {
			clearTimeout(timeout);
			rejectPromise(err);
		});
		serverProcess.on("exit", (code) => {
			clearTimeout(timeout);
			if (code !== 0) {
				const tail = serverOut.trim().slice(-800);
				rejectPromise(
					new Error(
						`Server 退出了 (exit code=${code})` +
							(tail ? `\n\n最后输出：\n${tail}` : ""),
					),
				);
			}
		});
	});

	console.log(`[electron] server 就绪，端口 ${serverPort}`);
}

/** Keep the window's URL stable so its WebSocket can reconnect after a crash. */
function watchServerExit() {
	const child = serverProcess;
	child?.once("exit", () => {
		if (isQuitting || serverProcess !== child) return;
		serverProcess = null;
		void recoverServer();
	});
}

async function recoverServer() {
	const port = serverPort;
	let lastError;
	for (const delay of [1000, 2000, 4000]) {
		await new Promise((resolvePromise) => setTimeout(resolvePromise, delay));
		if (isQuitting) return;
		try {
			await startServer(port);
			watchServerExit();
			return;
		} catch (error) {
			lastError = error;
			serverProcess?.kill("SIGTERM");
			serverProcess = null;
		}
	}
	if (!isQuitting) dialog.showErrorBox(
		"Lite IDE 服务已断开",
		`服务重启失败，请重新打开应用。\n\n${lastError instanceof Error ? lastError.message : String(lastError)}`,
	);
}

// ── Window ──

const serverOrigin = () => `http://127.0.0.1:${serverPort}`;

function openExternal(target) {
	try {
		const parsed = new URL(target);
		if (!["http:", "https:"].includes(parsed.protocol)) return;
		void shell.openExternal(parsed.href).catch(error => console.error("Unable to open browser:", error.message));
	} catch { /* Invalid navigation targets are blocked. */ }
}

function windowShellOptions(overrides = {}) {
	return {
		width: 1200,
		height: 800,
		minWidth: 800,
		minHeight: 600,
		title: "Lite IDE",
		backgroundColor: "#FFFFFF",
		show: false,
		...(process.platform === "darwin"
			? { titleBarStyle: "hidden", trafficLightPosition: { x: 18, y: 17 } }
			: { frame: false }),
		webPreferences: {
			preload: join(__dirname, "preload.cjs"),
			nodeIntegration: false,
			contextIsolation: true,
			additionalArguments: [`--lite-desktop-client-id=${clientId}`],
		},
		icon: join(ROOT, "web", "dist", "apple-touch-icon.png"),
		...overrides,
	};
}

function wireAppWindow(win, { hideOnClose }) {
	windows.add(win);
	closeGuards.set(win, { ready: false, approved: false, pending: null });
	let hideAfterFullscreen = false;
	win.on("enter-full-screen", () => {
		if (hideAfterFullscreen && !isQuitting) win.setFullScreen(false);
	});
	win.on("leave-full-screen", () => {
		if (!hideAfterFullscreen) return;
		hideAfterFullscreen = false;
		setImmediate(() => { if (!win.isDestroyed() && !isQuitting) win.hide(); });
	});

	const publishWindowState = () => {
		if (!win.isDestroyed()) win.webContents.send("lite-window-state", windowState(win));
	};
	let spaceHidden = false;
	let entered = false;
	let settleTimer;
	const settle = () => {
		clearTimeout(settleTimer);
		if (!entered || spaceHidden || !fullscreenSettling.get(win)) return;
		if (process.platform !== "darwin") {
			fullscreenSettling.set(win, false);
			return;
		}
		settleTimer = setTimeout(() => {
			fullscreenSettling.set(win, false);
			publishWindowState();
		}, 100);
	};
	win.on("enter-html-full-screen", () => {
		clearTimeout(settleTimer);
		entered = win.isFullScreen();
		fullscreenSettling.set(win, !entered);
	});
	if (process.platform === "darwin") {
		win.on("hide", () => { spaceHidden = true; clearTimeout(settleTimer); });
		win.on("show", () => { spaceHidden = false; settle(); });
	}
	win.on("enter-full-screen", () => { entered = true; settle(); });
	win.on("leave-full-screen", () => {
		clearTimeout(settleTimer);
		entered = false;
		fullscreenSettling.set(win, false);
	});
	for (const event of ["maximize", "unmaximize", "enter-full-screen", "leave-full-screen", "enter-html-full-screen", "leave-html-full-screen", "restore", "show", "hide"]) {
		win.on(event, publishWindowState);
	}
	win.webContents.on("did-finish-load", publishWindowState);
	win.webContents.on("will-prevent-unload", (event) => {
		const zh = app.getLocale().startsWith("zh");
		const choice = dialog.showMessageBoxSync(win, {
			type: "warning",
			message: zh ? "文件有未保存的修改，确定放弃并离开？" : "Discard unsaved file changes and leave?",
			buttons: zh ? ["取消", "放弃修改"] : ["Cancel", "Discard changes"],
			defaultId: 0,
			cancelId: 0,
		});
		if (choice === 1) event.preventDefault();
		else { isQuitting = false; quitApproved = false; }
	});

	win.webContents.setWindowOpenHandler(({ url: target }) => {
		openExternal(target);
		return { action: "deny" };
	});
	const guardNavigation = (event, target) => {
		try { if (new URL(target).origin === serverOrigin()) return; } catch { /* fall through */ }
		event.preventDefault();
		openExternal(target);
	};
	win.webContents.on("will-navigate", guardNavigation);
	win.webContents.on("will-redirect", guardNavigation);

	win.on("close", (event) => {
		if (hideAfterFullscreen && !isQuitting) { event.preventDefault(); return; }
		const guard = closeGuards.get(win);
		if (!quitApproved && guard?.ready && !guard.approved) {
			event.preventDefault();
			if (!guard.pending) {
				const id = randomUUID();
				guard.pending = { id, timer: setTimeout(() => { guard.pending = null; isQuitting = false; win.show(); }, 30000) };
				win.webContents.send("lite-window-before-close", id);
			}
			return;
		}
		if (guard) guard.approved = false;
		if (hideOnClose && !isQuitting) {
			event.preventDefault();
			if (process.platform === "darwin" && win.isFullScreen()) {
				hideAfterFullscreen = true;
				win.setFullScreen(false);
			} else win.hide();
		}
	});

	win.on("closed", () => {
		windows.delete(win);
		const guard = closeGuards.get(win);
		if (guard?.pending?.resolve) guard.pending.resolve(false);
		if (guard?.pending) clearTimeout(guard.pending.timer);
		closeGuards.delete(win);
		clearTimeout(settleTimer);
		fullscreenSettling.delete(win);
		if (win === mainWindow) mainWindow = null;
	});
}

function createWindow() {
	const area = screen.getPrimaryDisplay().workArea;
	const width = Math.min(1585, Math.max(1, area.width - 32));
	const height = Math.min(1060, Math.max(1, area.height - 32));
	mainWindow = new BrowserWindow(windowShellOptions({
		width,
		height,
		minWidth: Math.min(800, width),
		minHeight: Math.min(600, height),
		x: area.x + Math.floor((area.width - width) / 2),
		y: area.y + Math.floor((area.height - height) / 2),
	}));
	wireAppWindow(mainWindow, { hideOnClose: process.platform === "darwin" });
	mainWindow.loadURL(desktopWindowUrl(serverPort, serverToken));

	mainWindow.once("ready-to-show", () => {
		mainWindow?.show();
	});

	if (isDev) {
		mainWindow.webContents.openDevTools({ mode: "detach" });
	}
}

function windowOf(event) {
	const win = BrowserWindow.fromWebContents(event.sender);
	return win && windows.has(win) ? win : null;
}

ipcMain.on("lite-window-close-ready", (event, ready) => {
	const win = windowOf(event);
	const guard = win && closeGuards.get(win);
	if (guard && event.senderFrame === win.webContents.mainFrame) guard.ready = ready === true;
});

ipcMain.on("lite-window-close-result", (event, result) => {
	const win = windowOf(event);
	if (!win || event.senderFrame !== win.webContents.mainFrame) return;
	const guard = closeGuards.get(win);
	if (!guard?.pending || result?.id !== guard.pending.id) return;
	if (guard.pending.resolve) { guard.pending.resolve(result.allow === true); return; }
	clearTimeout(guard.pending.timer); guard.pending = null;
	if (result.allow !== true) { isQuitting = false; win.show(); win.focus(); return; }
	guard.approved = true;
	if (isQuitting) app.quit(); else win.close();
});

ipcMain.handle("lite-window-action", (event, action) => {
	const win = windowOf(event);
	if (!win || win.isDestroyed()) return;
	switch (action) {
		case "minimize": win.minimize(); break;
		case "toggle-maximize":
			if (win.isFullScreen()) win.setFullScreen(false);
			else if (win.isMaximized()) win.unmaximize();
			else win.maximize();
			break;
		case "close": win.close(); break;
	}
});

ipcMain.handle("lite-window-state-read", (event) => {
	const win = windowOf(event);
	if (!win || win.isDestroyed()) return null;
	return windowState(win);
});

ipcMain.handle("lite-pick-directory", async (event, defaultPath) => {
	const win = windowOf(event);
	if (!win || win.isDestroyed() || event.senderFrame !== win.webContents.mainFrame) return null;
	const startDir = typeof defaultPath === "string" && defaultPath.trim() && existsSync(defaultPath.trim())
		? defaultPath.trim()
		: undefined;
	const result = await dialog.showOpenDialog(win, {
		...(startDir ? { defaultPath: startDir } : {}),
		properties: ["openDirectory"],
	});
	return result.canceled ? null : (result.filePaths[0] ?? null);
});

function windowState(win) {
	return {
		maximized: win.isMaximized(),
		fullscreen: win.isFullScreen(),
		visible: win.isVisible(),
		fullscreenSettling: fullscreenSettling.get(win) ?? false,
	};
}

function prepareWindow(win) {
	const guard = closeGuards.get(win);
	if (!guard || !guard.ready || win.isDestroyed()) return Promise.resolve(true);
	if (guard.pending) { win.show(); win.focus(); return Promise.resolve(false); }
	return new Promise(resolveAllow => {
		const id = randomUUID();
		const finish = allow => {
			clearTimeout(guard.pending?.timer);
			guard.pending = null;
			if (!allow && !win.isDestroyed()) { win.show(); win.focus(); }
			resolveAllow(allow);
		};
		guard.pending = { id, resolve: finish, timer: setTimeout(() => finish(false), 30_000) };
		win.webContents.send("lite-window-before-close", id);
	});
}

function releasePreparedWindows() {
	clearTimeout(quitLeaseTimer);
	for (const win of frozenWindows) if (!win.isDestroyed()) win.setEnabled(true);
	frozenWindows.clear();
}

async function prepareLocalWindows() {
	for (const win of windows) {
		if (!await prepareWindow(win)) { releasePreparedWindows(); return false; }
		if (!win.isDestroyed()) { win.setEnabled(false); frozenWindows.add(win); }
	}
	clearTimeout(quitLeaseTimer);
	quitLeaseTimer = setTimeout(releasePreparedWindows, 40_000);
	return true;
}

async function prepareApplicationQuit() {
	if (quitPending) return quitPending;
	quitPending = (async () => {
		isQuitting = false;
		if (!await prepareLocalWindows()) return false;
		quitApproved = true;
		isQuitting = true;
		return true;
	})();
	try { return await quitPending; } finally {
		quitPending = null;
		if (!quitApproved) releasePreparedWindows();
	}
}

// ── Tray ──

function createTray() {
	const iconPath = join(ROOT, "web", "dist", "apple-touch-icon.png");
	const icon = existsSync(iconPath) ? nativeImage.createFromPath(iconPath) : nativeImage.createEmpty();
	tray = new Tray(icon.isEmpty() ? icon : icon.resize({ width: 16, height: 16 }));
	tray.setToolTip("Lite IDE");

	const contextMenu = Menu.buildFromTemplate([
		{
			label: "显示窗口",
			click: () => {
				if (mainWindow) {
					mainWindow.show();
					mainWindow.focus();
				}
			},
		},
		{ type: "separator" },
		{
			label: "关于 Lite IDE",
			click: () => {
				dialog.showMessageBox({
					type: "info",
					title: "关于 Lite IDE",
					message: `Lite IDE v${app.getVersion()}`,
					detail: "Lightweight Web & Electron IDE workbench.",
				});
			},
		},
		{ type: "separator" },
		{
			label: "退出",
			click: () => {
				isQuitting = true;
				app.quit();
			},
		},
	]);

	tray.setContextMenu(contextMenu);
	tray.on("click", () => {
		if (mainWindow) {
			if (mainWindow.isVisible()) mainWindow.hide();
			else { mainWindow.show(); mainWindow.focus(); }
		}
	});
}

// ── Menu ──

function createAppMenu() {
	const isMac = process.platform === "darwin";
	const template = [
		{
			label: "Lite IDE",
			submenu: [
				{
					label: "关于 Lite IDE",
					click: () => {
						dialog.showMessageBox({
							type: "info",
							title: "关于 Lite IDE",
							message: `Lite IDE v${app.getVersion()}`,
							detail: "Lightweight Web & Electron IDE workbench.",
						});
					},
				},
				...(isMac ? [
					{ type: "separator" },
					{ role: "hide" },
					{ role: "hideOthers" },
					{ role: "unhide" },
				] : []),
				{ type: "separator" },
				{
					label: "退出",
					accelerator: "CmdOrCtrl+Q",
					click: () => {
						isQuitting = true;
						app.quit();
					},
				},
			],
		},
		{
			label: "编辑",
			submenu: [
				{ role: "undo" },
				{ role: "redo" },
				{ type: "separator" },
				{ role: "cut" },
				{ role: "copy" },
				{ role: "paste" },
				{ role: "selectAll" },
			],
		},
		{
			label: "视图",
			submenu: [
				// Keep Ctrl+R free on Windows/Linux for in-editor Run Python; use F5 to reload.
				isMac
					? { role: "reload" }
					: { label: "重新加载", accelerator: "F5", click: (_item, win) => win?.webContents.reload() },
				{ role: "forceReload" },
				{ role: "toggleDevTools" },
				{ type: "separator" },
				{ role: "resetZoom" },
				{ role: "zoomIn" },
				{ role: "zoomOut" },
				{ type: "separator" },
				{ role: "togglefullscreen" },
			],
		},
		{
			label: "窗口",
			submenu: [{ role: "minimize" }, { role: "close" }],
		},
	];

	Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

// ── Auto-updater ──

function setupAutoUpdater() {
	const appUpdater = createAppUpdater({
		updater: autoUpdater, version: app.getVersion(), supported: !isDev,
		publish: state => {
			if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send("lite-app-update-state", state);
		},
		confirmInstall: async () => {
			if (!mainWindow || mainWindow.isDestroyed()) return false;
			const zh = app.getLocale().startsWith("zh");
			const result = await dialog.showMessageBox(mainWindow, {
				type: "question",
				message: zh ? "重启应用并安装更新？请先保存正在编辑的文件。" : "Restart to install the update? Save your open files first.",
				buttons: zh ? ["稍后", "重启并安装"] : ["Later", "Restart and install"], defaultId: 0, cancelId: 0,
			});
			return result.response === 1 && (!(process.platform === "darwin" && app.isPackaged) || await prepareApplicationQuit());
		},
	});
	ipcMain.handle("lite-app-update", (event, action) => {
		const win = windowOf(event);
		if (!win || win.isDestroyed() || event.senderFrame !== win.webContents.mainFrame) throw Error("Forbidden");
		return appUpdater.run(action);
	});
	if (!isDev && process.env.LITE_IDE_OFFLINE !== "1") setTimeout(() => void appUpdater.run("check"), 5000);
}

// ── Lifecycle ──

// Align Windows/Linux Skia font rasterization with macOS Core Text grayscale rendering.
if (process.platform !== "darwin") {
	app.commandLine.appendSwitch("disable-lcd-text");
	app.commandLine.appendSwitch("font-render-hinting", "none");
}

app.setAppUserModelId("com.youweichen.lite-ide");

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
	app.quit();
} else {
	app.on("second-instance", () => {
		if (mainWindow) {
			if (mainWindow.isMinimized()) mainWindow.restore();
			mainWindow.show();
			mainWindow.focus();
		}
	});
}

app.whenReady().then(async () => {
	if (!gotLock) return;
	try {
		clientId = desktopClientId(dataDir);
		await startServer();
		watchServerExit();
	} catch (err) {
		dialog.showErrorBox("Lite IDE 启动失败", err instanceof Error ? err.message : String(err));
		app.quit();
		return;
	}

	createAppMenu();
	createWindow();
	createTray();
	setupAutoUpdater();

	app.on("activate", () => {
		if (!mainWindow) createWindow();
		if (mainWindow) {
			if (mainWindow.isMinimized()) mainWindow.restore();
			mainWindow.show();
			mainWindow.focus();
		}
	});
});

app.on("window-all-closed", () => {
	if (process.platform !== "darwin") {
		isQuitting = true;
		app.quit();
	}
});

app.on("before-quit", event => {
	if (!(process.platform === "darwin" && app.isPackaged)) { isQuitting = true; return; }
	if (quitApproved || !windows.size) { isQuitting = true; return; }
	event.preventDefault();
	void prepareApplicationQuit().then(allow => { if (allow) app.quit(); });
});

app.on("will-quit", () => {
	if (serverProcess) {
		try { serverProcess.kill("SIGTERM"); } catch { /* already exited */ }
		serverProcess = null;
	}
	if (tray) {
		tray.destroy();
		tray = null;
	}
});
