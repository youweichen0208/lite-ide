import { useEffect } from "react";
import { FiGitBranch, FiGrid, FiSettings, FiTerminal } from "react-icons/fi";
import type { WorkbenchState } from "../use-workbench";
import type { ClientMessage } from "../types";
import { useT } from "../i18n";
import { LspStatusIndicator } from "./LspStatusIndicator";

interface FooterBarProps {
	workbench: WorkbenchState;
	projectName: string;
	activeFilePath?: string;
	changedCount: number;
	reviewOpen: boolean;
	onToggleReview: () => void;
	terminalOpen: boolean;
	onToggleTerminal: () => void;
	widgetsOpen: boolean;
	onToggleWidgets: () => void;
	onOpenSettings: () => void;
	send: (msg: Extract<ClientMessage, { type: "path_complete" | "set_cwd" | "git_branch" }>) => boolean;
}

/** winc-style bottom status bar: workspace project name + LSP on left; Git branch/Review, Terminal toggle, and Settings on right. */
export function FooterBar({
	workbench,
	projectName,
	activeFilePath,
	changedCount,
	reviewOpen,
	onToggleReview,
	terminalOpen,
	onToggleTerminal,
	widgetsOpen,
	onToggleWidgets,
	onOpenSettings,
	send,
}: FooterBarProps) {
	const t = useT();
	const state = workbench.state;

	useEffect(() => {
		if (!workbench.ready || !state?.cwd) return;
		send({ type: "git_branch" });
	}, [workbench.ready, state?.cwd, workbench.scmDirty, send]);

	useEffect(() => {
		const refresh = () => { if (workbench.ready) send({ type: "git_branch" }); };
		window.addEventListener("focus", refresh);
		return () => window.removeEventListener("focus", refresh);
	}, [workbench.ready, send]);

	if (!state) return null;
	const git = workbench.gitBranch?.cwd === state.cwd ? workbench.gitBranch : null;
	const branchLabel = git?.notRepo
		? t("notGitRepoShort")
		: git?.branch
			? (git.detached ? `${t("scmDetached")} · ${git.branch}` : git.branch)
			: "—";

	const connClass = workbench.ready ? "ok" : "busy";
	const connLabel = workbench.ready ? t("connected") : t("connecting");

	return (
		<footer className="statusbar winc-statusbar">
			<span className={`status-dot conn-dot ${connClass}`} role="img" aria-label={connLabel} title={connLabel} />
			{!workbench.ready && <span className="status-connection" role="status">{connLabel}</span>}
			{projectName && (
				<span className="status-project-label" title={state.cwd}>
					<span className="status-project-glyph" aria-hidden="true">λ</span>
					<span>{projectName}</span>
				</span>
			)}
			<LspStatusIndicator cwd={state.cwd} activePath={activeFilePath} connected={workbench.ready} />
			<span className="status-spacer" />
			<button
				type="button"
				className={`status-git status-git-btn${reviewOpen ? " active" : ""}`}
				aria-pressed={reviewOpen}
				aria-label={`${t("topbarChanges")} · ${branchLabel}`}
				title={`${t("topbarChanges")} (${branchLabel})`}
				onClick={onToggleReview}
			>
				<FiGitBranch aria-hidden="true" />
				<span>{branchLabel}</span>
				{changedCount > 0 && <span className="status-git-count">{changedCount}</span>}
			</button>
			<button
				type="button"
				className={`status-icon-btn footer-widgets-btn${widgetsOpen ? " active" : ""}`}
				aria-pressed={widgetsOpen}
				aria-label={t("widgets")}
				title={t("widgets")}
				onClick={onToggleWidgets}
			>
				<FiGrid aria-hidden="true" />
			</button>
			<button
				type="button"
				className={`status-icon-btn footer-terminal-btn${terminalOpen ? " active" : ""}`}
				aria-pressed={terminalOpen}
				aria-label={t("terminal")}
				title={t(terminalOpen ? "hideTerminal" : "showTerminal")}
				onClick={onToggleTerminal}
			>
				<FiTerminal aria-hidden="true" />
			</button>
			<button
				type="button"
				className="status-icon-btn topbar-settings-btn"
				aria-label={t("settingsTitle")}
				title={t("settingsTitle")}
				onClick={onOpenSettings}
			>
				<FiSettings aria-hidden="true" />
			</button>
		</footer>
	);
}
