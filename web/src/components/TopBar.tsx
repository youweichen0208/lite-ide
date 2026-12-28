import { memo } from "react";
import { FiGitPullRequest, FiSearch, FiSettings, FiSidebar, FiTerminal } from "react-icons/fi";
import { useT } from "../i18n";

export interface TopBarProps {
	projectName: string;
	cwd: string;
	hasOpenFile?: boolean;
	onFileHeaderHost?: (host: HTMLDivElement | null) => void;
	sidebarCollapsed: boolean;
	onToggleSidebar: () => void;
	onOpenSearch: () => void;
	reviewOpen: boolean;
	changedCount: number;
	onToggleReview: () => void;
	terminalOpen: boolean;
	onToggleTerminal: () => void;
	onOpenSettings: () => void;
}

/** Unified 44px IDE top bar: sidebar toggle, quick search, active file header (or project name), Review, Terminal, Settings. */
export const TopBar = memo(function TopBar({
	projectName,
	cwd,
	hasOpenFile = false,
	onFileHeaderHost,
	sidebarCollapsed,
	onToggleSidebar,
	onOpenSearch,
	reviewOpen,
	changedCount,
	onToggleReview,
	terminalOpen,
	onToggleTerminal,
	onOpenSettings,
}: TopBarProps) {
	const t = useT();
	const mac = /Mac|iPhone|iPad/.test(navigator.platform);
	const searchTip = `${t("treeSearchFiles")} (${mac ? "⌘P" : "Ctrl+P"})`;

	return (
		<header className="topbar ide-topbar">
			<div className="topbar-left">
				<button
					type="button"
					className="icon-btn project-panel-toggle"
					aria-expanded={!sidebarCollapsed}
					aria-label={t(sidebarCollapsed ? "expandProjects" : "collapseProjects")}
					title={t(sidebarCollapsed ? "expandProjects" : "collapseProjects")}
					onClick={onToggleSidebar}
				>
					<FiSidebar aria-hidden="true" />
				</button>
				<button
					type="button"
					className="icon-btn topbar-search-btn"
					aria-label={searchTip}
					title={searchTip}
					onClick={onOpenSearch}
				>
					<FiSearch aria-hidden="true" />
				</button>
				{!hasOpenFile && projectName && (
					<span className="topbar-project-crumb" title={cwd}>
						{projectName}
					</span>
				)}
			</div>
			{hasOpenFile && <div ref={onFileHeaderHost} className="topbar-file-slot" />}
			<div className="topbar-right">
				<button
					type="button"
					className={`topbar-action-btn${reviewOpen ? " active" : ""}`}
					aria-pressed={reviewOpen}
					aria-label={t("topbarChanges")}
					title={t("topbarChanges")}
					onClick={onToggleReview}
				>
					<FiGitPullRequest aria-hidden="true" />
					<span>{t("topbarChanges")}</span>
					{changedCount > 0 && <span className="topbar-badge">{changedCount}</span>}
				</button>
				<button
					type="button"
					className={`topbar-action-btn${terminalOpen ? " active" : ""}`}
					aria-pressed={terminalOpen}
					aria-label={t("terminal")}
					title={t("terminal")}
					onClick={onToggleTerminal}
				>
					<FiTerminal aria-hidden="true" />
					<span>{t("terminal")}</span>
				</button>
				<button
					type="button"
					className="icon-btn topbar-settings-btn"
					aria-label={t("settingsTitle")}
					title={t("settingsTitle")}
					onClick={onOpenSettings}
				>
					<FiSettings aria-hidden="true" />
				</button>
			</div>
		</header>
	);
});
