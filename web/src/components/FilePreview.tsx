import { applyEdits as jsoncApplyEdits, format as jsoncFormat, parseTree as jsoncParseTree, type ParseError } from "jsonc-parser";
import { workspaceFilePath } from "../workspace-file-path";
import { useFileDocument } from "../use-file-document";
import type { FileIdentity } from "../file-document";
import { UiIcon } from "./UiIcon";
import type { CurrentFileContext, ReadCurrentFile, SaveCurrentFile } from "../current-file";
import { lazy, memo, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties, MutableRefObject, ReactNode } from "react";
import {
	FiArrowLeft,
	FiArrowRight,
	FiCheck,
	FiClock,
	FiCode,
	FiColumns,
	FiCornerDownLeft,
	FiDownload,
	FiEye,
	FiGitCommit,
	FiMoreHorizontal,
	FiPlay,
	FiSave,
	FiX,
} from "react-icons/fi";
import type { ClientMessage, FileContent, ServerMessage } from "../types";
import { CodeFileEditor, lineNumberStyle, type CodeFileEditorHandle } from "./CodeFileEditor";
import { createPortal } from "react-dom";
import { FiLock, FiRefreshCw } from "react-icons/fi";
import { createLspEditorExtensions } from "../lsp-editor-extensions";
import {
	isLanguageApiAvailable,
	isNavigableCodePath,
	languageDefinition,
	languageExternalDocument,
	languageFormatDocument,
	languageHover,
	languageNotifyClose,
	languageReferences,
	languageRetry,
	languageStatus,
	subscribeLanguageApiAvailable,
	type LanguageLocation,
	type LanguageStatus,
	type OverlayDraft,
} from "../language-client";
import type { ReferencesState } from "./ReferencesPanel";
import { UnsavedChangesDialog } from "./UnsavedChangesDialog";
import { useT } from "../i18n";
import { getClientId } from "../use-workbench";
import { downloadFile } from "../download";
import { withToken } from "../auth-token";
import { CODE_THEME_EVENT, CODE_ZOOM_EVENT, CODE_ZOOM_STEP, getCodeTheme, getCodeZoom, setCodeTheme, setCodeZoom, type CodeTheme } from "../code-appearance";
import { liveFileDiffState, type DiffHunk, type FileDiffMarker } from "../file-diff-markers";
import { isRunnablePythonPath } from "../python-runner-client";
import { fetchGitFileBlame, type GitBlameLine } from "../git-file-client";
import { editorTabKey } from "./TopBar";

const SqlitePreview = lazy(() => import("./SqlitePreview").then((m) => ({ default: m.SqlitePreview })));
const OpenWikiMarkdownEditor = lazy(() => import("./OpenWikiMarkdownEditor").then((m) => ({ default: m.OpenWikiMarkdownEditor })));
const FileGitHistoryPanel = lazy(() => import("./FileGitHistoryPanel").then((m) => ({ default: m.FileGitHistoryPanel })));

let filePreviewScmRequestId = -5000;

export type PreviewFile = FileIdentity;

export type FileNavigationGuard = (action: () => void) => void;

interface FilePreviewProps {
	codeWorkspace?: boolean;
	/** Single-document dialogs save on idle and before leaving. */
	autoSave?: boolean;
	/** Single-document dialog: render the shared DocumentReading canvas instead of the preview chrome. */
	dialog?: boolean;
	/** Dialog only: hand an internal link target back to the host, which reopens the dialog there. */
	onOpenTarget?: (path: string) => void;
	contextReader?: MutableRefObject<ReadCurrentFile | null>;
	/** 发送即保存：提交携带当前文件的消息前，把未保存草稿落盘。 */
	contextSaver?: MutableRefObject<SaveCurrentFile | null>;
	onContextChange?: (context: CurrentFileContext | null) => void;
	result: Extract<ServerMessage, { type: "file_result" }> | null;
	guard: MutableRefObject<FileNavigationGuard | null>;
	disabled: boolean;
	connected: boolean;
	file: PreviewFile;
	/** Latest server content, matched by workspace, path and request id. */
	content: FileContent | null;
	send: (msg: ClientMessage) => boolean;
	/** Optional line selection callback (unused in pure IDE mode). */
	onAddLines?: (path: string, name: string, start: number, end: number) => void;
	/** Optional file attach callback (unused in pure IDE mode). */
	onAttach?: (path: string, name: string, mode: "inline" | "reference") => void;
	onClose: () => void;
	fileChanged?: { path: string } | null;
	/** Optional precomputed Git dirty flag from workspace-wide `useWorkspaceScm` (avoids per-tab `scm_status` storms). */
	scmChanged?: boolean;
	scmData?: Extract<ServerMessage, { type: "scm_data" }> | null;
	scmDirty?: number;
	onOpenLocation?: (location: LanguageLocation, origin?: { line: number; col: number }) => void;
	onShowReferences?: (state: ReferencesState) => void;
	revealRequest?: { key: string; line: number; col?: number; seq: number } | null;
	/** Optional portal target in the Editor card header so file actions share one 38px row. */
	headerHost?: HTMLElement | null;
	/** When portaling into the multi-tab Editor card header, render only file actions & status. */
	actionsOnly?: boolean;
	/** Notify parent when the active file's dirty state changes so the tab strip can show an unsaved dot. */
	onDirtyChange?: (dirty: boolean) => void;
	onCursorMove?: (pos: { line: number; col: number }) => void;
	canNavBack?: boolean;
	canNavForward?: boolean;
	onNavBack?: () => void;
	onNavForward?: () => void;
	onRunPython?: (path: string, name: string) => void;
	onReload?: () => void;
}

/** 1-based inclusive line range. */
interface Range {
	start: number;
	end: number;
}

interface DefPickerState {
	mode: "definitions" | "usages";
	locations: LanguageLocation[];
	origin: { line: number; col: number };
	anchor: { left: number; top: number; bottom: number };
	symbolLabel: string;
}

function isSameNavLocation(
	loc: LanguageLocation,
	file: PreviewFile,
	relativePath: string,
	line: number,
): boolean {
	if (loc.line !== line) return false;
	if (file.external) {
		return loc.kind === "external" && loc.token === file.external.token;
	}
	if (loc.kind !== "workspace") return false;
	const a = loc.path.replaceAll("\\", "/").replace(/^\.\//, "");
	const b = relativePath.replaceAll("\\", "/").replace(/^\.\//, "");
	return a === b;
}

function declarationBadge(preview?: string): { glyph: string; tone: string } {
	const line = (preview ?? "").trim();
	if (/^(?:export\s+)?(?:declare\s+)?interface\b/.test(line)) return { glyph: "I", tone: "interface" };
	if (/^(?:export\s+)?(?:declare\s+)?(?:abstract\s+)?class\b/.test(line)) return { glyph: "C", tone: "class" };
	if (/^(?:export\s+)?(?:declare\s+)?type\b/.test(line)) return { glyph: "T", tone: "type" };
	if (/^(?:export\s+)?(?:declare\s+)?(?:const\s+)?enum\b/.test(line)) return { glyph: "E", tone: "enum" };
	if (/^(?:export\s+)?(?:declare\s+)?(?:async\s+)?(?:function|def|pub\s+fn|fn)\b/.test(line)) return { glyph: "f", tone: "func" };
	if (/^(?:export\s+)?(?:declare\s+)?(?:const|let|var)\b/.test(line)) return { glyph: "v", tone: "var" };
	if (/^(?:export\s+)?(?:declare\s+)?(?:namespace|module)\b/.test(line)) return { glyph: "N", tone: "type" };
	return { glyph: "s", tone: "default" };
}

function compactLocationLabel(fullPath: string): { file: string; dir: string } {
	const normalized = fullPath.replaceAll("\\", "/");
	const slash = normalized.lastIndexOf("/");
	if (slash < 0) return { file: normalized, dir: "" };
	return { file: normalized.slice(slash + 1), dir: normalized.slice(0, slash) };
}

function DefinitionPeekCode({
	name,
	text,
	location,
	loading = false,
	error = "",
	notice = "",
}: {
	name: string;
	text: string;
	location: LanguageLocation;
	loading?: boolean;
	error?: string;
	notice?: string;
}) {
	const t = useT();
	const embeddedRef = useRef<HTMLDivElement>(null);
	const editorRef = useRef<CodeFileEditorHandle>(null);
	useEffect(() => {
		if (loading || error) return;
		const frame = requestAnimationFrame(() => editorRef.current?.revealLine(location.line, location.col, true));
		return () => cancelAnimationFrame(frame);
	}, [name, text, location.line, location.col, loading, error]);
	return (
		<div className="lsp-def-peek-code fp-embedded" data-code-theme="workspace">
			{loading ? (
				<div className="fp-empty" role="status">{t("loading")}</div>
			) : error ? (
				<div className="fp-empty" role="alert">{error}</div>
			) : (
				<>
					{notice && <div className="fp-notice"><UiIcon name="warning" /> {notice}</div>}
					<CodeFileEditor
						ref={editorRef}
						name={name}
						value={text}
						readOnly={true}
						wrap={false}
						onChange={() => {}}
					/>
				</>
			)}
		</div>
	);
}

function WorkspaceDefinitionPeekCode({
	cwd,
	location,
	send,
	connected,
}: {
	cwd: string;
	location: Extract<LanguageLocation, { kind: "workspace" }>;
	send: (msg: ClientMessage) => boolean;
	connected: boolean;
}) {
	const t = useT();
	const file = useMemo<FileIdentity>(() => ({ cwd, path: location.path, name: location.name }), [cwd, location.path, location.name]);
	const { loaded, loading, error } = useFileDocument(file, send, false, connected, false, null, null);
	const readError = error ? error.message ?? t(error.kind === "offline" ? "fileOffline" : "fileSaveFailed") : "";
	const previewError = readError || (loaded?.binary ? t("binaryFile") : "");
	return (
		<DefinitionPeekCode
			name={location.name}
			text={loaded?.text ?? ""}
			location={location}
			loading={loading || (!loaded && !previewError)}
			error={previewError}
			notice={loaded?.truncated && !loaded.binary ? t("previewTruncated") : ""}
		/>
	);
}

function ExternalDefinitionPeekCode({
	cwd,
	location,
}: {
	cwd: string;
	location: Extract<LanguageLocation, { kind: "external" }>;
}) {
	const t = useT();
	const [doc, setDoc] = useState<{ text: string; truncated: boolean } | null>(null);
	const [loading, setLoading] = useState(true);
	const [error, setError] = useState("");
	useEffect(() => {
		const controller = new AbortController();
		setDoc(null);
		setLoading(true);
		setError("");
		void languageExternalDocument(cwd, location.token, controller.signal).then(res => {
			if (controller.signal.aborted) return;
			setLoading(false);
			if (!res.ok) {
				setError(res.error || t("externalDocExpired"));
				return;
			}
			setDoc({ text: res.text, truncated: res.truncated });
		});
		return () => controller.abort();
	}, [cwd, location.token, t]);
	return (
		<DefinitionPeekCode
			name={location.name}
			text={doc?.text ?? ""}
			location={location}
			loading={loading}
			error={error}
			notice={doc?.truncated ? t("previewTruncated") : ""}
		/>
	);
}

function DefinitionPickerPopover({
	picker,
	file,
	currentText,
	currentTruncated,
	send,
	connected,
	onPick,
	onClose,
}: {
	picker: DefPickerState;
	file: PreviewFile;
	currentText: string;
	currentTruncated: boolean;
	send: (msg: ClientMessage) => boolean;
	connected: boolean;
	onPick: (loc: LanguageLocation) => void;
	onClose: () => void;
}) {
	const t = useT();
	const usages = picker.mode === "usages";
	const [active, setActive] = useState(0);
	const ref = useRef<HTMLDivElement>(null);
	const listRef = useRef<HTMLDivElement>(null);
	useEffect(() => {
		ref.current?.focus();
		const onDown = (event: PointerEvent) => {
			if (!ref.current?.contains(event.target as Node)) onClose();
		};
		document.addEventListener("pointerdown", onDown, true);
		return () => document.removeEventListener("pointerdown", onDown, true);
	}, [onClose]);
	useEffect(() => {
		const row = listRef.current?.children[active] as HTMLElement | undefined;
		row?.scrollIntoView({ block: "nearest" });
	}, [active]);
	const popupWidth = Math.min(580, window.innerWidth - 24);
	const estHeight = 302 + Math.min(128, 8 + picker.locations.length * 29);
	const left = Math.max(12, Math.min(picker.anchor.left, window.innerWidth - popupWidth - 12));
	const top = picker.anchor.bottom + estHeight + 12 > window.innerHeight
		? Math.max(12, picker.anchor.top - estHeight - 6)
		: picker.anchor.bottom + 6;
	const activeLoc = picker.locations[active] ?? picker.locations[0];
	const activeFullPath = activeLoc ? (activeLoc.kind === "workspace" ? activeLoc.path : activeLoc.displayPath) : "";
	const sourcePath = file.external?.displayPath ?? file.path;
	const activeIsCurrent = activeLoc ? isSameNavLocation(activeLoc, file, sourcePath, activeLoc.line) : false;
	const peekLabel = `${picker.symbolLabel} ${t(usages ? "codePeekUsages" : "codePeekDefinitions")}`;
	return createPortal(
		<div
			ref={ref}
			className={`lsp-def-picker is-peek${usages ? " is-usages" : " is-definitions"}`}
			role="dialog"
			tabIndex={-1}
			aria-label={peekLabel}
			style={{ left, top }}
			onKeyDown={(event) => {
				if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); onClose(); }
				else if (event.key === "ArrowDown") { event.preventDefault(); setActive(i => (i + 1) % picker.locations.length); }
				else if (event.key === "ArrowUp") { event.preventDefault(); setActive(i => (i - 1 + picker.locations.length) % picker.locations.length); }
				else if (event.key === "Home") { event.preventDefault(); setActive(0); }
				else if (event.key === "End") { event.preventDefault(); setActive(picker.locations.length - 1); }
				else if (event.key === "Enter") { event.preventDefault(); const loc = picker.locations[active]; if (loc) onPick(loc); }
			}}
		>
			<div className="lsp-def-picker-head">
				<span className="lsp-def-picker-title"><code>{picker.symbolLabel}</code>{t(usages ? "codePeekUsages" : "codePeekDefinitions")}</span>
				<span className="lsp-def-picker-source" title={sourcePath}>{sourcePath}</span>
				<span className="lsp-def-picker-count">{t(usages ? "codePeekUsageCount" : "codePeekDefinitionCount", { n: picker.locations.length })}</span>
			</div>
			<div className="lsp-def-picker-list" ref={listRef} role="listbox" aria-label={peekLabel}>
				{picker.locations.map((loc, index) => {
					const pathLabel = loc.kind === "workspace" ? loc.path : loc.displayPath;
					const { file } = compactLocationLabel(pathLabel);
					const badge = usages ? null : declarationBadge(loc.preview);
					const primaryText = loc.preview?.trim() || file;
					return (
						<button
							key={`${pathLabel}:${loc.line}:${loc.col}:${index}`}
							type="button"
							role="option"
							aria-selected={index === active}
							title={`${pathLabel}:${loc.line}${loc.preview ? `\n${loc.preview}` : ""}`}
							className={`lsp-def-picker-row${index === active ? " active" : ""}`}
							onMouseEnter={() => setActive(index)}
							onClick={() => onPick(loc)}
						>
							{badge && <span className={`lsp-def-badge tone-${badge.tone}`} aria-hidden="true">{badge.glyph}</span>}
							<code className="lsp-def-picker-preview">{primaryText}</code>
							<span className="lsp-def-picker-loc">
								<span className="lsp-def-picker-file">{file}</span>
								<span className="lsp-def-picker-line">:{loc.line}</span>
							</span>
						</button>
					);
				})}
			</div>
			{activeLoc && (
				activeIsCurrent ? (
					<DefinitionPeekCode
						name={file.name}
						text={currentText}
						location={activeLoc}
						notice={currentTruncated ? t("previewTruncated") : ""}
					/>
				) : activeLoc.kind === "workspace" ? (
					<WorkspaceDefinitionPeekCode
						key={`workspace:${file.cwd}:${activeLoc.path}`}
						cwd={file.cwd}
						location={activeLoc}
						send={send}
						connected={connected}
					/>
				) : (
					<ExternalDefinitionPeekCode
						key={`external:${file.cwd}:${activeLoc.token}`}
						cwd={file.cwd}
						location={activeLoc}
					/>
				)
			)}
			{activeLoc && (
				<div className="lsp-def-picker-foot" title={`${activeFullPath}:${activeLoc.line}`}>
					<span className="lsp-def-picker-fullpath">{activeFullPath}:{activeLoc.line}</span>
				</div>
			)}
		</div>,
		document.body,
	);
}

function ExternalCodePreview({
	file,
	send,
	connected,
	onClose,
	onOpenLocation,
	onShowReferences,
	revealRequest,
	headerHost,
	actionsOnly = false,
	onDirtyChange,
	onCursorMove,
	canNavBack,
	canNavForward,
	onNavBack,
	onNavForward,
	onRunPython,
	onReload,
}: FilePreviewProps) {
	const t = useT();
	const token = file.external!.token;
	const displayPath = file.external!.displayPath;
	const editorRef = useRef<CodeFileEditorHandle>(null);
	const [doc, setDoc] = useState<{ text: string; truncated: boolean } | null>(null);
	const [loading, setLoading] = useState(true);
	const [error, setError] = useState("");
	const [defPicker, setDefPicker] = useState<DefPickerState | null>(null);
	const lastRevealSeq = useRef(0);

	useEffect(() => {
		const controller = new AbortController();
		setLoading(true);
		setError("");
		setDoc(null);
		void languageExternalDocument(file.cwd, token, controller.signal).then(res => {
			if (controller.signal.aborted) return;
			setLoading(false);
			if (!res.ok) {
				setError(res.error || t("externalDocExpired"));
				return;
			}
			setDoc({ text: res.text, truncated: res.truncated });
		});
		return () => controller.abort();
	}, [file.cwd, token, t]);

	useEffect(() => {
		if (!doc || !revealRequest || revealRequest.key !== `ext:${token}` || revealRequest.seq === lastRevealSeq.current) return;
		lastRevealSeq.current = revealRequest.seq;
		requestAnimationFrame(() => editorRef.current?.revealLine(revealRequest.line, revealRequest.col ?? 1, true));
	}, [doc, revealRequest, token]);

	const lspExtensions = useMemo(() => createLspEditorExtensions({
		onDefinition: (line, col, anchor, symbolLabel) => {
			void languageDefinition({ cwd: file.cwd, token, line, col }).then(res => {
				if (!res.ok || !res.locations.length) return;
				if (res.locations.length === 1 && isSameNavLocation(res.locations[0], file, displayPath, line)) {
					void languageReferences({ cwd: file.cwd, token, line, col }).then(refRes => {
						if (!refRes.ok) return;
						const usages = refRes.locations.filter((loc) => !isSameNavLocation(loc, file, displayPath, line));
						if (usages.length === 1) {
							onOpenLocation?.(usages[0], { line, col });
						} else if (usages.length > 1) {
							setDefPicker({ mode: "usages", locations: usages, origin: { line, col }, anchor, symbolLabel });
						}
					});
					return;
				}
				if (res.locations.length === 1) {
					onOpenLocation?.(res.locations[0], { line, col });
				} else {
					setDefPicker({ mode: "definitions", locations: res.locations, origin: { line, col }, anchor, symbolLabel });
				}
			});
		},
		onReferences: (line, col, symbolLabel) => {
			onShowReferences?.({ symbolLabel, locations: [], loading: true });
			void languageReferences({ cwd: file.cwd, token, line, col }).then(res => {
				if (!res.ok) {
					if (!res.aborted) onShowReferences?.({ symbolLabel, locations: [], loading: false, error: res.error });
					return;
				}
				onShowReferences?.({ symbolLabel, locations: res.locations, loading: false });
			});
		},
		onHover: async (line, col, signal) => {
			const res = await languageHover({ cwd: file.cwd, token, line, col, signal });
			return res.ok ? res.hover : null;
		},
	}), [file.cwd, token, onOpenLocation, onShowReferences]);

	const isMacNav = /Mac|iPhone|iPad/.test(navigator.platform);
	const backTip = `${t("codeNavBack")} (${isMacNav ? "⌃⌘←" : "Ctrl+Alt+←"})`;
	const forwardTip = `${t("codeNavForward")} (${isMacNav ? "⌃⌘→" : "Ctrl+Alt+→"})`;
	const useActionsOnly = !!(headerHost && actionsOnly);
	const externalHeader = (
		<div className={`fp-title-row${headerHost ? " fp-title-row-inline" : ""}${useActionsOnly ? " winc-actions-only" : ""}`}>
			{!useActionsOnly && (
				<>
					<div className="fp-nav-group" role="group" aria-label={t("codeNavHistory")}>
						<button type="button" className="fp-nav-btn code-nav-back" disabled={!canNavBack} title={backTip} aria-label={t("codeNavBack")} onClick={onNavBack}>
							<FiArrowLeft aria-hidden="true" />
						</button>
						<button type="button" className="fp-nav-btn code-nav-forward" disabled={!canNavForward} title={forwardTip} aria-label={t("codeNavForward")} onClick={onNavForward}>
							<FiArrowRight aria-hidden="true" />
						</button>
					</div>
					<span className="fp-file-path" title={displayPath}>
						<span className="fp-file-name">{displayPath}</span>
					</span>
				</>
			)}
			<span className="fp-readonly-badge" title={displayPath}>
				<FiLock aria-hidden="true" />
				{t("codeExternalReadOnly")}
			</span>
			{!useActionsOnly && (
				<button type="button" className="fp-nav-btn fp-close-btn" aria-label={t("close")} title={t("close")} onClick={onClose}>
					<FiX aria-hidden="true" />
				</button>
			)}
		</div>
	);

	return (
		<div className="fp-embedded fp-external-doc" data-code-theme="workspace">
			<div className="fp">
				{headerHost ? createPortal(externalHeader, headerHost) : externalHeader}
				{loading ? (
					<div className="fp-empty" role="status">{t("loading")}</div>
				) : error ? (
					<div className="fp-empty" role="alert">{error}</div>
				) : doc ? (
					<>
						{doc.truncated && <div className="fp-notice"><UiIcon name="warning" /> {t("previewTruncated")}</div>}
						<CodeFileEditor
							ref={editorRef}
							cacheKey={editorTabKey(file)}
							name={file.name}
							value={doc.text}
							readOnly={true}
							wrap={false}
							onChange={() => {}}
							extensions={lspExtensions}
						/>
					</>
				) : null}
				{defPicker && (
					<DefinitionPickerPopover
						picker={defPicker}
						file={file}
						currentText={doc?.text ?? ""}
						currentTruncated={doc?.truncated ?? false}
						send={send}
						connected={connected}
						onPick={(loc) => {
							setDefPicker(null);
							onOpenLocation?.(loc, defPicker.origin);
						}}
						onClose={() => setDefPicker(null)}
					/>
				)}
			</div>
		</div>
	);
}

export const FilePreviewContent = memo(function FilePreviewContent(props: FilePreviewProps) {
	const t = useT();
	if (props.file.external) return <ExternalCodePreview {...props} />;
	const location = workspaceFilePath(props.file.cwd, props.file.path);
	if (!location.outside) {
		return <WorkspaceFilePreviewContent {...props} />;
	}
	const reason = t("fileOutsideWorkspace");
	return <div className="fp-embedded"><div className="fp">
		<div className="fp-title-row">
			{!props.dialog && <button className="fp-back" aria-label={t("backToFiles")} title={t("backToFiles")} onClick={props.onClose}>←</button>}
			<span className="fp-file-path" title={location.fullPath}>{location.fullPath}</span>
		</div>
		<div className="fp-empty" role="status">{reason}</div>
	</div></div>;
});

const WorkspaceFilePreviewContent = memo(function WorkspaceFilePreviewContent({
	result, guard, disabled, connected, contextReader, contextSaver, onContextChange, autoSave = false,
	codeWorkspace = false,
	/** The single-document dialog renders the shared reading canvas instead of the preview chrome. */
	dialog,
	onOpenTarget,
	file,
	content,
	send,
	onAddLines,
	onAttach,
	onClose,
	fileChanged,
	scmChanged,
	scmData,
	scmDirty,
	onOpenLocation,
	onShowReferences,
	revealRequest,
	headerHost,
	actionsOnly = false,
	onDirtyChange,
	onCursorMove,
	canNavBack,
	canNavForward,
	onNavBack,
	onNavForward,
	onRunPython,
	onReload,
}: FilePreviewProps) {
	const t = useT();
	const embeddedRef = useRef<HTMLDivElement>(null);
	const editorRef = useRef<CodeFileEditorHandle>(null);
	const location = workspaceFilePath(file.cwd, file.path);
	const { document, loaded, draft, loading, status, error: documentError, conflict, leave, savedAt, remoteText, readRevision } = useFileDocument(file, send, autoSave, connected, disabled, content, result, fileChanged);
	const [localError, setError] = useState("");
	const error = documentError ? documentError.message ?? t(documentError.kind === "offline" ? "fileOffline" : "fileSaveFailed") : localError;
	const dirty = document.dirty, eligible = document.eligible, externalChanged = remoteText !== null;
	const setDraft = document.edit, requestContent = document.reload, saveEditing = document.save;
	const [sel, setSel] = useState<Range | null>(null);
	const [added, setAdded] = useState(false);
	// Markdown defaults to rich WYSIWYG editing; source mode stays accessible in the `…` menu.
	const [markdownPreview, setMarkdownPreview] = useState(true);
	const [markdownOutlineOpen, setMarkdownOutlineOpen] = useState(true);
	const [diffMode, setDiffMode] = useState<"git" | "external" | null>(null);
	const [gitChanged, setGitChanged] = useState(false);
	const [gitDiff, setGitDiff] = useState("");
	const [gitUntracked, setGitUntracked] = useState(false);
	const [diffLoading, setDiffLoading] = useState(false);
	const [selectionAnchor, setSelectionAnchor] = useState<{ x: number; y: number } | null>(null);
	// Code lines scroll horizontally unless the user enables wrapping.
	const [wrap, setWrap] = useState(false);
	const [codeTheme, setCodeThemeState] = useState(getCodeTheme);
	const openRelativeWorkspaceLink = (relativeRef: string) => {
		const target = resolveRelativePath(file.path, relativeRef.split("#")[0]);
		if (!target || target === file.path) return;
		if (onOpenTarget) {
			guard.current?.(() => onOpenTarget(target));
			return;
		}
		if (onOpenLocation) {
			const name = target.split("/").at(-1) || target;
			onOpenLocation({ kind: "workspace", path: target, name, line: 1, col: 1, endLine: 1, endCol: 1 });
		}
	};
	useEffect(() => {
		const sync = () => setCodeThemeState(getCodeTheme());
		window.addEventListener(CODE_THEME_EVENT, sync);
		return () => window.removeEventListener(CODE_THEME_EVENT, sync);
	}, []);
	// Zoom scales code/editor/hex and the rendered Markdown (controlled via Ctrl+Wheel / Ctrl+0).
	const [zoom, setZoom] = useState(getCodeZoom);
	const zoomRef = useRef(zoom);
	zoomRef.current = zoom;
	const [zoomToast, setZoomToast] = useState<number | null>(null);
	const zoomToastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
	const wheelZoomRef = useRef({ accum: 0, lastAt: 0, lastStepAt: 0 });
	const addedTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

	useEffect(() => {
		const sync = () => setZoom(getCodeZoom());
		window.addEventListener(CODE_ZOOM_EVENT, sync);
		return () => window.removeEventListener(CODE_ZOOM_EVENT, sync);
	}, []);
	useEffect(() => () => {
		if (zoomToastTimer.current) clearTimeout(zoomToastTimer.current);
	}, []);

	const statusReqId = useRef(0);
	const diffReqId = useRef(0);
	useEffect(() => {
		setSel(null); setMarkdownPreview(true); setDiffMode(null); setError("");
	}, [readRevision]);
	useEffect(() => { setSel(null); }, [savedAt]);
	useLayoutEffect(() => {
		guard.current = document.guard;
		if (contextReader) contextReader.current = document.readContext;
		if (contextSaver) contextSaver.current = document.saveContext;
		return () => { guard.current = null; if (contextReader) contextReader.current = null; if (contextSaver) contextSaver.current = null; };
	}, [document, guard, contextReader, contextSaver]);
	useLayoutEffect(() => { onContextChange?.(document.context); }, [document, eligible, dirty, onContextChange]);
	useLayoutEffect(() => () => onContextChange?.(null), [onContextChange]);
	useEffect(() => {
		onDirtyChange?.(dirty);
	}, [dirty, onDirtyChange]);
	useEffect(() => () => onDirtyChange?.(false), [onDirtyChange]);
	useEffect(() => {
		if (scmChanged !== undefined) {
			setGitChanged(scmChanged);
			if (!scmChanged) { setGitDiff(""); setGitUntracked(false); }
			return;
		}
		if (disabled || !connected) return;
		statusReqId.current = --filePreviewScmRequestId;
		send({ type: "scm_status", reqId: statusReqId.current });
	}, [scmChanged, file.path, file.cwd, scmDirty, fileChanged, readRevision, disabled, connected, send]);
	useEffect(() => {
		if (scmData?.cwd !== file.cwd) return;
		if (scmData.kind === "status" && scmData.reqId === statusReqId.current) {
			const changed = !!scmData.ok && !!scmData.files?.some((entry) => entry.path.replaceAll("\\", "/") === file.path);
			setGitChanged(changed);
			if (!changed) { setGitDiff(""); setGitUntracked(false); }
		} else if (scmData.kind === "filediff" && scmData.reqId === diffReqId.current) {
			setDiffLoading(false);
			setGitUntracked(!!scmData.ok && !!scmData.untracked && scmData.untrackedKind === "text");
			setGitDiff(scmData.ok ? [scmData.stagedText, scmData.worktreeText, scmData.untrackedText].filter(Boolean).join("\n") : scmData.error ?? "");
		}
	}, [scmData, file.cwd, file.path]);
	useEffect(() => {
		if (!gitChanged || disabled || !connected || !loaded || loaded.kind !== "text") return;
		diffReqId.current = --filePreviewScmRequestId;
		send({ type: "scm_filediff", reqId: diffReqId.current, path: file.path });
	}, [gitChanged, scmDirty, fileChanged, readRevision, loaded?.version, disabled, connected, file.path, send]);
	const isMarkdown = isMarkdownFile(file.name);
	const { markers: diffMarkers, hunksByLine: diffHunks } = useMemo(() => {
		if (gitUntracked) {
			const source = dirty ? draft : (loaded?.text ?? "");
			const count = source.split("\n").length;
			const markers = new Map<number, FileDiffMarker>();
			const hunksByLine = new Map<number, DiffHunk>();
			const whole: DiffHunk = { startLine: 1, endLine: count, kind: "added", oldLines: [], newLineCount: count };
			for (let line = 1; line <= count; line++) {
				markers.set(line, "added");
				hunksByLine.set(line, whole);
			}
			return { markers, hunksByLine };
		}
		const baseText = loaded?.text ?? "";
		return liveFileDiffState(baseText, dirty ? draft : baseText, gitDiff);
	}, [gitDiff, gitUntracked, dirty, draft, loaded?.text]);

	useEffect(() => () => {
		if (addedTimer.current) clearTimeout(addedTimer.current);
	}, []);

	const addToChat = () => {
		if (!sel || !onAddLines) return;
		onAddLines(file.path, file.name, sel.start, sel.end);
		setAdded(true);
		if (addedTimer.current) clearTimeout(addedTimer.current);
		addedTimer.current = setTimeout(() => setAdded(false), 1400);
	};
	const requestGitDiff = () => {
		if (!gitChanged || disabled) return;
		setDiffMode("git");
		setDiffLoading(true);
		diffReqId.current = --filePreviewScmRequestId;
		if (!send({ type: "scm_filediff", reqId: diffReqId.current, path: file.path })) setDiffLoading(false);
	};
	const captureMarkdownSelection = (target: EventTarget, root: HTMLElement) => {
		if (!(target instanceof Element) || !target.closest(".fp-markdown")) return;
		const selection = window.getSelection();
		if (!selection || selection.isCollapsed || !selection.anchorNode || !root.contains(selection.anchorNode)) return;
		const sourceRange = (node: Node | null) => {
			const element = node instanceof Element ? node : node?.parentElement;
			const block = element?.closest<HTMLElement>("[data-source-start]");
			const start = Number(block?.dataset.sourceStart);
			const end = Number(block?.dataset.sourceEnd);
			return start > 0 && end >= start ? { start, end } : null;
		};
		const first = sourceRange(selection.anchorNode);
		const last = sourceRange(selection.focusNode);
		const range = first && last ? { start: Math.min(first.start, last.start), end: Math.max(first.end, last.end) } : findSelectedLineRange(draft, selection.toString());
		if (!range) return;
		setSel(range);
		const rect = selection.getRangeAt(0).getBoundingClientRect();
		const panel = root.getBoundingClientRect();
		setSelectionAnchor({ x: Math.max(12, Math.min(panel.width - 260, rect.left - panel.left)), y: Math.max(54, Math.min(panel.height - 42, rect.bottom - panel.top + 8)) });
	};

	const canEdit = document.canEdit;

	const handleClose = () => guard.current?.(onClose);

	const updateZoomLevel = useCallback((next: number) => {
		const clamped = setCodeZoom(next);
		setZoom(clamped);
		setZoomToast(clamped);
		if (zoomToastTimer.current) clearTimeout(zoomToastTimer.current);
		zoomToastTimer.current = setTimeout(() => {
			zoomToastTimer.current = null;
			setZoomToast(null);
		}, 1100);
	}, []);

	const isBinary = loaded?.binary ?? false;
	const truncated = loaded?.truncated ?? false;
	// Preview category from the server ("text" while loading). Media kinds are
	// streamed over the /api/file HTTP endpoint; "none" is never previewable.
	const kind = loaded?.kind ?? "text";

	useEffect(() => {
		const host = embeddedRef.current;
		if (!host || kind !== "text") return;
		const onWheel = (event: WheelEvent) => {
			if ((!event.ctrlKey && !event.metaKey) || event.altKey || event.shiftKey) return;
			event.preventDefault();
			event.stopPropagation();
			if (event.deltaY === 0) return;
			const dy = event.deltaMode === 1
				? event.deltaY * 16
				: event.deltaMode === 2
					? event.deltaY * 240
					: event.deltaY;
			const now = performance.now();
			const state = wheelZoomRef.current;
			if (now - state.lastAt > 280 || (state.accum !== 0 && Math.sign(dy) !== Math.sign(state.accum))) {
				state.accum = 0;
			}
			state.lastAt = now;
			state.accum += dy;
			if (Math.abs(state.accum) < 12) return;
			if (now - state.lastStepAt < 55) {
				state.accum = 0;
				return;
			}
			const direction = state.accum < 0 ? 1 : -1;
			state.accum = 0;
			state.lastStepAt = now;
			updateZoomLevel(zoomRef.current + direction * CODE_ZOOM_STEP);
		};
		host.addEventListener("wheel", onWheel, { passive: false });
		return () => host.removeEventListener("wheel", onWheel);
	}, [kind, updateZoomLevel]);

	// --- Stage 4: Code navigation (LSP status, overlay lifecycle, F12 / Shift+F12 / Hover) ---
	const navigable = codeWorkspace && !dialog && !isMarkdown && kind === "text" && !isBinary && isNavigableCodePath(file.path);
	const [lspApiOk, setLspApiOk] = useState(isLanguageApiAvailable);
	const [lspStatus, setLspStatus] = useState<LanguageStatus | null>(null);
	const [lspNotice, setLspNotice] = useState<string>("");
	const [defPicker, setDefPicker] = useState<DefPickerState | null>(null);
	const lspStatusRef = useRef<LanguageStatus | null>(null);
	lspStatusRef.current = lspStatus;
	const lspNoticeTimer = useRef<number | null>(null);
	const lastRevealSeq = useRef(0);
	const dirtyRef = useRef(dirty);
	dirtyRef.current = dirty;
	const draftRef = useRef(draft);
	draftRef.current = draft;
	const truncatedRef = useRef(truncated);
	truncatedRef.current = truncated;

	useEffect(() => subscribeLanguageApiAvailable(() => setLspApiOk(isLanguageApiAvailable())), []);
	useEffect(() => () => {
		if (lspNoticeTimer.current !== null) window.clearTimeout(lspNoticeTimer.current);
	}, []);
	useEffect(() => () => {
		if (dirtyRef.current && isNavigableCodePath(file.path)) {
			languageNotifyClose(file.cwd, file.path);
		}
	}, [file.cwd, file.path]);

	const flashLspNotice = useCallback((msg: string) => {
		setLspNotice(msg);
		if (lspNoticeTimer.current !== null) window.clearTimeout(lspNoticeTimer.current);
		lspNoticeTimer.current = window.setTimeout(() => {
			lspNoticeTimer.current = null;
			setLspNotice("");
		}, 3500);
	}, []);

	const currentOverlay = useCallback((): OverlayDraft => ({
		path: file.path,
		dirty: dirtyRef.current,
		text: draftRef.current,
		truncated: truncatedRef.current,
	}), [file.path]);

	// Fetch initial language status when opening a navigable code file.
	useEffect(() => {
		if (!navigable || !lspApiOk || !loaded || disabled || !connected) {
			setLspStatus(null);
			return;
		}
		const controller = new AbortController();
		void languageStatus(file.cwd, file.path, controller.signal).then(res => {
			if (controller.signal.aborted) return;
			if (res.ok) setLspStatus(res.status);
		});
		return () => controller.abort();
	}, [navigable, lspApiOk, loaded, disabled, connected, file.cwd, file.path]);

	// Reveal requested target line/col once the document has loaded into CM6.
	useEffect(() => {
		if (!loaded || !revealRequest || (revealRequest.key !== editorTabKey(file) && revealRequest.key !== file.path) || revealRequest.seq === lastRevealSeq.current) return;
		lastRevealSeq.current = revealRequest.seq;
		requestAnimationFrame(() => editorRef.current?.revealLine(revealRequest.line, revealRequest.col ?? 1, true));
	}, [loaded, revealRequest, file]);

	const handleLspRetry = useCallback(() => {
		if (!navigable) return;
		setLspStatus(prev => prev ? { ...prev, state: "starting", message: undefined } : { supported: true, language: "typescript", state: "starting" });
		void languageRetry(file.cwd, file.path).then(res => {
			if (res.ok) setLspStatus(res.status);
		});
	}, [navigable, file.cwd, file.path]);

	const lspExtensions = useMemo(() => {
		if (!codeWorkspace || dialog || !lspApiOk) return [];
		return createLspEditorExtensions({
			onDefinition: (line, col, anchor, symbolLabel) => {
				if (!isNavigableCodePath(file.path)) {
					flashLspNotice(t("lspStateUnsupported"));
					return;
				}
				if (lspStatusRef.current?.state === "idle") {
					setLspStatus(prev => prev ? { ...prev, state: "starting" } : prev);
				}
				void languageDefinition({
					cwd: file.cwd,
					path: file.path,
					line,
					col,
					overlay: currentOverlay(),
				}).then(res => {
					if (!res.ok) {
						if (res.unavailable || res.aborted) return;
						if (res.status) setLspStatus(res.status);
						flashLspNotice(res.error || t("lspStateFailed"));
						return;
					}
					if (res.status) setLspStatus(res.status);
					if (!res.locations.length) {
						flashLspNotice(t("codeNoDefinition"));
						return;
					}
					if (res.locations.length === 1 && isSameNavLocation(res.locations[0], file, location.relativePath, line)) {
						// IDEA-style "Go to Declaration or Usages": clicking a declaration jumps to / lists its usages.
						void languageReferences({
							cwd: file.cwd,
							path: file.path,
							line,
							col,
							overlay: currentOverlay(),
						}).then(refRes => {
							if (!refRes.ok) {
								if (!refRes.aborted) flashLspNotice(refRes.error || t("codeNoUsages"));
								return;
							}
							const usages = refRes.locations.filter((loc) => !isSameNavLocation(loc, file, location.relativePath, line));
							if (!usages.length) {
								flashLspNotice(t("codeNoUsages"));
							} else if (usages.length === 1) {
								onOpenLocation?.(usages[0], { line, col });
							} else {
								setDefPicker({ mode: "usages", locations: usages, origin: { line, col }, anchor, symbolLabel });
							}
						});
						return;
					}
					if (res.locations.length === 1) {
						onOpenLocation?.(res.locations[0], { line, col });
					} else {
						setDefPicker({ mode: "definitions", locations: res.locations, origin: { line, col }, anchor, symbolLabel });
					}
				});
			},
			onReferences: (line, col, symbolLabel) => {
				if (!isNavigableCodePath(file.path)) {
					flashLspNotice(t("lspStateUnsupported"));
					return;
				}
				onShowReferences?.({ symbolLabel, locations: [], loading: true });
				void languageReferences({
					cwd: file.cwd,
					path: file.path,
					line,
					col,
					overlay: currentOverlay(),
				}).then(res => {
					if (!res.ok) {
						if (res.unavailable || res.aborted) return;
						if (res.status) setLspStatus(res.status);
						onShowReferences?.({ symbolLabel, locations: [], loading: false, error: res.error || t("lspStateFailed") });
						return;
					}
					if (res.status) setLspStatus(res.status);
					onShowReferences?.({ symbolLabel, locations: res.locations, loading: false });
				});
			},
			onHover: async (line, col, signal) => {
				if (!isNavigableCodePath(file.path)) return null;
				const res = await languageHover({
					cwd: file.cwd,
					path: file.path,
					line,
					col,
					overlay: currentOverlay(),
					signal,
				});
				if (!res.ok) {
					if (res.status) setLspStatus(res.status);
					return null;
				}
				if (res.status) setLspStatus(res.status);
				return res.hover;
			},
		});
	}, [codeWorkspace, dialog, lspApiOk, file.cwd, file.path, currentOverlay, flashLspNotice, onOpenLocation, onShowReferences, t]);
	const showMarkdown =
		isMarkdown && markdownPreview && kind === "text" && !isBinary;
	const [gitBlameOpen, setGitBlameOpen] = useState(false);
	const [gitBlameLines, setGitBlameLines] = useState<GitBlameLine[] | undefined>(undefined);
	const [gitBlameLoading, setGitBlameLoading] = useState(false);
	const [gitHistoryOpen, setGitHistoryOpen] = useState(false);
	const [gitHistoryCommit, setGitHistoryCommit] = useState<string | null>(null);
	const canGitInspect = !dialog && !file.external && !location.outside && kind === "text" && !isBinary;

	useEffect(() => {
		setGitBlameOpen(false);
		setGitBlameLines(undefined);
		setGitHistoryOpen(false);
		setGitHistoryCommit(null);
	}, [file.cwd, file.path]);

	useEffect(() => {
		if (!gitBlameOpen || !canGitInspect || !connected) {
			if (!gitBlameOpen) setGitBlameLines(undefined);
			return;
		}
		const ac = new AbortController();
		setGitBlameLoading(true);
		fetchGitFileBlame(file.cwd, location.relativePath, ac.signal)
			.then((res) => {
				if (ac.signal.aborted) return;
				if (res.notRepo) {
					setGitBlameLines(undefined);
					flashLspNotice(t("gitHistoryNotRepo"));
					setGitBlameOpen(false);
				} else if (!res.tracked || res.lines.length === 0) {
					setGitBlameLines(undefined);
					flashLspNotice(t("gitBlameUntracked"));
					setGitBlameOpen(false);
				} else {
					setGitBlameLines(res.lines);
				}
			})
			.catch(() => {
				if (!ac.signal.aborted) {
					setGitBlameLines(undefined);
					setGitBlameOpen(false);
				}
			})
			.finally(() => {
				if (!ac.signal.aborted) setGitBlameLoading(false);
			});
		return () => ac.abort();
	}, [gitBlameOpen, canGitInspect, connected, file.cwd, location.relativePath, scmDirty, savedAt, readRevision, flashLspNotice, t]);

	const handleSelectBlameCommit = useCallback((hash: string) => {
		setGitHistoryCommit(hash);
		setGitHistoryOpen(true);
	}, []);

	const [reloadingVisual, setReloadingVisual] = useState(false);
	const reloadVisualTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
	useEffect(() => () => {
		if (reloadVisualTimer.current) clearTimeout(reloadVisualTimer.current);
	}, []);

	const canReloadFile = !dialog && !file.external;
	const triggerReloadFile = useCallback(() => {
		if (!canReloadFile || disabled || status === "saving" || loading) return;
		const runReload = () => {
			setReloadingVisual(true);
			if (reloadVisualTimer.current) clearTimeout(reloadVisualTimer.current);
			reloadVisualTimer.current = setTimeout(() => {
				reloadVisualTimer.current = null;
				setReloadingVisual(false);
			}, 450);
			requestContent();
			onReload?.();
		};
		if (guard.current) guard.current(runReload);
		else runReload();
	}, [canReloadFile, disabled, status, loading, requestContent, onReload, guard]);

	const canRunPython = !!(codeWorkspace && !dialog && onRunPython && isRunnablePythonPath(file.name) && loaded && kind === "text");
	const triggerRunPython = useCallback(() => {
		if (!canRunPython || !onRunPython || disabled) return;
		const run = () => onRunPython(file.path, file.name);
		if (dirty && document.context) {
			if (!document.saveContext(document.context.id, run)) return;
			return;
		}
		run();
	}, [canRunPython, onRunPython, disabled, file.path, file.name, dirty, document]);

	const saveLabel = status === "saving" ? t("fileSaving") : status === "failed" ? t("fileSaveFailed") : dirty ? t("fileUnsaved") : t("fileSaved");
	const changesLabel = t("fileChangesCount", { n: 1 });
	const compact = false;
	const showIcons = dialog || codeWorkspace;
	const fileActions = <>
		{canReloadFile && (
			<button
				type="button"
				className={`${compact ? "btn" : "fp-header-action"} fp-reload-action`}
				title={t("fileReloadTip")}
				aria-label={t("fileReload")}
				aria-busy={loading || undefined}
				disabled={disabled || status === "saving" || loading}
				onClick={triggerReloadFile}
			>
				{showIcons && <FiRefreshCw className={loading || reloadingVisual ? "fp-spin" : undefined} aria-hidden="true" />}
				<span>{t("fileReload")}</span>
			</button>
		)}
		{canRunPython && (
			<button
				type="button"
				className={`${compact ? "btn" : "fp-header-action"} fp-py-run-action`}
				title={t("pyRunFileTip")}
				aria-label={t("pyRunFileLabel")}
				disabled={disabled || status === "saving"}
				onClick={triggerRunPython}
			>
				{showIcons && <FiPlay aria-hidden="true" />}
				<span>{t("pyRunFileLabel")}</span>
			</button>
		)}
		{canGitInspect && !showMarkdown && (
			<button
				type="button"
				className={`${compact ? "btn" : "fp-header-action"}${gitBlameOpen ? " active" : ""}`}
				title={t("gitBlameTooltip")}
				aria-label={t("gitBlameLabel")}
				aria-pressed={gitBlameOpen}
				disabled={disabled || gitBlameLoading}
				onClick={() => setGitBlameOpen((v) => !v)}
			>
				{showIcons && <FiGitCommit aria-hidden="true" />}
				<span>{t("gitBlameLabel")}</span>
			</button>
		)}
		{canGitInspect && (
			<button
				type="button"
				className={`${compact ? "btn" : "fp-header-action"}${gitHistoryOpen ? " active" : ""}`}
				title={t("gitHistoryTooltip")}
				aria-label={t("gitHistoryLabel")}
				aria-pressed={gitHistoryOpen}
				disabled={disabled}
				onClick={() => setGitHistoryOpen((v) => !v)}
			>
				{showIcons && <FiClock aria-hidden="true" />}
				<span>{t("gitHistoryLabel")}</span>
			</button>
		)}
		{gitChanged && <button type="button" className={compact ? "btn" : "fp-header-action"} title={changesLabel} aria-label={changesLabel}
			aria-pressed={diffMode === "git"} onClick={() => diffMode === "git" ? setDiffMode(null) : requestGitDiff()}>
			{showIcons && <FiColumns />}{(!dialog || compact) && <span>{changesLabel}</span>}
		</button>}
	</>;
	// /api/file resolves against the requesting client's workspace (the opened
	// project), not the server's startup cwd — pass clientId so they can differ.
	const mediaUrl = (p: string) =>
		withToken(
			`/api/file?clientId=${encodeURIComponent(getClientId())}&path=${encodeURIComponent(p)}&v=${encodeURIComponent(`${loaded?.version ?? ""}-${readRevision}`)}`,
		);

	const useTopbarHeader = !!(headerHost && codeWorkspace && !dialog);
	const useActionsOnly = useTopbarHeader && actionsOnly;
	const showNavHistory = !!(canNavBack || canNavForward);
	const relativeDirs = location.relativePath.split("/").slice(0, -1);
	const showSaveStatus = canEdit && (status === "saving" || status === "failed" || (dirty && !useTopbarHeader));
	const formattingRef = useRef(false);
	const formatAndSave = useCallback(async (force = false) => {
		if (formattingRef.current || !canEdit || disabled || status === "saving") return;
		formattingRef.current = true;
		try {
			if (!showMarkdown && kind === "text" && !isBinary && !truncated) {
				let currentText = draftRef.current;
				const indented = editorRef.current?.formatSyntaxIndent(file.name);
				if (indented !== null && indented !== undefined) {
					currentText = indented;
				}
				const res = await languageFormatDocument({
					cwd: file.cwd,
					path: file.path,
					text: currentText,
				});
				if (res.ok) {
					if (res.formatted) currentText = res.text;
				} else if (!res.aborted) {
					// Graceful local fallback (e.g. older server returning 404).
					const lower = file.name.toLowerCase();
					if (lower.endsWith(".json") || lower.endsWith(".jsonc")) {
						const isJsonc = lower.endsWith(".jsonc");
						const errors: ParseError[] = [];
						if (currentText.trim()) {
							jsoncParseTree(currentText, errors, { allowTrailingComma: isJsonc, disallowComments: !isJsonc });
							if (errors.length === 0) {
								const eol = currentText.includes("\r\n") ? "\r\n" : "\n";
								const edits = jsoncFormat(currentText, undefined, { tabSize: 2, insertSpaces: true, eol });
								const next = jsoncApplyEdits(currentText, edits);
								currentText = next.endsWith("\n") ? next : `${next}${eol}`;
							}
						}
					} else if (!lower.endsWith(".md") && !lower.endsWith(".markdown") && currentText) {
						const eol = currentText.includes("\r\n") ? "\r\n" : "\n";
						const endsWithNl = currentText.endsWith("\n");
						const lines = currentText.split(/\r?\n/);
						if (endsWithNl) lines.pop();
						currentText = `${lines.map((line) => line.replace(/[ \t]+$/, "")).join(eol)}${eol}`;
					}
				}
				if (currentText !== draftRef.current) {
					setDraft(currentText);
				}
			}
			if (document.dirty || force) {
				saveEditing(force);
			}
		} finally {
			formattingRef.current = false;
		}
	}, [canEdit, disabled, status, showMarkdown, kind, isBinary, truncated, file.name, file.cwd, file.path, setDraft, document, saveEditing]);

	useEffect(() => {
		if (!codeWorkspace || dialog) return;
		const onGlobalSave = () => { void formatAndSave(); };
		window.addEventListener("lite-ide:save-active-file", onGlobalSave);
		return () => window.removeEventListener("lite-ide:save-active-file", onGlobalSave);
	}, [codeWorkspace, dialog, formatAndSave]);

	const isMacNav = /Mac|iPhone|iPad/.test(navigator.platform);
	const saveShortcut = isMacNav ? "Ctrl+S / ⌘S" : "Ctrl+S";
	const backTip = `${t("codeNavBack")} (Ctrl+Alt+←)`;
	const forwardTip = `${t("codeNavForward")} (Ctrl+Alt+→)`;
	const titleRow = (
		<div className={`fp-title-row${useTopbarHeader ? " fp-title-row-inline" : ""}${useActionsOnly ? " winc-actions-only" : ""}`}>
			{!useActionsOnly && !dialog && (codeWorkspace ? (showNavHistory && (
				<div className="fp-nav-group" role="group" aria-label={t("codeNavHistory")}>
					<button type="button" className="fp-nav-btn code-nav-back" disabled={!canNavBack} title={backTip} aria-label={t("codeNavBack")} onClick={onNavBack}>
						<FiArrowLeft aria-hidden="true" />
					</button>
					<button type="button" className="fp-nav-btn code-nav-forward" disabled={!canNavForward} title={forwardTip} aria-label={t("codeNavForward")} onClick={onNavForward}>
						<FiArrowRight aria-hidden="true" />
					</button>
				</div>
			)) : <button className="fp-back" aria-label={t("backToFiles")} title={t("backToFiles")} onClick={handleClose} disabled={status === "saving"}>←</button>)}
			{dialog ? <div className="wiki-breadcrumb">
				<span className="fp-file-path" title={location.fullPath}>
					<span className="wiki-path-parent">{file.cwd.split(/[\\/]/).filter(Boolean).at(-1)} / {relativeDirs.map(part => `${part} / `)}</span>
					<b>{file.name}</b>
				</span>
				{canEdit && <span className={`fp-header-status wiki-save-status ${status === "failed" ? "failed" : dirty ? "saving" : status}`}
					role="status" title={saveLabel} aria-label={saveLabel}><i aria-hidden="true" />{saveLabel}</span>}
			</div> : <>
				{!useActionsOnly && (
					<span className="fp-file-path" title={location.fullPath}>
						{codeWorkspace ? (
							relativeDirs.length > 0 && <>
								<span className="fp-project-name">{relativeDirs.join(" / ")}</span>
								<span className="fp-path-separator"> / </span>
							</>
						) : (
							<>
								<span className="fp-project-name">{file.cwd.split(/[\\/]/).filter(Boolean).at(-1)}</span>
								<span className="fp-path-separator"> / </span>
							</>
						)}
						<span className="fp-file-name">{codeWorkspace ? file.name : location.relativePath.split("/").join(" / ")}</span>
						{useTopbarHeader && canEdit && dirty && status !== "saving" && (
							<span className="fp-dirty-dot" title={t("fileUnsaved")} aria-label={t("fileUnsaved")} />
						)}
					</span>
				)}
				{showSaveStatus && <span className="fp-header-status" role="status" data-state={status === "failed" ? "failed" : dirty ? "dirty" : status}>
					{saveLabel}
				</span>}
				{navigable && lspApiOk && lspStatus && (lspStatus.state === "starting" || lspStatus.state === "failed" || lspStatus.state === "missing" || lspStatus.incompleteConfig) && (
					<span className={`fp-lsp-status state-${lspStatus.state}`} role="status" title={lspStatus.message || (lspStatus.incompleteConfig ? t("lspIncompleteConfigHint") : undefined)}>
						{lspStatus.state === "starting"
							? t("lspStateStarting")
							: lspStatus.state === "missing"
								? t("lspStateMissing")
								: lspStatus.state === "failed"
									? t("lspStateFailed")
									: t("lspIncompleteConfig")}
						{(lspStatus.state === "failed" || lspStatus.state === "missing") && (
							<button type="button" className="fp-lsp-retry" onClick={handleLspRetry}>
								<FiRefreshCw aria-hidden="true" />
								{t("retry")}
							</button>
						)}
					</span>
				)}
				{lspNotice && <span className="fp-lsp-notice" role="status">{lspNotice}</span>}
			</>}
			<div className="fp-header-actions">
				{!compact && fileActions}
				<details className="fp-more"><summary aria-label={t("fileMoreActions")} title={t("fileMoreActions")}><FiMoreHorizontal /></summary><div className="fp-more-actions" onClick={(event) => { if (event.target instanceof Element && event.target.closest("button")) event.currentTarget.closest("details")?.removeAttribute("open"); }}>
					{compact && fileActions}
					{isMarkdown && kind === "text" && canEdit && !dialog && (
						<button className="btn" onClick={() => { setDiffMode(null); setMarkdownPreview((value) => !value); setSel(null); }}>
							{showIcons && (markdownPreview ? <FiCode /> : <FiEye />)}
							{markdownPreview ? t("fileViewSource") : t("fileViewPreview")}
						</button>
					)}
					{showMarkdown && !dialog && (
						<button className="btn" onClick={() => setMarkdownOutlineOpen((value) => !value)}>
							{markdownOutlineOpen ? t("fileHideOutline") : t("fileShowOutline")}
						</button>
					)}
					<button className="btn" disabled={disabled} onClick={() => { void downloadFile(file.path, file.name).then((r) => { if (!r.ok && !r.cancelled) setError(r.error); }); }}>{showIcons && <FiDownload />}{t("downloadFile")}</button>
					{kind === "text" && !showMarkdown && <button className="btn" onClick={() => setWrap((value) => !value)}>{codeWorkspace && <FiCornerDownLeft />}{wrap ? t("disableWrap") : t("enableWrap")}</button>}
					{codeWorkspace && <label className="fp-code-theme">{t("settingsCodeTheme")}
						<select value={codeTheme} onChange={event => setCodeTheme(event.currentTarget.value as CodeTheme)}>
							<option value="workspace">{t("codeThemeWorkspace")}</option>
							<option value="light">{t("codeThemeLight")}</option>
							<option value="dark">{t("codeThemeDark")}</option>
							<option value="system">{t("codeThemeSystem")}</option>
						</select>
					</label>}
				</div></details>
				{canEdit && dirty && status !== "saving" && (
					<button
						className={useTopbarHeader ? "fp-header-save" : "btn primary fp-header-save"}
						title={`${t("saveFile")} (${saveShortcut})`}
						aria-label={t("saveFile")}
						disabled={disabled}
						onClick={() => { void formatAndSave(); }}
					>
						{!useTopbarHeader && <FiSave />}
						{!dialog && <span>{useTopbarHeader ? t("save") : t("saveFile")}</span>}
					</button>
				)}
				{!useActionsOnly && !dialog && codeWorkspace && <button type="button" className="fp-nav-btn fp-close-btn" aria-label={t("close")} title={t("close")} disabled={status === "saving"} onClick={handleClose}><FiX aria-hidden="true" /></button>}
			</div>
		</div>
	);

	return (
		<div
			ref={embeddedRef}
			className="fp-embedded"
			data-code-theme={codeWorkspace || codeTheme !== "workspace" ? codeTheme : "light"}
			onKeyDownCapture={(event) => {
				if (!event.nativeEvent.isComposing && (event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "s") {
					event.preventDefault();
					event.stopPropagation();
					void formatAndSave();
					return;
				}
				if (!event.nativeEvent.isComposing && kind === "text" && event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey && event.key === "0") {
					event.preventDefault();
					event.stopPropagation();
					updateZoomLevel(100);
				}
			}}
			onKeyDown={(event) => {
				if (
					!event.nativeEvent.isComposing &&
					canRunPython &&
					((event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "r") ||
						(event.metaKey && event.shiftKey && !event.altKey && event.key.toLowerCase() === "r"))
				) {
					event.preventDefault();
					event.stopPropagation();
					triggerRunPython();
				}
			}}
		>
			<div
				className={`fp ${dialog ? "wiki-main" : ""} ${diffMode ? "show-diff" : ""}`}
				style={{ "--fp-zoom": zoom / 100 } as CSSProperties}
				onMouseUp={(event) => captureMarkdownSelection(event.target, event.currentTarget)}
			>
				{useTopbarHeader ? createPortal(titleRow, headerHost!) : titleRow}
				{externalChanged && dirty && <div className="fp-external-banner" role="alert">{t("fileExternalChanged")}<button type="button" onClick={() => guard.current?.(requestContent)}>{t("fileReload")}</button><button type="button" disabled={remoteText === null} onClick={() => setDiffMode("external")}>{t("fileCompare")}</button></div>}
				{truncated && kind === "text" && !isBinary && (
					<div className="fp-notice"><UiIcon name="warning" /> {t("previewTruncated")}</div>
				)}

				{error && <div className="fp-notice" role="alert">{error}
					<button className="btn" disabled={disabled || status === "saving"} onClick={() => guard.current?.(requestContent)}>{t("fileReload")}</button>
					{conflict && <button className="btn" disabled={disabled} onClick={() => { if (window.confirm(t("fileOverwriteConfirm"))) saveEditing(true); }}>{t("fileOverwrite")}</button>}
				</div>}
				{leave && <div className="fp-leave" role="alertdialog" aria-label={t("fileUnsaved")}>
					<UnsavedChangesDialog title={t("fileUnsaved")} hint={t("fileLeavePrompt")} saving={disabled} busy={status === "saving"} onCancel={() => document.resolveLeave("cancel")} onDiscard={() => document.resolveLeave("discard")} onSave={() => document.resolveLeave("save")} />
				</div>}
				{loading && !loaded && <div className="fp-empty">{t("loading")}</div>}

				{(!loading || !!loaded) && kind === "none" && !isBinary && (
					<div className="fp-empty">{t("previewNotSupported")}</div>
				)}

				{(!loading || !!loaded) && kind === "sqlite" && (
					<Suspense fallback={<div className="fp-empty">{t("loading")}</div>}>
						<SqlitePreview file={file} disabled={disabled || !connected} />
					</Suspense>
				)}

				{(!loading || !!loaded) && kind === "image" && (
					<div className="fp-media-wrap">
						<img
							className="fp-media"
							src={mediaUrl(file.path)}
							alt={file.name}
						/>
					</div>
				)}

				{(!loading || !!loaded) && kind === "video" && (
					<div className="fp-media-wrap">
						<video
							className="fp-media"
							src={mediaUrl(file.path)}
							controls
							preload="metadata"
						/>
					</div>
				)}

				{showMarkdown && loaded && (
					<Suspense fallback={<div className="fp-empty">{t("loading")}</div>}>
						<OpenWikiMarkdownEditor
							file={file}
							value={canEdit ? draft : loaded.text}
							readOnly={!canEdit || disabled || loading || status === "saving"}
							showOutline={markdownOutlineOpen}
							onChange={setDraft}
							onOpenRelative={openRelativeWorkspaceLink}
						/>
					</Suspense>
				)}

				{isBinary &&
					kind !== "image" &&
					kind !== "sqlite" &&
					kind !== "video" &&
					loaded && (
						<div className="fp-hex-wrap">
							<div className="fp-notice">
								{t("binaryFile")}
								{loaded.truncated && t("binaryHexTruncated")}
							</div>
							<pre className="fp-hex">{loaded.text}</pre>
						</div>
					)}

				{!showMarkdown && kind === "text" && !isBinary && loaded && (
					!canEdit && loaded.text.length === 0 ? (
						<div className="fp-empty">{t("emptyFile")}</div>
					) : (
						<CodeFileEditor
							ref={editorRef}
							cacheKey={editorTabKey(file)}
							name={file.name}
							value={canEdit ? draft : loaded.text}
							readOnly={!canEdit || disabled || loading || status === "saving"}
							onChange={setDraft}
							onCursorChange={onCursorMove}
							onSelectLines={(start, end) => { setSel({ start, end }); setSelectionAnchor(null); }}
							wrap={wrap}
							zoom={zoom}
							markers={diffMarkers}
							hunks={diffHunks}
							blame={gitBlameOpen ? gitBlameLines : undefined}
							onSelectBlameCommit={handleSelectBlameCommit}
							pythonRunnable={canRunPython}
							onRunFile={triggerRunPython}
							extensions={lspExtensions}
						/>
					)
				)}
				{onAddLines && sel && !diffMode && <button type="button" className={`fp-quote-selection${selectionAnchor ? " at-selection" : ""}`} style={selectionAnchor ? { left: selectionAnchor.x, top: selectionAnchor.y } : undefined} disabled={disabled} onMouseDown={(event) => event.preventDefault()} onClick={addToChat}>{added ? <FiCheck /> : null}{added ? t("addedToChat") : t("quoteSelection", { name: file.name, start: sel.start, end: sel.end })}</button>}
				{diffMode === "git" && <div className="fp-diff-view" role="region" aria-label={t("fileViewChanges")}>{diffLoading ? <span className="fp-empty">{t("loading")}</span> : gitDiff ? <pre>{gitDiff.split("\n").map((line, index) => <span key={index} className={line.startsWith("+") && !line.startsWith("+++") ? "add" : line.startsWith("-") && !line.startsWith("---") ? "del" : line.startsWith("@@") ? "hunk" : ""}>{line}{"\n"}</span>)}</pre> : <div className="fp-empty">{t("fileNoChanges")}</div>}</div>}
				{diffMode === "external" && <div className="fp-diff-view fp-external-comparison" role="region" aria-label={t("fileCompare")}><section><h3>{t("fileLocalDraft")}</h3><pre>{draft}</pre></section><section><h3>{t("fileDiskVersion")}</h3><pre>{remoteText}</pre></section></div>}
				{gitHistoryOpen && canGitInspect && (
					<Suspense fallback={null}>
						<FileGitHistoryPanel
							cwd={file.cwd}
							path={location.relativePath}
							fileName={file.name}
							initialHash={gitHistoryCommit}
							refreshKey={(scmDirty ?? 0) + readRevision}
							onClose={() => setGitHistoryOpen(false)}
						/>
					</Suspense>
				)}
				{defPicker && (
					<DefinitionPickerPopover
						picker={defPicker}
						file={file}
						currentText={canEdit ? draft : loaded?.text ?? ""}
						currentTruncated={loaded?.truncated ?? false}
						send={send}
						connected={connected}
						onPick={(loc) => {
							setDefPicker(null);
							onOpenLocation?.(loc, defPicker.origin);
						}}
						onClose={() => setDefPicker(null)}
					/>
				)}

				{zoomToast !== null && (
					<div className="fp-zoom-toast" role="status" aria-live="polite">{zoomToast}%</div>
				)}
			</div>
		</div>
	);
});

/** Optional modal shell for consumers outside the sidebar. */
export function FilePreview(props: FilePreviewProps) {
	return props.dialog
		? <div className="single-document-editor"><FilePreviewContent {...props} dialog /></div>
		: <div className="fp-overlay"><FilePreviewContent {...props} /></div>;
}

/** Resolve a link inside `from` to a workspace path; absolute-looking targets pass through. */
function resolveRelativePath(from: string, target: string): string {
	const clean = target.replace(/\\/g, "/").replace(/^\.\//, "");
	if (!clean || clean.startsWith("/")) return clean;
	const base = from.split("/").slice(0, -1);
	for (const part of clean.split("/")) {
		if (part === "..") base.pop();
		else if (part !== "." && part) base.push(part);
	}
	return base.join("/");
}

function isMarkdownFile(name: string): boolean {
	const lower = name.toLowerCase();
	return lower.endsWith(".md") || lower.endsWith(".markdown");
}

/** Match a browser text selection to its source lines without guessing if the
 * rendered text differs from the Markdown source (e.g. bold markup). */
export function findSelectedLineRange(source: string, selected: string): Range | null {
	const text = selected.trim();
	if (!text) return null;
	let start = source.indexOf(text);
	let end = start + text.length;
	if (start < 0) {
		let normalized = "";
		const offsets: number[] = [];
		for (let i = 0; i < source.length; i++) {
			const char = source[i];
			if (/\s/.test(char)) {
				if (normalized.endsWith(" ")) continue;
				normalized += " ";
			} else normalized += char;
			offsets.push(i);
		}
		const needle = text.replace(/\s+/g, " ");
		const at = normalized.indexOf(needle);
		if (at < 0) return null;
		start = offsets[at];
		end = offsets[at + needle.length - 1] + 1;
	}
	return { start: source.slice(0, start).split("\n").length, end: source.slice(0, end).split("\n").length };
}
