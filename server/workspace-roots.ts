import {
	existsSync,
	lstatSync,
	type Stats,
	mkdirSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	rmdirSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import type { ProjectWorkspace } from "./protocol.js";
import { writeFileAtomic } from "./private-file.js";
import { isLegacyDefaultWorkspaceAgents, WORKSPACE_AGENTS_TEMPLATE } from "./workspace-agents-template.js";

/** A real, per-user directory containing links to a Workspace's member projects. */
export class WorkspaceRootStore {
	constructor(private readonly rootsDir: string) {}

	prepare(group: ProjectWorkspace): ProjectWorkspace {
		let root = this.rootPath(group);
		if (group.root && basename(group.root).endsWith(`-${shortHash(group.id)}`)) {
			const clean = join(this.rootsDir, safeName(group.name));
			if (existsSync(root) && !existsSync(clean)) {
				renameSync(root, clean);
				root = clean;
			}
		}
		mkdirSync(root, { recursive: true, mode: 0o700 });
		syncWorkspaceAgentsFile(join(root, "AGENTS.md"));
		const linked = new Map<string, string>();
		for (const entry of readdirSync(root, { withFileTypes: true })) {
			if (!entry.isSymbolicLink()) continue;
			const path = join(root, entry.name);
			try { linked.set(realpathSync(path), path); } catch { rmSync(path, { force: true }); }
		}
		const keep = new Set<string>();
		const used = new Set<string>();
		for (const projectPath of group.paths) {
			let canonical: string;
			try { if (!statSync(projectPath).isDirectory()) continue; canonical = realpathSync(projectPath); } catch { continue; }
			let name = safeName(basename(projectPath.replace(/[\\/]+$/, "")) || "project");
			if (used.has(name.toLowerCase())) name = `${name}-${shortHash(projectPath)}`;
			used.add(name.toLowerCase());
			let target = join(root, name);
			if (linked.get(canonical) === target) { keep.add(target); continue; }
			let existing: Stats | null = null;
			try { existing = lstatSync(target); } catch { /* New link. */ }
			if (existing && !existing.isSymbolicLink()) {
				name = `${name}-${shortHash(projectPath)}`;
				target = join(root, name);
				if (lstatIfPresent(target)) continue;
			} else if (existing) rmSync(target, { force: true });
			keep.add(target);
			symlinkSync(projectPath, target, process.platform === "win32" ? "junction" : "dir");
		}
		for (const path of linked.values()) {
			if (!keep.has(path)) rmSync(path, { force: true });
		}
		return { ...group, root };
	}

	remove(group: ProjectWorkspace): void {
		const root = this.rootPath(group);
		if (!existsSync(root)) return;
		for (const entry of readdirSync(root, { withFileTypes: true })) {
			if (entry.isSymbolicLink()) rmSync(join(root, entry.name), { force: true });
		}
		try { rmdirSync(root); } catch { /* User-created files stay untouched. */ }
	}

	private rootPath(group: ProjectWorkspace): string {
		if (group.root && dirname(resolve(group.root)) === resolve(this.rootsDir)) return group.root;
		return join(this.rootsDir, safeName(group.name));
	}
}

function syncWorkspaceAgentsFile(agentsPath: string): void {
	try {
		writeFileSync(agentsPath, WORKSPACE_AGENTS_TEMPLATE, { encoding: "utf8", flag: "wx" });
		return;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
	}
	const st = lstatIfPresent(agentsPath);
	if (!st?.isFile()) return;
	const existing = readFileSync(agentsPath, "utf8");
	if (existing === WORKSPACE_AGENTS_TEMPLATE || !isLegacyDefaultWorkspaceAgents(existing)) return;
	writeFileAtomic(agentsPath, WORKSPACE_AGENTS_TEMPLATE, { keepExistingMode: true });
}

function lstatIfPresent(path: string) {
	try { return lstatSync(path); } catch { return null; }
}

function safeName(name: string): string {
	return name.normalize("NFC").replace(/[<>:"/\\|?*\u0000-\u001f]/g, "-").replace(/[. ]+$/g, "").slice(0, 60) || "workspace";
}

function shortHash(value: string): string {
	let hash = 2166136261;
	for (let index = 0; index < value.length; index++) hash = Math.imul(hash ^ value.charCodeAt(index), 16777619);
	return (hash >>> 0).toString(16).padStart(8, "0");
}

