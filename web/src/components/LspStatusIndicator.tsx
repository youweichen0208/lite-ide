import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { FiActivity, FiPlay, FiRefreshCw, FiRotateCw, FiX } from "react-icons/fi";
import { useT } from "../i18n";
import {
	isLanguageApiAvailable,
	languageRetry,
	languageStatus,
	subscribeLanguageApiAvailable,
	subscribeLanguageStatusChange,
	type LanguageDiagnostics,
	type LanguageStatus,
} from "../language-client";

function shortLangName(lang: LanguageStatus["language"]): string {
	switch (lang) {
		case "typescript": return "TS";
		case "python": return "Py";
		case "java": return "Java";
		default: return "";
	}
}

export const LspStatusIndicator = memo(function LspStatusIndicator({
	cwd,
	activePath,
	connected,
}: {
	cwd: string;
	activePath?: string;
	connected: boolean;
}) {
	const t = useT();
	const [apiOk, setApiOk] = useState(isLanguageApiAvailable);
	const [open, setOpen] = useState(false);
	const [busy, setBusy] = useState<"probe" | "retry" | null>(null);
	const [status, setStatus] = useState<LanguageStatus | null>(null);
	const [diagnostics, setDiagnostics] = useState<LanguageDiagnostics | null>(null);
	const [pos, setPos] = useState<{ left: number; bottom: number } | null>(null);
	const wrapRef = useRef<HTMLDivElement>(null);
	const triggerRef = useRef<HTMLButtonElement>(null);
	const popoverRef = useRef<HTMLDivElement>(null);

	useEffect(() => subscribeLanguageApiAvailable(() => setApiOk(isLanguageApiAvailable())), []);
	useEffect(() => subscribeLanguageStatusChange((next) => {
		if (next.supported) setStatus(next);
	}), []);

	const fetchStatus = useCallback((probe = false) => {
		if (!connected || !cwd || !isLanguageApiAvailable()) return;
		if (probe) setBusy("probe");
		const controller = new AbortController();
		void languageStatus(cwd, activePath, controller.signal, probe, true).then(res => {
			if (controller.signal.aborted) return;
			if (probe) setBusy(null);
			if (!res.ok) return;
			setStatus(res.status);
			if (res.diagnostics) setDiagnostics(res.diagnostics);
		});
		return () => controller.abort();
	}, [connected, cwd, activePath]);

	// Fetch passive status when workspace/file changes or popover opens.
	useEffect(() => {
		if (!apiOk || !connected || !cwd) return;
		return fetchStatus(false);
	}, [apiOk, connected, cwd, activePath, open, fetchStatus]);

	// Position fixed portal above trigger (escapes .statusbar overflow:hidden & stacking context).
	useLayoutEffect(() => {
		if (!open) return;
		const updatePos = () => {
			const rect = triggerRef.current?.getBoundingClientRect();
			if (!rect) return;
			const maxLeft = Math.max(12, window.innerWidth - 332);
			setPos({
				left: Math.max(12, Math.min(rect.left, maxLeft)),
				bottom: Math.max(12, window.innerHeight - rect.top + 8),
			});
		};
		updatePos();
		window.addEventListener("resize", updatePos);
		return () => window.removeEventListener("resize", updatePos);
	}, [open]);

	// Close on outside click or Escape.
	useEffect(() => {
		if (!open) return;
		const onDown = (event: PointerEvent) => {
			const target = event.target as Node;
			if (wrapRef.current?.contains(target) || popoverRef.current?.contains(target)) return;
			setOpen(false);
		};
		const onKey = (event: KeyboardEvent) => {
			if (event.key === "Escape") {
				event.preventDefault();
				event.stopPropagation();
				setOpen(false);
				triggerRef.current?.focus();
			}
		};
		document.addEventListener("pointerdown", onDown, true);
		document.addEventListener("keydown", onKey);
		return () => {
			document.removeEventListener("pointerdown", onDown, true);
			document.removeEventListener("keydown", onKey);
		};
	}, [open]);

	const handleRestart = async () => {
		if (!connected || !cwd || busy) return;
		setBusy("retry");
		const res = await languageRetry(cwd, activePath, true);
		setBusy(null);
		if (res.ok) {
			setStatus(res.status);
			if (res.diagnostics) setDiagnostics(res.diagnostics);
		}
	};

	if (!apiOk || !connected) return null;

	const state = busy ? "starting" : (status?.state ?? "idle");
	const langShort = shortLangName(status?.language ?? null);
	const stateText = state === "ready"
		? t("lspShortReady")
		: state === "starting"
			? t("lspShortStarting")
			: state === "failed"
				? t("lspShortFailed")
				: state === "missing"
					? t("lspShortMissing")
					: state === "unsupported"
						? t("lspShortUnsupported")
						: t("lspShortIdle");

	const pillLabel = langShort ? `LSP ${langShort} · ${stateText}` : `LSP · ${stateText}`;
	const isIdle = state === "idle";
	const popoverStateText = isIdle ? t("lspIdleDetail") : stateText;
	const showRestart = !isIdle && status?.supported !== false;
	const primaryLabel = busy === "probe"
		? (isIdle ? t("lspStartingNow") : t("lspChecking"))
		: (isIdle ? t("lspStartNow") : t("lspCheckNow"));

	return (
		<div className="lsp-status-wrap" ref={wrapRef}>
			<button
				ref={triggerRef}
				type="button"
				className={`status-item lsp-status-trigger state-${state}`}
				aria-expanded={open}
				aria-haspopup="dialog"
				title={t("lspInspectorTip")}
				onClick={() => setOpen(v => !v)}
			>
				<span className={`lsp-status-dot state-${state}`} aria-hidden="true" />
				<span>{pillLabel}</span>
			</button>
			{open && pos && createPortal(
				<div
					ref={popoverRef}
					className="lsp-status-popover"
					role="dialog"
					aria-label={t("lspInspectorTitle")}
					style={{ left: pos.left, bottom: pos.bottom }}
				>
					<header className="lsp-popover-head">
						<span className="lsp-popover-title">
							<FiActivity aria-hidden="true" />
							{t("lspInspectorTitle")}
						</span>
						<button type="button" className="lsp-popover-close" aria-label={t("close")} onClick={() => setOpen(false)}>
							<FiX aria-hidden="true" />
						</button>
					</header>
					<dl className="lsp-popover-grid">
						<dt>{t("lspFieldStatus")}</dt>
						<dd className={`lsp-field-state state-${state}`}>
							<span className={`lsp-status-dot state-${state}`} aria-hidden="true" />
							{popoverStateText}
							{diagnostics?.latencyMs !== undefined && <span className="lsp-field-meta"> · {diagnostics.latencyMs} ms</span>}
						</dd>

						<dt>{t("lspFieldEngine")}</dt>
						<dd>{status?.engine ?? (status?.supported === false ? t("lspNoLanguageDetected") : "—")}</dd>

						<dt>{t("lspFieldConfig")}</dt>
						<dd>
							{status?.configFile
								? status.configFile
								: status?.supported
									? t("lspIncompleteConfig")
									: "—"}
						</dd>

						{status?.pid !== undefined && (
							<>
								<dt>PID</dt>
								<dd><code>{status.pid}</code></dd>
							</>
						)}

						<dt>{t("lspFieldPool")}</dt>
						<dd>
							{diagnostics
								? t("lspPoolUsage", { active: diagnostics.activeServers, max: diagnostics.maxServers })
								: "—"}
							{(status?.overlayCount ?? 0) > 0 && (
								<span className="lsp-field-meta"> · {t("lspOverlayCount", { n: status!.overlayCount! })}</span>
							)}
						</dd>
					</dl>
					{isIdle && status?.supported !== false && (
						<p className="lsp-popover-hint">{t("lspIdleHint")}</p>
					)}
					{status?.message && (
						<pre className="lsp-popover-error" role="alert">{status.message}</pre>
					)}
					<div className="lsp-popover-actions">
						<button
							type="button"
							className="lsp-action-btn is-primary"
							disabled={!!busy || status?.supported === false}
							onClick={() => { fetchStatus(true); }}
						>
							{isIdle && busy !== "probe"
								? <FiPlay aria-hidden="true" />
								: <FiRefreshCw className={busy === "probe" ? "spin" : ""} aria-hidden="true" />}
							{primaryLabel}
						</button>
						{showRestart && (
							<button
								type="button"
								className="lsp-action-btn"
								disabled={!!busy}
								onClick={() => void handleRestart()}
							>
								<FiRotateCw className={busy === "retry" ? "spin" : ""} aria-hidden="true" />
								{t("lspRestart")}
							</button>
						)}
					</div>
				</div>,
				document.body,
			)}
		</div>
	);
});
