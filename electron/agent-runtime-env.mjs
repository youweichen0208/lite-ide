import { dirname, join } from "node:path";

/** A packaged Windows GUI process cannot receive ConPTY stdin directly. */
export function desktopServerExecutable(executable = process.execPath, platform = process.platform) {
	return platform === "win32" ? join(dirname(executable), "lite-ide-console.exe") : executable;
}

/** The server and its built-in workers use the current Electron executable. */
export function agentRuntimeEnvironment(_pkgRoot, _dataDir, executable = process.execPath) {
	return { ...process.env, ELECTRON_RUN_AS_NODE: "1", LITE_IDE_NODE_RUNTIME: executable };
}
