import { memo, useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { FiArrowLeft, FiArrowRight, FiGitPullRequest, FiGrid, FiHelpCircle, FiPlus, FiSidebar, FiX } from "react-icons/fi";
import { useT } from "../i18n";
import { FileTreeIcon } from "./FileTreeIcon";
import type { PreviewFile } from "./FilePreview";

export function editorTabKey(file: PreviewFile): string {
	return file.external ? `ext:${file.cwd}:${file.external.token}` : `${file.cwd}\0${file.path}`;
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
	const searchTip = `${t("treeSearchFiles")} (Shift+Shift)`;
	const backTip = `${t("codeNavBack")} (Ctrl+Alt+←)`;
	const forwardTip = `${t("codeNavForward")} (Ctrl+Alt+→)`;
	const hasActiveFile = !reviewOpen && !widgetsOpen && !!activeTabKey;
	const multiProjectTabs = new Set(tabs.map((tab) => tab.cwd)).size > 1;
	const mac = /Mac|iPhone|iPad/.test(navigator.platform);
	const modKey = mac ? "⌘" : "Ctrl";

	const [helpOpen, setHelpOpen] = useState(false);
	const [helpPos, setHelpPos] = useState<{ top: number; right: number } | null>(null);
	const helpBtnRef = useRef<HTMLButtonElement>(null);
	const helpPopoverRef = useRef<HTMLDivElement>(null);

	const updateHelpPos = useCallback(() => {
		const rect = helpBtnRef.current?.getBoundingClientRect();
		if (!rect) return;
		setHelpPos({
			top: Math.round(rect.bottom + 6),
			right: Math.max(8, Math.round(window.innerWidth - rect.right)),
		});
	}, []);

	const toggleHelp = useCallback(() => {
		setHelpOpen((prev) => {
			const next = !prev;
			if (next) updateHelpPos();
			return next;
		});
	}, [updateHelpPos]);

	useEffect(() => {
		if (!helpOpen) return;
		updateHelpPos();
		const onPointerDown = (event: PointerEvent) => {
			const target = event.target as Node | null;
			if (helpBtnRef.current?.contains(target) || helpPopoverRef.current?.contains(target)) return;
			setHelpOpen(false);
		};
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.key === "Escape") {
				event.preventDefault();
				setHelpOpen(false);
				helpBtnRef.current?.focus({ preventScroll: true });
			}
		};
		window.addEventListener("pointerdown", onPointerDown, true);
		window.addEventListener("keydown", onKeyDown);
		window.addEventListener("resize", updateHelpPos);
		return () => {
			window.removeEventListener("pointerdown", onPointerDown, true);
			window.removeEventListener("keydown", onKeyDown);
			window.removeEventListener("resize", updateHelpPos);
		};
	}, [helpOpen, updateHelpPos]);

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
							title={tab.external ? tab.external.displayPath : multiProjectTabs ? `${tab.cwd.split(/[\\/]/).filter(Boolean).at(-1) ?? tab.cwd} · ${tab.path}` : tab.path}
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
			<button
				ref={helpBtnRef}
				type="button"
				className={`icon-btn winc-help-btn${helpOpen ? " active" : ""}`}
				aria-label={t("shortcutsHelp")}
				title={t("shortcutsHelp")}
				aria-expanded={helpOpen}
				aria-haspopup="dialog"
				onClick={toggleHelp}
			>
				<FiHelpCircle aria-hidden="true" />
			</button>
			{helpOpen && helpPos && createPortal(
				<div
					ref={helpPopoverRef}
					className="winc-help-popover"
					role="dialog"
					aria-label={t("shortcutsHelp")}
					style={{ top: helpPos.top, right: helpPos.right }}
				>
					<div className="winc-help-head">
						<FiHelpCircle aria-hidden="true" />
						<span>{t("shortcutsHelp")}</span>
					</div>
					<dl className="winc-help-shortcuts">
						<div className="code-empty-shortcut-row">
							<dt>{t("codeEmptyShortcutSearch")}</dt>
							<dd>
								<kbd>Shift</kbd>
								<kbd>Shift</kbd>
							</dd>
						</div>
						<div className="code-empty-shortcut-row">
							<dt>{t("codeEmptyShortcutDef")}</dt>
							<dd>
								<kbd>F12</kbd>
								<span className="code-empty-key-sep">/</span>
								<kbd>{modKey}</kbd>
								<kbd>{t("codeEmptyClickKey")}</kbd>
							</dd>
						</div>
						<div className="code-empty-shortcut-row">
							<dt>{t("codeEmptyShortcutRefs")}</dt>
							<dd>
								<kbd>{mac ? "⇧" : "Shift"}</kbd>
								<kbd>F12</kbd>
							</dd>
						</div>
						<div className="code-empty-shortcut-row">
							<dt>{t("codeEmptyShortcutHistory")}</dt>
							<dd>
								<kbd>Ctrl</kbd>
								<kbd>Alt</kbd>
								<kbd>←</kbd>
								<kbd>→</kbd>
							</dd>
						</div>
						<div className="code-empty-shortcut-row">
							<dt>{t("codeEmptyShortcutSaveFormat")}</dt>
							<dd>
								<kbd>Ctrl</kbd>
								<kbd>S</kbd>
							</dd>
						</div>
						<div className="code-empty-shortcut-row">
							<dt>{t("codeEmptyShortcutZoom")}</dt>
							<dd>
								<kbd>Ctrl</kbd>
								<kbd>{t("codeEmptyWheelKey")}</kbd>
							</dd>
						</div>
						<div className="code-empty-shortcut-row">
							<dt>{t("codeEmptyShortcutSidebar")}</dt>
							<dd>
								<kbd>{modKey}</kbd>
								<kbd>B</kbd>
							</dd>
						</div>
					</dl>
				</div>,
				document.body,
			)}
		</header>
	);
});
