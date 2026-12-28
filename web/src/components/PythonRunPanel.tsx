import { memo, useCallback, useEffect, useRef, useState } from "react";
import { FiCornerDownLeft, FiPlay, FiSquare, FiTerminal, FiTrash2, FiX } from "react-icons/fi";
import { useT } from "../i18n";
import {
	fetchPythonInterpreters,
	parsePythonTracebackLine,
	selectPythonInterpreter,
	sendPythonStdin,
	stopPythonRun,
	streamPythonRun,
	type PythonInterpreterInfo,
} from "../python-runner-client";

export interface PythonRunRequest {
	path: string;
	name: string;
	seq: number;
}

interface OutputChunk {
	id: number;
	stream: "stdout" | "stderr" | "meta";
	text: string;
}

interface ExitSummary {
	code: number | null;
	signal: string | null;
	durationMs: number;
	timedOut: boolean;
	stopped: boolean;
}

export const PythonRunPanel = memo(function PythonRunPanel({
	cwd,
	request,
	onJumpToFile,
	onRunInTerminal,
	onClose,
}: {
	cwd: string;
	request: PythonRunRequest;
	onJumpToFile: (path: string, name: string, line: number) => void;
	onRunInTerminal?: (command: string) => void;
	onClose: () => void;
}) {
	const t = useT();
	const [interpreters, setInterpreters] = useState<PythonInterpreterInfo[]>([]);
	const [selectedInterpreter, setSelectedInterpreter] = useState<string>("");
	const [running, setRunning] = useState(false);
	const [runId, setRunId] = useState<string | null>(null);
	const [commandLine, setCommandLine] = useState<string>("");
	const [chunks, setChunks] = useState<OutputChunk[]>([]);
	const [exitInfo, setExitInfo] = useState<ExitSummary | null>(null);
	const [errorMsg, setErrorMsg] = useState<string>("");
	const [truncated, setTruncated] = useState(false);
	const [stdinOpen, setStdinOpen] = useState(false);
	const [stdinByFile, setStdinByFile] = useState<Record<string, string>>({});
	const [interactiveMode, setInteractiveMode] = useState(false);
	const [noTimeout, setNoTimeout] = useState(false);
	const [liveInput, setLiveInput] = useState("");
	const [stdinClosed, setStdinClosed] = useState(true);

	const abortRef = useRef<AbortController | null>(null);
	const runIdRef = useRef<string | null>(null);
	const chunkSeqRef = useRef(0);
	const outRef = useRef<HTMLDivElement>(null);
	const stdinRef = useRef<Record<string, string>>(stdinByFile);
	stdinRef.current = stdinByFile;
	const selectedInterpRef = useRef<string>(selectedInterpreter);
	selectedInterpRef.current = selectedInterpreter;
	const noTimeoutRef = useRef<boolean>(noTimeout);
	noTimeoutRef.current = noTimeout;
	const interactiveRef = useRef<boolean>(interactiveMode);
	interactiveRef.current = interactiveMode;

	const currentStdin = stdinByFile[request.path] ?? "";

	useEffect(() => {
		const ac = new AbortController();
		void fetchPythonInterpreters(cwd, false, ac.signal).then((res) => {
			if (ac.signal.aborted || !res.ok) return;
			setInterpreters(res.interpreters);
			const chosen = res.selected ?? res.interpreters[0]?.path ?? "";
			setSelectedInterpreter(chosen);
			selectedInterpRef.current = chosen;
		});
		return () => ac.abort();
	}, [cwd]);

	const executeRun = useCallback(async (targetPath: string) => {
		if (abortRef.current) {
			abortRef.current.abort();
			abortRef.current = null;
		}
		if (runIdRef.current) {
			void stopPythonRun(cwd, runIdRef.current);
			runIdRef.current = null;
		}

		const ac = new AbortController();
		abortRef.current = ac;
		setRunning(true);
		setRunId(null);
		setChunks([]);
		setExitInfo(null);
		setErrorMsg("");
		setTruncated(false);
		setLiveInput("");

		const batchStdin = stdinRef.current[targetPath] ?? "";
		const hasBatchStdin = batchStdin.length > 0;
		const closeStdin = hasBatchStdin || !interactiveRef.current;
		setStdinClosed(closeStdin);

		try {
			await streamPythonRun(
				{
					cwd,
					path: targetPath,
					interpreterPath: selectedInterpRef.current || undefined,
					stdin: hasBatchStdin ? batchStdin : undefined,
					closeStdin,
					timeoutMs: noTimeoutRef.current ? 0 : 30_000,
				},
				(event) => {
					if (ac.signal.aborted) return;
					if (event.type === "start") {
						runIdRef.current = event.runId;
						setRunId(event.runId);
						setCommandLine(event.command);
						if (!selectedInterpRef.current && event.interpreter.path) {
							setSelectedInterpreter(event.interpreter.path);
							selectedInterpRef.current = event.interpreter.path;
						}
					} else if (event.type === "stdout" || event.type === "stderr") {
						const stream = event.type;
						setChunks((prev) => {
							const last = prev.at(-1);
							if (last && last.stream === stream && last.text.length < 4096) {
								const next = prev.slice(0, -1);
								next.push({ ...last, text: last.text + event.text });
								return next;
							}
							return [...prev, { id: ++chunkSeqRef.current, stream, text: event.text }];
						});
					} else if (event.type === "truncated") {
						setTruncated(true);
					} else if (event.type === "exit") {
						runIdRef.current = null;
						setRunId(null);
						setRunning(false);
						setStdinClosed(true);
						setExitInfo({
							code: event.code,
							signal: event.signal,
							durationMs: event.durationMs,
							timedOut: event.timedOut,
							stopped: event.stopped,
						});
					} else if (event.type === "error") {
						runIdRef.current = null;
						setRunId(null);
						setRunning(false);
						setStdinClosed(true);
						setErrorMsg(event.message);
					}
				},
				ac.signal,
			);
		} catch (err) {
			if (!ac.signal.aborted) {
				setErrorMsg(err instanceof Error ? err.message : String(err));
			}
		} finally {
			if (abortRef.current === ac) {
				abortRef.current = null;
				runIdRef.current = null;
				setRunId(null);
				setRunning(false);
				setStdinClosed(true);
			}
		}
	}, [cwd]);

	// Trigger automatically whenever a new run request arrives.
	useEffect(() => {
		void executeRun(request.path);
	}, [request.path, request.seq, executeRun]);

	// Clean up live process on unmount or workspace switch.
	useEffect(() => () => {
		abortRef.current?.abort();
		if (runIdRef.current) void stopPythonRun(cwd, runIdRef.current);
	}, [cwd]);

	// Auto-scroll console to bottom as output streams in.
	useEffect(() => {
		const el = outRef.current;
		if (!el) return;
		el.scrollTop = el.scrollHeight;
	}, [chunks, exitInfo, errorMsg]);

	const handleStop = () => {
		if (runIdRef.current) void stopPythonRun(cwd, runIdRef.current);
	};

	const handleInterpreterChange = (nextPath: string) => {
		setSelectedInterpreter(nextPath);
		selectedInterpRef.current = nextPath;
		void selectPythonInterpreter(cwd, nextPath || null);
	};

	const handleSendLiveStdin = async (eof = false) => {
		if (!runIdRef.current) return;
		const payload = eof ? "" : `${liveInput}\n`;
		if (!eof) {
			setChunks((prev) => [...prev, { id: ++chunkSeqRef.current, stream: "meta", text: `› ${liveInput}\n` }]);
			setLiveInput("");
		}
		const ok = await sendPythonStdin(cwd, runIdRef.current, payload, eof);
		if (eof && ok) setStdinClosed(true);
	};

	const handleRunInRightTerminal = () => {
		if (!onRunInTerminal) return;
		const interp = selectedInterpreter || "python3";
		const quotedExe = /\s/.test(interp) ? `"${interp}"` : interp;
		const quotedFile = /\s/.test(request.path) ? `"${request.path}"` : request.path;
		onRunInTerminal(`${quotedExe} ${quotedFile}`);
	};

	const renderOutputLine = (lineText: string, stream: OutputChunk["stream"], key: string) => {
		if (stream === "stderr") {
			const hit = parsePythonTracebackLine(lineText, cwd);
			if (hit) {
				const fileName = hit.relPath.split("/").at(-1) || hit.relPath;
				return (
					<div key={key} className="py-run-line is-stderr">
						<span>{hit.prefix}</span>
						<button
							type="button"
							className="py-run-trace-link"
							title={`${hit.relPath}:${hit.line}`}
							onClick={() => onJumpToFile(hit.relPath, fileName, hit.line)}
						>
							{hit.linkText}
						</button>
						<span>{hit.suffix}</span>
					</div>
				);
			}
		}
		return (
			<div key={key} className={`py-run-line is-${stream}`}>
				{lineText || "\u00A0"}
			</div>
		);
	};

	const renderedLines: Array<{ key: string; stream: OutputChunk["stream"]; text: string }> = [];
	for (const chunk of chunks) {
		const parts = chunk.text.split("\n");
		const limit = parts.at(-1) === "" ? parts.length - 1 : parts.length;
		for (let i = 0; i < limit; i++) {
			renderedLines.push({ key: `${chunk.id}:${i}`, stream: chunk.stream, text: parts[i] });
		}
	}

	const statusBadge = running
		? { cls: "running", label: t("pyRunRunning") }
		: exitInfo
			? exitInfo.stopped
				? { cls: "warn", label: `${t("pyRunStopped")} · ${exitInfo.durationMs} ms` }
				: exitInfo.timedOut
					? { cls: "error", label: `${t("pyRunTimedOut")} · ${exitInfo.durationMs} ms` }
					: exitInfo.code === 0
						? { cls: "ok", label: `exit 0 · ${exitInfo.durationMs} ms` }
						: { cls: "error", label: `exit ${exitInfo.code ?? exitInfo.signal ?? "?"} · ${exitInfo.durationMs} ms` }
			: errorMsg
				? { cls: "error", label: t("pyRunFailed") }
				: null;

	return (
		<section className="python-run-panel" aria-label={t("pyRunTitle")}>
			<header className="py-run-header">
				<div className="py-run-header-left">
					<button
						type="button"
						className="py-run-ctl is-play"
						title={`${t("pyRunRerun")} (⌃R)`}
						aria-label={t("pyRunRerun")}
						onClick={() => void executeRun(request.path)}
					>
						<FiPlay aria-hidden="true" />
					</button>
					<button
						type="button"
						className="py-run-ctl is-stop"
						title={t("pyRunStop")}
						aria-label={t("pyRunStop")}
						disabled={!running}
						onClick={handleStop}
					>
						<FiSquare aria-hidden="true" />
					</button>
					<span className="py-run-file" title={request.path}>{request.name}</span>
					{statusBadge && (
						<span className={`py-run-status is-${statusBadge.cls}`} role="status">
							{statusBadge.label}
						</span>
					)}
				</div>

				<div className="py-run-header-right">
					{interpreters.length > 0 && (
						<select
							className="py-run-interp-select"
							aria-label={t("pyRunInterpreter")}
							title={selectedInterpreter || t("pyRunInterpreter")}
							value={selectedInterpreter}
							onChange={(e) => handleInterpreterChange(e.target.value)}
						>
							{interpreters.map((interp) => (
								<option key={interp.id} value={interp.path}>
									{interp.label}
								</option>
							))}
						</select>
					)}
					<button
						type="button"
						className={`py-run-pill${stdinOpen || currentStdin.length > 0 ? " active" : ""}`}
						aria-pressed={stdinOpen}
						title={t("pyRunStdinHint")}
						onClick={() => setStdinOpen((v) => !v)}
					>
						<span>{t("pyRunStdin")}</span>
						{currentStdin.length > 0 && <span className="py-run-dot" aria-hidden="true" />}
					</button>
					<button
						type="button"
						className={`py-run-pill${interactiveMode ? " active" : ""}`}
						aria-pressed={interactiveMode}
						title={t("pyRunInteractiveTip")}
						onClick={() => setInteractiveMode((v) => !v)}
					>
						{t("pyRunInteractive")}
					</button>
					<button
						type="button"
						className={`py-run-pill${noTimeout ? " active" : ""}`}
						aria-pressed={noTimeout}
						title={t("pyRunTimeoutTip")}
						onClick={() => setNoTimeout((v) => !v)}
					>
						{noTimeout ? t("pyRunNoLimit") : "30s"}
					</button>
					{onRunInTerminal && (
						<button
							type="button"
							className="py-run-ctl"
							title={t("pyRunInTerminal")}
							aria-label={t("pyRunInTerminal")}
							onClick={handleRunInRightTerminal}
						>
							<FiTerminal aria-hidden="true" />
						</button>
					)}
					<button
						type="button"
						className="py-run-ctl"
						title={t("pyRunClear")}
						aria-label={t("pyRunClear")}
						onClick={() => { setChunks([]); setExitInfo(null); setErrorMsg(""); setTruncated(false); }}
					>
						<FiTrash2 aria-hidden="true" />
					</button>
					<button
						type="button"
						className="py-run-ctl"
						title={t("close")}
						aria-label={t("close")}
						onClick={() => {
							if (runIdRef.current) void stopPythonRun(cwd, runIdRef.current);
							onClose();
						}}
					>
						<FiX aria-hidden="true" />
					</button>
				</div>
			</header>

			<div className={`py-run-body${stdinOpen ? " with-stdin" : ""}`}>
				{stdinOpen && (
					<div className="py-run-stdin-pane">
						<div className="py-run-stdin-head">
							<span>{t("pyRunStdinTitle")}</span>
							{currentStdin && (
								<button
									type="button"
									className="py-run-stdin-clear"
									onClick={() => setStdinByFile((prev) => ({ ...prev, [request.path]: "" }))}
								>
									{t("pyRunClear")}
								</button>
							)}
						</div>
						<textarea
							className="py-run-stdin-input"
							aria-label={t("pyRunStdinTitle")}
							placeholder={t("pyRunStdinPlaceholder")}
							value={currentStdin}
							onChange={(e) => setStdinByFile((prev) => ({ ...prev, [request.path]: e.target.value }))}
							onKeyDown={(e) => {
								if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
									e.preventDefault();
									void executeRun(request.path);
								}
							}}
						/>
					</div>
				)}

				<div className="py-run-console-wrap">
					<div className="py-run-output" ref={outRef} role="log" aria-live="polite">
						{commandLine && (
							<div className="py-run-cmd" title={commandLine}>$ {commandLine}</div>
						)}
						{renderedLines.map((row) => renderOutputLine(row.text, row.stream, row.key))}
						{truncated && (
							<div className="py-run-notice">{t("pyRunTruncated")}</div>
						)}
						{errorMsg && (
							<div className="py-run-line is-stderr" role="alert">{errorMsg}</div>
						)}
						{!running && renderedLines.length === 0 && !errorMsg && exitInfo && (
							<div className="py-run-empty">{t("pyRunNoOutput")}</div>
						)}
					</div>

					{running && runId && !stdinClosed && (
						<form
							className="py-run-live-stdin"
							onSubmit={(e) => {
								e.preventDefault();
								void handleSendLiveStdin(false);
							}}
						>
							<input
								type="text"
								className="py-run-live-input"
								aria-label={t("pyRunLiveInputPlaceholder")}
								placeholder={t("pyRunLiveInputPlaceholder")}
								value={liveInput}
								onChange={(e) => setLiveInput(e.target.value)}
							/>
							<button type="submit" className="py-run-live-btn" title={t("pyRunSendLine")}>
								<FiCornerDownLeft aria-hidden="true" />
							</button>
							<button
								type="button"
								className="py-run-live-btn"
								title={t("pyRunSendEof")}
								onClick={() => void handleSendLiveStdin(true)}
							>
								EOF
							</button>
						</form>
					)}
				</div>
			</div>
		</section>
	);
});
