import { spawn, type ChildProcess } from "node:child_process";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import type { Express, Request } from "express";
import { CODE_SEARCH_LIMITS, parseRipgrepLine, ripgrepArgs, ripgrepBinary, ripgrepFileNames } from "./code-search.js";
import { ignoredEntries } from "./files-service.js";
import type { LanguageManager } from "./language/manager.js";
import type { LanguageWorkspaceSymbol } from "./language/types.js";
import type { ContentSearchMatch } from "./protocol.js";

export interface WorkspaceSearchClient {
	cwd: string;
	switchingWorkspace: boolean;
	getWorkspaceMemberRoots: () => Array<{ cwd: string; name: string }>;
	isAllowedProjectCwd: (dir: string) => boolean;
}

export interface InstallWorkspaceSearchRoutesDeps {
	originAllowed: (req: Request) => boolean;
	getClient: (clientId: string) => WorkspaceSearchClient | undefined;
	isQuiesced: () => boolean;
	languageMgr: LanguageManager;
}

export interface WorkspaceCodeMatch extends ContentSearchMatch {
	projectCwd: string;
	projectName: string;
}

export interface WorkspaceFileMatch {
	projectCwd: string;
	projectName: string;
	path: string;
	name: string;
	type: "file";
}

export interface WorkspaceSymbolMatch extends LanguageWorkspaceSymbol {
	projectCwd: string;
	projectName: string;
}

const MAX_FILE_RESULTS = 80;
const MAX_SYMBOL_RESULTS = 120;

function searchProjectCode(
	cwd: string,
	projectName: string,
	options: { query: string; caseSensitive?: boolean; wholeWord?: boolean; regex?: boolean; include?: string[] },
	remaining: number,
	deadlineAt: number,
	signal: AbortSignal,
): Promise<{ matches: WorkspaceCodeMatch[]; truncated: boolean; error?: string }> {
	return new Promise((resolve) => {
		const msLeft = deadlineAt - Date.now();
		if (remaining <= 0 || msLeft <= 0 || signal.aborted) {
			resolve({ matches: [], truncated: msLeft <= 0 });
			return;
		}
		let child: ChildProcess;
		try {
			child = spawn(ripgrepBinary(), ripgrepArgs(options), {
				cwd,
				stdio: ["ignore", "pipe", "pipe"],
				windowsHide: true,
			});
		} catch (error) {
			resolve({ matches: [], truncated: false, error: (error as Error).message });
			return;
		}
		const matches: WorkspaceCodeMatch[] = [];
		let buffer = "";
		let stderr = "";
		let truncated = false;
		let finished = false;
		const finish = (error?: string) => {
			if (finished) return;
			finished = true;
			clearTimeout(timer);
			signal.removeEventListener("abort", onAbort);
			resolve({ matches, truncated, ...(error ? { error } : {}) });
		};
		const onAbort = () => {
			try { child.kill(); } catch { /* ignore */ }
			finish();
		};
		const timer = setTimeout(() => {
			truncated = true;
			try { child.kill(); } catch { /* ignore */ }
			finish();
		}, msLeft);
		signal.addEventListener("abort", onAbort, { once: true });

		child.stdout?.setEncoding("utf8");
		child.stdout?.on("data", (chunk: string) => {
			if (finished) return;
			buffer += chunk;
			let newline = buffer.indexOf("\n");
			while (newline >= 0) {
				const hit = parseRipgrepLine(buffer.slice(0, newline));
				buffer = buffer.slice(newline + 1);
				if (hit) {
					matches.push({ ...hit, projectCwd: cwd, projectName });
					if (matches.length >= remaining) {
						truncated = true;
						try { child.kill(); } catch { /* ignore */ }
						finish();
						return;
					}
				}
				newline = buffer.indexOf("\n");
			}
		});
		child.stderr?.setEncoding("utf8");
		child.stderr?.on("data", (chunk: string) => { stderr = (stderr + chunk).slice(-2000); });
		child.on("error", (error) => finish(error.message));
		child.on("close", (code) => {
			finish(code === 2 && !truncated && matches.length === 0 ? (stderr.trim().split("\n").at(-1) || "ripgrep failed") : undefined);
		});
	});
}

async function walkFileNamesFallback(
	root: string,
	needle: string,
	limit: number,
	deadlineAt: number,
	signal: AbortSignal,
): Promise<{ paths: string[]; truncated: boolean }> {
	const ignored = ignoredEntries();
	const paths: string[] = [];
	let visited = 0;
	let truncated = false;
	const walk = async (abs: string, rel: string, depth: number): Promise<void> => {
		if (signal.aborted || paths.length >= limit || visited >= 20000 || Date.now() >= deadlineAt || depth > 24) {
			if (paths.length >= limit || visited >= 20000 || Date.now() >= deadlineAt) truncated = true;
			return;
		}
		let dirents;
		try {
			dirents = await readdir(abs, { withFileTypes: true });
		} catch {
			return;
		}
		for (const d of dirents) {
			if (signal.aborted) return;
			visited++;
			if (paths.length >= limit || visited >= 20000 || Date.now() >= deadlineAt) {
				truncated = true;
				break;
			}
			if (ignored.has(d.name)) continue;
			const childRel = rel ? `${rel}/${d.name}` : d.name;
			if (d.isDirectory()) {
				await walk(join(abs, d.name), childRel, depth + 1);
			} else {
				const haystack = needle.includes("/") ? childRel.toLowerCase() : d.name.toLowerCase();
				if (haystack.includes(needle)) paths.push(childRel);
			}
		}
	};
	await walk(root, "", 0);
	return { paths, truncated };
}

function fileMatchRank(item: WorkspaceFileMatch, needle: string): number {
	const base = item.name.toLowerCase();
	if (base === needle) return 0;
	if (base.startsWith(needle)) return 1;
	if (base.includes(needle)) return 2;
	return 3;
}

/**
 * Mount `POST /api/workspace-search` to power Shift+Shift Search Everywhere across
 * every member project of the active Workspace without altering WebSocket protocol v99.
 */
export function installWorkspaceSearchRoutes(app: Express, deps: InstallWorkspaceSearchRoutesDeps): void {
	app.post("/api/workspace-search", async (req, res) => {
		if (!deps.originAllowed(req) || !req.is("application/json")) {
			res.status(403).json({ ok: false, error: "Forbidden" });
			return;
		}
		const body = (req.body && typeof req.body === "object" ? req.body : {}) as Record<string, unknown>;
		const clientId = typeof body.clientId === "string" ? body.clientId : "";
		const mode = body.mode;
		const query = typeof body.query === "string" ? body.query.trim() : "";
		const activePath = typeof body.activePath === "string" ? body.activePath : undefined;
		if (!clientId || (mode !== "code" && mode !== "file" && mode !== "symbol")) {
			res.status(400).json({ ok: false, error: "Invalid request" });
			return;
		}
		const cs = deps.getClient(clientId);
		if (!cs) {
			res.status(403).json({ ok: false, error: "Unknown client" });
			return;
		}
		const reqCwd = typeof body.cwd === "string" ? body.cwd : cs.cwd;
		if (cs.switchingWorkspace || deps.isQuiesced() || !cs.isAllowedProjectCwd(reqCwd)) {
			res.status(409).json({ ok: false, error: "Workspace unavailable" });
			return;
		}
		res.setHeader("Cache-Control", "no-store");
		res.setHeader("X-Content-Type-Options", "nosniff");

		const controller = new AbortController();
		const abort = () => { if (!res.writableEnded) controller.abort(); };
		req.on("aborted", abort);
		res.on("close", abort);

		const roots = cs.getWorkspaceMemberRoots();
		const multiProject = roots.length > 1;
		if (!query) {
			res.json({ ok: true, multiProject, matches: [], files: [], symbols: [], supported: true });
			return;
		}

		if (mode === "code") {
			const caseSensitive = body.caseSensitive === true;
			const wholeWord = body.wholeWord === true;
			const regex = body.regex === true;
			const include = Array.isArray(body.include) ? body.include.filter((item): item is string => typeof item === "string") : [];
			const deadlineAt = Date.now() + CODE_SEARCH_LIMITS.timeoutMs;
			const matches: WorkspaceCodeMatch[] = [];
			let truncated = false;
			let firstError: string | undefined;

			for (const root of roots) {
				if (controller.signal.aborted) return;
				const remaining = CODE_SEARCH_LIMITS.totalMatches - matches.length;
				if (remaining <= 0) { truncated = true; break; }
				const result = await searchProjectCode(
					root.cwd,
					root.name,
					{ query, caseSensitive, wholeWord, regex, include },
					remaining,
					deadlineAt,
					controller.signal,
				);
				matches.push(...result.matches);
				if (result.truncated) truncated = true;
				if (!firstError && result.error) firstError = result.error;
			}
			if (res.writableEnded || controller.signal.aborted) return;
			if (matches.length === 0 && firstError) {
				res.json({ ok: false, multiProject, error: firstError, matches: [] });
				return;
			}
			res.json({ ok: true, multiProject, matches, ...(truncated ? { truncated: true } : {}) });
			return;
		}

		if (mode === "file") {
			const needle = query.toLowerCase();
			const deadlineAt = Date.now() + 4000;
			const ignored = ignoredEntries();
			const collected: WorkspaceFileMatch[] = [];
			let truncated = false;
			for (const root of roots) {
				if (controller.signal.aborted) return;
				const timeoutLeft = Math.max(200, deadlineAt - Date.now());
				const listed = await ripgrepFileNames(root.cwd, query, 60, timeoutLeft, ignored);
				if (listed) {
					if (listed.truncated) truncated = true;
					for (const relPath of listed.paths) {
						collected.push({
							projectCwd: root.cwd,
							projectName: root.name,
							path: relPath,
							name: relPath.split("/").at(-1) ?? relPath,
							type: "file",
						});
					}
				} else {
					const walked = await walkFileNamesFallback(root.cwd, needle, 60, deadlineAt, controller.signal);
					if (walked.truncated) truncated = true;
					for (const relPath of walked.paths) {
						collected.push({
							projectCwd: root.cwd,
							projectName: root.name,
							path: relPath,
							name: relPath.split("/").at(-1) ?? relPath,
							type: "file",
						});
					}
				}
			}
			if (res.writableEnded || controller.signal.aborted) return;
			collected.sort((a, b) =>
				fileMatchRank(a, needle) - fileMatchRank(b, needle) ||
				a.path.split("/").length - b.path.split("/").length ||
				a.name.localeCompare(b.name) ||
				a.path.localeCompare(b.path),
			);
			const files = collected.slice(0, MAX_FILE_RESULTS);
			if (collected.length > MAX_FILE_RESULTS) truncated = true;
			res.json({ ok: true, multiProject, files, ...(truncated ? { truncated: true } : {}) });
			return;
		}

		// mode === "symbol"
		const symbols: WorkspaceSymbolMatch[] = [];
		let anySupported = false;
		let firstError: string | undefined;
		for (const root of roots) {
			if (controller.signal.aborted || symbols.length >= MAX_SYMBOL_RESULTS) break;
			const result = await deps.languageMgr.workspaceSymbols({
				clientId,
				cwd: root.cwd,
				query,
				activePath: root.cwd === cs.cwd ? activePath : undefined,
				signal: controller.signal,
			});
			if (!result.ok) {
				if (!firstError && "error" in result && result.error) firstError = result.error;
				continue;
			}
			if (result.status?.supported !== false) {
				anySupported = true;
			}
			for (const sym of result.symbols) {
				if (symbols.length >= MAX_SYMBOL_RESULTS) break;
				symbols.push({ ...sym, projectCwd: root.cwd, projectName: root.name });
			}
		}
		if (res.writableEnded || controller.signal.aborted) return;
		if (!anySupported && symbols.length === 0 && firstError) {
			res.json({ ok: false, multiProject, error: firstError, symbols: [] });
			return;
		}
		res.json({ ok: true, multiProject, supported: anySupported || roots.length === 0, symbols });
	});
}
