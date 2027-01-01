import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import { bracketMatching, indentRange, indentUnit, syntaxTree } from "@codemirror/language";
import { highlightSelectionMatches, search, searchKeymap } from "@codemirror/search";
import { Compartment, EditorState, RangeSetBuilder, StateEffect, StateField, type Extension } from "@codemirror/state";
import {
	Decoration,
	EditorView,
	GutterMarker,
	ViewPlugin,
	drawSelection,
	gutter,
	highlightActiveLine,
	highlightActiveLineGutter,
	keymap,
	lineNumbers,
	type DecorationSet,
	type ViewUpdate,
} from "@codemirror/view";
import { forwardRef, memo, useCallback, useEffect, useImperativeHandle, useRef, useState, type CSSProperties } from "react";
import { createPortal } from "react-dom";
import { FiCheck, FiCopy, FiRotateCcw, FiX } from "react-icons/fi";
import { CODE_THEME_EVENT } from "../code-appearance";
import { codeFileHighlightStyle, codeLanguageExtension } from "../code-editor-languages";
import { computeHunkRollback, type DiffHunk, type FileDiffMarker } from "../file-diff-markers";
import { blameAgeBucket, formatCompactGitDate, shortAuthorName, type GitBlameLine } from "../git-file-client";
import { useI18n } from "../i18n";
import { THEME_CHANGE_EVENT } from "../theme";

export function lineNumberStyle(count: number): CSSProperties {
	return { "--fp-number-width": `${Math.max(2, String(count).length)}ch` } as CSSProperties;
}

export interface CodeFileEditorHandle {
	revealLine(line: number, column?: number, highlight?: boolean | "wiki"): void;
	getCursor(): { line: number; col: number };
	formatSyntaxIndent(fileName: string): string | null;
	getScrollTop(): number;
	setScrollTop(top: number): void;
	focus(): void;
	requestMeasure(): void;
}

const editorHandles = new WeakMap<HTMLElement, CodeFileEditorHandle>();

/** Lookup imperative handle from a `.fp-code-editor` root or any descendant element. */
export function getCodeEditorHandle(element: Element | null | undefined): CodeFileEditorHandle | null {
	const root = element?.closest<HTMLElement>(".fp-code-editor") ?? null;
	return root ? (editorHandles.get(root) ?? null) : null;
}

const DIFF_MARKER_LABELS: Record<"zh" | "en", Record<FileDiffMarker, string>> = {
	zh: {
		added: "Git：新增行（点击查看或还原）",
		changed: "Git：已修改行（点击查看原内容或还原）",
		deleted: "Git：此处删除了行（点击查看删除内容）",
	},
	en: {
		added: "Git: Added line (click to inspect or rollback)",
		changed: "Git: Modified line (click to inspect or rollback)",
		deleted: "Git: Lines deleted here (click to view deleted lines)",
	},
};

class DiffMarkerWidget extends GutterMarker {
	constructor(
		private kind: FileDiffMarker,
		private label: string,
		private joinBottom = false,
	) { super(); }
	eq(other: DiffMarkerWidget) {
		return other.kind === this.kind && other.label === this.label && other.joinBottom === this.joinBottom;
	}
	toDOM() {
		const el = document.createElement("button");
		el.type = "button";
		el.className = `fp-edit-marker ${this.kind}${this.joinBottom ? " join-bottom" : ""}`;
		el.title = this.label;
		el.setAttribute("aria-label", this.label);
		return el;
	}
}

const DIFF_MARKERS: Record<"zh" | "en", Record<FileDiffMarker, [DiffMarkerWidget, DiffMarkerWidget]>> = {
	zh: {
		added: [new DiffMarkerWidget("added", DIFF_MARKER_LABELS.zh.added, false), new DiffMarkerWidget("added", DIFF_MARKER_LABELS.zh.added, true)],
		changed: [new DiffMarkerWidget("changed", DIFF_MARKER_LABELS.zh.changed, false), new DiffMarkerWidget("changed", DIFF_MARKER_LABELS.zh.changed, true)],
		deleted: [new DiffMarkerWidget("deleted", DIFF_MARKER_LABELS.zh.deleted, false), new DiffMarkerWidget("deleted", DIFF_MARKER_LABELS.zh.deleted, false)],
	},
	en: {
		added: [new DiffMarkerWidget("added", DIFF_MARKER_LABELS.en.added, false), new DiffMarkerWidget("added", DIFF_MARKER_LABELS.en.added, true)],
		changed: [new DiffMarkerWidget("changed", DIFF_MARKER_LABELS.en.changed, false), new DiffMarkerWidget("changed", DIFF_MARKER_LABELS.en.changed, true)],
		deleted: [new DiffMarkerWidget("deleted", DIFF_MARKER_LABELS.en.deleted, false), new DiffMarkerWidget("deleted", DIFF_MARKER_LABELS.en.deleted, false)],
	},
};

interface BlameGutterPayload {
	byLine: ReadonlyMap<number, { entry: GitBlameLine; firstInGroup: boolean }>;
	lang: "zh" | "en";
	onSelectCommit?: (hash: string) => void;
}

class BlameMarkerWidget extends GutterMarker {
	constructor(
		private readonly entry: GitBlameLine,
		private readonly firstInGroup: boolean,
		private readonly lang: "zh" | "en",
		private readonly onSelectCommit?: (hash: string) => void,
	) { super(); }
	eq(other: BlameMarkerWidget) {
		return other.entry.hash === this.entry.hash
			&& other.firstInGroup === this.firstInGroup
			&& other.lang === this.lang;
	}
	toDOM() {
		const el = document.createElement("button");
		el.type = "button";
		el.className = `fp-blame-cell${this.firstInGroup ? " is-head" : " is-cont"}${this.entry.uncommitted ? " is-uncommitted" : ""}`;
		el.dataset.age = String(blameAgeBucket(this.entry));
		const dateText = this.entry.uncommitted
			? (this.lang === "zh" ? "未提交" : "Uncommitted")
			: formatCompactGitDate(this.entry.authorTime, this.lang);
		const authorText = this.entry.uncommitted ? "" : shortAuthorName(this.entry.author);
		el.title = this.entry.uncommitted
			? (this.lang === "zh" ? "当前工作区未提交修改" : "Uncommitted working tree changes")
			: `${this.entry.shortHash} · ${this.entry.author} · ${dateText}\n${this.entry.summary}`;
		if (this.firstInGroup) {
			const dateSpan = document.createElement("span");
			dateSpan.className = "fp-blame-date";
			dateSpan.textContent = dateText;
			el.appendChild(dateSpan);
			if (authorText) {
				const authorSpan = document.createElement("span");
				authorSpan.className = "fp-blame-author";
				authorSpan.textContent = authorText;
				el.appendChild(authorSpan);
			}
		}
		if (!this.entry.uncommitted && this.onSelectCommit) {
			const hash = this.entry.hash;
			const handler = this.onSelectCommit;
			el.addEventListener("click", (event) => {
				event.preventDefault();
				event.stopPropagation();
				handler(hash);
			});
		} else {
			el.disabled = true;
		}
		return el;
	}
}

const setBlamePayload = StateEffect.define<BlameGutterPayload | null>();
const blamePayloadField = StateField.define<BlameGutterPayload | null>({
	create: () => null,
	update(value, tr) {
		for (const effect of tr.effects) {
			if (effect.is(setBlamePayload)) return effect.value;
		}
		return value;
	},
});

const blameGutter = gutter({
	class: "fp-cm-blame-gutter",
	lineMarker(view, line) {
		const payload = view.state.field(blamePayloadField);
		if (!payload) return null;
		const lineNo = view.state.doc.lineAt(line.from).number;
		const hit = payload.byLine.get(lineNo);
		if (!hit) return null;
		return new BlameMarkerWidget(hit.entry, hit.firstInGroup, payload.lang, payload.onSelectCommit);
	},
	lineMarkerChange(update) {
		return update.transactions.some(tr => tr.effects.some(e => e.is(setBlamePayload)));
	},
});

function buildBlamePayload(
	lines: readonly GitBlameLine[] | undefined,
	lang: "zh" | "en",
	onSelectCommit?: (hash: string) => void,
): BlameGutterPayload | null {
	if (!lines || lines.length === 0) return null;
	const byLine = new Map<number, { entry: GitBlameLine; firstInGroup: boolean }>();
	let prevHash = "";
	for (const entry of lines) {
		byLine.set(entry.line, { entry, firstInGroup: entry.hash !== prevHash });
		prevHash = entry.hash;
	}
	return { byLine, lang, onSelectCommit };
}

const PY_MAIN_LINE_RE = /^\s*if\s+__name__\s*==\s*["']__main__["']\s*:/;

class PythonRunMarkerWidget extends GutterMarker {
	constructor(private readonly label: string, private readonly onRun: () => void) { super(); }
	eq(other: PythonRunMarkerWidget) { return other.label === this.label; }
	toDOM() {
		const btn = document.createElement("button");
		btn.type = "button";
		btn.className = "fp-py-run-gutter-btn";
		btn.title = this.label;
		btn.setAttribute("aria-label", this.label);
		const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
		svg.setAttribute("viewBox", "0 0 12 12");
		svg.setAttribute("width", "11");
		svg.setAttribute("height", "11");
		svg.setAttribute("aria-hidden", "true");
		const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
		path.setAttribute("d", "M2.8 2.1v7.8L9.8 6 2.8 2.1z");
		path.setAttribute("fill", "currentColor");
		svg.appendChild(path);
		btn.appendChild(svg);
		btn.addEventListener("mousedown", (e) => { e.preventDefault(); e.stopPropagation(); });
		btn.addEventListener("click", (e) => {
			e.preventDefault();
			e.stopPropagation();
			this.onRun();
		});
		return btn;
	}
}

interface DiffMarkersPayload {
	markers: ReadonlyMap<number, FileDiffMarker> | undefined;
	lang: "zh" | "en";
	onInspectLine?: (lineNo: number, rect: DOMRect) => void;
}

const setDiffMarkers = StateEffect.define<DiffMarkersPayload>();
const diffMarkersField = StateField.define<DiffMarkersPayload>({
	create: () => ({ markers: undefined, lang: "zh" }),
	update(value, tr) {
		for (const effect of tr.effects) {
			if (effect.is(setDiffMarkers)) return effect.value;
		}
		return value;
	},
});

const diffGutter = gutter({
	class: "fp-cm-diff-gutter",
	lineMarker(view, line) {
		const payload = view.state.field(diffMarkersField);
		if (!payload.markers || payload.markers.size === 0) return null;
		const lineNo = view.state.doc.lineAt(line.from).number;
		const kind = payload.markers.get(lineNo);
		if (!kind) return null;
		const nextKind = payload.markers.get(lineNo + 1);
		const joinBottom = (kind === "added" || kind === "changed") && (nextKind === "added" || nextKind === "changed");
		return DIFF_MARKERS[payload.lang][kind][joinBottom ? 1 : 0];
	},
	lineMarkerChange(update) {
		return update.transactions.some(tr => tr.effects.some(e => e.is(setDiffMarkers)));
	},
	domEventHandlers: {
		mousedown(view, line, event) {
			const payload = view.state.field(diffMarkersField);
			const lineNo = view.state.doc.lineAt(line.from).number;
			if (!payload.markers?.has(lineNo)) return false;
			event.preventDefault();
			event.stopPropagation();
			return true;
		},
		click(view, line, event) {
			const payload = view.state.field(diffMarkersField);
			const lineNo = view.state.doc.lineAt(line.from).number;
			if (!payload.markers?.has(lineNo) || !payload.onInspectLine) return false;
			event.preventDefault();
			event.stopPropagation();
			const target = event.target instanceof Element ? event.target : view.dom;
			payload.onInspectLine(lineNo, target.getBoundingClientRect());
			return true;
		},
	},
});

const setFlashLine = StateEffect.define<{ line: number; kind: "tool" | "wiki" } | null>();
const flashLineField = StateField.define<DecorationSet>({
	create: () => Decoration.none,
	update(value, tr) {
		for (const effect of tr.effects) {
			if (effect.is(setFlashLine)) {
				if (effect.value === null || effect.value.line < 1 || effect.value.line > tr.state.doc.lines) {
					return Decoration.none;
				}
				const line = tr.state.doc.line(effect.value.line);
				const spec = effect.value.kind === "wiki"
					? Decoration.line({ attributes: { "data-wiki-hit": "" } })
					: Decoration.line({ class: "from-tool" });
				return Decoration.set([spec.range(line.from)]);
			}
		}
		return tr.docChanged ? value.map(tr.changes) : value;
	},
	provide: field => EditorView.decorations.from(field),
});

/** Attach 1-based `data-line` attributes to visible `.cm-line` rows for tooling & Wiki anchors. */
const lineDataAttribute = ViewPlugin.fromClass(class {
	decorations: DecorationSet;
	constructor(view: EditorView) {
		this.decorations = this.build(view);
	}
	update(update: ViewUpdate) {
		if (update.docChanged || update.viewportChanged) {
			this.decorations = this.build(update.view);
		}
	}
	private build(view: EditorView) {
		const builder = new RangeSetBuilder<Decoration>();
		const doc = view.state.doc;
		for (const { from, to } of view.visibleRanges) {
			let pos = from;
			while (pos <= to) {
				const line = doc.lineAt(pos);
				builder.add(line.from, line.from, Decoration.line({ attributes: { "data-line": String(line.number) } }));
				pos = line.to + 1;
			}
		}
		return builder.finish();
	}
}, { decorations: v => v.decorations });

function isDarkSurface(el: HTMLElement | null): boolean {
	if (!el) return document.documentElement.dataset.appearance === "dark";
	const cs = getComputedStyle(el);
	if (cs.colorScheme === "dark") return true;
	if (cs.colorScheme === "light") return false;
	return document.documentElement.dataset.appearance === "dark";
}

function buildCodeEditorTheme(dark: boolean): Extension {
	return EditorView.theme({
		"&": {
			height: "100%",
			backgroundColor: "var(--file-code-bg)",
			color: "var(--file-code-fg)",
			fontSize: "calc(14px * var(--fp-zoom, 1))",
			lineHeight: "1.65",
		},
		".cm-scroller": {
			fontFamily: "var(--mono)",
			lineHeight: "1.65",
			tabSize: "4",
			overflow: "auto",
		},
		".cm-content": {
			caretColor: "var(--file-code-fg)",
			padding: "12px 14px 12px 0",
		},
		".cm-line": {
			padding: "0 14px 0 12px",
		},
		".cm-cursor, .cm-dropCursor": {
			borderLeftColor: "var(--file-code-fg)",
		},
		"&.cm-focused .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection": {
			backgroundColor: "color-mix(in srgb, var(--file-code-function, var(--file-code-keyword)) 22%, transparent)",
		},
		".cm-selectionMatch": {
			backgroundColor: "color-mix(in srgb, var(--file-code-function, var(--file-code-keyword)) 14%, transparent)",
		},
		".cm-gutters": {
			backgroundColor: "var(--file-code-bg)",
			color: "var(--file-code-comment)",
			borderRight: "1px solid var(--island-gutter-border, var(--border-soft))",
			paddingLeft: "6px",
			userSelect: "none",
		},
		".cm-lineNumbers .cm-gutterElement": {
			minWidth: "calc(var(--fp-number-width, 2ch) + 18px)",
			padding: "0 12px 0 4px",
			textAlign: "right",
			fontSize: "0.9em",
			fontVariantNumeric: "tabular-nums",
		},
		".cm-activeLine": {
			backgroundColor: "var(--island-active-line, color-mix(in srgb, var(--file-code-fg) 4%, transparent))",
		},
		".cm-activeLineGutter": {
			backgroundColor: "var(--island-active-line, transparent)",
			color: "var(--file-code-fg)",
			fontWeight: "500",
		},
		".cm-panels": {
			backgroundColor: "var(--bg-elev)",
			color: "var(--text)",
			borderBottom: "1px solid var(--border-soft)",
		},
		".cm-search": {
			fontFamily: "var(--sans)",
			fontSize: "12.5px",
			padding: "6px 10px",
		},
		".cm-textfield": {
			backgroundColor: "var(--bg)",
			color: "var(--text)",
			border: "1px solid var(--border)",
			borderRadius: "var(--r-sm)",
		},
		".cm-button": {
			backgroundImage: "none",
			backgroundColor: "var(--bg-elev)",
			color: "var(--text)",
			border: "1px solid var(--border)",
			borderRadius: "var(--r-sm)",
		},
		".cm-tooltip": {
			backgroundColor: "var(--bg-elev)",
			color: "var(--text)",
			border: "1px solid var(--border)",
			borderRadius: "var(--r-md)",
			boxShadow: "var(--card-shadow)",
		},
	}, { dark });
}

export interface CodeFileEditorProps {
	cacheKey?: string;
	value: string;
	name: string;
	readOnly: boolean;
	wrap: boolean;
	zoom?: number;
	markers?: ReadonlyMap<number, FileDiffMarker>;
	hunks?: ReadonlyMap<number, DiffHunk>;
	blame?: readonly GitBlameLine[];
	onSelectBlameCommit?: (hash: string) => void;
	pythonRunnable?: boolean;
	onRunFile?: () => void;
	onChange: (value: string) => void;
	onSelectLines?: (start: number, end: number) => void;
	onCursorChange?: (position: { line: number; col: number }) => void;
	extensions?: Extension[];
}

interface ActiveHunkPopover {
	hunk: DiffHunk;
	anchor: { left: number; right: number; top: number; bottom: number };
}

function DiffHunkPopover({
	state,
	readOnly,
	onRollback,
	onClose,
}: {
	state: ActiveHunkPopover;
	readOnly: boolean;
	onRollback: (hunk: DiffHunk) => void;
	onClose: () => void;
}) {
	const { t } = useI18n();
	const ref = useRef<HTMLDivElement>(null);
	const [copied, setCopied] = useState(false);

	useEffect(() => {
		const onDown = (event: PointerEvent) => {
			const target = event.target as HTMLElement | null;
			if (!target || ref.current?.contains(target) || target.closest(".fp-cm-diff-gutter")) return;
			onClose();
		};
		const onKey = (event: KeyboardEvent) => {
			if (event.key === "Escape") {
				event.preventDefault();
				event.stopPropagation();
				onClose();
			}
		};
		document.addEventListener("pointerdown", onDown, true);
		window.addEventListener("keydown", onKey, true);
		return () => {
			document.removeEventListener("pointerdown", onDown, true);
			window.removeEventListener("keydown", onKey, true);
		};
	}, [onClose]);

	const { hunk, anchor } = state;
	const popupWidth = Math.min(540, Math.max(300, window.innerWidth - 32));
	const estHeight = hunk.oldLines.length > 0 ? Math.min(300, 52 + hunk.oldLines.length * 21) : 84;
	const left = Math.max(12, Math.min(anchor.right + 10, window.innerWidth - popupWidth - 12));
	const top = anchor.bottom + estHeight + 16 > window.innerHeight
		? Math.max(12, anchor.top - estHeight - 6)
		: Math.max(12, anchor.top - 4);

	const rangeLabel = hunk.kind === "deleted" || hunk.startLine === hunk.endLine
		? `L${hunk.startLine}`
		: `L${hunk.startLine}–${hunk.endLine}`;
	const titleLabel = hunk.kind === "deleted"
		? t("diffHunkDeleted", { n: hunk.oldLines.length })
		: hunk.kind === "changed"
			? t("diffHunkChanged", { n: hunk.oldLines.length })
			: t("diffHunkAdded", { n: hunk.newLineCount });

	const handleCopy = () => {
		if (!hunk.oldLines.length) return;
		const text = hunk.oldLines.join("\n");
		void navigator.clipboard?.writeText(text).then(() => {
			setCopied(true);
			window.setTimeout(() => setCopied(false), 1400);
		}).catch(() => {});
	};

	return createPortal(
		<div
			ref={ref}
			className="diff-hunk-popover"
			role="dialog"
			aria-label={titleLabel}
			style={{ left, top, width: popupWidth }}
		>
			<div className="diff-hunk-head">
				<span className={`diff-hunk-badge is-${hunk.kind}`}>{titleLabel}</span>
				<span className="diff-hunk-range">{rangeLabel}</span>
				<div className="diff-hunk-actions">
					{hunk.oldLines.length > 0 && (
						<button
							type="button"
							className="diff-hunk-btn"
							title={t(copied ? "diffHunkCopied" : "diffHunkCopy")}
							aria-label={t(copied ? "diffHunkCopied" : "diffHunkCopy")}
							onClick={handleCopy}
						>
							{copied ? <FiCheck aria-hidden="true" /> : <FiCopy aria-hidden="true" />}
							<span>{t(copied ? "diffHunkCopied" : "diffHunkCopy")}</span>
						</button>
					)}
					{!readOnly && (
						<button
							type="button"
							className="diff-hunk-btn is-rollback"
							title={t("diffHunkRollback")}
							aria-label={t("diffHunkRollback")}
							onClick={() => onRollback(hunk)}
						>
							<FiRotateCcw aria-hidden="true" />
							<span>{t("diffHunkRollback")}</span>
						</button>
					)}
					<button
						type="button"
						className="diff-hunk-icon-btn"
						title={t("close")}
						aria-label={t("close")}
						onClick={onClose}
					>
						<FiX aria-hidden="true" />
					</button>
				</div>
			</div>
			{hunk.oldLines.length > 0 ? (
				<div className="diff-hunk-code" role="region" aria-label={titleLabel}>
					{hunk.oldLines.map((lineText, idx) => (
						<div key={idx} className="diff-hunk-line">
							<span className="diff-hunk-sign" aria-hidden="true">-</span>
							<code>{lineText || " "}</code>
						</div>
					))}
				</div>
			) : (
				<div className="diff-hunk-empty">{t("diffHunkAddedHint", { n: hunk.newLineCount })}</div>
			)}
		</div>,
		document.body,
	);
}

const CM_COMPARTMENTS = {
	language: new Compartment(),
	readOnly: new Compartment(),
	wrap: new Compartment(),
	theme: new Compartment(),
	attrs: new Compartment(),
	blame: new Compartment(),
	pyRun: new Compartment(),
	extra: new Compartment(),
	listener: new Compartment(),
};

const MAX_EDITOR_STATE_CACHE = 24;
const MAX_CACHED_DOC_CHARS = 512 * 1024;
const editorStateCache = new Map<string, { state: EditorState; scrollTop: number }>();

function getCachedEditorState(key: string) {
	const entry = editorStateCache.get(key);
	if (!entry) return undefined;
	editorStateCache.delete(key);
	editorStateCache.set(key, entry);
	return entry;
}

function setCachedEditorState(key: string, state: EditorState, scrollTop: number) {
	if (state.doc.length > MAX_CACHED_DOC_CHARS) {
		editorStateCache.delete(key);
		return;
	}
	editorStateCache.delete(key);
	editorStateCache.set(key, { state, scrollTop });
	while (editorStateCache.size > MAX_EDITOR_STATE_CACHE) {
		const oldest = editorStateCache.keys().next().value;
		if (oldest === undefined) break;
		editorStateCache.delete(oldest);
	}
}

export const CodeFileEditor = memo(forwardRef<CodeFileEditorHandle, CodeFileEditorProps>(function CodeFileEditor(
	{ cacheKey, value, name, readOnly, wrap, zoom = 100, markers, hunks, blame, onSelectBlameCommit, pythonRunnable = false, onRunFile, onChange, onSelectLines, onCursorChange, extensions },
	ref,
) {
	const { t, locale: lang } = useI18n();
	const hostRef = useRef<HTMLDivElement>(null);
	const viewRef = useRef<EditorView | null>(null);
	const flashTimerRef = useRef<number | null>(null);
	const [activeHunk, setActiveHunk] = useState<ActiveHunkPopover | null>(null);

	const hunksRef = useRef(hunks);
	hunksRef.current = hunks;
	const onInspectDiffLine = useCallback((lineNo: number, rect: DOMRect) => {
		const hunk = hunksRef.current?.get(lineNo);
		if (!hunk) return;
		setActiveHunk((prev) =>
			prev && prev.hunk.startLine === hunk.startLine && prev.hunk.endLine === hunk.endLine && prev.hunk.kind === hunk.kind
				? null
				: { hunk, anchor: { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom } },
		);
	}, []);
	const handleRollbackHunk = useCallback((hunk: DiffHunk) => {
		const view = viewRef.current;
		if (!view || readOnly) return;
		const change = computeHunkRollback(view.state.doc.toString(), hunk);
		if (!change) return;
		view.dispatch({ changes: change });
		setActiveHunk(null);
		view.focus();
	}, [readOnly]);

	const onChangeRef = useRef(onChange);
	onChangeRef.current = onChange;
	const onSelectLinesRef = useRef(onSelectLines);
	onSelectLinesRef.current = onSelectLines;
	const onCursorChangeRef = useRef(onCursorChange);
	onCursorChangeRef.current = onCursorChange;
	const onSelectBlameCommitRef = useRef(onSelectBlameCommit);
	onSelectBlameCommitRef.current = onSelectBlameCommit;
	const onRunFileRef = useRef(onRunFile);
	onRunFileRef.current = onRunFile;

	const compartments = CM_COMPARTMENTS;

	const handle: CodeFileEditorHandle = useRef<CodeFileEditorHandle>({
		revealLine(line: number, column = 1, highlight: boolean | "wiki" = false) {
			const view = viewRef.current;
			if (!view) return;
			const clampedLine = Math.max(1, Math.min(line, view.state.doc.lines));
			const info = view.state.doc.line(clampedLine);
			const anchor = Math.min(info.to, info.from + Math.max(0, column - 1));
			const effects: StateEffect<unknown>[] = [
				EditorView.scrollIntoView(anchor, { y: "center" }),
			];
			if (highlight) {
				const kind = highlight === "wiki" ? "wiki" : "tool";
				effects.push(setFlashLine.of({ line: clampedLine, kind }));
				if (flashTimerRef.current !== null) window.clearTimeout(flashTimerRef.current);
				flashTimerRef.current = window.setTimeout(() => {
					flashTimerRef.current = null;
					viewRef.current?.dispatch({ effects: setFlashLine.of(null) });
				}, kind === "wiki" ? 3000 : 2000);
			}
			view.dispatch({ selection: { anchor }, effects });
			if (highlight !== "wiki") view.focus();
		},
		getCursor() {
			const view = viewRef.current;
			if (!view) return { line: 1, col: 1 };
			const head = view.state.selection.main.head;
			const info = view.state.doc.lineAt(head);
			return { line: info.number, col: head - info.from + 1 };
		},
		formatSyntaxIndent(fileName: string) {
			const view = viewRef.current;
			if (!view || readOnly) return null;
			const lower = fileName.toLowerCase();
			const dot = lower.lastIndexOf(".");
			const ext = dot >= 0 ? lower.slice(dot) : "";
			if (![".css", ".scss", ".less", ".html", ".htm", ".java"].includes(ext)) return null;
			const docLen = view.state.doc.length;
			if (docLen === 0 || docLen > 256 * 1024) return null;
			let hasError = false;
			syntaxTree(view.state).cursor().iterate((node) => {
				if (node.type.isError) {
					hasError = true;
					return false;
				}
				return undefined;
			});
			if (hasError) return null;
			const changes = indentRange(view.state, 0, docLen);
			if (changes.empty) return null;
			return changes.apply(view.state.doc).toString();
		},
		getScrollTop() {
			return viewRef.current?.scrollDOM.scrollTop ?? 0;
		},
		setScrollTop(top: number) {
			if (viewRef.current) viewRef.current.scrollDOM.scrollTop = top;
		},
		focus() {
			viewRef.current?.focus();
		},
		requestMeasure() {
			viewRef.current?.requestMeasure();
		},
	}).current;

	useImperativeHandle(ref, () => handle, [handle]);

	// Mount EditorView once per file component lifetime.
	useEffect(() => {
		const host = hostRef.current;
		if (!host) return;
		editorHandles.set(host, handle);

		const readOnlyExt = (ro: boolean): Extension => [
			EditorState.readOnly.of(ro),
			EditorView.editable.of(!ro),
		];
		const attrsExt = (ro: boolean, label: string): Extension => EditorView.contentAttributes.of({
			class: ro ? "fp-editor-readonly" : "fp-editor",
			"aria-label": label,
			spellcheck: "false",
			autocapitalize: "off",
			autocorrect: "off",
			...(ro ? { tabindex: "0" } : {}),
		});

		const buildPyRunGutter = (enabled: boolean, runLabel: string): Extension => {
			if (!enabled) return [];
			const marker = new PythonRunMarkerWidget(runLabel, () => onRunFileRef.current?.());
			return gutter({
				class: "fp-cm-pyrun-gutter",
				lineMarker(view, line) {
					const text = view.state.doc.lineAt(line.from).text;
					return PY_MAIN_LINE_RE.test(text) ? marker : null;
				},
			});
		};

		const buildUpdateListener = (): Extension => EditorView.updateListener.of((update) => {
			if (update.docChanged) {
				onChangeRef.current(update.state.doc.toString());
			}
			if (update.selectionSet) {
				const main = update.state.selection.main;
				const headLine = update.state.doc.lineAt(main.head);
				onCursorChangeRef.current?.({
					line: headLine.number,
					col: main.head - headLine.from + 1,
				});
				if (!main.empty) {
					const start = update.state.doc.lineAt(main.from).number;
					const end = update.state.doc.lineAt(Math.max(main.from, main.to - 1)).number;
					onSelectLinesRef.current?.(start, end);
				}
			}
		});

		const cached = cacheKey ? getCachedEditorState(cacheKey) : undefined;
		const reuseCached = !!cached && cached.state.doc.toString() === value;
		const state = reuseCached
			? cached.state
			: EditorState.create({
				doc: value,
				extensions: [
					blamePayloadField,
					compartments.blame.of(blame && blame.length > 0 ? blameGutter : []),
					diffMarkersField,
					diffGutter,
					lineNumbers(),
					compartments.pyRun.of(buildPyRunGutter(pythonRunnable, t("pyRunFileTip"))),
					flashLineField,
					lineDataAttribute,
					highlightActiveLine(),
					highlightActiveLineGutter(),
					drawSelection(),
					bracketMatching(),
					highlightSelectionMatches(),
					history(),
					indentUnit.of("\t"),
					EditorState.tabSize.of(4),
					search({ top: true }),
					keymap.of([
						...searchKeymap,
						...defaultKeymap,
						...historyKeymap,
						indentWithTab,
					]),
					codeFileHighlightStyle,
					compartments.theme.of(buildCodeEditorTheme(isDarkSurface(host))),
					compartments.language.of(codeLanguageExtension(name)),
					compartments.readOnly.of(readOnlyExt(readOnly)),
					compartments.wrap.of(wrap ? EditorView.lineWrapping : []),
					compartments.attrs.of(attrsExt(readOnly, t("editFile"))),
					compartments.extra.of(extensions ?? []),
					compartments.listener.of(buildUpdateListener()),
				],
			});

		const view = new EditorView({ state, parent: host });
		viewRef.current = view;
		if (reuseCached) {
			view.dispatch({
				effects: [
					compartments.listener.reconfigure(buildUpdateListener()),
					compartments.theme.reconfigure(buildCodeEditorTheme(isDarkSurface(host))),
					compartments.language.reconfigure(codeLanguageExtension(name)),
					compartments.readOnly.reconfigure(readOnlyExt(readOnly)),
					compartments.wrap.reconfigure(wrap ? EditorView.lineWrapping : []),
					compartments.attrs.reconfigure(attrsExt(readOnly, t("editFile"))),
					compartments.pyRun.reconfigure(buildPyRunGutter(pythonRunnable, t("pyRunFileTip"))),
					compartments.blame.reconfigure(blame && blame.length > 0 ? blameGutter : []),
					compartments.extra.reconfigure(extensions ?? []),
					setFlashLine.of(null),
				],
			});
			view.scrollDOM.scrollTop = cached.scrollTop;
			requestAnimationFrame(() => {
				if (viewRef.current === view) view.scrollDOM.scrollTop = cached.scrollTop;
			});
		}
		if (markers && markers.size > 0) {
			view.dispatch({ effects: setDiffMarkers.of({ markers, lang, onInspectLine: onInspectDiffLine }) });
		}
		if (blame && blame.length > 0) {
			view.dispatch({
				effects: setBlamePayload.of(buildBlamePayload(blame, lang, (h) => onSelectBlameCommitRef.current?.(h))),
			});
		}

		const syncTheme = () => {
			const currentView = viewRef.current;
			if (!currentView || !hostRef.current) return;
			currentView.dispatch({
				effects: compartments.theme.reconfigure(buildCodeEditorTheme(isDarkSurface(hostRef.current))),
			});
			currentView.requestMeasure();
		};
		const mq = window.matchMedia("(prefers-color-scheme: dark)");
		window.addEventListener(THEME_CHANGE_EVENT, syncTheme);
		window.addEventListener(CODE_THEME_EVENT, syncTheme);
		mq.addEventListener("change", syncTheme);
		const observer = new MutationObserver(syncTheme);
		observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-appearance", "data-theme"] });
		const codeThemeHost = host.closest("[data-code-theme]");
		if (codeThemeHost) {
			observer.observe(codeThemeHost, { attributes: true, attributeFilter: ["data-code-theme"] });
		}

		return () => {
			if (flashTimerRef.current !== null) {
				window.clearTimeout(flashTimerRef.current);
				flashTimerRef.current = null;
			}
			window.removeEventListener(THEME_CHANGE_EVENT, syncTheme);
			window.removeEventListener(CODE_THEME_EVENT, syncTheme);
			mq.removeEventListener("change", syncTheme);
			observer.disconnect();
			editorHandles.delete(host);
			if (cacheKey) {
				setCachedEditorState(cacheKey, view.state, view.scrollDOM.scrollTop);
			}
			view.destroy();
			viewRef.current = null;
		};
		// eslint-disable-next-line react-hooks/exhaustive-deps -- compartments handle reactive updates below
	}, []);

	// Sync external value changes (file reload, discard, reset, auto-format) without losing cursor or scroll.
	useEffect(() => {
		const view = viewRef.current;
		if (!view) return;
		const current = view.state.doc.toString();
		if (value === current) return;
		const head = view.state.selection.main.head;
		const headLine = view.state.doc.lineAt(head);
		const lineNo = headLine.number;
		const colOffset = head - headLine.from;
		const scrollTop = view.scrollDOM.scrollTop;

		let start = 0;
		const minLen = Math.min(current.length, value.length);
		while (start < minLen && current.charCodeAt(start) === value.charCodeAt(start)) start++;
		let end = 0;
		while (
			end < minLen - start &&
			current.charCodeAt(current.length - 1 - end) === value.charCodeAt(value.length - 1 - end)
		) {
			end++;
		}
		const tr = view.state.update({
			changes: { from: start, to: current.length - end, insert: value.slice(start, value.length - end) },
		});
		const nextDoc = tr.state.doc;
		const targetLine = nextDoc.line(Math.min(lineNo, nextDoc.lines));
		const anchor = Math.min(targetLine.to, targetLine.from + colOffset);
		view.dispatch({
			changes: { from: start, to: current.length - end, insert: value.slice(start, value.length - end) },
			selection: { anchor },
		});
		view.scrollDOM.scrollTop = scrollTop;
	}, [value]);

	useEffect(() => {
		viewRef.current?.dispatch({
			effects: compartments.language.reconfigure(codeLanguageExtension(name)),
		});
	}, [name, compartments]);

	useEffect(() => {
		viewRef.current?.dispatch({
			effects: [
				compartments.readOnly.reconfigure([
					EditorState.readOnly.of(readOnly),
					EditorView.editable.of(!readOnly),
				]),
				compartments.attrs.reconfigure(EditorView.contentAttributes.of({
					class: readOnly ? "fp-editor-readonly" : "fp-editor",
					"aria-label": t("editFile"),
					spellcheck: "false",
					autocapitalize: "off",
					autocorrect: "off",
					...(readOnly ? { tabindex: "0" } : {}),
				})),
			],
		});
	}, [readOnly, t, compartments]);

	useEffect(() => {
		const view = viewRef.current;
		if (!view) return;
		view.dispatch({
			effects: compartments.wrap.reconfigure(wrap ? EditorView.lineWrapping : []),
		});
		view.requestMeasure();
	}, [wrap, compartments]);

	useEffect(() => {
		viewRef.current?.dispatch({
			effects: setDiffMarkers.of({ markers, lang, onInspectLine: onInspectDiffLine }),
		});
	}, [markers, lang, onInspectDiffLine]);

	useEffect(() => {
		setActiveHunk(null);
	}, [name]);

	useEffect(() => {
		const view = viewRef.current;
		if (!view) return;
		const payload = buildBlamePayload(blame, lang, (h) => onSelectBlameCommitRef.current?.(h));
		view.dispatch({
			effects: [
				compartments.blame.reconfigure(payload ? blameGutter : []),
				setBlamePayload.of(payload),
			],
		});
		view.requestMeasure();
	}, [blame, lang, compartments]);

	useEffect(() => {
		const view = viewRef.current;
		if (!view) return;
		const marker = pythonRunnable ? new PythonRunMarkerWidget(t("pyRunFileTip"), () => onRunFileRef.current?.()) : null;
		view.dispatch({
			effects: compartments.pyRun.reconfigure(marker ? gutter({
				class: "fp-cm-pyrun-gutter",
				lineMarker(v, line) {
					return PY_MAIN_LINE_RE.test(v.state.doc.lineAt(line.from).text) ? marker : null;
				},
			}) : []),
		});
	}, [pythonRunnable, t, compartments]);

	useEffect(() => {
		viewRef.current?.dispatch({
			effects: compartments.extra.reconfigure(extensions ?? []),
		});
	}, [extensions, compartments]);

	// Re-measure font/line metrics whenever zoom changes so caret & click coordinates stay exact.
	useEffect(() => {
		viewRef.current?.requestMeasure();
	}, [zoom]);

	const lineCount = value ? value.split("\n").length : 1;
	return (
		<>
			<div
				ref={hostRef}
				className={`fp-code-editor ${wrap ? "" : "no-wrap"}`}
				style={lineNumberStyle(lineCount)}
			/>
			{activeHunk && (
				<DiffHunkPopover
					state={activeHunk}
					readOnly={readOnly}
					onRollback={handleRollbackHunk}
					onClose={() => setActiveHunk(null)}
				/>
			)}
		</>
	);
}));
