import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import * as fs from "node:fs";
import * as moduleApi from "node:module";
import * as path from "node:path";
import { buildSafeLanguageEnv } from "./typescript.js";

export interface ResolvedPythonLsp {
	command: string;
	args: string[];
	engineLabel: string;
}

function findExecutableOnPath(names: string[], extraDirs: string[] = []): string | null {
	const pathDirs = [
		...extraDirs,
		...(process.env.PATH ?? "").split(path.delimiter).filter(Boolean),
	];
	for (const dir of pathDirs) {
		for (const name of names) {
			const candidate = path.join(dir, name);
			if (fs.existsSync(candidate)) return candidate;
		}
	}
	return null;
}

function resolveBundledPyrightScript(pkgRoot?: string): string | null {
	const candidates: string[] = [];
	if (pkgRoot) {
		candidates.push(path.join(pkgRoot, "node_modules", "pyright", "langserver.index.js"));
	}
	if (process.env.LITE_IDE_PKG_ROOT) {
		candidates.push(path.join(process.env.LITE_IDE_PKG_ROOT, "node_modules", "pyright", "langserver.index.js"));
	}
	try {
		const req = moduleApi.createRequire(import.meta.url);
		const pkgJson = req.resolve("pyright/package.json");
		candidates.push(path.join(path.dirname(pkgJson), "langserver.index.js"));
	} catch { /* fallback below */ }

	for (const scriptPath of candidates) {
		if (fs.existsSync(scriptPath)) return scriptPath;
	}
	return null;
}

/**
 * Resolve the Python language server command:
 * 1. Workspace virtualenv or PATH `basedpyright-langserver` / `pyright-langserver`
 * 2. Bundled npm `pyright` (`langserver.index.js` launched via Node / Electron-as-Node)
 */
export function resolvePythonLsp(cwd: string, pkgRoot?: string): ResolvedPythonLsp {
	const venvBins = process.platform === "win32"
		? [path.join(cwd, ".venv", "Scripts"), path.join(cwd, "venv", "Scripts")]
		: [path.join(cwd, ".venv", "bin"), path.join(cwd, "venv", "bin")];

	// On Windows, never spawn `.cmd` shims without a shell (Node 22+ throws EINVAL
	// for CVE-2024-27980). Prefer native `.exe` or fall through to bundled Node pyright.
	const externalNames = process.platform === "win32"
		? ["basedpyright-langserver.exe", "pyright-langserver.exe"]
		: ["basedpyright-langserver", "pyright-langserver"];

	const external = findExecutableOnPath(externalNames, venvBins);
	if (external) {
		const base = path.basename(external).toLowerCase();
		return {
			command: external,
			args: ["--stdio"],
			engineLabel: base.includes("basedpyright") ? "basedpyright" : "Pyright",
		};
	}

	const bundled = resolveBundledPyrightScript(pkgRoot);
	if (bundled) {
		return {
			command: process.execPath,
			args: [bundled, "--stdio"],
			engineLabel: "Pyright",
		};
	}

	throw new Error("Python language server (pyright) is missing");
}

export function findPythonProjectConfig(cwd: string): string | null {
	for (const name of ["pyrightconfig.json", "pyproject.toml", "setup.py", "requirements.txt"]) {
		if (fs.existsSync(path.join(cwd, name))) return name;
	}
	return null;
}

export function buildPythonLspSettings(pythonPath?: string | null): Record<string, unknown> {
	return {
		...(pythonPath ? { pythonPath } : {}),
		analysis: {
			autoSearchPaths: true,
			useLibraryCodeForTypes: true,
			diagnosticMode: "openFilesOnly",
		},
	};
}

export function spawnPythonLsp(
	cwd: string,
	pkgRoot?: string,
): { child: ChildProcessWithoutNullStreams; engineLabel: string } {
	const resolved = resolvePythonLsp(cwd, pkgRoot);
	const child = spawn(resolved.command, resolved.args, {
		cwd,
		env: buildSafeLanguageEnv(),
		stdio: ["pipe", "pipe", "pipe"],
		detached: true,
		windowsHide: true,
	});
	return { child, engineLabel: resolved.engineLabel };
}
