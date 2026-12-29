/**
 * CLI handlers for `lite-ide widget <subcommand>` and `lite-ide widget-mcp`.
 *
 * Lets any terminal agent (Claude Code, omp, pi) or shell script create, edit,
 * open, sync shared state, and inspect live Lite IDE widgets without needing
 * browser credentials or MCP setup.
 */
import { readFileSync } from "node:fs";
import type { Writable } from "node:stream";
import { callWidgetBridge, type BridgeClientOptions } from "./bridge.js";
import { startWidgetMcpServer } from "./mcp-server.js";
import type { JsonValue, WidgetEdit, WidgetStateOp } from "./types.js";

const WIDGET_HELP = `lite-ide widget — 从终端操作当前 Workspace 的 Lite IDE Widgets

用法:
  lite-ide widget list
  lite-ide widget make --name <名称> [--html <HTML> | --file <路径> | stdin] [--no-open]
  lite-ide widget read <widgetId> [--version <n>] [--html-only]
  lite-ide widget write <widgetId> [--html <HTML> | --file <路径> | stdin]
  lite-ide widget edit <widgetId> --old <旧文本> --new <新文本>
  lite-ide widget edit <widgetId> --edits <JSON | ->
  lite-ide widget rename <widgetId> --name <新名称>
  lite-ide widget rollback <widgetId> --version <n>
  lite-ide widget delete <widgetId>
  lite-ide widget open <widgetId>
  lite-ide widget state <widgetId>
  lite-ide widget change-state <widgetId> (--set <a.b=JSON> | --delete <a.b> | --ops <JSON | ->)
  lite-ide widget errors <widgetId>
  lite-ide widget frames <widgetId>
  lite-ide widget run <widgetId> [--frame <frameId>] [--code <JS> | --file <路径> | stdin] [--wait <ms>]
  lite-ide widget mcp-config              打印 Claude Code / omp / pi 接入 MCP 的配置示例
  lite-ide widget-mcp                     以 stdio MCP Server 启动（供 Claude Code / omp / pi 接入）`;

interface ParsedArgs {
	positionals: string[];
	flags: Map<string, string[]>;
	booleans: Set<string>;
}

const VALUE_FLAGS = new Set(["name", "html", "file", "version", "old", "new", "edits", "ops", "set", "delete", "frame", "code", "wait"]);

function parseArgs(argv: string[]): ParsedArgs {
	const positionals: string[] = [];
	const flags = new Map<string, string[]>();
	const booleans = new Set<string>();
	for (let i = 0; i < argv.length; i++) {
		const token = argv[i];
		if (!token.startsWith("--") || token === "--") {
			positionals.push(token);
			continue;
		}
		const eq = token.indexOf("=");
		const key = eq > 0 ? token.slice(2, eq) : token.slice(2);
		if (eq > 0) {
			const list = flags.get(key) ?? [];
			list.push(token.slice(eq + 1));
			flags.set(key, list);
		} else if (VALUE_FLAGS.has(key)) {
			if (i + 1 >= argv.length) throw new Error(`Missing value for --${key}`);
			const list = flags.get(key) ?? [];
			list.push(argv[++i]);
			flags.set(key, list);
		} else {
			booleans.add(key);
		}
	}
	return { positionals, flags, booleans };
}

function lastFlag(parsed: ParsedArgs, name: string): string | undefined {
	const values = parsed.flags.get(name);
	return values ? values[values.length - 1] : undefined;
}

function readStdin(): string {
	return readFileSync(0, "utf8");
}

function readTextPayload(parsed: ParsedArgs, flagName: "html" | "code", stdinText?: () => string): string {
	const inline = lastFlag(parsed, flagName);
	if (inline !== undefined) return inline;
	const file = lastFlag(parsed, "file");
	if (file !== undefined) return file === "-" ? (stdinText ?? readStdin)() : readFileSync(file, "utf8");
	if (stdinText) return stdinText();
	if (!process.stdin.isTTY) return readStdin();
	throw new Error(`Provide --${flagName}, --file <path>, or pipe content on stdin`);
}

function parseJsonValue(raw: string): JsonValue {
	try {
		return JSON.parse(raw) as JsonValue;
	} catch {
		return raw;
	}
}

function parseDotPath(raw: string): string[] {
	const parts = raw.split(".").filter(Boolean);
	if (!parts.length) throw new Error(`Invalid state path: ${raw}`);
	return parts;
}

function buildStateOps(parsed: ParsedArgs, stdinText?: () => string): WidgetStateOp[] {
	const rawOps = lastFlag(parsed, "ops");
	if (rawOps !== undefined) {
		const text = rawOps === "-" ? (stdinText ?? readStdin)() : rawOps;
		const ops = JSON.parse(text) as WidgetStateOp[];
		if (!Array.isArray(ops)) throw new Error("--ops must be a JSON array");
		return ops;
	}
	const ops: WidgetStateOp[] = [];
	for (const assignment of parsed.flags.get("set") ?? []) {
		const eq = assignment.indexOf("=");
		if (eq <= 0) throw new Error(`Invalid --set "${assignment}". Expected path=jsonValue`);
		ops.push({
			op: "set",
			path: parseDotPath(assignment.slice(0, eq)),
			value: parseJsonValue(assignment.slice(eq + 1)),
		});
	}
	for (const delPath of parsed.flags.get("delete") ?? []) {
		ops.push({ op: "delete", path: parseDotPath(delPath) });
	}
	if (!ops.length) throw new Error("Provide --ops <json>, --set <path=value>, or --delete <path>");
	return ops;
}

function buildEdits(parsed: ParsedArgs, stdinText?: () => string): WidgetEdit[] {
	const raw = lastFlag(parsed, "edits");
	if (raw !== undefined) {
		const text = raw === "-" ? (stdinText ?? readStdin)() : raw;
		const edits = JSON.parse(text) as WidgetEdit[];
		if (!Array.isArray(edits)) throw new Error("--edits must be a JSON array");
		return edits;
	}
	const olds = parsed.flags.get("old") ?? [];
	const news = parsed.flags.get("new") ?? [];
	if (!olds.length || olds.length !== news.length) {
		throw new Error("Provide matching --old and --new pairs, or --edits <json>");
	}
	return olds.map((old, index) => ({ old, new: news[index] }));
}

function mcpConfigText(binPath: string): string {
	const command = process.execPath;
	const config = {
		mcpServers: {
			"lite-ide-widgets": {
				command,
				args: [binPath, "widget-mcp"],
			},
		},
	};
	return [
		"# Claude Code (run inside Lite IDE terminal):",
		`claude mcp add lite-ide-widgets -- "${command}" "${binPath}" widget-mcp`,
		"",
		"# MCP JSON (Claude Code .mcp.json / omp / pi MCP config):",
		JSON.stringify(config, null, 2),
	].join("\n");
}

export interface WidgetCliOptions {
	bridge?: BridgeClientOptions;
	stdout?: Writable;
	stdinText?: () => string;
	binPath?: string;
}

export async function runWidgetCli(argv: string[], opts: WidgetCliOptions = {}): Promise<void> {
	const out = opts.stdout ?? process.stdout;
	const write = (text: string) => { out.write(text.endsWith("\n") ? text : `${text}\n`); };
	const sub = argv[0];
	if (!sub || sub === "--help" || sub === "-h" || sub === "help") {
		write(WIDGET_HELP);
		return;
	}
	const parsed = parseArgs(argv.slice(1));
	if (parsed.booleans.has("help")) {
		write(WIDGET_HELP);
		return;
	}
	switch (sub) {
		case "mcp-config": {
			const binPath = opts.binPath ?? process.env.LITE_IDE_BIN ?? "lite-ide";
			write(mcpConfigText(binPath));
			return;
		}
		case "list": {
			const result = await callWidgetBridge("list", {}, opts.bridge);
			write(JSON.stringify(result, null, 2));
			return;
		}
		case "make": {
			const name = lastFlag(parsed, "name") ?? parsed.positionals[0];
			if (!name) throw new Error("Missing --name <widget name>");
			const html = readTextPayload(parsed, "html", opts.stdinText);
			const result = await callWidgetBridge("make", {
				name,
				html,
				open: !parsed.booleans.has("no-open"),
			}, opts.bridge);
			write(JSON.stringify(result, null, 2));
			return;
		}
		case "read": {
			const widgetId = parsed.positionals[0];
			if (!widgetId) throw new Error("Missing <widgetId>");
			const versionRaw = lastFlag(parsed, "version");
			const version = versionRaw !== undefined ? Number(versionRaw) : undefined;
			const result = await callWidgetBridge<{ html?: string }>("read", {
				widgetId,
				...(version === undefined ? {} : { version }),
			}, opts.bridge);
			write(parsed.booleans.has("html-only") ? String(result.html ?? "") : JSON.stringify(result, null, 2));
			return;
		}
		case "write": {
			const widgetId = parsed.positionals[0];
			if (!widgetId) throw new Error("Missing <widgetId>");
			const html = readTextPayload(parsed, "html", opts.stdinText);
			const result = await callWidgetBridge("write", { widgetId, html }, opts.bridge);
			write(JSON.stringify(result, null, 2));
			return;
		}
		case "edit": {
			const widgetId = parsed.positionals[0];
			if (!widgetId) throw new Error("Missing <widgetId>");
			const edits = buildEdits(parsed, opts.stdinText);
			const result = await callWidgetBridge("edit", { widgetId, edits }, opts.bridge);
			write(JSON.stringify(result, null, 2));
			return;
		}
		case "rename": {
			const widgetId = parsed.positionals[0];
			const name = lastFlag(parsed, "name") ?? parsed.positionals[1];
			if (!widgetId || !name) throw new Error("Usage: lite-ide widget rename <widgetId> --name <newName>");
			const result = await callWidgetBridge("rename", { widgetId, name }, opts.bridge);
			write(JSON.stringify(result, null, 2));
			return;
		}
		case "rollback": {
			const widgetId = parsed.positionals[0];
			const version = Number(lastFlag(parsed, "version") ?? parsed.positionals[1]);
			if (!widgetId || !Number.isInteger(version) || version < 1) throw new Error("Usage: lite-ide widget rollback <widgetId> --version <n>");
			const result = await callWidgetBridge("rollback", { widgetId, version }, opts.bridge);
			write(JSON.stringify(result, null, 2));
			return;
		}
		case "delete": {
			const widgetId = parsed.positionals[0];
			if (!widgetId) throw new Error("Missing <widgetId>");
			const result = await callWidgetBridge("delete", { widgetId }, opts.bridge);
			write(JSON.stringify(result, null, 2));
			return;
		}
		case "open": {
			const widgetId = parsed.positionals[0];
			if (!widgetId) throw new Error("Missing <widgetId>");
			const result = await callWidgetBridge("open", { widgetId }, opts.bridge);
			write(JSON.stringify(result, null, 2));
			return;
		}
		case "state": {
			const widgetId = parsed.positionals[0];
			if (!widgetId) throw new Error("Missing <widgetId>");
			const result = await callWidgetBridge("state", { widgetId }, opts.bridge);
			write(JSON.stringify(result, null, 2));
			return;
		}
		case "change-state":
		case "set-state": {
			const widgetId = parsed.positionals[0];
			if (!widgetId) throw new Error("Missing <widgetId>");
			const ops = buildStateOps(parsed, opts.stdinText);
			const result = await callWidgetBridge("change_state", { widgetId, ops }, opts.bridge);
			write(JSON.stringify(result, null, 2));
			return;
		}
		case "errors": {
			const widgetId = parsed.positionals[0];
			if (!widgetId) throw new Error("Missing <widgetId>");
			const result = await callWidgetBridge("errors", { widgetId }, opts.bridge);
			write(JSON.stringify(result, null, 2));
			return;
		}
		case "frames": {
			const widgetId = parsed.positionals[0];
			if (!widgetId) throw new Error("Missing <widgetId>");
			const result = await callWidgetBridge("frames", { widgetId }, opts.bridge);
			write(JSON.stringify(result, null, 2));
			return;
		}
		case "run": {
			const widgetId = parsed.positionals[0];
			if (!widgetId) throw new Error("Missing <widgetId>");
			const code = readTextPayload(parsed, "code", opts.stdinText);
			const frameId = lastFlag(parsed, "frame");
			const waitRaw = lastFlag(parsed, "wait");
			const waitMs = waitRaw !== undefined ? Number(waitRaw) : undefined;
			const result = await callWidgetBridge("run", {
				widgetId,
				code,
				...(frameId ? { frameId } : {}),
				...(waitMs !== undefined && Number.isFinite(waitMs) ? { waitMs } : {}),
			}, opts.bridge);
			write(JSON.stringify(result, null, 2));
			return;
		}
		default:
			throw new Error(`Unknown widget subcommand: ${sub} (run "lite-ide widget --help")`);
	}
}

export function runWidgetMcpCli(): Promise<void> {
	return new Promise((resolve) => {
		const server = startWidgetMcpServer();
		let finished = false;
		const finish = () => {
			if (finished) return;
			finished = true;
			void server.drain().finally(() => {
				server.close();
				resolve();
			});
		};
		process.stdin.once("end", finish);
		process.stdin.once("close", finish);
	});
}
