import { execFile } from "node:child_process";
import { existsSync, readdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, join, resolve } from "node:path";

export type PythonInterpreterSource = "venv" | "conda" | "uv" | "system";

export interface PythonInterpreter {
	id: string;
	path: string;
	version: string;
	source: PythonInterpreterSource;
	label: string;
}

interface Candidate {
	path: string;
	source: PythonInterpreterSource;
	tag: string;
	priority: number;
}

const CACHE_TTL_MS = 30_000;
const PROBE_TIMEOUT_MS = 1_500;
const cache = new Map<string, { at: number; items: PythonInterpreter[] }>();
const workspacePreferred = new Map<string, string>();

function canonicalDir(dir: string): string {
	try {
		return realpathSync(dir);
	} catch {
		return resolve(dir);
	}
}

function canonicalExe(exe: string): string {
	try {
		return realpathSync(exe);
	} catch {
		return resolve(exe);
	}
}

function parseVersionTuple(version: string): [number, number, number] {
	const match = /(\d+)\.(\d+)(?:\.(\d+))?/.exec(version);
	if (!match) return [0, 0, 0];
	return [Number(match[1]), Number(match[2]), Number(match[3] ?? 0)];
}

function compareVersionsDesc(a: string, b: string): number {
	const va = parseVersionTuple(a);
	const vb = parseVersionTuple(b);
	for (let i = 0; i < 3; i++) {
		if (va[i] !== vb[i]) return vb[i] - va[i];
	}
	return 0;
}

function venvPythonCandidates(rootDir: string, folderName: string): string[] {
	const base = join(rootDir, folderName);
	if (process.platform === "win32") {
		return [join(base, "Scripts", "python.exe"), join(base, "python.exe")];
	}
	return [join(base, "bin", "python"), join(base, "bin", "python3")];
}

function discoverUvPythons(): Candidate[] {
	const out: Candidate[] = [];
	const home = homedir();
	const uvRoots = process.platform === "win32"
		? [join(process.env.APPDATA ?? join(home, "AppData", "Roaming"), "uv", "python")]
		: [join(home, ".local", "share", "uv", "python")];

	for (const uvRoot of uvRoots) {
		if (!existsSync(uvRoot)) continue;
		let entries: string[];
		try {
			entries = readdirSync(uvRoot);
		} catch {
			continue;
		}
		for (const name of entries) {
			if (!name.startsWith("cpython-") && !name.startsWith("pypy-")) continue;
			const dir = join(uvRoot, name);
			const candidates = process.platform === "win32"
				? [join(dir, "python.exe")]
				: [join(dir, "bin", "python3"), join(dir, "bin", "python")];
			for (const exe of candidates) {
				if (existsSync(exe)) {
					out.push({ path: exe, source: "uv", tag: "uv", priority: 20 });
					break;
				}
			}
		}
	}
	return out;
}

function discoverPathPythons(): Candidate[] {
	const out: Candidate[] = [];
	const pathDirs = (process.env.PATH ?? "").split(delimiter).filter(Boolean);
	const names = process.platform === "win32"
		? ["python3.exe", "python.exe"]
		: ["python3", "python"];

	for (const dir of pathDirs) {
		for (const name of names) {
			const exe = join(dir, name);
			if (existsSync(exe)) {
				out.push({ path: exe, source: "system", tag: "system", priority: 30 });
			}
		}
	}

	if (process.platform !== "win32") {
		for (const fixed of ["/opt/homebrew/bin/python3", "/usr/local/bin/python3", "/usr/bin/python3"]) {
			if (existsSync(fixed)) {
				out.push({ path: fixed, source: "system", tag: "system", priority: 35 });
			}
		}
	}
	return out;
}

function collectCandidates(cwd: string): Candidate[] {
	const out: Candidate[] = [];

	// 1. Workspace virtual environments (highest priority)
	for (const name of [".venv", "venv", "env"]) {
		for (const exe of venvPythonCandidates(cwd, name)) {
			if (existsSync(exe)) {
				out.push({ path: exe, source: "venv", tag: name, priority: 0 });
				break;
			}
		}
	}

	// 2. Active VIRTUAL_ENV / CONDA_PREFIX
	if (process.env.VIRTUAL_ENV) {
		const bin = process.platform === "win32"
			? join(process.env.VIRTUAL_ENV, "Scripts", "python.exe")
			: join(process.env.VIRTUAL_ENV, "bin", "python");
		if (existsSync(bin)) {
			out.push({ path: bin, source: "venv", tag: basename(process.env.VIRTUAL_ENV) || "venv", priority: 5 });
		}
	}
	if (process.env.CONDA_PREFIX) {
		const bin = process.platform === "win32"
			? join(process.env.CONDA_PREFIX, "python.exe")
			: join(process.env.CONDA_PREFIX, "bin", "python");
		if (existsSync(bin)) {
			out.push({ path: bin, source: "conda", tag: basename(process.env.CONDA_PREFIX) || "conda", priority: 8 });
		}
	}

	// 3. uv-managed CPython installations
	out.push(...discoverUvPythons());

	// 4. System PATH installations
	out.push(...discoverPathPythons());

	// Deduplicate by realpath, preserving highest-priority candidate metadata
	const seen = new Set<string>();
	const deduped: Candidate[] = [];
	for (const item of out.sort((a, b) => a.priority - b.priority)) {
		const key = canonicalExe(item.path);
		if (seen.has(key)) continue;
		seen.add(key);
		deduped.push(item);
	}
	return deduped;
}

function probePythonVersion(exe: string): Promise<string | null> {
	return new Promise((resolvePromise) => {
		execFile(exe, ["--version"], { timeout: PROBE_TIMEOUT_MS, windowsHide: true }, (err, stdout, stderr) => {
			if (err) {
				resolvePromise(null);
				return;
			}
			const combined = `${stdout ?? ""} ${stderr ?? ""}`.trim();
			const match = /Python\s+(\d+\.\d+(?:\.\d+)?)/i.exec(combined);
			resolvePromise(match ? match[1] : null);
		});
	});
}

/** Discover and rank usable Python interpreters for a workspace directory. */
export async function discoverPythonInterpreters(cwd: string, forceRefresh = false): Promise<PythonInterpreter[]> {
	const key = canonicalDir(cwd);
	const cached = cache.get(key);
	if (!forceRefresh && cached && Date.now() - cached.at < CACHE_TTL_MS) {
		return cached.items;
	}

	const candidates = collectCandidates(key);
	const probed = await Promise.all(
		candidates.map(async (c) => {
			const version = await probePythonVersion(c.path);
			if (!version) return null;
			return {
				priority: c.priority,
				item: {
					id: canonicalExe(c.path),
					path: c.path,
					version,
					source: c.source,
					label: `Python ${version} (${c.tag})`,
				} satisfies PythonInterpreter,
			};
		}),
	);

	const valid = probed
		.filter((entry): entry is NonNullable<typeof entry> => entry !== null)
		.sort((a, b) => a.priority - b.priority || compareVersionsDesc(a.item.version, b.item.version))
		.map((entry) => entry.item);

	cache.set(key, { at: Date.now(), items: valid });
	return valid;
}

export function invalidatePythonInterpreterCache(cwd?: string): void {
	if (cwd) cache.delete(canonicalDir(cwd));
	else cache.clear();
}

export function getSelectedPythonInterpreter(cwd: string): string | undefined {
	return workspacePreferred.get(canonicalDir(cwd));
}

export function setSelectedPythonInterpreter(cwd: string, interpreterPath: string | null): void {
	const key = canonicalDir(cwd);
	if (!interpreterPath) workspacePreferred.delete(key);
	else workspacePreferred.set(key, interpreterPath);
}

/**
 * Resolve the effective Python executable for a workspace:
 * explicit request path -> workspace saved selection -> top discovered interpreter.
 */
export async function resolvePythonInterpreter(
	cwd: string,
	requestedPath?: string,
): Promise<PythonInterpreter | null> {
	const interpreters = await discoverPythonInterpreters(cwd);
	const wanted = requestedPath?.trim() || getSelectedPythonInterpreter(cwd);
	if (wanted) {
		const wantedCanon = canonicalExe(wanted);
		const matched = interpreters.find((it) => it.path === wanted || it.id === wantedCanon);
		if (matched) return matched;
		if (existsSync(wanted)) {
			const version = await probePythonVersion(wanted);
			if (version) {
				return {
					id: wantedCanon,
					path: wanted,
					version,
					source: "system",
					label: `Python ${version} (${basename(wanted)})`,
				};
			}
		}
	}
	return interpreters[0] ?? null;
}
