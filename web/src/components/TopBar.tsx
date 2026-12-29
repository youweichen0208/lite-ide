import { memo } from "react";
import { FiArrowLeft, FiArrowRight, FiGitPullRequest, FiGrid, FiPlus, FiSidebar, FiX } from "react-icons/fi";
import { useT } from "../i18n";
import { FileTreeIcon } from "./FileTreeIcon";
import type { PreviewFile } from "./FilePreview";

export function editorTabKey(file: PreviewFile): string {
	return file.external ? `ext:${file.external.token}` : file.path;
}

export interface TopBarProps {
	projectName: string;
	cwd: string;
	tabs: PreviewFile[];
	activeTabKey: string | null;
	dirtyTabKey?: string | null;
	onSelectTab: (tab: PreviewFile) => void;
	onCloseTab: (tab: PreviewFile) => void;
	onFileHeaderHost: (host: HTMLDivElement | null) => void;
	showSidebarToggle: boolean;
	sidebarCollapsed: boolean;
	onToggleSidebar: () => void;
	onOpenSearch: () => void;
	canNavBack: boolean;
	canNavForward: boolean;
	onNavBack: () => void;
	onNavForward: () => void;
	reviewOpen: boolean;
	onCloseReview: () => void;
	widgetsOpen: boolean;
	onCloseWidgets: () => void;
}

/** winc-style 38px Editor card header: Back/Forward navigation, horizontal multi-tab strip, `+` quick open, and right-aligned file action slot. */
export const TopBar = memo(function TopBar({
	tabs,
	activeTabKey,
	dirtyTabKey,
	onSelectTab,
	onCloseTab,
	onFileHeaderHost,
	showSidebarToggle,
	sidebarCollapsed,
	onToggleSidebar,
	onOpenSearch,
	canNavBack,
	canNavForward,
	onNavBack,
	onNavForward,
	reviewOpen,
	onCloseReview,
	widgetsOpen,
	onCloseWidgets,
}: TopBarProps) {
	const t = useT();
	const mac = /Mac|iPhone|iPad/.test(navigator.platform);
	const searchTip = `${t("treeSearchFiles")} (${mac ? "⌘P" : "Ctrl+P"})`;
	const backTip = `${t("codeNavBack")} (${mac ? "⌃⌘←" : "Ctrl+Alt+←"})`;
	const forwardTip = `${t("codeNavForward")} (${mac ? "⌃⌘→" : "Ctrl+Alt+→"})`;
	const hasActiveFile = !reviewOpen && !widgetsOpen && !!activeTabKey;

	return (
		<header className="topbar ide-topbar ide-editor-header">
			<div className="topbar-left winc-editor-nav">
				{showSidebarToggle && (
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
				)}
				<div className="fp-nav-group winc-nav-arrows" role="group" aria-label={t("codeNavHistory")}>
					<button
						type="button"
						className="icon-btn fp-nav-btn code-nav-back"
						disabled={!canNavBack}
						title={backTip}
						aria-label={t("codeNavBack")}
						onClick={onNavBack}
					>
						<FiArrowLeft aria-hidden="true" />
					</button>
					<button
						type="button"
						className="icon-btn fp-nav-btn code-nav-forward"
						disabled={!canNavForward}
						title={forwardTip}
						aria-label={t("codeNavForward")}
						onClick={onNavForward}
					>
						<FiArrowRight aria-hidden="true" />
					</button>
				</div>
			</div>

			<div className="winc-tabs-strip" role="tablist" aria-label={t("codeWorkspaceTitle")}>
				{tabs.map((tab) => {
					const key = editorTabKey(tab);
					const isActive = !reviewOpen && !widgetsOpen && key === activeTabKey;
					const isDirty = isActive && dirtyTabKey === key;
					return (
						<div
							key={key}
							role="tab"
							aria-selected={isActive}
							className={`winc-tab${isActive ? " is-active" : ""}${isDirty ? " is-dirty" : ""}`}
							title={tab.external ? tab.external.displayPath : tab.path}
							onMouseDown={(event) => {
								if (event.button === 1) {
									event.preventDefault();
									onCloseTab(tab);
								}
							}}
						>
							<button
								type="button"
								className="winc-tab-main"
								onClick={() => onSelectTab(tab)}
							>
								<FileTreeIcon name={tab.name} />
								<span className={isActive ? "winc-tab-name fp-file-name" : "winc-tab-name"}>{tab.name}</span>
								{isDirty && <span className="winc-tab-dirty" aria-label={t("fileUnsaved")} title={t("fileUnsaved")} />}
							</button>
							<button
								type="button"
								className="winc-tab-close"
								aria-label={`${t("closeTab")} · ${tab.name}`}
								title={t("close")}
								onClick={(event) => {
									event.stopPropagation();
									onCloseTab(tab);
								}}
							>
								<FiX aria-hidden="true" />
							</button>
						</div>
					);
				})}

				{reviewOpen && (
					<div role="tab" aria-selected="true" className="winc-tab is-active is-review">
						<span className="winc-tab-main">
							<FiGitPullRequest className="winc-tab-review-icon" aria-hidden="true" />
							<span className="winc-tab-name">{t("topbarChanges")}</span>
						</span>
						<button
							type="button"
							className="winc-tab-close"
							aria-label={t("close")}
							title={t("close")}
							onClick={onCloseReview}
						>
							<FiX aria-hidden="true" />
						</button>
					</div>
				)}

				{widgetsOpen && (
					<div role="tab" aria-selected="true" className="winc-tab is-active is-widget">
						<span className="winc-tab-main">
							<FiGrid className="winc-tab-review-icon" aria-hidden="true" />
							<span className="winc-tab-name">{t("widgets")}</span>
						</span>
						<button type="button" className="winc-tab-close" aria-label={t("close")} title={t("close")} onClick={onCloseWidgets}>
							<FiX />
						</button>
					</div>
				)}

				<button
					type="button"
					className="icon-btn winc-tab-add"
					aria-label={searchTip}
					title={searchTip}
					onClick={onOpenSearch}
				>
					<FiPlus aria-hidden="true" />
				</button>
			</div>

			{hasActiveFile && <div ref={onFileHeaderHost} className="topbar-file-slot winc-editor-actions" />}
		</header>
	);
});
