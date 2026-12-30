/**
 * Sandboxed Electron preload: only fixed window operations cross the bridge.
 * Sandboxed preloads use CommonJS; ESM imports are not available here.
 */
const { contextBridge, ipcRenderer, webUtils } = require("electron");

contextBridge.exposeInMainWorld("electronAPI", {
	platform: process.platform,
	getPathForFile: file => webUtils.getPathForFile(file),
	onBeforeClose: callback => {
		const listener = async (_event, id) => {
			let allow = false;
			try { allow = await callback() === true; } catch { /* Preserve drafts on failure. */ }
			ipcRenderer.send("lite-window-close-result", { id, allow });
		};
		ipcRenderer.on("lite-window-before-close", listener);
		ipcRenderer.send("lite-window-close-ready", true);
		return () => {
			ipcRenderer.removeListener("lite-window-before-close", listener);
			ipcRenderer.send("lite-window-close-ready", false);
		};
	},
	clientId: process.argv.find(arg => arg.startsWith("--lite-desktop-client-id="))?.split("=")[1],
	appUpdate: action => ipcRenderer.invoke("lite-app-update", action),
	onAppUpdate: callback => {
		const listener = (_event, state) => callback(state);
		ipcRenderer.on("lite-app-update-state", listener);
		return () => ipcRenderer.removeListener("lite-app-update-state", listener);
	},
	windowAction: (action) => {
		if (["minimize", "toggle-maximize", "close"].includes(action)) {
			return ipcRenderer.invoke("lite-window-action", action);
		}
	},
	pickDirectory: (defaultPath) => ipcRenderer.invoke("lite-pick-directory", typeof defaultPath === "string" ? defaultPath : undefined),
	onWindowState: (callback) => {
		let active = true;
		const normalize = (state) => ({
			maximized: !!state.maximized,
			fullscreen: !!state.fullscreen,
			visible: !!state.visible,
			fullscreenSettling: !!state.fullscreenSettling,
		});
		const listener = (_event, state) => { if (active) callback(normalize(state)); };
		ipcRenderer.on("lite-window-state", listener);
		ipcRenderer.invoke("lite-window-state-read").then((state) => {
			if (active && state) callback(normalize(state));
		});
		return () => {
			active = false;
			ipcRenderer.removeListener("lite-window-state", listener);
		};
	},
	versions: {
		node: process.versions.node,
		electron: process.versions.electron,
		chrome: process.versions.chrome,
	},
});
