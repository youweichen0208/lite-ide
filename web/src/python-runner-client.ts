import { withToken } from "./auth-token";
import { getClientId } from "./client-id";
export { parsePythonTracebackLine, type TracebackHit } from "./python-traceback";

export interface PythonInterpreterInfo {
	id: string;
	path: string;
	version: string;
	source: "venv" | "conda" | "uv" | "system";
	label: string;
}

export type PythonRunStreamEvent =
	| { type: "start"; runId: string; path: string; interpreter: PythonInterpreterInfo; command: string }
	| { type: "stdout"; text: string }
	| { type: "stderr"; text: string }
	| { type: "truncated"; limitBytes: number }
	| { type: "exit"; code: number | null; signal: string | null; durationMs: number; timedOut: boolean; stopped: boolean }
	| { type: "error"; message: string };

export function isRunnablePythonPath(path: string | undefined): boolean {
	return !!path && path.toLowerCase().endsWith(".py");
}

export async function fetchPythonInterpreters(
	cwd: string,
	refresh = false,
	signal?: AbortSignal,
): Promise<{ ok: true; interpreters: PythonInterpreterInfo[]; selected: string | null } | { ok: false; error: string }> {
	try {
		const res = await fetch(withToken("/api/python/interpreters"), {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ clientId: getClientId(), cwd, refresh }),
			signal,
		});
		const data = await res.json().catch(() => null) as {
			ok?: boolean;
			interpreters?: PythonInterpreterInfo[];
			selected?: string | null;
			error?: string;
		} | null;
		if (!res.ok || !data?.ok) {
			return { ok: false, error: data?.error || `HTTP ${res.status}` };
		}
		return {
			ok: true,
			interpreters: data.interpreters ?? [],
			selected: data.selected ?? null,
		};
	} catch (err) {
		return { ok: false, error: err instanceof Error ? err.message : String(err) };
	}
}

export async function selectPythonInterpreter(
	cwd: string,
	path: string | null,
): Promise<{ ok: boolean; selected?: string | null; error?: string }> {
	try {
		const res = await fetch(withToken("/api/python/select-interpreter"), {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ clientId: getClientId(), cwd, path }),
		});
		const data = await res.json().catch(() => null) as { ok?: boolean; selected?: string | null; error?: string } | null;
		if (!res.ok || !data?.ok) return { ok: false, error: data?.error || `HTTP ${res.status}` };
		return { ok: true, selected: data.selected ?? null };
	} catch (err) {
		return { ok: false, error: err instanceof Error ? err.message : String(err) };
	}
}

export async function streamPythonRun(
	params: {
		cwd: string;
		path: string;
		interpreterPath?: string;
		stdin?: string;
		closeStdin?: boolean;
		timeoutMs?: number;
	},
	onEvent: (event: PythonRunStreamEvent) => void,
	signal?: AbortSignal,
): Promise<void> {
	const res = await fetch(withToken("/api/python/run"), {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({
			clientId: getClientId(),
			...params,
		}),
		signal,
	});
	if (!res.ok || !res.body) {
		const data = await res.json().catch(() => null) as { error?: string } | null;
		onEvent({ type: "error", message: data?.error || `HTTP ${res.status}` });
		return;
	}
	const reader = res.body.getReader();
	const decoder = new TextDecoder();
	let buffer = "";
	try {
		while (true) {
			const { value, done } = await reader.read();
			if (done) break;
			buffer += decoder.decode(value, { stream: true });
			let nl = buffer.indexOf("\n");
			while (nl >= 0) {
				const raw = buffer.slice(0, nl).trim();
				buffer = buffer.slice(nl + 1);
				if (raw) {
					try {
						onEvent(JSON.parse(raw) as PythonRunStreamEvent);
					} catch { /* ignore malformed frame */ }
				}
				nl = buffer.indexOf("\n");
			}
		}
		const tail = (buffer + decoder.decode()).trim();
		if (tail) {
			try {
				onEvent(JSON.parse(tail) as PythonRunStreamEvent);
			} catch { /* ignore */ }
		}
	} finally {
		reader.releaseLock();
	}
}

export async function sendPythonStdin(cwd: string, runId: string, data: string, eof = false): Promise<boolean> {
	try {
		const res = await fetch(withToken("/api/python/stdin"), {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ clientId: getClientId(), cwd, runId, data, eof }),
		});
		const json = await res.json().catch(() => null) as { ok?: boolean } | null;
		return !!res.ok && !!json?.ok;
	} catch {
		return false;
	}
}

export async function stopPythonRun(cwd: string, runId: string): Promise<boolean> {
	try {
		const res = await fetch(withToken("/api/python/stop"), {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ clientId: getClientId(), cwd, runId }),
		});
		const json = await res.json().catch(() => null) as { ok?: boolean } | null;
		return !!res.ok && !!json?.ok;
	} catch {
		return false;
	}
}
