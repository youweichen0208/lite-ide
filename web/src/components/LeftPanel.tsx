import { memo, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import {
	FiCheck,
	FiChevronDown,
	FiCopy,
	FiGitBranch,
	FiMoreHorizontal,
	FiFolder,
	FiFolderMinus,
	FiEdit2,
	FiSearch,
	FiSidebar,
} from "react-icons/fi";
import { LuBookPlus, LuFolderPlus } from "react-icons/lu";
import type {
	DirBrowse,
	ProjectSummary,
	ProjectWorkspaceCatalog,
	ProjectWorkspaceAction,
	ServerMessage,
	ClientMessage,
} from "../types";
import { projectDisplayName, workspaceProjects, selectedProjectWorkspace, selectProjectWorkspace, PROJECT_WORKSPACE_SELECTION_EVENT } from "../project-workspaces";
import { desktopAPI } from "../desktop";
import { useDialogFocus } from "../use-dialog-focus";
import { randomUuid } from "../uuid";
import { FolderPickerModal } from "./FolderPickerModal";
import type { WorkspaceTreeProject } from "./FilesPanel";
import type { ConnStatus } from "../use-workbench";
import { useI18n } from "../i18n";
import { WorkspaceBook } from "./WorkspaceBook";
import { SideSearchPanel } from "./SideSearchPanel";

function sameProjectPath(a: string, b: string): boolean {
	if (a === b) return true;
	const isWin = /^[A-Za-z]:[\\/]/.test(a) || /^\\\\/.test(a);
	return isWin && a.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase() === b.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

function WorkspaceStart({ project = false, disabled, onClick }: { project?: boolean; disabled: boolean; onClick: () => void }) {
	const { t } = useI18n();
	const Icon = project ? LuFolderPlus : LuBookPlus;
	const hintId = useId();
	return (
		<div className={project ? "workspace-welcome project-welcome winc-empty-state" : "workspace-welcome winc-empty-state"}>
			<div className="winc-empty-emblem" aria-hidden="true">
				<Icon />
			</div>
			<h3 className="winc-empty-title">{t(project ? "projectEmptyTitle" : "workspaceEmptyTitle")}</h3>
			<p className="workspace-start-hint winc-empty-desc" id={hintId}>
				{t(project ? "projectStartHint" : "workspaceStartHint")}
			</p>
			<button
				type="button"
				className="workspace-start-create winc-empty-cta"
				disabled={disabled}
				onClick={onClick}
				aria-haspopup="dialog"
				aria-describedby={hintId}
			>
				<Icon aria-hidden="true" />
				<span>{t(project ? "workspaceAddFolder" : "workspaceNew")}</span>
			</button>
		</div>
	);
}

function LpMenuPopover({ menuKey, className = "", children, point }: { menuKey: string; className?: string; children: ReactNode; point?: { x: number; y: number } }) {
	const ref = useRef<HTMLDivElement>(null);
	const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
	useLayoutEffect(() => {
		const place = () => {
			const anchor = document.querySelector<HTMLElement>(`.lp-menu-zone[data-menu-key="${CSS.escape(menuKey)}"] .lp-menu-trigger`);
			const el = ref.current;
			if ((!anchor && !point) || !el) return;
			const rect = anchor?.getBoundingClientRect();
			const width = el.offsetWidth;
			const height = el.offsetHeight;
			const left = Math.max(8, Math.min(point ? point.x : rect!.right - width, window.innerWidth - width - 8));
			let top = point ? point.y : rect!.bottom + 4;
			if (top + height > window.innerHeight - 8) top = Math.max(8, (point ? point.y : rect!.top) - height - 4);
			setPos(prev => prev && prev.left === left && prev.top === top ? prev : { left, top });
		};
		place();
		window.addEventListener("resize", place);
		return () => window.removeEventListener("resize", place);
	});
	useEffect(() => {
		if (!className.split(" ").includes("lp-action-menu") || !pos) return;
		if (!ref.current?.contains(document.activeElement)) ref.current?.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus({ preventScroll: true });
	}, [className, !!pos]);
	return createPortal(
		<div
			ref={ref}
			role="menu"
			onKeyDown={event => {
				if (!className.split(" ").includes("lp-action-menu")) return;
				const buttons = Array.from(ref.current?.querySelectorAll<HTMLButtonElement>("button:not(:disabled)") ?? []);
				if (!buttons.length || !["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
				event.preventDefault();
				const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
				const next = event.key === "Home" ? 0 : event.key === "End" ? buttons.length - 1 : (index + (event.key === "ArrowDown" ? 1 : -1) + buttons.length) % buttons.length;
				buttons[next].focus();
			}}
			className={`lp-menu-popover lp-menu-floating${className ? ` ${className}` : ""}`}
			style={{ left: pos?.left ?? 0, top: pos?.top ?? 0, visibility: pos ? undefined : "hidden" }}
		>
			{children}
		</div>,
		document.querySelector(".design-workspace") ?? document.body,
	);
}

interface LeftPanelProps {
	directoryCollapsed: boolean;
	onToggleDirectory: () => void;
	renderFilesSection: (workspaceProjects: WorkspaceTreeProject[] | undefined, toolbarHost: HTMLDivElement | null) => ReactNode;
	reviewOpen: boolean;
	changedCount: number;
	onShowFiles: () => void;
	searchOpen: boolean;
	onOpenSearch: () => void;
	onCloseSearch: () => void;
	onOpenMatch: (path: string, line: number, col: number) => void;
	onToggleReview: () => void;
	ready: boolean;
	status: ConnStatus;
	cwd: string;
	workspaceRoot: string | null;
	projects: ProjectSummary[];
	projectWorkspaces: ProjectWorkspaceCatalog | null;
	projectWorkspaceResult: Extract<ServerMessage, { type: "project_workspace_result" }> | null;
	dirBrowse: DirBrowse | null;
	send: (
		msg:
			| { type: "list_projects" }
			| Extract<ClientMessage, { type: "list_project_workspaces" | "project_workspace_action" }>
			| { type: "set_cwd"; path: string; source?: "ui"; workspaceRoot?: string }
			| { type: "remove_project"; path: string }
			| { type: "browse_dirs"; path?: string }
			| Extract<ClientMessage, { type: "search_content" }>,
	) => boolean;
	active: boolean;
}

export const LeftPanel = memo(function LeftPanel({
	directoryCollapsed,
	onToggleDirectory,
	renderFilesSection,
	reviewOpen,
	changedCount,
	onShowFiles,
	searchOpen,
	onOpenSearch,
	onCloseSearch,
	onOpenMatch,
	onToggleReview,
	ready,
	status,
	cwd,
	workspaceRoot,
	projects,
	projectWorkspaces,
	projectWorkspaceResult,
	dirBrowse,
	send,
	active,
}: LeftPanelProps) {
	const { t } = useI18n();
	const [selectedWorkspace, setSelectedWorkspace] = useState(selectedProjectWorkspace);
	useEffect(() => {
		const sync = (event: Event) => setSelectedWorkspace((event as CustomEvent<string>).detail);
		window.addEventListener(PROJECT_WORKSPACE_SELECTION_EVENT, sync);
		return () => window.removeEventListener(PROJECT_WORKSPACE_SELECTION_EVENT, sync);
	}, []);
	const [workspaceOpen, setWorkspaceOpen] = useState(false);
	const [groupQuery, setGroupQuery] = useState("");
	const [workspaceForm, setWorkspaceForm] = useState<"create" | string | null>(null);
	const [workspaceName, setWorkspaceName] = useState("");
	const [projectRename, setProjectRename] = useState<{ id: string; path: string; name: string } | null>(null);
	const [workspacePending, setWorkspacePending] = useState<{ requestId: string; kind: ProjectWorkspaceAction["kind"]; path?: string } | null>(null);
	const [workspaceError, setWorkspaceError] = useState("");
	const [openMenu, setOpenMenu] = useState<string | null>(null);
	const [contextMenuPoint, setContextMenuPoint] = useState<{ x: number; y: number }>();
	const [confirmDel, setConfirmDel] = useState<string | null>(null);
	const [picking, setPicking] = useState(false);
	const [treeToolbarHost, setTreeToolbarHost] = useState<HTMLDivElement | null>(null);

	const switcherRef = useRef<HTMLDivElement>(null);
	const switcherButton = useRef<HTMLButtonElement>(null);
	const searchButton = useRef<HTMLButtonElement>(null);
	const workspaceDialog = useDialogFocus<HTMLFormElement>();
	const projectRenameDialog = useDialogFocus<HTMLFormElement>();

	const groups = projectWorkspaces?.workspaces ?? [];
	const selectedGroup = groups.find((w) => w.id === selectedWorkspace) ?? groups[0];
	const matchingGroups = groupQuery.trim()
		? groups.filter((g) => g.name.toLowerCase().includes(groupQuery.trim().toLowerCase()))
		: groups;
	const workspaceBusy = !ready || !!workspacePending;

	const chooseWorkspace = (id: string) => {
		selectProjectWorkspace(id);
		setSelectedWorkspace(id);
		setWorkspaceOpen(false);
		autoSyncedCwdRef.current = "";
		const target = groups.find((g) => g.id === id);
		if (target) {
			const matched = target.paths.find((p) => sameProjectPath(p, cwd));
			const path = matched ?? target.paths[0] ?? cwd;
			send({ type: "set_cwd", path, source: "ui", workspaceRoot: target.root });
		}
	};

	const autoSyncedCwdRef = useRef("");
	useEffect(() => {
		if (!ready || status !== "open" || !selectedGroup?.root) return;
		const matched = selectedGroup.paths.find((p) => sameProjectPath(p, cwd));
		const targetPath = matched ?? selectedGroup.paths[0] ?? cwd;
		if (workspaceRoot === selectedGroup.root && (selectedGroup.paths.length === 0 || !!matched)) {
			autoSyncedCwdRef.current = "";
			return;
		}
		const syncKey = `${selectedGroup.id}\0${targetPath}\0${selectedGroup.root}`;
		if (autoSyncedCwdRef.current === syncKey) return;
		autoSyncedCwdRef.current = syncKey;
		send({ type: "set_cwd", path: targetPath, source: "ui", workspaceRoot: selectedGroup.root });
	}, [ready, status, selectedGroup, cwd, workspaceRoot, send]);

	const changeWorkspace = (action: ProjectWorkspaceAction) => {
		if (!ready || !projectWorkspaces || workspacePending) return;
		const requestId = randomUuid();
		setWorkspaceError("");
		setWorkspacePending({ requestId, kind: action.kind, path: "path" in action ? action.path : undefined });
		send({ type: "project_workspace_action", revision: projectWorkspaces.revision, requestId, action });
	};

	const openAddProject = () => {
		if (workspaceBusy || !selectedGroup) return;
		const groupId = selectedGroup.id;
		const initialPath = cwd || selectedGroup.paths[0];
		if (desktopAPI?.pickDirectory) {
			void desktopAPI.pickDirectory(initialPath).then((picked) => {
				if (picked) changeWorkspace({ kind: "add", id: groupId, path: picked });
			}).catch(() => setPicking(true));
			return;
		}
		setPicking(true);
	};

	useEffect(() => {
		if (!workspacePending || !projectWorkspaceResult || projectWorkspaceResult.requestId !== workspacePending.requestId) return;
		const finished = workspacePending;
		setWorkspacePending(null);
		if (!projectWorkspaceResult.ok) {
			setWorkspaceError(projectWorkspaceResult.error || t("fileSaveFailed"));
			return;
		}
		if (finished.kind === "create" && projectWorkspaceResult.workspaceId) {
			selectProjectWorkspace(projectWorkspaceResult.workspaceId);
			setSelectedWorkspace(projectWorkspaceResult.workspaceId);
			setWorkspaceForm(null);
		} else if (finished.kind === "rename") {
			setWorkspaceForm(null);
		} else if (finished.kind === "rename_project") {
			setProjectRename(null);
		} else if (finished.kind === "add") {
			setPicking(false);
			if (finished.path && finished.path !== cwd) send({ type: "set_cwd", path: finished.path, source: "ui", workspaceRoot: selectedGroup.root });
		}
	}, [projectWorkspaceResult, workspacePending, cwd, selectedGroup?.root, send, t]);

	useEffect(() => {
		if (!openMenu) return;
		const close = (event: MouseEvent) => {
			const target = event.target as HTMLElement;
			if (target.closest(".lp-menu-popover") || target.closest(`.lp-menu-zone[data-menu-key="${CSS.escape(openMenu)}"]`)) return;
			setOpenMenu(null);
			setConfirmDel(null);
		};
		const onKey = (event: KeyboardEvent) => {
			if (event.key === "Escape") {
				setOpenMenu(null);
				setConfirmDel(null);
			}
		};
		document.addEventListener("mousedown", close);
		document.addEventListener("keydown", onKey);
		return () => {
			document.removeEventListener("mousedown", close);
			document.removeEventListener("keydown", onKey);
		};
	}, [openMenu]);

	useEffect(() => {
		if (!workspaceOpen) return;
		const close = (event: MouseEvent) => {
			const target = event.target as HTMLElement;
			if (switcherRef.current?.contains(target) || target.closest(".lp-menu-popover")) return;
			setWorkspaceOpen(false);
		};
		document.addEventListener("mousedown", close);
		return () => document.removeEventListener("mousedown", close);
	}, [workspaceOpen]);

	useEffect(() => {
		if (!active || !ready || status !== "open" || !cwd) return;
		send({ type: "list_projects" });
		send({ type: "list_project_workspaces" });
	}, [active, ready, status, cwd, send]);

	const projectName = (path: string) => projectDisplayName(path, selectedGroup, t("rootDir"));
	const sortedProjects = workspaceProjects(projects, projectWorkspaces, selectedGroup?.id ?? "", "").sort((a, b) =>
		Number(sameProjectPath(b.path, cwd)) - Number(sameProjectPath(a.path, cwd)) || a.path.localeCompare(b.path),
	);

	const hasActiveWorkspaceProjects = !!selectedGroup && sortedProjects.length > 0;
	const mac = /Mac|iPhone|iPad/.test(navigator.platform);
	const searchTip = `${t("treeSearchFiles")} (${mac ? "⌘P" : "Ctrl+P"})`;

	const workspaceSwitcherNode = (
		<div className="compact-workspace-switcher" ref={switcherRef} onKeyDown={event => {
			if (workspaceOpen && event.key === "Escape" && !event.nativeEvent.isComposing) {
				event.preventDefault();
				event.stopPropagation();
				setWorkspaceOpen(false);
				switcherButton.current?.focus();
				return;
			}
			if (workspaceOpen && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
				const buttons = Array.from(switcherRef.current?.querySelectorAll<HTMLButtonElement>(".workspace-picker button:not(:disabled)") ?? []);
				if (buttons.length) {
					event.preventDefault();
					const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
					buttons[(index + (event.key === "ArrowDown" ? 1 : -1) + buttons.length) % buttons.length].focus();
				}
			}
		}}>
			<button type="button" ref={switcherButton} className="compact-workspace-trigger"
				title={selectedGroup?.name ?? t("workspaceSelect")}
				aria-label={selectedGroup ? `${t("desktopWorkspace")} · ${selectedGroup.name}` : t("workspaceSelect")}
				aria-expanded={workspaceOpen} aria-haspopup="dialog"
				onClick={() => { setGroupQuery(""); setWorkspaceOpen(value => !value); }}>
				{selectedGroup ? (
					<img className="winc-ws-icon" src="/workspace-book.png" alt="" />
				) : (
					<span className="winc-ws-badge is-empty" aria-hidden="true"><LuBookPlus /></span>
				)}
				<small>{t("terminalWorkspace")}</small>
				<span>{selectedGroup?.name ?? t("workspaceSelect")}</span>
				<FiChevronDown aria-hidden="true" />
			</button>
			{workspaceOpen && <div className="workspace-picker" role="dialog" aria-label={t("workspaceSelect")}>
				<input autoFocus type="search" aria-label={t("workspaceFilter")} placeholder={t("workspaceFilter")} value={groupQuery} onChange={event => setGroupQuery(event.target.value)} />
				<div className="workspace-list">
					{matchingGroups.map(group => <div className="workspace-list-row" key={group.id}>
						<button className={selectedGroup?.id === group.id ? "active" : ""} disabled={!!workspacePending} onClick={() => chooseWorkspace(group.id)}>
							<WorkspaceBook />
							<span>{group.name}</span>
							{selectedGroup?.id === group.id && <FiCheck className="workspace-selected-check" />}
						</button>
						<div className={`lp-menu-zone${openMenu === `ws:${group.id}` ? " is-open" : ""}`} data-menu-key={`ws:${group.id}`}>
							<button className="lp-menu-trigger" aria-label={`${group.name} · ${t("more")}`} aria-haspopup="menu" aria-expanded={openMenu === `ws:${group.id}`} onClick={() => setOpenMenu(openMenu === `ws:${group.id}` ? null : `ws:${group.id}`)}><FiMoreHorizontal /></button>
							{openMenu === `ws:${group.id}` && <LpMenuPopover menuKey={`ws:${group.id}`}>
								<button role="menuitem" disabled={workspaceBusy} onClick={() => { setWorkspaceName(group.name); setWorkspaceForm(group.id); setOpenMenu(null); setWorkspaceOpen(false); }}>{t("workspaceRename")}</button>
								<button role="menuitem" disabled={workspaceBusy} onClick={() => { if (window.confirm(t("workspaceDeleteHint"))) { changeWorkspace({ kind: "delete", id: group.id }); setOpenMenu(null); } }}>{t("workspaceDelete")}</button>
							</LpMenuPopover>}
						</div>
					</div>)}
					{!matchingGroups.length && <p className="panel-empty">{t("workspaceFilterEmpty")}</p>}
				</div>
				<div className="workspace-picker-actions">
					{selectedGroup && <button type="button" disabled={workspaceBusy} onClick={() => {
						switcherButton.current?.focus();
						setWorkspaceOpen(false);
						openAddProject();
					}}>
						<LuFolderPlus aria-hidden="true" />{t("workspaceAddFolder")}
					</button>}
					<button type="button" className="workspace-picker-create" disabled={workspaceBusy} onClick={() => { setWorkspaceName(""); setWorkspaceForm("create"); setWorkspaceOpen(false); }}>
						<LuBookPlus aria-hidden="true" />{t("workspaceNew")}
					</button>
				</div>
			</div>}
		</div>
	);

	return (
		<aside className={`panel panel-left workspace-navigation compact-navigation ${directoryCollapsed ? "directory-collapsed" : ""}`}>
			<div className="global-navigation winc-left-card">
				{!directoryCollapsed && (
					<div className="winc-left-header">
						<button
							type="button"
							className="icon-btn project-panel-toggle"
							aria-expanded={!directoryCollapsed}
							aria-label={t("collapseProjects")}
							title={t("collapseProjects")}
							onClick={onToggleDirectory}
						>
							<FiSidebar aria-hidden="true" />
						</button>
						<div className="winc-left-header-spacer" />
						<div className="winc-left-tabs" role="group" aria-label={t("quickActions")}>
							<button
								type="button"
								className={`winc-left-tab-btn${!reviewOpen ? " active" : ""}`}
								aria-pressed={!reviewOpen}
								aria-label={t("workspaceFiles")}
								title={t("workspaceFiles")}
								onClick={onShowFiles}
							>
								<FiCopy aria-hidden="true" />
							</button>
							<button
								type="button"
								ref={searchButton}
								className={`winc-left-tab-btn topbar-search-btn${searchOpen ? " active" : ""}`}
								aria-label={searchTip}
								title={searchTip}
								aria-pressed={searchOpen}
								onClick={onOpenSearch}
							>
								<FiSearch aria-hidden="true" />
							</button>
							<button
								type="button"
								className={`winc-left-tab-btn winc-left-scm-btn${reviewOpen ? " active" : ""}`}
								aria-pressed={reviewOpen}
								aria-label={t("topbarChanges")}
								title={changedCount > 0 ? `${t("topbarChanges")} (${changedCount})` : t("topbarChanges")}
								onClick={onToggleReview}
							>
								<FiGitBranch aria-hidden="true" />
								{changedCount > 0 && <span className="winc-scm-dot" aria-hidden="true" />}
							</button>
						</div>
					</div>
				)}
				<div className="workspace-actions winc-workspace-row" role="group" aria-label={t("quickActions")}>
					{workspaceSwitcherNode}
					{!directoryCollapsed && selectedGroup && (
						<button
							type="button"
							className="tree-menu-trigger winc-add-project-btn"
							aria-label={t("workspaceAddFolder")}
							title={t("workspaceAddFolder")}
							disabled={workspaceBusy}
							onClick={openAddProject}
						>
							<LuFolderPlus aria-hidden="true" />
						</button>
					)}
					{!directoryCollapsed && hasActiveWorkspaceProjects && <div ref={setTreeToolbarHost} className="winc-tree-toolbar-host" />}
				</div>
				{workspaceError && <p className="workspace-group-error" role="alert">{workspaceError}</p>}

				<button type="button" className="compact-project-shortcut" title={t("expandProjects")} aria-label={t("expandProjects")} onClick={onToggleDirectory}>
					<FiFolder aria-hidden="true" />
				</button>
				{directoryCollapsed && (
					<div className="winc-rail-actions">
						<button type="button" className="winc-rail-btn topbar-search-btn" title={searchTip} aria-label={searchTip} onClick={onOpenSearch}>
							<FiSearch aria-hidden="true" />
						</button>
						<button type="button" className={`winc-rail-btn winc-left-scm-btn${reviewOpen ? " active" : ""}`} title={t("topbarChanges")} aria-label={t("topbarChanges")} aria-pressed={reviewOpen} onClick={onToggleReview}>
							<FiGitBranch aria-hidden="true" />
							{changedCount > 0 && <span className="winc-scm-dot" aria-hidden="true" />}
						</button>
					</div>
				)}

			<div className="sidebar-body">
				{searchOpen && selectedGroup ? <SideSearchPanel key={cwd} cwd={cwd} send={send} onClose={() => {
					onCloseSearch();
					requestAnimationFrame(() => searchButton.current?.focus());
				}} onOpenMatch={onOpenMatch} /> : <>
				{projectWorkspaces !== null && !selectedGroup && (
						<div className="workspace-directory winc-empty-directory">
							<WorkspaceStart disabled={workspaceBusy} onClick={() => { setWorkspaceName(""); setWorkspaceForm("create"); }} />
						</div>
					)}
					{selectedGroup && sortedProjects.length === 0 && (
						<div className="workspace-directory winc-empty-directory">
							<WorkspaceStart project disabled={workspaceBusy} onClick={openAddProject} />
						</div>
					)}
					{hasActiveWorkspaceProjects && <div className="sidebar-files-section">
						{renderFilesSection(sortedProjects.map((p) => {
							const isActive = sameProjectPath(cwd, p.path);
							return {
								path: p.path,
								name: projectName(p.path),
								active: isActive,
								pending: false,
								contextMenuKey: `proj:${p.path}`,
								onSelect: () => {
									if (!isActive) send({ type: "set_cwd", path: p.path, source: "ui", workspaceRoot: selectedGroup.root });
								},
								onMouseLeave: () => setConfirmDel((k) => (k === `proj:${p.path}` ? null : k)),
								onContextMenu: (event) => {
									event.preventDefault();
									event.stopPropagation();
									setConfirmDel(null);
									setContextMenuPoint({ x: event.clientX, y: event.clientY });
									setOpenMenu(`proj:${p.path}`);
								},
								onContextKeyDown: (event) => {
									if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
										event.preventDefault();
										const rect = event.currentTarget.getBoundingClientRect();
										setConfirmDel(null);
										setContextMenuPoint({ x: rect.left, y: rect.bottom });
										setOpenMenu(`proj:${p.path}`);
									}
								},
								menuZone: openMenu === `proj:${p.path}` ? (
									<div className="lp-menu-zone is-open" data-menu-key={`proj:${p.path}`}>
										<LpMenuPopover menuKey={`proj:${p.path}`} point={contextMenuPoint} className="workspace-project-menu lp-action-menu">
											<button type="button" role="menuitem" disabled={workspaceBusy} onClick={() => { setOpenMenu(null); setWorkspaceError(""); setProjectRename({ id: selectedGroup.id, path: p.path, name: projectName(p.path) }); }}>
												<FiEdit2 aria-hidden="true" /><span>{t("workspaceRename")}</span>
											</button>
											<div className="project-menu-divider" role="separator" />
											<button type="button" role="menuitem" disabled={workspaceBusy} className="danger" onClick={() => {
												if (confirmDel === `proj:${p.path}`) { changeWorkspace({ kind: "remove", id: selectedGroup.id, path: p.path }); setConfirmDel(null); setOpenMenu(null); }
												else setConfirmDel(`proj:${p.path}`);
											}}>
												<FiFolderMinus aria-hidden="true" /><span>{confirmDel === `proj:${p.path}` ? t("deleteProjectConfirm") : t("workspaceRemoveProject")}</span>
											</button>
										</LpMenuPopover>
									</div>
								) : null,
							};
						}), directoryCollapsed ? null : treeToolbarHost)}
					</div>}
				</>}
			</div>

			{projectRename && <div className="wiki-modal-backdrop"><form ref={projectRenameDialog} className="wiki-confirm workspace-name-dialog" role="dialog" aria-modal="true" aria-label={t("projectRenameTitle")} onKeyDown={event => { if (event.key === "Escape") { event.stopPropagation(); setProjectRename(null); } }} onSubmit={event => { event.preventDefault(); changeWorkspace({ kind: "rename_project", ...projectRename }); }}>
				<h2>{t("projectRenameTitle")}</h2>
				<label className="workspace-name-field"><span>{t("projectDisplayName")}</span><input autoFocus value={projectRename.name} maxLength={80} onFocus={event => event.currentTarget.select()} onChange={event => setProjectRename({ ...projectRename, name: event.target.value })} /></label>
				<p>{t("projectRenameHint")}</p>
				{workspaceError && <p role="alert">{workspaceError}</p>}
				<div className="workspace-name-actions"><button type="button" onClick={() => setProjectRename(null)}>{t("cancel")}</button><button disabled={workspaceBusy || !projectRename.name.trim()}>{t("workspaceRename")}</button></div>
			</form></div>}

			{workspaceForm && <div className="wiki-modal-backdrop"><form ref={workspaceDialog} onKeyDown={event => { if (event.key === "Escape") { event.stopPropagation(); setWorkspaceForm(null); } }} className="wiki-confirm workspace-name-dialog" role="dialog" aria-modal="true" aria-label={t(workspaceForm === "create" ? "workspaceNew" : "workspaceRename")} onSubmit={event => { event.preventDefault(); changeWorkspace(workspaceForm === "create" ? { kind: "create", name: workspaceName } : { kind: "rename", id: workspaceForm, name: workspaceName }); }}>
				<h2>{t(workspaceForm === "create" ? "workspaceNew" : "workspaceRename")}</h2>
				<label className="workspace-name-field"><span>{t("workspaceName")}</span><input autoFocus placeholder={t("workspaceName")} aria-label={t("workspaceName")} value={workspaceName} maxLength={80} onChange={event => setWorkspaceName(event.target.value)} /></label>
				{workspaceError && <p role="alert">{workspaceError}</p>}
				<div className="workspace-name-actions"><button type="button" onClick={() => setWorkspaceForm(null)}>{t("cancel")}</button><button disabled={workspaceBusy || !workspaceName.trim()}>{t(workspaceForm === "create" ? "workspaceCreate" : "workspaceRename")}</button></div>
			</form></div>}

			{picking && selectedGroup && createPortal(
				<FolderPickerModal
					dirBrowse={dirBrowse}
					initialPath={cwd || selectedGroup.paths[0]}
					busy={workspaceBusy}
					error={workspaceError}
					pickLabel={t("workspaceAddProject")}
					onBrowse={(path) => send({ type: "browse_dirs", path })}
					onPick={(path) => changeWorkspace({ kind: "add", id: selectedGroup.id, path })}
					onClose={() => setPicking(false)}
				/>,
				document.querySelector(".design-workspace") ?? document.body,
			)}
		</div>
		</aside>
	);
});
