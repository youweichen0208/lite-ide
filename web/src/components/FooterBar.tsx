import { useEffect } from "react";
import { FiGitBranch } from "react-icons/fi";
import type { WorkbenchState } from "../use-workbench";
import type { ClientMessage } from "../types";
import { useT } from "../i18n";
import { LspStatusIndicator } from "./LspStatusIndicator";

interface FooterBarProps {
	workbench: WorkbenchState;
	activeFilePath?: string;
	send: (msg: Extract<ClientMessage, { type: "path_complete" | "set_cwd" | "git_branch" }>) => boolean;
}

/** Minimal IDE status bar: quiet connection dot (label only when offline) + LSP status on left, Git branch on right. */
export function FooterBar({ workbench, activeFilePath, send }: FooterBarProps) {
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
		<footer className="statusbar">
			<span className={`status-dot conn-dot ${connClass}`} role="img" aria-label={connLabel} title={connLabel} />
			{!workbench.ready && <span className="status-connection" role="status">{connLabel}</span>}
			<LspStatusIndicator cwd={state.cwd} activePath={activeFilePath} connected={workbench.ready} />
			<span className="status-spacer" />
			<span className="status-git" title={branchLabel}>
				<FiGitBranch aria-hidden="true" />
				<span>{branchLabel}</span>
			</span>
		</footer>
	);
}
