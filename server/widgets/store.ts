import { randomUUID } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { mkdir, readdir, readFile, rm } from "node:fs/promises";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { writeFileAtomic } from "../private-file.js";
import { assertWidgetHtml, assertWidgetName } from "./protocol.js";
import { applyWidgetStateOps } from "./state.js";
import type { WidgetEdit, WidgetMeta, WidgetSource, WidgetStateOp, WidgetStateSnapshot } from "./types.js";

const ID_RE = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-5][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
const EMPTY_STATE = JSON.stringify({ revision: 0, value: {} });

function assertWidgetId(id: string): void {
	if (!ID_RE.test(id)) throw new Error("Invalid widget id");
}

export class WidgetStore {
	private readonly queues = new Map<string, Promise<void>>();

	constructor(private readonly dataDir: string) {}

	private scopeKey(scopeRoot: string): string {
		return createHash("sha256").update(realpathSync(scopeRoot)).digest("hex");
	}

	private scopeDir(scopeRoot: string): string {
		return join(this.dataDir, "widgets", this.scopeKey(scopeRoot));
	}

	widgetDirectory(scopeRoot: string, widgetId: string): string {
		assertWidgetId(widgetId);
		return join(this.scopeDir(scopeRoot), widgetId);
	}

	manifestPath(scopeRoot: string, widgetId: string): string {
		return join(this.widgetDirectory(scopeRoot, widgetId), "manifest.json");
	}

	private async exclusive<T>(key: string, task: () => Promise<T>): Promise<T> {
		const previous = this.queues.get(key) ?? Promise.resolve();
		const run = previous.catch(() => {}).then(task);
		const tracked = run.then(() => {}, () => {});
		this.queues.set(key, tracked);
		return run.finally(() => {
			if (this.queues.get(key) === tracked) this.queues.delete(key);
		});
	}

	private async meta(scopeRoot: string, widgetId: string): Promise<WidgetMeta> {
		let parsed: WidgetMeta;
		try {
			parsed = JSON.parse(await readFile(this.manifestPath(scopeRoot, widgetId), "utf8")) as WidgetMeta;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new Error("Widget not found");
			throw error;
		}
		if (parsed.id !== widgetId || !Number.isInteger(parsed.currentVersion) || !Array.isArray(parsed.versions)) throw new Error("Invalid widget manifest");
		return parsed;
	}

	private saveMeta(scopeRoot: string, widget: WidgetMeta): void {
		writeFileAtomic(this.manifestPath(scopeRoot, widget.id), JSON.stringify(widget, null, 2));
	}

	async list(scopeRoot: string): Promise<WidgetMeta[]> {
		let entries;
		try {
			entries = await readdir(this.scopeDir(scopeRoot), { withFileTypes: true });
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
			throw error;
		}
		const widgets: WidgetMeta[] = [];
		for (const entry of entries) {
			if (!entry.isDirectory() || !ID_RE.test(entry.name)) continue;
			try { widgets.push(await this.meta(scopeRoot, entry.name)); } catch { /* Ignore incomplete or corrupt entries. */ }
		}
		return widgets.sort((a, b) => b.updatedAt - a.updatedAt || a.name.localeCompare(b.name));
	}

	async create(scopeRoot: string, input: { name: string; html: string }): Promise<WidgetMeta> {
		const name = assertWidgetName(input.name);
		const html = assertWidgetHtml(input.html);
		const widgetId = randomUUID();
		const now = Date.now();
		const widget: WidgetMeta = { id: widgetId, name, createdAt: now, updatedAt: now, currentVersion: 1, versions: [1] };
		const directory = this.widgetDirectory(scopeRoot, widgetId);
		try {
			await mkdir(join(directory, "versions"), { recursive: true });
			writeFileAtomic(join(directory, "versions", "1.html"), html);
			writeFileAtomic(join(directory, "state.json"), EMPTY_STATE);
			this.saveMeta(scopeRoot, widget);
			return widget;
		} catch (error) {
			await rm(directory, { recursive: true, force: true }).catch(() => {});
			throw error;
		}
	}

	async read(scopeRoot: string, widgetId: string, version?: number): Promise<WidgetSource> {
		const widget = await this.meta(scopeRoot, widgetId);
		const selected = version ?? widget.currentVersion;
		if (!Number.isInteger(selected) || selected < 1 || !widget.versions.includes(selected)) throw new Error("Widget version not found");
		const html = await readFile(join(this.widgetDirectory(scopeRoot, widgetId), "versions", `${selected}.html`), "utf8");
		return { widget, version: selected, html };
	}

	private async writeUnlocked(scopeRoot: string, widgetId: string, htmlInput: string): Promise<WidgetMeta> {
		const html = assertWidgetHtml(htmlInput);
		const widget = await this.meta(scopeRoot, widgetId);
		const next = widget.currentVersion + 1;
		writeFileAtomic(join(this.widgetDirectory(scopeRoot, widgetId), "versions", `${next}.html`), html);
		const updated: WidgetMeta = { ...widget, updatedAt: Date.now(), currentVersion: next, versions: [...widget.versions, next] };
		this.saveMeta(scopeRoot, updated);
		return updated;
	}

	async write(scopeRoot: string, widgetId: string, html: string): Promise<WidgetMeta> {
		assertWidgetId(widgetId);
		return this.exclusive(this.manifestPath(scopeRoot, widgetId), () => this.writeUnlocked(scopeRoot, widgetId, html));
	}

	async edit(scopeRoot: string, widgetId: string, edits: WidgetEdit[]): Promise<WidgetMeta> {
		assertWidgetId(widgetId);
		if (!Array.isArray(edits) || edits.length < 1 || edits.length > 100) throw new Error("Widget edits must contain 1 to 100 replacements");
		return this.exclusive(this.manifestPath(scopeRoot, widgetId), async () => {
			let { html } = await this.read(scopeRoot, widgetId);
			for (const edit of edits) {
				if (!edit.old) throw new Error("Widget edit old text cannot be empty");
				const count = html.split(edit.old).length - 1;
				if (count !== 1) throw new Error(`Widget edit old text must occur exactly once (found ${count})`);
				html = html.replace(edit.old, edit.new);
			}
			return this.writeUnlocked(scopeRoot, widgetId, html);
		});
	}

	async rollback(scopeRoot: string, widgetId: string, version: number): Promise<WidgetMeta> {
		assertWidgetId(widgetId);
		return this.exclusive(this.manifestPath(scopeRoot, widgetId), async () => {
			const { html } = await this.read(scopeRoot, widgetId, version);
			return this.writeUnlocked(scopeRoot, widgetId, html);
		});
	}

	async rename(scopeRoot: string, widgetId: string, nameInput: string): Promise<WidgetMeta> {
		assertWidgetId(widgetId);
		const name = assertWidgetName(nameInput);
		return this.exclusive(this.manifestPath(scopeRoot, widgetId), async () => {
			const widget = await this.meta(scopeRoot, widgetId);
			const updated = { ...widget, name, updatedAt: Date.now() };
			this.saveMeta(scopeRoot, updated);
			return updated;
		});
	}

	async remove(scopeRoot: string, widgetId: string): Promise<void> {
		await this.meta(scopeRoot, widgetId);
		await rm(this.widgetDirectory(scopeRoot, widgetId), { recursive: true, force: false });
	}

	async getState(scopeRoot: string, widgetId: string): Promise<WidgetStateSnapshot> {
		await this.meta(scopeRoot, widgetId);
		try {
			return JSON.parse(await readFile(join(this.widgetDirectory(scopeRoot, widgetId), "state.json"), "utf8")) as WidgetStateSnapshot;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return { revision: 0, value: {} };
			throw error;
		}
	}

	async changeState(scopeRoot: string, widgetId: string, ops: WidgetStateOp[]): Promise<WidgetStateSnapshot> {
		assertWidgetId(widgetId);
		return this.exclusive(`${this.widgetDirectory(scopeRoot, widgetId)}:state`, async () => {
			const current = await this.getState(scopeRoot, widgetId);
			if (ops.length === 0) return current;
			const value = applyWidgetStateOps(current.value, ops);
			const next = { revision: current.revision + 1, value };
			writeFileAtomic(join(this.widgetDirectory(scopeRoot, widgetId), "state.json"), JSON.stringify(next));
			return next;
		});
	}

	getAgentSessionFile(scopeRoot: string, widgetId: string): string | null {
		try {
			const parsed = JSON.parse(readFileSync(join(this.widgetDirectory(scopeRoot, widgetId), "agent-session.json"), "utf8")) as { sessionFile?: unknown };
			return typeof parsed.sessionFile === "string" ? parsed.sessionFile : null;
		} catch {
			return null;
		}
	}

	setAgentSessionFile(scopeRoot: string, widgetId: string, sessionFile: string): void {
		if (!sessionFile || !sessionFile.endsWith(".jsonl")) throw new Error("Invalid agent session file");
		writeFileAtomic(join(this.widgetDirectory(scopeRoot, widgetId), "agent-session.json"), JSON.stringify({ sessionFile }));
	}
}
