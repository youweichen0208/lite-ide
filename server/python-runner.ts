import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { extname } from "node:path";
import type { Express, Request, Response } from "express";
import { isRealPathInWorkspace, workspacePath } from "./files-service.js";
import { killPidTree } from "./process-utils.js";
import {
	discoverPythonInterpreters,
	getSelectedPythonInterpreter,
	resolvePythonInterpreter,
	setSelectedPythonInterpreter,
	type PythonInterpreter,
} from "./python-env.js";

const MAX_OUTPUT_BYTES = 512 * 1024;
const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_TIMEOUT_MS = 10 * 60 * 1000;
const SECRET_ENV_KEYS = new Set([
	"LITE_IDE_TOKEN",
	"ANTHROPIC_API_KEY",
	"OPENAI_API_KEY",
	"GEMINI_API_KEY",
	"GOOGLE_API_KEY",
	"OPENROUTER_API_KEY",
]);

export type PythonRunEvent =
	| { type: "start"; runId: string; path: string; interpreter: PythonInterpreter; command: string }
	| { type: "stdout"; text: string }
	| { type: "stderr"; text: string }
	| { type: "truncated"; limitBytes: number }
	| { type: "exit"; code: number | null; signal: string | null; durationMs: number; timedOut: boolean; stopped: boolean }
	| { type: "error"; message: string };

interface ActiveRun {
	runId: string;
	clientId: string;
	cwd: string;
	absPath: string;
	child: ChildProcessWithoutNullStreams;
	stopped: boolean;
	timedOut: boolean;
	timer: NodeJS.Timeout | null;
}

function buildPythonRunEnv(): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = {};
	for (const [key, value] of Object.entries(process.env)) {
		if (value === undefined || SECRET_ENV_KEYS.has(key)) continue;
		env[key] = value;
	}
	env.PYTHONUNBUFFERED = "1";
	env.PYTHONIOENCODING = "utf-8";
	env.TERM = "dumb";
	return env;
}

export interface StartPythonRunParams {
	clientId: string;
	cwd: string;
	path: string;
	interpreterPath?: string;
	stdin?: string;
	closeStdin?: boolean;
	timeoutMs?: number;
}

export class PythonRunManager {
	private runs = new Map<string, ActiveRun>();

	async startRun(
		params: StartPythonRunParams,
		emit: (event: PythonRunEvent) => void,
	): Promise<{ runId: string; done: Promise<void> }> {
		const wp = workspacePath(params.cwd, params.path);
		if (!wp || !wp.rel || !isRealPathInWorkspace(params.cwd, wp.abs)) {
			throw new Error("Path outside workspace");
		}
		if (extname(wp.abs).toLowerCase() !== ".py") {
			throw new Error("Only .py files can be executed");
		}
		if (!existsSync(wp.abs)) {
			throw new Error("Python file does not exist");
		}

		const interpreter = await resolvePythonInterpreter(params.cwd, params.interpreterPath);
		if (!interpreter) {
			throw new Error("No Python interpreter found on this machine");
		}

		// Stop any earlier run of the same file by the same client so rapid re-runs stay clean.
		for (const existing of [...this.runs.values()]) {
			if (existing.clientId === params.clientId && existing.absPath === wp.abs) {
				this.stopRun(existing.clientId, existing.runId);
			}
		}

		const runId = randomUUID();
		const startedAt = Date.now();
		const child = spawn(interpreter.path, ["-u", wp.abs], {
			cwd: params.cwd,
			env: buildPythonRunEnv(),
			stdio: ["pipe", "pipe", "pipe"],
			detached: true,
			windowsHide: true,
		});

		const run: ActiveRun = {
			runId,
			clientId: params.clientId,
			cwd: params.cwd,
			absPath: wp.abs,
			child,
			stopped: false,
			timedOut: false,
			timer: null,
		};
		this.runs.set(runId, run);

		const timeoutMs = params.timeoutMs === 0
			? 0
			: Math.max(1_000, Math.min(params.timeoutMs ?? DEFAULT_TIMEOUT_MS, MAX_TIMEOUT_MS));

		if (timeoutMs > 0) {
			run.timer = setTimeout(() => {
				if (!this.runs.has(runId)) return;
				run.timedOut = true;
				if (child.pid) killPidTree(child.pid);
			}, timeoutMs);
			run.timer.unref();
		}

		emit({
			type: "start",
			runId,
			path: wp.rel,
			interpreter,
			command: `${interpreter.path} -u ${wp.rel}`,
		});

		let bytesEmitted = 0;
		let truncated = false;
		const forwardChunk = (stream: "stdout" | "stderr", chunk: Buffer) => {
			if (truncated) return;
			const remaining = MAX_OUTPUT_BYTES - bytesEmitted;
			if (remaining <= 0) {
				truncated = true;
				emit({ type: "truncated", limitBytes: MAX_OUTPUT_BYTES });
				return;
			}
			if (chunk.length > remaining) {
				bytesEmitted = MAX_OUTPUT_BYTES;
				truncated = true;
				emit({ type: stream, text: chunk.subarray(0, remaining).toString("utf8") });
				emit({ type: "truncated", limitBytes: MAX_OUTPUT_BYTES });
				return;
			}
			bytesEmitted += chunk.length;
			emit({ type: stream, text: chunk.toString("utf8") });
		};

		child.stdout.on("data", (chunk: Buffer) => forwardChunk("stdout", chunk));
		child.stderr.on("data", (chunk: Buffer) => forwardChunk("stderr", chunk));
		child.stdin.on("error", () => { /* child exited before reading stdin */ });

		if (typeof params.stdin === "string" && params.stdin.length > 0) {
			try {
				child.stdin.write(params.stdin);
			} catch { /* ignore */ }
		}
		if (params.closeStdin !== false) {
			try {
				child.stdin.end();
			} catch { /* ignore */ }
		}

		const done = new Promise<void>((resolveDone) => {
			let settled = false;
			const finish = (code: number | null, signal: NodeJS.Signals | null, errMsg?: string) => {
				if (settled) return;
				settled = true;
				if (run.timer) {
					clearTimeout(run.timer);
					run.timer = null;
				}
				this.runs.delete(runId);
				if (errMsg) {
					emit({ type: "error", message: errMsg });
				} else {
					emit({
						type: "exit",
						code,
						signal,
						durationMs: Math.max(0, Date.now() - startedAt),
						timedOut: run.timedOut,
						stopped: run.stopped,
					});
				}
				resolveDone();
			};
			child.once("error", (err) => finish(null, null, err.message));
			child.once("close", (code, signal) => finish(code, signal));
		});

		return { runId, done };
	}

	writeStdin(clientId: string, runId: string, data: string, eof = false): boolean {
		const run = this.runs.get(runId);
		if (!run || run.clientId !== clientId) return false;
		if (run.child.stdin.destroyed || run.child.stdin.writableEnded) return false;
		try {
			if (data.length > 0) run.child.stdin.write(data);
			if (eof) run.child.stdin.end();
			return true;
		} catch {
			return false;
		}
	}

	stopRun(clientId: string, runId: string): boolean {
		const run = this.runs.get(runId);
		if (!run || run.clientId !== clientId) return false;
		run.stopped = true;
		if (run.timer) {
			clearTimeout(run.timer);
			run.timer = null;
		}
		if (run.child.pid) killPidTree(run.child.pid);
		return true;
	}

	stopClient(clientId: string): void {
		for (const run of [...this.runs.values()]) {
			if (run.clientId === clientId) this.stopRun(clientId, run.runId);
		}
	}

	dispose(): void {
		for (const run of [...this.runs.values()]) {
			this.stopRun(run.clientId, run.runId);
		}
		this.runs.clear();
	}
}

export interface InstallPythonRoutesDeps {
	runner: PythonRunManager;
	originAllowed: (req: Request) => boolean;
	getClient: (clientId: string) => { cwd: string; switchingWorkspace: boolean } | undefined;
	isQuiesced: () => boolean;
	onInterpreterSelected?: (cwd: string, pythonPath: string | null) => void;
}

export function installPythonRoutes(app: Express, deps: InstallPythonRoutesDeps): void {
	const admit = (req: Request, res: Response): { clientId: string; cwd: string; body: Record<string, unknown> } | null => {
		if (!deps.originAllowed(req) || !req.is("application/json")) {
			res.status(403).json({ ok: false, error: "Forbidden" });
			return null;
		}
		const body = (req.body && typeof req.body === "object" ? req.body : {}) as Record<string, unknown>;
		const clientId = body.clientId;
		const cwd = body.cwd;
		if (typeof clientId !== "string" || !clientId || typeof cwd !== "string" || !cwd) {
			res.status(400).json({ ok: false, error: "Invalid request" });
			return null;
		}
		const cs = deps.getClient(clientId);
		if (!cs) {
			res.status(403).json({ ok: false, error: "Unknown client" });
			return null;
		}
		if (cs.switchingWorkspace || cs.cwd !== cwd || deps.isQuiesced()) {
			res.status(409).json({ ok: false, error: "Workspace unavailable" });
			return null;
		}
		res.setHeader("Cache-Control", "no-store, no-transform");
		res.setHeader("X-Content-Type-Options", "nosniff");
		return { clientId, cwd, body };
	};

	app.post("/api/python/interpreters", async (req, res) => {
		const ctx = admit(req, res);
		if (!ctx) return;
		const force = ctx.body.refresh === true;
		const interpreters = await discoverPythonInterpreters(ctx.cwd, force);
		const selected = getSelectedPythonInterpreter(ctx.cwd) ?? interpreters[0]?.path ?? null;
		if (!res.writableEnded) {
			res.json({ ok: true, interpreters, selected });
		}
	});

	app.post("/api/python/select-interpreter", async (req, res) => {
		const ctx = admit(req, res);
		if (!ctx) return;
		const path = typeof ctx.body.path === "string" && ctx.body.path.trim() ? ctx.body.path.trim() : null;
		setSelectedPythonInterpreter(ctx.cwd, path);
		deps.onInterpreterSelected?.(ctx.cwd, path);
		const resolved = await resolvePythonInterpreter(ctx.cwd, path ?? undefined);
		if (!res.writableEnded) {
			res.json({ ok: true, selected: resolved?.path ?? null, interpreter: resolved });
		}
	});

	app.post("/api/python/run", async (req, res) => {
		const ctx = admit(req, res);
		if (!ctx) return;
		const filePath = typeof ctx.body.path === "string" ? ctx.body.path : "";
		if (!filePath) {
			res.status(400).json({ ok: false, error: "Missing path" });
			return;
		}
		const interpreterPath = typeof ctx.body.interpreterPath === "string" ? ctx.body.interpreterPath : undefined;
		const stdin = typeof ctx.body.stdin === "string" ? ctx.body.stdin : undefined;
		const closeStdin = ctx.body.closeStdin !== false;
		const timeoutMs = typeof ctx.body.timeoutMs === "number" && Number.isFinite(ctx.body.timeoutMs)
			? ctx.body.timeoutMs
			: undefined;

		res.status(200);
		res.setHeader("Content-Type", "application/x-ndjson; charset=utf-8");
		res.setHeader("X-Accel-Buffering", "no");
		res.flushHeaders?.();

		const writeEvent = (event: PythonRunEvent) => {
			if (res.writableEnded || res.destroyed) return;
			try {
				res.write(`${JSON.stringify(event)}\n`);
			} catch { /* client disconnected */ }
		};

		let activeRunId: string | null = null;
		const onDisconnect = () => {
			if (activeRunId && !res.writableEnded) {
				deps.runner.stopRun(ctx.clientId, activeRunId);
			}
		};
		req.once("aborted", onDisconnect);
		res.once("close", onDisconnect);

		try {
			const { runId, done } = await deps.runner.startRun({
				clientId: ctx.clientId,
				cwd: ctx.cwd,
				path: filePath,
				interpreterPath,
				stdin,
				closeStdin,
				timeoutMs,
			}, writeEvent);
			activeRunId = runId;
			await done;
		} catch (err) {
			writeEvent({ type: "error", message: err instanceof Error ? err.message : String(err) });
		} finally {
			req.off("aborted", onDisconnect);
			res.off("close", onDisconnect);
			if (!res.writableEnded) res.end();
		}
	});

	app.post("/api/python/stdin", (req, res) => {
		const ctx = admit(req, res);
		if (!ctx) return;
		const runId = typeof ctx.body.runId === "string" ? ctx.body.runId : "";
		const data = typeof ctx.body.data === "string" ? ctx.body.data : "";
		const eof = ctx.body.eof === true;
		if (!runId) { res.status(400).json({ ok: false, error: "Missing runId" }); return; }
		const ok = deps.runner.writeStdin(ctx.clientId, runId, data, eof);
		res.json({ ok });
	});

	app.post("/api/python/stop", (req, res) => {
		const ctx = admit(req, res);
		if (!ctx) return;
		const runId = typeof ctx.body.runId === "string" ? ctx.body.runId : "";
		if (!runId) { res.status(400).json({ ok: false, error: "Missing runId" }); return; }
		const ok = deps.runner.stopRun(ctx.clientId, runId);
		res.json({ ok });
	});
}
