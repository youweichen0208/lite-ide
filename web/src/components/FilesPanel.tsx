import { memo, useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { FiChevronsUp, FiEye, FiEyeOff, FiChevronRight, FiFilePlus, FiMoreHorizontal, FiRefreshCw } from "react-icons/fi";
import type { ClientMessage, FileEntry, FileListing, ScmFileEntry, ServerMessage } from "../types";
import { useT } from "../i18n";
import { workspaceFilePath } from "../workspace-file-path";
import { CreateFileForm } from "./CreateFileForm";
import { FileReview } from "./FileReview";
import { FileTreeIcon, FolderTreeIcon, isExcludedFolderName } from "./FileTreeIcon";

export interface WorkspaceTreeProject {
	path: string;
	name: string;
	active: boolean;
	pending: boolean;
	contextMenuKey: string;
	onSelect: () => void;
	onContextMenu: (event: ReactMouseEvent<HTMLButtonElement>) => void;
	onContextKeyDown: (event: ReactKeyboardEvent<HTMLButtonElement>) => void;
	onMouseLeave: () => void;
	menuZone: ReactNode;
}

export interface FilesPanelProps {
	onReview?: () => void;
	selectedPath?: string;
	active: boolean;
	onSearchFiles: () => void;
	files: FileListing | null;
	fileChanged: { path: string } | null;
	fileResult: Extract<ServerMessage, { type: "file_result" }> | null;
	changed: ScmFileEntry[];
	notRepo: boolean;
	cwd: string;
	workspaceRoot?: string | null;
	send: (msg: ClientMessage) => boolean;
	onPreview: (path: string, name: string, cwd?: string) => void;
	workspaceProjects?: WorkspaceTreeProject[];
	toolbarHost?: HTMLDivElement | null;
}

export const FilesPanel = memo(function FilesPanel({
	onReview,
	selectedPath,
	onSearchFiles,
	active,
	files,
	fileChanged,
	fileResult,
	changed,
	notRepo,
	cwd,
	workspaceRoot,
	send,
	onPreview,
	workspaceProjects,
	toolbarHost,
}: FilesPanelProps) {
	const t = useT();
	const [selection, setSelection] = useState<{ cwd: string; path: string }>();
	const location = selectedPath ? workspaceFilePath(cwd, selectedPath) : null;
	const currentPath = location?.outside ? undefined : location?.relativePath ?? (selection?.cwd === cwd ? selection.path : undefined);
	const workspaceGuidePath = workspaceRoot ? workspaceFilePath(workspaceRoot, "AGENTS.md").fullPath : null;
	const [rootOpen, setRootOpen] = useState(true);
	useEffect(() => setRootOpen(true), [cwd]);
	const [creating, setCreating] = useState(false);
	useEffect(() => setCreating(false), [cwd, active]);
	const [directories, setDirectories] = useState<Record<string, FileListing>>({});
	const [expanded, setExpanded] = useState<Set<string>>(new Set());
	const { fileBadges, folderBadges } = useMemo(() => {
		const filesMap = new Map<string, "A" | "M">();
		const foldersMap = new Map<string, "A" | "M">();
		for (const { path, x, y } of changed) {
			if (x === "D" || y === "D") continue;
			const kind: "A" | "M" = x === "A" || y === "A" || x === "?" ? "A" : "M";
			filesMap.set(path, kind);
			const parts = path.split("/");
			for (let i = 1; i < parts.length; i++) {
				const dirPath = parts.slice(0, i).join("/");
				const existing = foldersMap.get(dirPath);
				if (!existing || kind === "M") foldersMap.set(dirPath, kind);
			}
		}
		return { fileBadges: filesMap, folderBadges: foldersMap };
	}, [changed]);
	const [showHidden, setShowHidden] = useState(false);
	const [controlsOpen, setControlsOpen] = useState(false);
	const controlsRef = useRef<HTMLDivElement>(null);
	useEffect(() => {
		if (!controlsOpen) return;
		const closeOutside = (event: PointerEvent) => { if (!controlsRef.current?.contains(event.target as Node)) setControlsOpen(false); };
		const closeEscape = (event: KeyboardEvent) => {
			if (event.key !== "Escape") return;
			event.preventDefault();
			setControlsOpen(false);
			if (controlsRef.current?.contains(document.activeElement)) controlsRef.current.querySelector("button")?.focus();
		};
		document.addEventListener("pointerdown", closeOutside, true);
		document.addEventListener("keydown", closeEscape);
		return () => { document.removeEventListener("pointerdown", closeOutside, true); document.removeEventListener("keydown", closeEscape); };
	}, [controlsOpen]);

	const owner = useRef(cwd);
	const seenFiles = useRef<FileListing | null>(null);
	const queue = useRef<string[]>([]);
	const pending = useRef<string | null>(null);
	const expandedRef = useRef(expanded);
	expandedRef.current = expanded;

	const pump = useCallback(() => {
		if (!active || pending.current !== null) return;
		const path = queue.current.shift();
		if (path === undefined) return;
		pending.current = path;
		if (!send({ type: "list_files", path: path || undefined })) pending.current = null;
	}, [active, send]);

	const request = useCallback((path: string) => {
		if (pending.current !== path && !queue.current.includes(path)) queue.current.push(path);
		pump();
	}, [pump]);

	useEffect(() => {
		if (owner.current !== cwd) {
			owner.current = cwd;
			seenFiles.current = files;
			queue.current = [];
			pending.current = null;
			setDirectories({});
			setExpanded(new Set());
		}
		if (!active || !cwd) return;
		request("");
		const timer = setInterval(() => {
			if (document.visibilityState === "hidden") return;
			pending.current = null;
			request("");
			for (const path of expandedRef.current) request(path);
		}, 10000);
		return () => clearInterval(timer);
	}, [active, cwd, request]);

	useEffect(() => {
		if (!files || files === seenFiles.current || owner.current !== cwd) return;
		seenFiles.current = files;
		setDirectories((previous) => ({ ...previous, [files.path]: files }));
		if (pending.current === files.path) pending.current = null;
		pump();
	}, [files, cwd, pump]);

	useEffect(() => {
		if (active && fileChanged) request(fileChanged.path);
	}, [active, fileChanged, request]);

	const revealPath = location?.outside ? undefined : location?.relativePath;
	useEffect(() => {
		if (!active || !revealPath) return;
		const parts = revealPath.split("/");
		setRootOpen(true);
		if (parts.some(part => part.startsWith("."))) setShowHidden(true);
		const parents = parts.slice(0, -1).map((_, index) => parts.slice(0, index + 1).join("/"));
		const missing = parents.filter(path => !expandedRef.current.has(path));
		if (!missing.length) return;
		setExpanded(previous => new Set([...previous, ...missing]));
		for (const path of missing) request(path);
	}, [active, revealPath, request]);

	const revealedRef = useRef<string | undefined>(undefined);
	const reveal = useCallback((node: HTMLButtonElement | null) => {
		if (!node || !revealPath || revealedRef.current === revealPath) return;
		revealedRef.current = revealPath;
		node.scrollIntoView({ block: "nearest", inline: "nearest" });
	}, [revealPath]);
	useEffect(() => {
		if (!revealPath) revealedRef.current = undefined;
	}, [revealPath]);

	const refreshFiles = () => {
		pending.current = null;
		request("");
		for (const path of expandedRef.current) request(path);
	};

	const collapseAll = () => {
		setExpanded(new Set());
	};

	const toggle = (path: string) => {
		setExpanded((previous) => {
			const next = new Set(previous);
			if (next.has(path)) next.delete(path); else next.add(path);
			return next;
		});
		if (!expanded.has(path)) request(path);
	};

	const directoryEntries = (path: string) => directories[path]?.entries ?? [];
	const renderEntry = (entry: FileEntry, depth: number, entryCwd = cwd) => {
		const dir = entry.type === "dir";
		const open = expanded.has(entry.path);
		const changeKind = dir ? undefined : fileBadges.get(entry.path);
		const folderChangeKind = dir ? folderBadges.get(entry.path) : undefined;
		if (!showHidden && entry.name.startsWith(".")) return null;
		const isCurrent = entryCwd === cwd
			? entry.path === currentPath
			: entry.path === selectedPath || (selection?.cwd === entryCwd && selection.path === entry.path);
		const excluded = dir && isExcludedFolderName(entry.name);
		return <div key={entry.path} role="treeitem" aria-selected={isCurrent} aria-expanded={dir ? open : undefined}>
			<div className={`file-item ${dir ? "dir" : "file"}${isCurrent ? " selected" : ""}${excluded ? " is-excluded" : ""}`} style={{ paddingLeft: 4 + depth * 16 }}>
				<button
					type="button"
					ref={entry.path === revealPath ? reveal : undefined}
					aria-current={isCurrent ? "page" : undefined}
					data-tree-node={entry.path}
					className={dir ? "file-dir-main" : "file-name"}
					title={entry.path}
					onClick={() => {
						setSelection({ cwd: entryCwd, path: entry.path });
						if (dir) toggle(entry.path);
						else onPreview(entry.path, entry.name, entryCwd);
					}}
				>
					<span className={`tree-caret ${open ? "open" : ""}`}>{dir && <FiChevronRight />}</span>
					{dir ? <FolderTreeIcon name={entry.name} /> : <FileTreeIcon name={entry.name} />}
					<span className={dir ? "file-name" : "file-name-text"}>{entry.name}</span>
				</button>
				{folderChangeKind && <span className={`tree-folder-dot ${folderChangeKind.toLowerCase()}`} aria-hidden="true" title={folderChangeKind === "A" ? "Added" : "Modified"} />}
				{changeKind && <span className={`tree-change-badge ${changeKind.toLowerCase()}`} title={changeKind === "A" ? "Added" : "Modified"}>{changeKind}</span>}
			</div>
			{dir && open && <div role="group">{directories[entry.path] ? renderDirectory(entry.path, depth + 1) : <div className="tree-loading">{t("loading")}</div>}</div>}
		</div>;
	};

	const renderDirectory = (path: string, depth: number): ReactNode => <>
		{directories[path]?.error ? <div className="tree-directory-error" role="status" title={directories[path].error?.message}>
			<span>{t(directories[path].error?.code === "missing" ? "directoryMissing" : directories[path].error?.code === "denied" ? "directoryDenied" : directories[path].error?.code === "not_directory" ? "directoryNotFolder" : "directoryUnavailable")}</span>
			{!path && <span>{t("directoryChooseProject")}</span>}
			<button type="button" onClick={() => request(path)}>{t("refreshWorkspaceFiles")}</button>
		</div> : directoryEntries(path).map(entry => renderEntry(entry, depth))}
		{directories[path]?.truncated && <div className="panel-empty files-truncated">{t("filesTruncated")}</div>}
	</>;

	const hiddenRootEntries = directoryEntries("").filter(entry => entry.name.startsWith("."));
	const fallbackRootName = cwd.replace(/[\\/]+$/, "").split(/[\\/]/).at(-1) || cwd;
	const projectRoots: Array<WorkspaceTreeProject | { path: string; name: string; active: true; pending: false }> = useMemo(() => {
		if (workspaceProjects !== undefined) {
			return workspaceProjects;
		}
		return cwd ? [{ path: cwd, name: fallbackRootName, active: true, pending: false }] : [];
	}, [workspaceProjects, cwd, fallbackRootName]);

	const toolbarActions = (
		<div className={`tree-root-actions winc-tree-actions${controlsOpen || creating ? " is-open" : ""}`}>
			<button type="button" className="tree-menu-trigger" aria-label={t("newWorkspaceFile")} title={t("newWorkspaceFile")}
				disabled={!cwd} onClick={() => setCreating(value => !value)}><FiFilePlus /></button>
			<button type="button" className="tree-menu-trigger" aria-label={t("refreshWorkspaceFiles")} title={t("refreshWorkspaceFiles")}
				onClick={refreshFiles}><FiRefreshCw /></button>
			<button type="button" className="tree-menu-trigger" aria-label={t("collapseAllFolders")} title={t("collapseAllFolders")}
				onClick={collapseAll}><FiChevronsUp /></button>
			<button type="button" className={`tree-menu-trigger${showHidden ? " active" : ""}`} aria-label={t("showHiddenFiles")} title={t("showHiddenFiles")}
				aria-pressed={showHidden} onClick={() => setShowHidden(value => !value)}>{showHidden ? <FiEye /> : <FiEyeOff />}</button>
			<div className="tree-controls" ref={controlsRef}>
				<button type="button" className="tree-menu-trigger" aria-label={t("more")} title={t("more")} aria-expanded={controlsOpen}
					onClick={() => setControlsOpen(value => !value)}><FiMoreHorizontal /></button>
				{controlsOpen && <div className="tree-controls-menu">
					{onReview && <FileReview notRepo={notRepo} onOpen={() => { setControlsOpen(false); onReview(); }} />}
					<button type="button" className="tree-hidden-toggle" role="switch" aria-checked={showHidden} onClick={() => setShowHidden(value => !value)}>
						<span>{t("showHiddenFiles")}</span><span className="tree-switch-track" />
					</button>
				</div>}
			</div>
		</div>
	);

	return (
		<aside className="panel panel-files workspace-file-panel">
			{toolbarHost ? createPortal(toolbarActions, toolbarHost) : null}
			<div className="right-files-pane" role="region" aria-label={t("workspaceFiles")}>
				<div className="panel-body" role="tree" aria-label={t("workspaceFiles")} onKeyDown={(event) => {
					const button = (event.target as HTMLElement).closest<HTMLButtonElement>("button[data-tree-node]");
					if (!button) return;
					const path = button.dataset.treeNode!;
					const isDirectory = button.classList.contains("file-dir-main");
					if (path.startsWith("__project__:")) {
						if (event.key === "ArrowRight") { event.preventDefault(); button.click(); return; }
						if (event.key === "ArrowDown" || event.key === "ArrowUp") {
							event.preventDefault();
							const nodes = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>("button[data-tree-node]"));
							nodes[nodes.indexOf(button) + (event.key === "ArrowDown" ? 1 : -1)]?.focus();
						}
						return;
					}
					if (path === "") {
						if (event.key === "ArrowLeft" || event.key === "ArrowRight") { event.preventDefault(); setRootOpen(event.key === "ArrowRight"); return; }
					}
					if (event.key === "ArrowRight" && isDirectory && !expanded.has(path)) { event.preventDefault(); toggle(path); }
					if (event.key === "ArrowLeft") {
						event.preventDefault();
						if (isDirectory && expanded.has(path)) toggle(path);
						else {
							const parent = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
							Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>("button[data-tree-node]")).find((node) => node.dataset.treeNode === parent)?.focus();
						}
					}
					if (event.key === "ArrowDown" || event.key === "ArrowUp") {
						event.preventDefault();
						const nodes = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>("button[data-tree-node]"));
						nodes[nodes.indexOf(button) + (event.key === "ArrowDown" ? 1 : -1)]?.focus();
					}
				}}>
					{projectRoots.map(proj => {
						const managed = "contextMenuKey" in proj;
						const expandedRoot = proj.active && rootOpen;
						return (
							<div key={proj.path} role="treeitem" aria-expanded={expandedRoot} className="tree-project-group">
								<div
									className="tree-root-row lp-row project-row"
									onMouseLeave={managed ? proj.onMouseLeave : undefined}
								>
									<button
										type="button"
										className={`tree-root file-dir-main project-item${proj.active ? " active" : ""}${proj.pending ? " pending" : ""}`}
										data-tree-node={proj.active ? "" : `__project__:${proj.path}`}
										aria-current={proj.active ? "true" : undefined}
										data-context-menu-key={managed ? proj.contextMenuKey : undefined}
										aria-haspopup={managed ? "menu" : undefined}
										title={proj.path}
										onContextMenu={managed ? proj.onContextMenu : undefined}
										onKeyDown={managed ? proj.onContextKeyDown : undefined}
										onClick={() => {
											if (proj.active) setRootOpen(value => !value);
											else if (managed) proj.onSelect();
										}}
									>
										<span className={`tree-caret ${expandedRoot ? "open" : ""}`}><FiChevronRight /></span>
										<FolderTreeIcon name={proj.name} isRoot />
										<strong className="project-name">{proj.name}</strong>
									</button>
									{proj.active && !toolbarHost && toolbarActions}
									{managed ? proj.menuZone : null}
								</div>
								{proj.active && creating && <CreateFileForm key={cwd} cwd={cwd} send={send} fileResult={fileResult} onCancel={() => setCreating(false)} onCreated={path => { setCreating(false); refreshFiles(); onPreview(path, path.split("/").at(-1)!); }} />}
								{expandedRoot && <div role="group">
									{directories[""] ? renderDirectory("", 1) : <div className="panel-empty">{t("loading")}</div>}
									{hiddenRootEntries.length > 0 && <div className="tree-aux-group">
										<button type="button" className="tree-hidden-summary" aria-expanded={showHidden} onClick={() => setShowHidden(!showHidden)} title={hiddenRootEntries.map(entry => entry.name).join(", ")}>
											<FiEyeOff aria-hidden="true" />
											{showHidden ? t("collapseHiddenItems") : t("showHiddenCount", { n: hiddenRootEntries.length })}
											{!showHidden && <FiChevronRight aria-hidden="true" />}
										</button>
									</div>}
								</div>}
							</div>
						);
					})}
					{workspaceRoot && workspaceGuidePath && renderEntry({ name: "AGENTS.md", path: workspaceGuidePath, type: "file", kind: "text" }, 0, workspaceRoot)}
				</div>
			</div>
		</aside>
	);
});
