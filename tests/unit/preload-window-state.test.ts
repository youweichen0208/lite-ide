import { readFileSync } from "node:fs";
import vm from "node:vm";
import { expect, it, vi } from "vitest";

it("ignores a stale initial window-state reply after its subscriber unsubscribes", async () => {
	const pending: Array<(state: unknown) => void> = [];
	const listeners = new Set<(...args: unknown[]) => void>();
	let api: {
		getPathForFile: (file: File) => string;
		pickDirectory: (defaultPath?: string) => Promise<string | null>;
		onWindowState: (callback: (state: unknown) => void) => () => void;
	};
	const contextBridge = { exposeInMainWorld: (_name: string, value: typeof api) => { api = value; } };
	const getPathForFile = vi.fn(() => "/tmp/drop target.md");
	const webUtils = { getPathForFile };
	const invokeCalls: Array<[string, unknown]> = [];
	const ipcRenderer = {
		on: (_channel: string, listener: (...args: unknown[]) => void) => { listeners.add(listener); },
		removeListener: (_channel: string, listener: (...args: unknown[]) => void) => { listeners.delete(listener); },
		invoke: (channel: string, arg?: unknown) => {
			invokeCalls.push([channel, arg]);
			if (channel === "lite-window-state-read") return new Promise(resolve => pending.push(resolve));
			if (channel === "lite-pick-directory") return Promise.resolve("C:\\Projects\\demo");
			return Promise.resolve();
		},
		send: () => {},
	};
	vm.runInNewContext(readFileSync(new URL("../../electron/preload.cjs", import.meta.url), "utf8"), {
		require: (name: string) => { if (name !== "electron") throw Error(`Unexpected module: ${name}`); return { contextBridge, ipcRenderer, webUtils }; },
		process: { platform: "darwin", argv: [], versions: {} },
	});
	const file = { name: "drop target.md" } as File;
	expect(api!.getPathForFile(file)).toBe("/tmp/drop target.md");
	expect(getPathForFile).toHaveBeenCalledWith(file);
	expect(await api!.pickDirectory("C:\\Projects")).toBe("C:\\Projects\\demo");
	expect(invokeCalls.at(-1)).toEqual(["lite-pick-directory", "C:\\Projects"]);
	const first = vi.fn(), second = vi.fn();
	const unsubscribeFirst = api!.onWindowState(first);
	unsubscribeFirst();
	const unsubscribeSecond = api!.onWindowState(second);
	pending[0]({ visible: false, maximized: true });
	pending[1]({ visible: true, fullscreenSettling: true });
	await Promise.resolve();
	expect(first).not.toHaveBeenCalled();
	expect(second).toHaveBeenCalledTimes(1);
	expect(second).toHaveBeenCalledWith({ visible: true, maximized: false, fullscreen: false, fullscreenSettling: true });
	for (const listener of listeners) listener({}, { visible: false });
	expect(second).toHaveBeenCalledTimes(2);
	unsubscribeSecond();
	expect(listeners.size).toBe(0);
});
