import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { FiX } from "react-icons/fi";
import { useWorkbench, type PushNotice } from "./use-workbench";
import { useWorkspaceScm } from "./use-workspace-scm";
import { ChangesProvider, useChanges } from "./changes-context";
import { useT } from "./i18n";
import { TopBar, editorTabKey } from "./components/TopBar";
import { LeftPanel } from "./components/LeftPanel";
import { FilesPanel } from "./components/FilesPanel";
import { CodeWorkspace } from "./components/CodeWorkspace";
import { FilePreviewContent, type FileNavigationGuard, type PreviewFile } from "./components/FilePreview";
import type { ReferencesState } from "./components/ReferencesPanel";
import type { PythonRunRequest } from "./components/PythonRunPanel";
import { SnowyTerminalPane } from "./components/SnowyTerminalPane";
import { DesktopWindowControls } from "./components/DesktopWindowControls";
import { FooterBar } from "./components/FooterBar";
import { FluidDrawer } from "./components/FluidDrawer";
import { EMPTY_NAV_HISTORY, pushNavigation, stepNavigation, type CodeNavHistoryState, type CodeNavTarget } from "./code-navigation";
import { DoubleShiftDetector } from "./double-shift";
import { resetLanguageApiAvailability, type LanguageLocation } from "./language-client";

const ChangesPanel = lazy(() => import("./components/ChangesPanel").then((m) => ({ default: m.ChangesPanel })));
const SettingsModal = lazy(() => import("./components/SettingsModal").then((m) => ({ default: m.SettingsModal })));
const CodeSearchModal = lazy(() => import("./components/CodeSearchModal").then((m) => ({ default: m.CodeSearchModal })));
const ReferencesPanel = lazy(() => import("./components/ReferencesPanel").then((m) => ({ default: m.ReferencesPanel })));
const PythonRunPanel = lazy(() => import("./components/PythonRunPanel").then((m) => ({ default: m.PythonRunPanel })));
const WidgetStudio = lazy(() => import("./components/WidgetStudio").then((m) => ({ default: m.WidgetStudio })));

const LEFT_COLLAPSED_KEY = "pi-left-collapsed";
const TERMINAL_OPEN_KEY = "pi-right-terminal-open";
const TERMINAL_WIDTH_KEY = "pi-right-terminal-width";

function readBool(key: string, fallback: boolean): boolean {
	try {
		const raw = localStorage.getItem(key);
		return raw === null ? fallback : raw === "true";
	} catch {
		return fallback;
	}
}

function readNum(key: string, fallback: number, min: number, max: number): number {
	try {
		const raw = localStorage.getItem(key);
		if (raw === null) return fallback;
		const parsed = Number(raw);
		return Number.isFinite(parsed) ? Math.max(min, Math.min(max, parsed)) : fallback;
	} catch {
		return fallback;
	}
}

function ReviewGate({
	cwd,
	ready,
	scm,
	workbench,
	send,
	onTerminal,
	onRefresh,
}: {
	cwd: string;
	ready: boolean;
	scm: ReturnType<typeof useWorkspaceScm>;
	workbench: ReturnType<typeof useWorkbench>["workbench"];
	send: ReturnType<typeof useWorkbench>["send"];
	onTerminal: () => void;
	onRefresh: () => void;
}) {
	const changes = useChanges();
	if (!changes?.open) return null;
	return (
		<ChangesPanel
			cwd={cwd}
			ready={ready}
			refresh={onRefresh}
			onTerminal={onTerminal}
			results={workbench.scmPanelResults}
			send={send}
			data={workbench.scmDiffData}
			notRepo={!scm.loaded || scm.notRepo}
			branch={scm.branch}
			defaultBase={scm.base}
			branches={scm.branches}
			dirty={workbench.scmDirty}
			chatVisible={false}
		/>
	);
}

interface WorkbenchInnerProps {
	workbench: ReturnType<typeof useWorkbench>["workbench"];
	send: ReturnType<typeof useWorkbench>["send"];
	dismissNotice: ReturnType<typeof useWorkbench>["dismissNotice"];
	pushNotice: PushNotice;
	terminal: ReturnType<typeof useWorkbench>["terminal"];
	cwd: string;
}

function WorkbenchInner({ workbench, send, dismissNotice, pushNotice, terminal, cwd }: WorkbenchInnerProps) {
	const t = useT();
	const changes = useChanges();
	const reviewOpen = !!changes?.open;

	const [vw, setVw] = useState(() => window.innerWidth);
	useEffect(() => {
		const onResize = () => setVw(window.innerWidth);
		window.addEventListener("resize", onResize);
		return () => window.removeEventListener("resize", onResize);
	}, []);

	const [leftCollapsed, setLeftCollapsed] = useState(() => readBool(LEFT_COLLAPSED_KEY, false));
	const [terminalOpen, setTerminalOpen] = useState(() => readBool(TERMINAL_OPEN_KEY, true));
	const [terminalWidth, setTerminalWidth] = useState(() => readNum(TERMINAL_WIDTH_KEY, 440, 320, 760));
	const [mobileDrawerOpen, setMobileDrawerOpen] = useState(false);
	const [searchOpen, setSearchOpen] = useState(false);
	const [sideSearchOpen, setSideSearchOpen] = useState(false);
	const [settingsOpen, setSettingsOpen] = useState(false);
	const [widgetsOpen, setWidgetsOpen] = useState(false);
	const [widgetsLoaded, setWidgetsLoaded] = useState(false);

	const [recentFiles, setRecentFiles] = useState<{ cwd: string; projectName: string; path: string; name: string }[]>([]);
	const [openTabs, setOpenTabs] = useState<PreviewFile[]>([]);
	const [activeTabKey, setActiveTabKey] = useState<string | null>(null);
	const [activeTabDirty, setActiveTabDirty] = useState(false);
	const [topbarFileHost, setTopbarFileHost] = useState<HTMLDivElement | null>(null);
	const [revealRequest, setRevealRequest] = useState<{ key: string; line: number; col?: number; seq: number } | null>(null);
	const [referencesState, setReferencesState] = useState<ReferencesState | null>(null);
	const [pythonRunRequest, setPythonRunRequest] = useState<PythonRunRequest | null>(null);

	const activeTab = useMemo(
		() => (activeTabKey ? openTabs.find((tab) => editorTabKey(tab) === activeTabKey) ?? null : null),
		[openTabs, activeTabKey],
	);

	const [navState, setNavState] = useState<CodeNavHistoryState>(EMPTY_NAV_HISTORY);
	const previewGuard = useRef<FileNavigationGuard | null>(null);
	const revealSeq = useRef(0);
	const pythonRunSeq = useRef(0);
	const activeCursorRef = useRef<{ key: string; line: number; col: number } | null>(null);
	const workspaceRoot = workbench.state?.workspaceRoot ?? null;
	const workspaceScope = workspaceRoot || cwd;
	const prevScope = useRef(workspaceScope);

	// Reset LSP availability when WS reconnects so upgraded/restarted servers are detected.
	useEffect(() => {
		if (workbench.status === "open") resetLanguageApiAvailability();
	}, [workbench.status]);

	// Preserve open tabs, recent files, and navigation history when switching across member projects
	// of the SAME Workspace; only reset when switching to a different Workspace or standalone folder.
	useEffect(() => {
		if (prevScope.current === workspaceScope) return;
		prevScope.current = workspaceScope;
		setRecentFiles([]);
		setOpenTabs([]);
		setActiveTabKey(null);
		setActiveTabDirty(false);
		setReferencesState(null);
		setPythonRunRequest(null);
		setSideSearchOpen(false);
		setWidgetsOpen(false);
		setWidgetsLoaded(false);
		setNavState(EMPTY_NAV_HISTORY);
		activeCursorRef.current = null;
	}, [workspaceScope]);

	const toggleLeftCollapsed = useCallback(() => {
		if (vw < 1180) {
			setMobileDrawerOpen((v) => !v);
			return;
		}
		setLeftCollapsed((prev) => {
			const next = !prev;
			try { localStorage.setItem(LEFT_COLLAPSED_KEY, String(next)); } catch { /* ignore */ }
			return next;
		});
	}, [vw]);

	const toggleTerminal = useCallback(() => {
		setTerminalOpen((prev) => {
			const next = !prev;
			try { localStorage.setItem(TERMINAL_OPEN_KEY, String(next)); } catch { /* ignore */ }
			return next;
		});
	}, []);

	const closeReview = useCallback(() => {
		if (changes?.open) changes.set({ open: false });
	}, [changes]);

	const toggleReview = useCallback(() => {
		if (!changes) return;
		setWidgetsOpen(false);
		changes.set({ open: !changes.open, scope: changes.scope === "turn" ? "work" : changes.scope });
	}, [changes]);

	const toggleWidgets = useCallback(() => {
		if (!widgetsOpen) closeReview();
		setWidgetsLoaded(true);
		setWidgetsOpen(!widgetsOpen);
	}, [widgetsOpen, closeReview]);

	const workspaceScm = useWorkspaceScm(cwd, workbench.ready, workbench.scmDirty, workbench.scmData, send);

	const guardRun = useCallback((action: () => void) => {
		if (previewGuard.current) previewGuard.current(action);
		else action();
	}, []);

	const rememberRecent = useCallback((file: PreviewFile) => {
		if (file.external || file.evidence) return;
		const projectName = file.cwd.replace(/[\\/]+$/, "").split(/[\\/]/).at(-1) || file.cwd;
		setRecentFiles((prev) => [
			{ cwd: file.cwd, projectName, path: file.path, name: file.name },
			...prev.filter((item) => !(item.cwd === file.cwd && item.path === file.path)),
		].slice(0, 12));
	}, []);

	const alignProjectCwd = useCallback((targetCwd: string) => {
		if (!targetCwd || targetCwd === cwd || (workspaceRoot && targetCwd === workspaceRoot)) return;
		send({ type: "set_cwd", path: targetCwd, source: "ui", ...(workspaceRoot ? { workspaceRoot } : {}) });
	}, [cwd, workspaceRoot, send]);

	const currentOriginTarget = useCallback((): CodeNavTarget | null => {
		if (!activeTab) return null;
		const key = editorTabKey(activeTab);
		const cursor = activeCursorRef.current?.key === key ? activeCursorRef.current : { line: 1, col: 1 };
		return activeTab.external
			? { kind: "external", cwd: activeTab.cwd, token: activeTab.external.token, displayPath: activeTab.external.displayPath, name: activeTab.name, line: cursor.line, col: cursor.col }
			: { kind: "workspace", cwd: activeTab.cwd, path: activeTab.path, name: activeTab.name, line: cursor.line, col: cursor.col };
	}, [activeTab]);

	const activateFileTab = useCallback((file: PreviewFile) => {
		const key = editorTabKey(file);
		setOpenTabs((prev) => (prev.some((item) => editorTabKey(item) === key) ? prev : [...prev, file]));
		setActiveTabKey(key);
		setActiveTabDirty(false);
		setWidgetsOpen(false);
		closeReview();
	}, [closeReview]);

	const openPreview = useCallback((path: string, name: string, line?: number, col?: number, fileCwd?: string) => {
		const targetCwd = fileCwd ?? cwd;
		if (!targetCwd) return;
		const nextFile: PreviewFile = { cwd: targetCwd, path, name };
		const nextKey = editorTabKey(nextFile);
		const doOpen = () => {
			if (!activeTab || editorTabKey(activeTab) !== nextKey) {
				const originTarget = currentOriginTarget();
				const destTarget: CodeNavTarget = { kind: "workspace", cwd: targetCwd, path, name, line: line ?? 1, col: col ?? 1 };
				setNavState((prev) => pushNavigation(prev, originTarget, destTarget, { replaceSameFileOrigin: true }));
			}
			alignProjectCwd(targetCwd);
			rememberRecent(nextFile);
			activateFileTab(nextFile);
			if (line !== undefined) {
				setRevealRequest({ key: nextKey, line, col: col ?? 1, seq: ++revealSeq.current });
			}
		};
		if (activeTab && editorTabKey(activeTab) !== nextKey) guardRun(doOpen);
		else doOpen();
	}, [cwd, activeTab, currentOriginTarget, alignProjectCwd, guardRun, rememberRecent, activateFileTab]);

	const openLocation = useCallback((location: LanguageLocation, origin?: { line: number; col: number }, targetCwdOverride?: string) => {
		const targetCwd = targetCwdOverride ?? cwd;
		if (!targetCwd) return;
		const originTarget: CodeNavTarget | null = activeTab && origin
			? (activeTab.external
				? { kind: "external", cwd: activeTab.cwd, token: activeTab.external.token, displayPath: activeTab.external.displayPath, name: activeTab.name, line: origin.line, col: origin.col }
				: { kind: "workspace", cwd: activeTab.cwd, path: activeTab.path, name: activeTab.name, line: origin.line, col: origin.col })
			: currentOriginTarget();
		const destTarget: CodeNavTarget = location.kind === "external"
			? { kind: "external", cwd: targetCwd, token: location.token, displayPath: location.displayPath, name: location.displayPath.split("/").at(-1) || location.displayPath, line: location.line, col: location.col }
			: { kind: "workspace", cwd: targetCwd, path: location.path, name: location.path.split("/").at(-1) || location.path, line: location.line, col: location.col };
		setNavState((prev) => pushNavigation(prev, originTarget, destTarget, origin ? undefined : { replaceSameFileOrigin: true }));

		const nextFile: PreviewFile = location.kind === "external"
			? { cwd: targetCwd, path: location.displayPath, name: destTarget.name, external: { token: location.token, displayPath: location.displayPath } }
			: { cwd: targetCwd, path: location.path, name: destTarget.name };
		const nextKey = editorTabKey(nextFile);
		const doOpen = () => {
			alignProjectCwd(targetCwd);
			rememberRecent(nextFile);
			activateFileTab(nextFile);
			setRevealRequest({ key: nextKey, line: location.line, col: location.col, seq: ++revealSeq.current });
		};
		if (activeTab && editorTabKey(activeTab) !== nextKey) guardRun(doOpen);
		else doOpen();
	}, [cwd, activeTab, currentOriginTarget, alignProjectCwd, guardRun, rememberRecent, activateFileTab]);

	const navigateHistory = useCallback((direction: "back" | "forward") => {
		const { next, target } = stepNavigation(navState, direction === "back" ? -1 : 1);
		if (!target || !cwd) return;
		setNavState(next);
		const nextFile: PreviewFile = target.kind === "external"
			? { cwd: target.cwd, path: target.displayPath, name: target.name, external: { token: target.token, displayPath: target.displayPath } }
			: { cwd: target.cwd, path: target.path, name: target.name };
		const nextKey = editorTabKey(nextFile);
		const doOpen = () => {
			alignProjectCwd(target.cwd);
			rememberRecent(nextFile);
			activateFileTab(nextFile);
			setRevealRequest({ key: nextKey, line: target.line, col: target.col, seq: ++revealSeq.current });
		};
		if (activeTab && editorTabKey(activeTab) !== nextKey) guardRun(doOpen);
		else doOpen();
	}, [navState, cwd, activeTab, alignProjectCwd, guardRun, rememberRecent, activateFileTab]);

	const selectTab = useCallback((tab: PreviewFile) => {
		const key = editorTabKey(tab);
		if (!reviewOpen && activeTabKey === key) return;
		const doSelect = () => {
			if (activeTab && editorTabKey(activeTab) !== key) {
				const originTarget = currentOriginTarget();
				const destTarget: CodeNavTarget = tab.external
					? { kind: "external", cwd: tab.cwd, token: tab.external.token, displayPath: tab.external.displayPath, name: tab.name, line: 1, col: 1 }
					: { kind: "workspace", cwd: tab.cwd, path: tab.path, name: tab.name, line: 1, col: 1 };
				setNavState((prev) => pushNavigation(prev, originTarget, destTarget, { replaceSameFileOrigin: true }));
			}
			alignProjectCwd(tab.cwd);
			rememberRecent(tab);
			activateFileTab(tab);
		};
		if (activeTab && editorTabKey(activeTab) !== key) guardRun(doSelect);
		else doSelect();
	}, [reviewOpen, activeTabKey, activeTab, currentOriginTarget, alignProjectCwd, guardRun, rememberRecent, activateFileTab]);

	const closeTab = useCallback((tab: PreviewFile) => {
		const key = editorTabKey(tab);
		const isClosingActive = activeTabKey === key;
		const doClose = () => {
			setOpenTabs((prev) => {
				const idx = prev.findIndex((item) => editorTabKey(item) === key);
				if (idx < 0) return prev;
				const nextTabs = [...prev.slice(0, idx), ...prev.slice(idx + 1)];
				if (isClosingActive) {
					const fallback = nextTabs[idx - 1] ?? nextTabs[idx] ?? null;
					setActiveTabKey(fallback ? editorTabKey(fallback) : null);
					setActiveTabDirty(false);
				}
				return nextTabs;
			});
		};
		if (isClosingActive) guardRun(doClose);
		else doClose();
	}, [activeTabKey, guardRun]);

	const closeActiveFile = useCallback(() => {
		if (!activeTab) return;
		closeTab(activeTab);
	}, [activeTab, closeTab]);

	const handleRunPython = useCallback((path: string, name: string) => {
		setPythonRunRequest({ path, name, seq: ++pythonRunSeq.current });
	}, []);

	const handleRunInTerminal = useCallback((command: string) => {
		setTerminalOpen(true);
		try { localStorage.setItem(TERMINAL_OPEN_KEY, "true"); } catch { /* ignore */ }
		const activeWorkspaceId = workbench.state?.workspaceId ?? "";
		const activeTerm = workbench.terminals.find((tm) => tm.running && (!activeWorkspaceId || tm.workspaceId === activeWorkspaceId));
		if (activeTerm) {
			send({ type: "terminal_input", terminalId: activeTerm.id, workspaceId: activeTerm.workspaceId, data: `${command}\n` });
		}
	}, [workbench.state?.workspaceId, workbench.terminals, send]);

	// Listen for `open-tool-file` events emitted by ChangesPanel / Review file links.
	useEffect(() => {
		const onOpenToolFile = (event: Event) => {
			const detail = (event as CustomEvent<{ path?: string; line?: number }>).detail;
			if (!detail?.path) return;
			const name = detail.path.split(/[\\/]/).at(-1) || detail.path;
			openPreview(detail.path, name, detail.line);
		};
		window.addEventListener("lite-ide:open-tool-file", onOpenToolFile);
		return () => window.removeEventListener("lite-ide:open-tool-file", onOpenToolFile);
	}, [openPreview]);

	// Global keyboard & mouse shortcuts (capture phase so CodeMirror doesn't swallow IDEA Back/Forward/Save/Search Everywhere).
	useEffect(() => {
		let lastWheelNavAt = 0;
		const doubleShift = new DoubleShiftDetector();
		const onKey = (event: KeyboardEvent) => {
			if (event.isComposing) {
				doubleShift.cancel();
				return;
			}
			if (doubleShift.keydown({
				key: event.key,
				ctrlKey: event.ctrlKey,
				metaKey: event.metaKey,
				altKey: event.altKey,
				repeat: event.repeat,
				isComposing: event.isComposing,
				now: event.timeStamp || performance.now(),
			})) {
				return;
			}
			const mod = event.metaKey || event.ctrlKey;
			if (mod && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "s") {
				const target = event.target instanceof Element ? event.target : null;
				if (!target?.closest(".xterm, .cs-modal, .ide-settings-modal, dialog")) {
					event.preventDefault();
					window.dispatchEvent(new CustomEvent("lite-ide:save-active-file"));
				}
				return;
			}
			if (mod && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "p") {
				event.preventDefault();
				setSearchOpen(true);
				return;
			}
			if (mod && !event.altKey && event.shiftKey && event.key.toLowerCase() === "f") {
				event.preventDefault();
				if (leftCollapsed) toggleLeftCollapsed();
				setMobileDrawerOpen(true);
				setSideSearchOpen(true);
				return;
			}
			if (mod && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "b") {
				event.preventDefault();
				toggleLeftCollapsed();
				return;
			}
			const isBack =
				(event.ctrlKey && event.metaKey && !event.altKey && !event.shiftKey && event.key === "ArrowLeft") ||
				(event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey && event.key === "[") ||
				(event.metaKey && event.altKey && !event.ctrlKey && !event.shiftKey && event.key === "ArrowLeft") ||
				(event.ctrlKey && event.altKey && !event.metaKey && !event.shiftKey && event.key === "ArrowLeft") ||
				(event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey && event.key === "-");
			if (isBack) {
				event.preventDefault();
				event.stopPropagation();
				navigateHistory("back");
				return;
			}
			const isForward =
				(event.ctrlKey && event.metaKey && !event.altKey && !event.shiftKey && event.key === "ArrowRight") ||
				(event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey && event.key === "]") ||
				(event.metaKey && event.altKey && !event.ctrlKey && !event.shiftKey && event.key === "ArrowRight") ||
				(event.ctrlKey && event.altKey && !event.metaKey && !event.shiftKey && event.key === "ArrowRight") ||
				(event.ctrlKey && event.shiftKey && !event.metaKey && !event.altKey && (event.key === "-" || event.key === "_"));
			if (isForward) {
				event.preventDefault();
				event.stopPropagation();
				navigateHistory("forward");
			}
		};
		const onKeyUp = (event: KeyboardEvent) => {
			if (doubleShift.keyup({
				key: event.key,
				ctrlKey: event.ctrlKey,
				metaKey: event.metaKey,
				altKey: event.altKey,
				isComposing: event.isComposing,
				now: event.timeStamp || performance.now(),
			})) {
				event.preventDefault();
				setSearchOpen(true);
				requestAnimationFrame(() => document.querySelector<HTMLInputElement>(".cs-modal .cs-head input")?.focus());
			}
		};
		const cancelShift = () => doubleShift.cancel();
		const onMouseUp = (event: MouseEvent) => {
			if (event.button === 3) {
				event.preventDefault();
				navigateHistory("back");
			} else if (event.button === 4) {
				event.preventDefault();
				navigateHistory("forward");
			}
		};
		const onWheel = (event: WheelEvent) => {
			doubleShift.cancel();
			if (!event.ctrlKey || !event.metaKey || event.altKey || event.shiftKey) return;
			if (Math.abs(event.deltaX) <= Math.abs(event.deltaY) || Math.abs(event.deltaX) < 16) return;
			event.preventDefault();
			const now = Date.now();
			if (now - lastWheelNavAt < 350) return;
			lastWheelNavAt = now;
			navigateHistory(event.deltaX < 0 ? "back" : "forward");
		};
		window.addEventListener("keydown", onKey, true);
		window.addEventListener("keyup", onKeyUp, true);
		window.addEventListener("pointerdown", cancelShift, true);
		window.addEventListener("blur", cancelShift);
		window.addEventListener("mouseup", onMouseUp, true);
		window.addEventListener("wheel", onWheel, { capture: true, passive: false });
		return () => {
			window.removeEventListener("keydown", onKey, true);
			window.removeEventListener("keyup", onKeyUp, true);
			window.removeEventListener("pointerdown", cancelShift, true);
			window.removeEventListener("blur", cancelShift);
			window.removeEventListener("mouseup", onMouseUp, true);
			window.removeEventListener("wheel", onWheel, true);
		};
	}, [leftCollapsed, toggleLeftCollapsed, navigateHistory]);

	// Drag resize handle for the right snowy terminal pane.
	const startResizeTerminal = (event: React.PointerEvent<HTMLDivElement>) => {
		event.preventDefault();
		const startX = event.clientX;
		const startWidth = terminalWidth;
		const onMove = (e: PointerEvent) => {
			const next = Math.max(320, Math.min(Math.min(760, Math.floor(window.innerWidth * 0.55)), startWidth + (startX - e.clientX)));
			setTerminalWidth(next);
		};
		const onUp = () => {
			window.removeEventListener("pointermove", onMove);
			window.removeEventListener("pointerup", onUp);
			try { localStorage.setItem(TERMINAL_WIDTH_KEY, String(terminalWidth)); } catch { /* ignore */ }
		};
		window.addEventListener("pointermove", onMove);
		window.addEventListener("pointerup", onUp);
	};

	const leftOverlay = vw < 1180;
	const singlePane = vw < 960 || (widgetsOpen && vw <= 1180);
	const hasWorkspaceProjects = !!workbench.projectWorkspaces?.workspaces.some((w) => w.paths.length > 0);
	const rawProjectName = cwd.replace(/[\\/]+$/, "").split(/[\\/]/).at(-1) || cwd;
	const projectName = hasWorkspaceProjects && rawProjectName && rawProjectName !== "/" ? rawProjectName : "Lite IDE";
	const activeWorkspaceName = useMemo(() => {
		if (!workspaceRoot || !workbench.projectWorkspaces) return undefined;
		return workbench.projectWorkspaces.workspaces.find((w) => w.root === workspaceRoot)?.name;
	}, [workspaceRoot, workbench.projectWorkspaces]);
	const activeFilePath = activeTab && !activeTab.external ? activeTab.path : undefined;
	const refreshScm = useCallback(() => {
		send({ type: "scm_status", reqId: 1 });
	}, [send]);

	const showEditorSidebarToggle = leftOverlay || leftCollapsed;

	return (
		<div
			className={`app design-workspace ide-workbench-root winc-shell${leftOverlay ? " left-overlay" : ""}${singlePane ? " single-pane-mode" : ""}`}
			onPointerDownCapture={(event) => {
				const menu = event.currentTarget.querySelector<HTMLDetailsElement>(".fp-more[open]");
				if (menu && !menu.contains(event.target as Node)) menu.open = false;
			}}
			onKeyDown={(event) => {
				if (event.key !== "Escape" || event.defaultPrevented || event.nativeEvent.isComposing) return;
				const menu = event.currentTarget.querySelector<HTMLDetailsElement>(".fp-more[open]");
				if (menu) {
					event.preventDefault();
					menu.open = false;
					menu.querySelector("summary")?.focus({ preventScroll: true });
				}
			}}
		>
			{workbench.protocolMismatch && (
				<div className="protocol-banner" role="alert">
					<span>{t("protocolMismatch")}</span>
					<button type="button" onClick={() => location.reload()}>{t("refreshWorkspaceFiles")}</button>
				</div>
			)}

			{workbench.notices.length > 0 && (
				<div className="notices" role="status" aria-live="polite">
					{workbench.notices.map((n) => (
						<div key={n.id} className={`notice notice-${n.level}`}>
							<span className="notice-text">{n.text}</span>
							<button type="button" className="notice-close" aria-label={t("close")} onClick={() => dismissNotice(n.id)}>
								<FiX aria-hidden="true" />
							</button>
						</div>
					))}
				</div>
			)}

			<DesktopWindowControls />

			<div className="ide-shell">
				<FluidDrawer
					side="left"
					open={leftOverlay ? mobileDrawerOpen : true}
					overlay={leftOverlay}
					label={t("workspaceFiles")}
					onOpen={() => setMobileDrawerOpen(true)}
					onClose={() => setMobileDrawerOpen(false)}
					className={`panel-drawer drawer-left ${mobileDrawerOpen ? "open" : ""}`}
				>
					<LeftPanel
						directoryCollapsed={leftOverlay ? false : leftCollapsed}
						onToggleDirectory={toggleLeftCollapsed}
						reviewOpen={reviewOpen}
						changedCount={workspaceScm.files.length}
						onShowFiles={() => { closeReview(); setSideSearchOpen(false); }}
						searchOpen={sideSearchOpen}
						onOpenSearch={() => {
							if (sideSearchOpen) setSideSearchOpen(false);
							else {
								if (leftCollapsed) toggleLeftCollapsed();
								setMobileDrawerOpen(true);
								setSideSearchOpen(true);
							}
						}}
						onCloseSearch={() => setSideSearchOpen(false)}
						onOpenMatch={(path, line, col) => {
							if (leftOverlay) setMobileDrawerOpen(false);
							openPreview(path, path.split("/").at(-1) ?? path, line, col);
						}}
						onToggleReview={toggleReview}
						ready={workbench.ready}
						status={workbench.status}
						cwd={cwd}
						workspaceRoot={workbench.state?.workspaceRoot ?? null}
						projects={workbench.projects}
						projectWorkspaces={workbench.projectWorkspaces}
						projectWorkspaceResult={workbench.projectWorkspaceResult}
						dirBrowse={workbench.dirBrowse}
						send={send}
						active={!leftOverlay || mobileDrawerOpen}
						renderFilesSection={(workspaceTreeProjects, toolbarHost) => (
							<div className="file-list-host" id="agent-files-pane">
								<FilesPanel
									workspaceProjects={workspaceTreeProjects}
									toolbarHost={toolbarHost}
									selectedPath={activeFilePath}
									onSearchFiles={() => {
										if (leftCollapsed) toggleLeftCollapsed();
										setMobileDrawerOpen(true);
										setSideSearchOpen(true);
									}}
									active={workbench.ready && (!leftOverlay || mobileDrawerOpen)}
									send={send}
									files={workbench.files}
									changed={workspaceScm.files}
									notRepo={!workspaceScm.loaded || workspaceScm.notRepo}
									fileChanged={workbench.fileChanged}
									fileResult={workbench.fileResult}
									cwd={cwd}
									workspaceRoot={workbench.state?.workspaceRoot ?? null}
									onPreview={(path, name, fileCwd) => {
										if (leftOverlay) setMobileDrawerOpen(false);
										openPreview(path, name, undefined, undefined, fileCwd);
									}}
								/>
							</div>
						)}
					/>
				</FluidDrawer>

				<div className="ide-main-column">
					<div className={`layout ide-body${singlePane ? " single-pane" : ""}`}>
						<main className="workbench-stage">
							<div className="workbench-stage-primary">
								<TopBar
									projectName={projectName}
									cwd={cwd}
									tabs={openTabs}
									activeTabKey={activeTabKey}
									dirtyTabKey={activeTabDirty ? activeTabKey : null}
									onSelectTab={selectTab}
									onCloseTab={closeTab}
									onFileHeaderHost={setTopbarFileHost}
									showSidebarToggle={showEditorSidebarToggle}
									sidebarCollapsed={leftOverlay ? !mobileDrawerOpen : leftCollapsed}
									onToggleSidebar={toggleLeftCollapsed}
									onOpenSearch={() => setSearchOpen(true)}
									canNavBack={navState.index > 0}
									canNavForward={navState.index >= 0 && navState.index < navState.entries.length - 1}
									onNavBack={() => navigateHistory("back")}
									onNavForward={() => navigateHistory("forward")}
									reviewOpen={reviewOpen}
									onCloseReview={closeReview}
									widgetsOpen={widgetsOpen}
									onCloseWidgets={() => setWidgetsOpen(false)}
								/>

								<div className="winc-editor-body">
									<div className="workbench-document-slot" hidden={widgetsOpen}>
									{reviewOpen ? (
										<Suspense fallback={<div className="fp-empty">{t("loading")}</div>}>
											<ReviewGate
												cwd={cwd}
												ready={workbench.ready}
												scm={workspaceScm}
												workbench={workbench}
												send={send}
												onTerminal={() => setTerminalOpen(true)}
												onRefresh={refreshScm}
											/>
										</Suspense>
									) : (
										<CodeWorkspace
											file={activeTab}
											filesDocked={!leftOverlay && !leftCollapsed}
											onOpenFiles={() => {
												if (leftOverlay) setMobileDrawerOpen(true);
												else if (leftCollapsed) toggleLeftCollapsed();
											}}
											onSearchFiles={() => setSearchOpen(true)}
										>
											{activeTab && (
												<FilePreviewContent
													key={editorTabKey(activeTab)}
													codeWorkspace
													actionsOnly
													onDirtyChange={setActiveTabDirty}
													onCursorMove={(pos) => {
														activeCursorRef.current = { key: editorTabKey(activeTab), ...pos };
													}}
													result={workbench.fileResult}
													guard={previewGuard}
													disabled={!workbench.ready}
													connected={workbench.ready}
													file={activeTab}
													content={workbench.fileContent}
													send={send}
													onClose={closeActiveFile}
													fileChanged={workbench.fileChanged}
													scmChanged={!activeTab.external && workspaceScm.files.some((entry) => entry.path === activeTab.path)}
													scmData={workbench.scmPanelResults.filediff ?? null}
													scmDirty={workbench.scmDirty}
													onOpenLocation={openLocation}
													onShowReferences={setReferencesState}

													revealRequest={revealRequest}
													headerHost={!reviewOpen ? topbarFileHost : null}
													canNavBack={navState.index > 0}
													canNavForward={navState.index >= 0 && navState.index < navState.entries.length - 1}
													onNavBack={() => navigateHistory("back")}
													onNavForward={() => navigateHistory("forward")}
													onRunPython={handleRunPython}
													onReload={refreshScm}
												/>
											)}
										</CodeWorkspace>
									)}
									</div>
									{widgetsLoaded && <div className="workbench-document-slot widget-studio-slot" hidden={!widgetsOpen}>
										<Suspense fallback={<div className="fp-empty">{t("loading")}</div>}>
											<WidgetStudio
												scopeKey={workbench.state?.workspaceRoot ?? cwd}
												active={widgetsOpen}
												onActivate={() => { closeReview(); setWidgetsOpen(true); }}
												onClose={() => setWidgetsOpen(false)}
											/>
										</Suspense>
									</div>}
								</div>
							</div>

							{pythonRunRequest && cwd && (
								<div className="workbench-bottom-dock open ide-python-run-dock">
									<Suspense fallback={null}>
										<PythonRunPanel
											cwd={cwd}
											request={pythonRunRequest}
											onJumpToFile={(path, name, line) => openPreview(path, name, line, 1)}
											onRunInTerminal={handleRunInTerminal}
											onClose={() => setPythonRunRequest(null)}
										/>
									</Suspense>
								</div>
							)}

							{referencesState && (
								<div className="workbench-bottom-dock open ide-references-dock">
									<Suspense fallback={null}>
										<ReferencesPanel
											state={referencesState}
											onOpenLocation={(loc) => openLocation(loc)}
											onClose={() => setReferencesState(null)}
										/>
									</Suspense>
								</div>
							)}
						</main>

						{terminalOpen && !singlePane && (
							<>
								<div
									className="ide-terminal-resizer"
									role="separator"
									tabIndex={0}
									aria-orientation="vertical"
									aria-label={t("terminal")}
									aria-valuemin={320}
									aria-valuemax={760}
									aria-valuenow={terminalWidth}
									onPointerDown={startResizeTerminal}
									onKeyDown={(event) => {
										const maxW = Math.min(760, Math.floor(window.innerWidth * 0.55));
										let next: number | null = null;
										if (event.key === "ArrowLeft") next = Math.min(maxW, terminalWidth + 24);
										else if (event.key === "ArrowRight") next = Math.max(320, terminalWidth - 24);
										else if (event.key === "Home") next = maxW;
										else if (event.key === "End") next = 320;
										if (next !== null) {
											event.preventDefault();
											setTerminalWidth(next);
											try { localStorage.setItem(TERMINAL_WIDTH_KEY, String(next)); } catch { /* ignore */ }
										}
									}}
								/>
								<aside className="ide-terminal-column" style={{ width: terminalWidth }}>
									<SnowyTerminalPane
										active={terminalOpen}
										projectName={projectName}
										onToggleTerminal={toggleTerminal}
										workbench={workbench}
										send={send}
										pushNotice={pushNotice}
										terminal={terminal}
									/>
								</aside>
							</>
						)}
					</div>
				</div>
			</div>

			<FooterBar
				workbench={workbench}
				projectName={projectName}
				activeFilePath={activeFilePath}
				changedCount={workspaceScm.files.length}
				reviewOpen={reviewOpen}
				onToggleReview={toggleReview}
				terminalOpen={terminalOpen}
				onToggleTerminal={toggleTerminal}
				widgetsOpen={widgetsOpen}
				onToggleWidgets={toggleWidgets}
				onOpenSettings={() => setSettingsOpen(true)}
				send={send}
			/>

			{searchOpen && (
				<Suspense fallback={null}>
					<CodeSearchModal
						cwd={cwd}
						workspaceLabel={activeWorkspaceName || projectName}
						activePath={activeFilePath}
						recentFiles={recentFiles}
						fileSearch={workbench.fileSearch}
						send={send}
						onClose={() => setSearchOpen(false)}
						onPreviewFile={(path, name, projectCwd, line, col) => {
							setSearchOpen(false);
							openPreview(path, name, line, col, projectCwd);
						}}
						onOpenLocation={(loc, projectCwd) => {
							setSearchOpen(false);
							openLocation(loc, undefined, projectCwd);
						}}
					/>
				</Suspense>
			)}

			{settingsOpen && (
				<Suspense fallback={null}>
					<SettingsModal onClose={() => setSettingsOpen(false)} />
				</Suspense>
			)}
		</div>
	);
}

const noopOpenChange = () => {};

export function App() {
	const { workbench, send, dismissNotice, pushNotice, terminal } = useWorkbench();
	const cwd = workbench.state?.cwd ?? "";

	return (
		<ChangesProvider workspaceKey={cwd || "default"} active={workbench.ready} onOpenChange={noopOpenChange}>
			<WorkbenchInner
				workbench={workbench}
				send={send}
				dismissNotice={dismissNotice}
				pushNotice={pushNotice}
				terminal={terminal}
				cwd={cwd}
			/>
		</ChangesProvider>
	);
}
