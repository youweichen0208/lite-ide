/**
 * WorkbenchClient — per-browser-client IDE session.
 *
 * Owns workspace directory (`cwd`), file listing/read/write/watch (`FilesService`),
 * ripgrep content search (`CodeSearch`), Git/SCM queries, and routes PTY terminal
 * messages to the shared workspace-scoped `TerminalRegistry`.
 */
import { mkdirSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import type { ClientMessage, ServerMessage, UiState } from "./protocol.js";
import type { ClientStateStore } from "./client-state.js";
import { mergeProjectSummaries } from "./client-state.js";
import { FilesService, workspacePath, isRealPathInWorkspace } from "./files-service.js";
import { CodeSearch } from "./code-search.js";
import { browseDirs } from "./dir-browser.js";
import { projectRootKey, type ProjectRootKey, type TerminalRegistry } from "./terminal-registry.js";
import type { ProjectWorkspaceStore } from "./project-workspaces.js";

export type SendFn = (msg: ServerMessage) => void;

export interface WorkbenchClientDeps {
	clientId: string;
	initialCwd: string;
	stateStore: ClientStateStore;
	terminals: TerminalRegistry;
	workspaces: ProjectWorkspaceStore;
	isQuiesced: () => boolean;
	onCwdChange?: (nextCwd: string) => void;
}

export class WorkbenchClient {
	readonly clientId: string;
	cwd: string;
	workspaceId: ProjectRootKey | null;
	workspaceRoot: string | null = null;
	switchingWorkspace = false;
	lastDetachedAt = 0;

	private rev = 0;
	private disposed = false;
	private readonly sockets = new Set<SendFn>();
	private readonly stateStore: ClientStateStore;
	private readonly terminals: TerminalRegistry;
	private readonly workspaces: ProjectWorkspaceStore;
	private readonly isQuiesced: () => boolean;
	private readonly onCwdChange?: (nextCwd: string) => void;
	private readonly files: FilesService;
	private readonly codeSearch: CodeSearch;

	constructor(deps: WorkbenchClientDeps) {
		this.clientId = deps.clientId;
		this.stateStore = deps.stateStore;
		this.terminals = deps.terminals;
		this.workspaces = deps.workspaces;
		this.isQuiesced = deps.isQuiesced;
		this.onCwdChange = deps.onCwdChange;

		const saved = this.stateStore.get(this.clientId);
		const candidate = saved?.lastCwd && this.isDirectory(saved.lastCwd) ? saved.lastCwd : deps.initialCwd;
		this.cwd = resolve(candidate);
		this.workspaceId = projectRootKey(this.cwd);
		this.stateStore.remember(this.clientId, this.cwd);

		this.files = new FilesService({
			emit: (msg) => this.broadcast(msg),
			isDisposed: () => this.disposed,
			getCwd: () => this.cwd,
			getActiveCwd: () => this.cwd,
			getWorkspaceRoot: () => this.workspaceRoot,
			isAllowedCwd: (dir) => this.isAllowedProjectCwd(dir),
		});
		this.codeSearch = new CodeSearch((msg) => this.broadcast(msg));
	}

	get connectedCount(): number {
		return this.sockets.size;
	}

	/** Return active Workspace member projects with the currently focused project first. */
	getWorkspaceMemberRoots(): Array<{ cwd: string; name: string }> {
		const seen = new Set<string>();
		const out: Array<{ cwd: string; name: string }> = [];
		const add = (dir: string, label?: string) => {
			const normalized = resolve(dir);
			if (seen.has(normalized) || !this.isDirectory(normalized)) return;
			seen.add(normalized);
			const name = label?.trim() || basename(normalized) || normalized;
			out.push({ cwd: normalized, name });
		};

		if (this.workspaceRoot) {
			const group = this.workspaces.prepareRoots(this.workspaces.read()).workspaces.find((entry) => entry.root === this.workspaceRoot);
			if (group) {
				const activeMember = group.paths.find((p) => resolve(p) === this.cwd);
				if (activeMember) {
					add(activeMember, group.projectNames?.[activeMember]);
				}
				for (const memberPath of group.paths) {
					add(memberPath, group.projectNames?.[memberPath]);
				}
			}
		}
		if (out.length === 0) {
			add(this.cwd);
		}
		return out;
	}

	isAllowedProjectCwd(dir: string): boolean {
		const target = resolve(dir);
		if (target === this.cwd) return true;
		if (this.workspaceRoot && target === resolve(this.workspaceRoot)) return true;
		return this.getWorkspaceMemberRoots().some((root) => root.cwd === target);
	}

	private isDirectory(dir: string): boolean {
		try {
			return statSync(resolve(dir)).isDirectory();
		} catch {
			return false;
		}
	}

	attach(send: SendFn): void {
		this.sockets.add(send);
		this.lastDetachedAt = 0;
		send({ type: "snapshot", state: this.snapshot() });
		this.emitTerminals(send);
		this.emitProjects(send);
		void this.files.gitBranch();
	}

	detach(send: SendFn): void {
		this.sockets.delete(send);
		if (this.sockets.size === 0) {
			this.lastDetachedAt = Date.now();
		}
	}

	broadcast(msg: ServerMessage): void {
		if (this.disposed) return;
		for (const send of this.sockets) send(msg);
	}

	broadcastIfWorkspace(key: ProjectRootKey, msg: ServerMessage): void {
		if (this.disposed || this.workspaceId !== key) return;
		this.broadcast(msg);
	}

	snapshot(): UiState {
		return {
			cwd: this.cwd,
			workspaceId: this.workspaceId,
			workspaceRoot: this.workspaceRoot,
			rev: ++this.rev,
		};
	}

	flushSnapshot(): void {
		this.broadcast({ type: "snapshot", state: this.snapshot() });
	}

	private emitProjects(target?: SendFn): void {
		const saved = this.stateStore.get(this.clientId);
		const projects = mergeProjectSummaries(
			saved?.projects ?? [],
			[],
			new Set(saved?.removedProjects ?? []),
		);
		const msg: ServerMessage = { type: "projects", projects };
		if (target) target(msg);
		else this.broadcast(msg);
	}

	private emitTerminals(target?: SendFn): void {
		if (!this.workspaceId) {
			const msg: ServerMessage = { type: "terminal_list", terminals: [] };
			if (target) target(msg);
			else this.broadcast(msg);
			return;
		}
		const mgr = this.terminals.get(this.workspaceId);
		const msg: ServerMessage = {
			type: "terminal_list",
			workspaceId: this.workspaceId,
			terminals: mgr ? mgr.list() : [],
		};
		if (target) target(msg);
		else this.broadcast(msg);
	}

	async handle(msg: ClientMessage, send: SendFn): Promise<void> {
		if (this.disposed) return;
		switch (msg.type) {
			case "ping":
				send({ type: "pong" });
				return;

			case "set_cwd": {
				if (this.isQuiesced()) {
					send({ type: "cwd_result", ok: false, cwd: this.cwd, requestId: msg.requestId, error: "服务暂停接收新操作" });
					return;
				}
				const target = resolve(msg.path);
				let workspaceRoot: string | null = null;
				let terminalRoots = [target];
				let terminalKey = projectRootKey(target);
				if (msg.workspaceRoot) {
					const group = this.workspaces.prepareRoots(this.workspaces.read()).workspaces.find(entry => entry.root === msg.workspaceRoot);
					if (!group) {
						send({ type: "cwd_result", ok: false, cwd: this.cwd, requestId: msg.requestId, error: "Workspace 不存在或已删除" });
						return;
					}
					workspaceRoot = group.root!;
					terminalKey = projectRootKey(workspaceRoot);
					terminalRoots = [workspaceRoot, ...group.paths];
				}
				if (!this.isDirectory(target) || !terminalKey) {
					send({ type: "cwd_result", ok: false, cwd: this.cwd, requestId: msg.requestId, error: `目录不存在：${msg.path}` });
					return;
				}
				this.switchingWorkspace = true;
				try {
					this.codeSearch.cancel();
					this.files.unwatchDir();
					this.files.unwatchGit();
					this.cwd = target;
					this.workspaceId = terminalKey;
					this.workspaceRoot = workspaceRoot;
					this.terminals.ensure(terminalKey, terminalRoots);
					this.stateStore.remember(this.clientId, target);
					this.onCwdChange?.(target);
					this.terminals.reap();
				} finally {
					this.switchingWorkspace = false;
				}
				send({ type: "cwd_result", ok: true, cwd: this.cwd, requestId: msg.requestId });
				this.flushSnapshot();
				this.emitTerminals();
				this.emitProjects();
				void this.files.gitBranch();
				return;
			}

			case "list_projects":
				this.emitProjects(send);
				return;

			case "remove_project":
				this.stateStore.removeProject(this.clientId, resolve(msg.path));
				this.emitProjects();
				return;

			case "browse_dirs":
				await browseDirs(msg.path, send);
				return;

			case "list_files":
				await this.files.listFiles(msg.path);
				return;

			case "read_file":
				await this.files.readFile(msg.path, { requestId: msg.requestId, cwd: msg.cwd });
				return;

			case "write_file":
				if (this.isQuiesced()) {
					send({ type: "file_result", operation: "write", requestId: msg.requestId, cwd: this.cwd, path: msg.path, ok: false, error: "服务暂停中" });
					return;
				}
				await this.files.writeFile(msg.path, msg.text, {
					requestId: msg.requestId,
					cwd: msg.cwd,
					expectedVersion: msg.expectedVersion,
					force: msg.force,
				});
				return;

			case "create_file":
				this.createFileOrDir(msg, send);
				return;

			case "search_files":
				await this.files.searchFiles(msg.query, msg.reqId);
				return;

			case "search_content":
				this.codeSearch.search(this.cwd, msg.reqId, {
					query: msg.query,
					caseSensitive: msg.caseSensitive,
					wholeWord: msg.wholeWord,
					regex: msg.regex,
					include: msg.include,
				});
				return;

			case "path_complete":
				await this.files.completePath(msg.input);
				return;

			case "git_branch":
				await this.files.gitBranch();
				return;

			case "scm_status":
				await this.files.scmQuery("status", msg.reqId, { scope: msg.scope, base: msg.base });
				return;

			case "scm_filediff":
				await this.files.scmQuery("filediff", msg.reqId, { path: msg.path });
				return;

			case "scm_diff":
				await this.files.scmQuery("diff", msg.reqId, { scope: msg.scope, base: msg.base });
				return;

			case "scm_history":
				await this.files.scmQuery("history", msg.reqId);
				return;

			case "scm_commit":
				await this.files.scmQuery("commit", msg.reqId, { hash: msg.hash });
				return;

			case "terminal_list": {
				const key = this.resolveTerminalWorkspace(msg.workspaceId);
				const mgr = key ? this.terminals.get(key) : undefined;
				send({ type: "terminal_list", workspaceId: key ?? undefined, terminals: mgr ? mgr.list() : [] });
				return;
			}

			case "terminal_create": {
				if (this.isQuiesced()) {
					send({ type: "notice", level: "warning", text: "服务暂停中，无法新建终端" });
					return;
				}
				if (msg.workspaceId && this.workspaceId && msg.workspaceId !== this.workspaceId) {
					// Stale create request from a workspace the client already switched away from.
					return;
				}
				const key = this.resolveTerminalWorkspace(msg.workspaceId);
				if (!key) {
					send({ type: "notice", level: "error", text: "工作区目录无效，无法打开终端" });
					return;
				}
				const id = msg.terminalId || randomUUID();
				const cols = Math.max(10, Math.min(400, msg.cols ?? 80));
				const rows = Math.max(4, Math.min(200, msg.rows ?? 24));
				if (this.workspaceRoot) {
					const group = this.workspaces.prepareRoots(this.workspaces.read()).workspaces.find(entry => entry.root === this.workspaceRoot);
					if (group) this.terminals.ensure(key, [this.workspaceRoot, ...group.paths]);
				}
				const mgr = this.terminals.ensure(key);
				if (msg.command) {
					mgr.runCommand(id, msg.command, cols, rows, this.cwd);
				} else {
					mgr.create(id, msg.cwd || this.cwd, cols, rows, this.cwd, msg.title);
				}
				return;
			}

			case "terminal_input": {
				const key = this.resolveTerminalWorkspace(msg.workspaceId);
				if (key) this.terminals.get(key)?.input(msg.terminalId, msg.data);
				return;
			}

			case "terminal_resize": {
				const key = this.resolveTerminalWorkspace(msg.workspaceId);
				if (key) this.terminals.get(key)?.resize(msg.terminalId, msg.cols, msg.rows);
				return;
			}

			case "terminal_kill": {
				const key = this.resolveTerminalWorkspace(msg.workspaceId);
				if (key) this.terminals.get(key)?.kill(msg.terminalId);
				return;
			}

			case "terminal_rename": {
				const key = this.resolveTerminalWorkspace(msg.workspaceId);
				if (key) this.terminals.get(key)?.rename(msg.terminalId, msg.title);
				return;
			}

			case "terminal_replay": {
				const key = this.resolveTerminalWorkspace(msg.workspaceId);
				const mgr = key ? this.terminals.get(key) : undefined;
				if (!mgr || !key) return;
				const item = await mgr.replay(msg.terminalId);
				if (item) {
					send({ type: "terminal_output", workspaceId: key, terminalId: item.terminalId, data: item.data, replay: true });
				}
				return;
			}
		}
	}

	private resolveTerminalWorkspace(requested?: string): ProjectRootKey | null {
		if (!this.workspaceId) return null;
		if (requested && requested !== this.workspaceId) return null;
		return this.workspaceId;
	}

	private createFileOrDir(msg: Extract<ClientMessage, { type: "create_file" }>, send: SendFn): void {
		const cwd = this.cwd;
		const reply = (ok: boolean, error?: string) => send({
			type: "file_result",
			operation: "create",
			requestId: msg.requestId,
			cwd,
			path: msg.path,
			ok,
			...(error ? { error } : {}),
		});
		if (this.isQuiesced()) { reply(false, "服务暂停中"); return; }
		if (msg.cwd !== undefined && msg.cwd !== cwd) { reply(false, "工作区已改变"); return; }
		const wp = workspacePath(resolve(cwd), msg.path);
		if (!wp) { reply(false, "路径超出工作区"); return; }
		try {
			const parent = dirname(wp.abs);
			mkdirSync(parent, { recursive: true });
			if (!isRealPathInWorkspace(cwd, parent)) { reply(false, "路径超出工作区"); return; }
			if (msg.kind === "directory") {
				mkdirSync(wp.abs, { recursive: false });
			} else {
				writeFileSync(wp.abs, "", { flag: "wx" });
			}
			reply(true);
			const parentRel = wp.rel.includes("/") ? wp.rel.slice(0, wp.rel.lastIndexOf("/")) : "";
			this.broadcast({ type: "file_changed", cwd, path: parentRel });
		} catch (err) {
			reply(false, err instanceof Error ? err.message : String(err));
		}
	}

	close(): void {
		if (this.disposed) return;
		this.disposed = true;
		this.codeSearch.cancel();
		this.files.unwatchDir();
		this.files.unwatchGit();
		this.sockets.clear();
	}
}
