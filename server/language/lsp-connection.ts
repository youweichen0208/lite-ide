import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { killPidTree } from "../process-utils.js";

interface PendingRequest {
	resolve: (value: unknown) => void;
	reject: (err: Error) => void;
	timer: NodeJS.Timeout;
	onAbort?: () => void;
	signal?: AbortSignal;
}

export class LspRequestAbortedError extends Error {
	readonly aborted = true;
	constructor(message = "LSP request aborted") {
		super(message);
		this.name = "LspRequestAbortedError";
	}
}

const MAX_STDERR_BYTES = 8192;

/**
 * Minimal JSON-RPC 2.0 over stdio transport for LSP servers.
 * Handles Content-Length byte framing, request cancellation (`$/cancelRequest`),
 * timeouts, server-to-client capability acks, and clean tree teardown.
 */
export class LspConnection {
	private nextId = 1;
	private pending = new Map<number, PendingRequest>();
	private buffer: Buffer = Buffer.alloc(0);
	private stderrChunks: string[] = [];
	private stderrBytes = 0;
	private closed = false;

	constructor(
		private readonly child: ChildProcessWithoutNullStreams,
		private readonly onExit: (code: number | null, signal: NodeJS.Signals | null, stderr: string) => void,
		private readonly onServerRequest?: (method: string, params: unknown) => unknown,
	) {
		child.stdout.on("data", (chunk: Buffer) => this.onStdout(chunk));
		child.stderr.on("data", (chunk: Buffer) => this.onStderr(chunk));
		child.stdin.on("error", () => { /* handled by process exit */ });
		child.on("error", (err) => this.handleClose(null, null, err.message));
		child.on("exit", (code, signal) => this.handleClose(code, signal));
	}

	get pid(): number | undefined {
		return this.child.pid;
	}

	get isClosed(): boolean {
		return this.closed;
	}

	get recentStderr(): string {
		return this.stderrChunks.join("").trim();
	}

	request<T = unknown>(
		method: string,
		params: unknown,
		options?: { signal?: AbortSignal; timeoutMs?: number },
	): Promise<T> {
		if (this.closed) {
			return Promise.reject(new Error("LSP connection is closed"));
		}
		if (options?.signal?.aborted) {
			return Promise.reject(new LspRequestAbortedError());
		}
		const id = this.nextId++;
		const timeoutMs = options?.timeoutMs ?? 20_000;
		return new Promise<T>((resolve, reject) => {
			const cleanup = () => {
				const entry = this.pending.get(id);
				if (!entry) return;
				clearTimeout(entry.timer);
				if (entry.signal && entry.onAbort) {
					entry.signal.removeEventListener("abort", entry.onAbort);
				}
				this.pending.delete(id);
			};

			const timer = setTimeout(() => {
				cleanup();
				this.notify("$/cancelRequest", { id });
				reject(new Error(`LSP request timed out (${method})`));
			}, timeoutMs);

			let onAbort: (() => void) | undefined;
			if (options?.signal) {
				onAbort = () => {
					cleanup();
					this.notify("$/cancelRequest", { id });
					reject(new LspRequestAbortedError());
				};
				options.signal.addEventListener("abort", onAbort, { once: true });
			}

			this.pending.set(id, {
				resolve: resolve as (value: unknown) => void,
				reject,
				timer,
				onAbort,
				signal: options?.signal,
			});

			try {
				this.writeMessage({ jsonrpc: "2.0", id, method, params });
			} catch (err) {
				cleanup();
				reject(err instanceof Error ? err : new Error(String(err)));
			}
		});
	}

	notify(method: string, params?: unknown): void {
		if (this.closed) return;
		try {
			this.writeMessage(params === undefined ? { jsonrpc: "2.0", method } : { jsonrpc: "2.0", method, params });
		} catch {
			// Ignore broken pipe during teardown.
		}
	}

	async shutdown(timeoutMs = 2000): Promise<void> {
		if (this.closed) return;
		const pid = this.child.pid;
		try {
			await this.request("shutdown", null, { timeoutMs: Math.min(timeoutMs, 1500) });
			this.notify("exit");
		} catch {
			// Fall through to force kill if unresponsive.
		}
		if (!this.closed) {
			await new Promise<void>((resolve) => {
				const timer = setTimeout(resolve, Math.min(timeoutMs, 800));
				this.child.once("exit", () => {
					clearTimeout(timer);
					resolve();
				});
				try { this.child.stdin.end(); } catch { /* ignore */ }
			});
		}
		if (!this.closed && pid) {
			killPidTree(pid);
		}
		this.handleClose(null, null);
	}

	private writeMessage(payload: Record<string, unknown>): void {
		const body = Buffer.from(JSON.stringify(payload), "utf8");
		const header = Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, "ascii");
		this.child.stdin.write(Buffer.concat([header, body]));
	}

	private onStderr(chunk: Buffer): void {
		const text = chunk.toString("utf8");
		this.stderrChunks.push(text);
		this.stderrBytes += text.length;
		while (this.stderrBytes > MAX_STDERR_BYTES && this.stderrChunks.length > 1) {
			const dropped = this.stderrChunks.shift()!;
			this.stderrBytes -= dropped.length;
		}
	}

	private onStdout(chunk: Buffer): void {
		this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
		while (true) {
			const headerEnd = this.buffer.indexOf("\r\n\r\n");
			if (headerEnd === -1) return;
			const headerText = this.buffer.subarray(0, headerEnd).toString("ascii");
			const match = /content-length:\s*(\d+)/i.exec(headerText);
			if (!match) {
				// Malformed header; drop up to delimiter to resync safely.
				this.buffer = this.buffer.subarray(headerEnd + 4);
				continue;
			}
			const contentLength = Number.parseInt(match[1], 10);
			const totalLength = headerEnd + 4 + contentLength;
			if (this.buffer.length < totalLength) return;
			const bodyBytes = this.buffer.subarray(headerEnd + 4, totalLength);
			this.buffer = this.buffer.subarray(totalLength);
			try {
				const message = JSON.parse(bodyBytes.toString("utf8")) as Record<string, unknown>;
				this.handleMessage(message);
			} catch {
				// Ignore malformed JSON frame.
			}
		}
	}

	private handleMessage(msg: Record<string, unknown>): void {
		const hasId = typeof msg.id === "number" || typeof msg.id === "string";
		const hasMethod = typeof msg.method === "string";

		// Server-to-client request: reply immediately so the LSP server never deadlocks.
		if (hasId && hasMethod) {
			const method = msg.method as string;
			let result: unknown = this.onServerRequest ? this.onServerRequest(method, msg.params) : undefined;
			if (result === undefined) {
				if (method === "workspace/configuration") {
					const items = (msg.params as { items?: unknown[] } | undefined)?.items;
					result = Array.isArray(items) ? items.map(() => ({})) : [];
				} else {
					result = null;
				}
			}
			try {
				this.writeMessage({ jsonrpc: "2.0", id: msg.id, result });
			} catch { /* ignore */ }
			return;
		}

		// Response to our request.
		if (typeof msg.id === "number") {
			const entry = this.pending.get(msg.id);
			if (!entry) return;
			clearTimeout(entry.timer);
			if (entry.signal && entry.onAbort) {
				entry.signal.removeEventListener("abort", entry.onAbort);
			}
			this.pending.delete(msg.id);
			if (msg.error && typeof msg.error === "object") {
				const errObj = msg.error as { code?: number; message?: string };
				if (errObj.code === -32800) {
					entry.reject(new LspRequestAbortedError(errObj.message));
				} else {
					entry.reject(new Error(errObj.message || `LSP error ${errObj.code ?? ""}`));
				}
			} else {
				entry.resolve(msg.result);
			}
		}
	}

	private handleClose(code: number | null, signal: NodeJS.Signals | null, extra?: string): void {
		if (this.closed) return;
		this.closed = true;
		const stderr = extra ? [this.recentStderr, extra].filter(Boolean).join("\n") : this.recentStderr;
		const err = new Error(stderr || `LSP process exited (code=${code}, signal=${signal})`);
		for (const [, entry] of this.pending) {
			clearTimeout(entry.timer);
			if (entry.signal && entry.onAbort) {
				entry.signal.removeEventListener("abort", entry.onAbort);
			}
			entry.reject(err);
		}
		this.pending.clear();
		this.onExit(code, signal, stderr);
	}
}
