import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import * as fs from "node:fs";
import * as moduleApi from "node:module";
import * as path from "node:path";
import * as url from "node:url";

const SAFE_ENV_KEYS = [
	"PATH",
	"HOME",
	"USERPROFILE",
	"HOMEDRIVE",
	"HOMEPATH",
	"APPDATA",
	"LOCALAPPDATA",
	"SystemRoot",
	"SYSTEMROOT",
	"COMSPEC",
	"PATHEXT",
	"TMPDIR",
	"TEMP",
	"TMP",
	"LANG",
	"LC_ALL",
	"LC_CTYPE",
];

/**
 * Build a minimal, secret-free child environment for language server processes.
 * Always preserves `ELECTRON_RUN_AS_NODE=1` so Node-derived LSPs never open Electron windows,
 * while stripping `LITE_IDE_TOKEN`, model API keys, and proxy credentials.
 */
export function buildSafeLanguageEnv(extra?: Record<string, string>): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = {
		ELECTRON_RUN_AS_NODE: "1",
	};
	for (const key of SAFE_ENV_KEYS) {
		const value = process.env[key];
		if (value !== undefined) env[key] = value;
	}
	if (extra) {
		for (const [k, v] of Object.entries(extra)) env[k] = v;
	}
	return env;
}

let cachedTsExe: Promise<string> | null = null;

/** Resolve the bundled `typescript-lsp` (typescript@7.1.2) native executable. */
export async function resolveTypeScriptLspBinary(pkgRoot?: string): Promise<string> {
	if (cachedTsExe) return cachedTsExe;
	cachedTsExe = (async () => {
		const candidates: string[] = [];
		if (pkgRoot) {
			candidates.push(path.join(pkgRoot, "node_modules", "typescript-lsp", "lib", "getExePath.js"));
		}
		if (process.env.LITE_IDE_PKG_ROOT) {
			candidates.push(path.join(process.env.LITE_IDE_PKG_ROOT, "node_modules", "typescript-lsp", "lib", "getExePath.js"));
		}
		try {
			const req = moduleApi.createRequire(import.meta.url);
			const pkgJson = req.resolve("typescript-lsp/package.json");
			candidates.push(path.join(path.dirname(pkgJson), "lib", "getExePath.js"));
		} catch { /* fallback below */ }

		for (const scriptPath of candidates) {
			if (!fs.existsSync(scriptPath)) continue;
			const mod = await import(url.pathToFileURL(scriptPath).href) as {
				default: (mods: { fs: typeof fs; module: typeof moduleApi; path: typeof path; url: typeof url }) => string;
			};
			return mod.default({ fs, module: moduleApi, path, url });
		}
		throw new Error("Bundled typescript-lsp native binary is missing");
	})().catch((err) => {
		cachedTsExe = null;
		throw err;
	});
	return cachedTsExe;
}

export const TYPESCRIPT_ENGINE_LABEL = "TypeScript 7.1.2 (tsgo)";

export function findTypeScriptProjectConfig(cwd: string): string | null {
	if (fs.existsSync(path.join(cwd, "tsconfig.json"))) return "tsconfig.json";
	if (fs.existsSync(path.join(cwd, "jsconfig.json"))) return "jsconfig.json";
	return null;
}

export function hasTypeScriptProjectConfig(cwd: string): boolean {
	return findTypeScriptProjectConfig(cwd) !== null;
}

export async function spawnTypeScriptLsp(cwd: string, pkgRoot?: string): Promise<ChildProcessWithoutNullStreams> {
	const exe = await resolveTypeScriptLspBinary(pkgRoot);
	const memLimit = process.env.LITE_IDE_LSP_MEM_LIMIT || "768MiB";
	return spawn(exe, ["--lsp", "--stdio", "-clientProcessId", String(process.pid)], {
		cwd,
		env: buildSafeLanguageEnv({ GOMEMLIMIT: memLimit }),
		stdio: ["pipe", "pipe", "pipe"],
		detached: true,
		windowsHide: true,
	});
}
