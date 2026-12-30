import { useCallback, useEffect, useMemo, useReducer, useRef } from "react";
import { getClientId } from "./client-id";
import { withToken } from "./auth-token";
import { clearFileCache, publishFileMessage } from "./file-content-cache";
import { appendNotice, type Notice } from "./notices";
import { PROTOCOL_VERSION } from "./protocol-version";
import { normalizeTerminalReplay } from "./terminal-replay";
import type {
	ClientMessage,
	DirBrowse,
	FileContent,
	FileListing,
	FileSearchResult,
	ProjectSummary,
	ProjectWorkspaceCatalog,
	ServerMessage,
	TerminalInfo,
	TerminalPathStyle,
	UiState,
} from "./types";

export const SEARCH_CONTENT_EVENT = "pi:search-content";
export type ConnStatus = "connecting" | "open" | "closed";
export type { Notice } from "./notices";
export { getClientId };
export type PushNotice = (level: Notice["level"], text: string) => void;

export interface TerminalMeta extends Omit<TerminalInfo, "pathStyle"> {
	/** Filled by terminal_list after the server selects the actual shell. */
	pathStyle?: TerminalPathStyle;
	createShell?: boolean;
	workspaceId: string;
}

export interface WorkbenchState {
	status: ConnStatus;
	ready: boolean;
	state: UiState | null;
	serverVersion?: string;
	protocolMismatch: boolean;
	notices: Notice[];
	projects: ProjectSummary[];
	projectWorkspaces: ProjectWorkspaceCatalog | null;
	projectWorkspaceResult: Extract<ServerMessage, { type: "project_workspace_result" }> | null;
	dirBrowse: DirBrowse | null;
	files: FileListing | null;
	fileChanged: { path: string } | null;
	fileContent: FileContent | null;
	fileResult: Extract<ServerMessage, { type: "file_result" }> | null;
	fileSearch: {
		reqId: number;
		ok: boolean;
		results: FileSearchResult[];
		truncated?: boolean;
	} | null;
	pathCompletions: { name: string; path: string; type: "dir" | "file" }[];
	gitBranch: Extract<ServerMessage, { type: "git_branch" }> | null;
	scmData: ServerMessage | null;
	scmPanelResults: Partial<Record<Extract<ServerMessage, { type: "scm_data" }>["kind"], Extract<ServerMessage, { type: "scm_data" }>>>;
	scmDiffData: ServerMessage | null;
	scmDirty: number;
	terminals: TerminalMeta[];
	terminalsLoaded: boolean;
}

const initialState: WorkbenchState = {
	status: "connecting",
	ready: false,
	state: null,
	protocolMismatch: false,
	notices: [],
	projects: [],
	projectWorkspaces: null,
	projectWorkspaceResult: null,
	dirBrowse: null,
	files: null,
	fileChanged: null,
	fileContent: null,
	fileResult: null,
	fileSearch: null,
	pathCompletions: [],
	gitBranch: null,
	scmData: null,
	scmPanelResults: {},
	scmDiffData: null,
	scmDirty: 0,
	terminals: [],
	terminalsLoaded: false,
};

type Action =
	| { kind: "ws_status"; status: ConnStatus }
	| { kind: "server"; msg: ServerMessage }
	| { kind: "notice_dismiss"; id: number }
	| { kind: "notice_push"; level: "info" | "warning" | "error"; text: string }
	| { kind: "term_create"; meta: TerminalMeta }
	| { kind: "term_resize"; id: string; workspaceId?: string; cols: number; rows: number }
	| { kind: "term_close"; id: string };

let nextNoticeId = 1;

function reducer(s: WorkbenchState, action: Action): WorkbenchState {
	switch (action.kind) {
		case "ws_status":
			return action.status === "open"
				? { ...s, status: "open" }
				: { ...s, status: action.status, ready: false };

		case "notice_dismiss":
			return { ...s, notices: s.notices.filter((n) => n.id !== action.id) };

		case "notice_push":
			return { ...s, notices: appendNotice(s.notices, { id: nextNoticeId++, level: action.level, text: action.text }) };

		case "term_create": {
			const exists = s.terminals.some((t) => t.id === action.meta.id && t.workspaceId === action.meta.workspaceId);
			if (exists) return s;
			return { ...s, terminals: [...s.terminals, action.meta] };
		}

		case "term_resize": {
			let changed = false;
			const terminals = s.terminals.map((t) => {
				if (t.id !== action.id || (action.workspaceId && t.workspaceId !== action.workspaceId)) return t;
				if (t.cols === action.cols && t.rows === action.rows) return t;
				changed = true;
				return { ...t, cols: action.cols, rows: action.rows };
			});
			return changed ? { ...s, terminals } : s;
		}

		case "term_close":
			return { ...s, terminals: s.terminals.filter((t) => t.id !== action.id) };

		case "server": {
			const msg = action.msg;
			switch (msg.type) {
				case "ready": {
					const mismatch = msg.protocolVersion !== PROTOCOL_VERSION;
					return {
						...s,
						ready: !mismatch,
						serverVersion: msg.serverVersion,
						protocolMismatch: mismatch,
					};
				}
				case "snapshot": {
					const switched = s.state?.workspaceId !== msg.state.workspaceId;
					return {
						...s,
						state: msg.state,
						...(switched ? { terminalsLoaded: false } : {}),
					};
				}
				case "cwd_result":
					if (!msg.ok && msg.error) {
						return { ...s, notices: appendNotice(s.notices, { id: nextNoticeId++, level: "error", text: msg.error }) };
					}
					return s;
				case "notice":
					return { ...s, notices: appendNotice(s.notices, { id: nextNoticeId++, level: msg.level, text: msg.text }) };
				case "projects":
					return { ...s, projects: msg.projects };
				case "project_workspaces":
					return { ...s, projectWorkspaces: msg.catalog };
				case "project_workspace_result":
					return { ...s, projectWorkspaceResult: msg };
				case "dir_browse":
					return { ...s, dirBrowse: { path: msg.path, parent: msg.parent, dirs: msg.dirs, truncated: msg.truncated, drives: msg.drives } };
				case "files":
					return { ...s, files: { path: msg.path, parent: msg.parent, entries: msg.entries, truncated: msg.truncated, error: msg.error } };
				case "file_changed":
					return { ...s, fileChanged: { path: msg.path } };
				case "file_content":
					return { ...s, fileContent: msg };
				case "file_result":
					return { ...s, fileResult: msg };
				case "search_files_result":
					return { ...s, fileSearch: { reqId: msg.reqId, ok: msg.ok, results: msg.results, truncated: msg.truncated } };
				case "path_completions":
					return { ...s, pathCompletions: msg.completions };
				case "git_branch":
					return { ...s, gitBranch: msg };
				case "scm_changed":
					return { ...s, scmDirty: s.scmDirty + 1 };
				case "scm_data": {
					const nextPanel = { ...s.scmPanelResults, [msg.kind]: msg };
					return {
						...s,
						scmData: msg,
						scmPanelResults: nextPanel,
						...(msg.kind === "diff" ? { scmDiffData: msg } : {}),
					};
				}
				case "terminal_list": {
					const wsId = msg.workspaceId ?? s.state?.workspaceId ?? "";
					const incoming: TerminalMeta[] = msg.terminals.map((t) => ({ ...t, workspaceId: wsId }));
					const pendingLocal = s.terminals.filter(
						(t) => t.workspaceId === wsId && t.createShell && !incoming.some((item) => item.id === t.id),
					);
					const others = s.terminals.filter((t) => t.workspaceId !== wsId);
					return {
						...s,
						terminals: [...others, ...incoming, ...pendingLocal],
						terminalsLoaded: true,
					};
				}
				case "terminal_exit": {
					const wsId = msg.workspaceId ?? s.state?.workspaceId ?? "";
					return {
						...s,
						terminals: s.terminals.map((t) =>
							t.id === msg.terminalId && (!wsId || t.workspaceId === wsId)
								? { ...t, running: false, exitCode: msg.exitCode }
								: t,
						),
					};
				}
				default:
					return s;
			}
		}
	}
}

interface TermWriter {
	write(data: string): void;
	replace?(data: string): void;
	dispose(): void;
}

export function useWorkbench() {
	const [workbench, dispatch] = useReducer(reducer, initialState);
	const wsRef = useRef<WebSocket | null>(null);
	const lastSnapshotCwdRef = useRef<string>("");
	const termWriters = useRef(new Map<string, TermWriter>());
	const termBuffers = useRef(new Map<string, string>());

	const send = useCallback((msg: ClientMessage): boolean => {
		const ws = wsRef.current;
		if (!ws || ws.readyState !== WebSocket.OPEN) return false;
		if (msg.type === "terminal_resize") {
			dispatch({ kind: "term_resize", id: msg.terminalId, workspaceId: msg.workspaceId, cols: msg.cols, rows: msg.rows });
		}
		ws.send(JSON.stringify(msg));
		return true;
	}, []);

	useEffect(() => {
		let cancelled = false;
		let retryTimer: ReturnType<typeof setTimeout> | null = null;
		let attempt = 0;

		const connect = () => {
			if (cancelled) return;
			dispatch({ kind: "ws_status", status: "connecting" });
			const proto = location.protocol === "https:" ? "wss:" : "ws:";
			const url = withToken(`${proto}//${location.host}/ws`);
			const ws = new WebSocket(url);
			wsRef.current = ws;

			ws.onopen = () => {
				if (cancelled) { ws.close(); return; }
				attempt = 0;
				dispatch({ kind: "ws_status", status: "open" });
				ws.send(JSON.stringify({
					type: "hello",
					clientId: getClientId(),
					protocolVersion: PROTOCOL_VERSION,
				}));
			};

			ws.onmessage = (event) => {
				if (cancelled) return;
				let msg: ServerMessage;
				try {
					msg = JSON.parse(String(event.data)) as ServerMessage;
				} catch {
					return;
				}
				if (msg.type === "search_content_result") {
					window.dispatchEvent(new CustomEvent(SEARCH_CONTENT_EVENT, { detail: msg }));
					return;
				}
				if (msg.type === "terminal_output") {
					const key = `${msg.workspaceId ?? ""}:${msg.terminalId}`;
					const writer = termWriters.current.get(key);
					if (msg.replay) {
						const clean = normalizeTerminalReplay(msg.data);
						if (writer?.replace) writer.replace(clean);
						else if (writer) writer.write(clean);
						else termBuffers.current.set(key, clean);
					} else if (writer) {
						writer.write(msg.data);
					} else {
						const prev = termBuffers.current.get(key) ?? "";
						const combined = prev + msg.data;
						termBuffers.current.set(key, combined.length > 131_072 ? combined.slice(-131_072) : combined);
					}
					return;
				}
				if (msg.type === "file_content" || msg.type === "file_result") {
					// Deliver directly by requestId before React state batching so concurrent
					// reads/switches never overwrite each other and LRU cache warms immediately.
					publishFileMessage(msg);
					dispatch({ kind: "server", msg });
					return;
				}
				if (msg.type === "snapshot") {
					// Clear cached files for the old workspace only when switching workspaces.
					const prevCwd = lastSnapshotCwdRef.current;
					if (prevCwd && prevCwd !== msg.state.cwd) clearFileCache(prevCwd);
					lastSnapshotCwdRef.current = msg.state.cwd;
				}
				dispatch({ kind: "server", msg });
			};

			ws.onclose = () => {
				if (wsRef.current === ws) wsRef.current = null;
				if (cancelled) return;
				dispatch({ kind: "ws_status", status: "closed" });
				const delay = Math.min(4000, 400 * 1.5 ** attempt++);
				retryTimer = setTimeout(connect, delay);
			};

			ws.onerror = () => {
				try { ws.close(); } catch { /* ignore */ }
			};
		};

		connect();
		return () => {
			cancelled = true;
			if (retryTimer) clearTimeout(retryTimer);
			const ws = wsRef.current;
			wsRef.current = null;
			ws?.close();
		};
	}, []);

	const dismissNotice = useCallback((id: number) => {
		dispatch({ kind: "notice_dismiss", id });
	}, []);

	const pushNotice: PushNotice = useCallback((level, text) => {
		dispatch({ kind: "notice_push", level, text });
	}, []);

	const terminal = useMemo(() => ({
		create: (meta: TerminalMeta) => dispatch({ kind: "term_create", meta }),
		close: (id: string) => {
			dispatch({ kind: "term_close", id });
			for (const key of [...termBuffers.current.keys()]) {
				if (key.endsWith(`:${id}`)) termBuffers.current.delete(key);
			}
		},
		register: (workspaceId: string, id: string, writer: TermWriter) => {
			const key = `${workspaceId}:${id}`;
			termWriters.current.set(key, writer);
			const buffered = termBuffers.current.get(key);
			if (buffered) {
				termBuffers.current.delete(key);
				const clean = normalizeTerminalReplay(buffered);
				if (writer.replace) writer.replace(clean);
				else writer.write(clean);
			}
			return () => {
				if (termWriters.current.get(key) === writer) termWriters.current.delete(key);
			};
		},
	}), []);

	return { workbench, send, dismissNotice, pushNotice, terminal };
}
