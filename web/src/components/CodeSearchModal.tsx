import { useDialogFocus } from "../use-dialog-focus";
import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { FiCode, FiFile, FiFilter, FiFolder, FiHash, FiSearch, FiX } from "react-icons/fi";
import type { ClientMessage, ContentSearchMatch, FileSearchResult, ServerMessage } from "../types";
import { getClientId, SEARCH_CONTENT_EVENT } from "../use-workbench";
import { withToken } from "../auth-token";
import { useT } from "../i18n";
import { FileTreeIcon } from "./FileTreeIcon";
import { groupMatches, highlightPattern, previewWindow, splitByRanges, type SearchToggles } from "../code-search-view";
import {
	isLanguageApiAvailable,
	languageWorkspaceSymbols,
	symbolKindLabel,
	type LanguageLocation,
	type LanguageWorkspaceSymbol,
} from "../language-client";

let searchSequence = Date.now();
const nextRequestId = () => ++searchSequence;

type Mode = "code" | "file" | "symbol";
type ContentResult = Extract<ServerMessage, { type: "search_content_result" }>;

interface WorkspaceCodeMatch extends ContentSearchMatch {
	projectCwd?: string;
	projectName?: string;
}

interface WorkspaceFileItem {
	projectCwd: string;
	projectName?: string;
	path: string;
	name: string;
}

interface WorkspaceSymbolItem extends LanguageWorkspaceSymbol {
	projectCwd?: string;
	projectName?: string;
}

interface CodeSearchModalProps {
	send: (msg: ClientMessage) => boolean;
	cwd: string;
	workspaceLabel?: string;
	activePath?: string;
	recentFiles?: { cwd?: string; projectName?: string; path: string; name: string }[];
	fileSearch: { reqId: number; ok: boolean; results: FileSearchResult[]; truncated?: boolean } | null;
	onClose: () => void;
	onPreviewFile: (path: string, name: string, projectCwd?: string, line?: number, col?: number) => void;
	onOpenLocation?: (location: LanguageLocation, projectCwd?: string) => void;
}

/** Workspace file text for the preview pane; cached per dialog, read through the authenticated file route. */
function useFileLines() {
	const cache = useRef(new Map<string, Promise<string[] | null>>());
	return useCallback((projectCwd: string, path: string) => {
		const key = `${projectCwd}\0${path}`;
		let pending = cache.current.get(key);
		if (!pending) {
			const url = withToken(`/api/file?clientId=${encodeURIComponent(getClientId())}&cwd=${encodeURIComponent(projectCwd)}&path=${encodeURIComponent(path)}&download=1`);
			pending = fetch(url).then(response => response.ok ? response.text() : null).then(text => text === null ? null : text.replace(/\r\n/g, "\n").split("\n")).catch(() => null);
			cache.current.set(key, pending);
		}
		return pending;
	}, []);
}

function Highlighted({ text, ranges }: { text: string; ranges: [number, number][] }) {
	return <>{splitByRanges(text, ranges).map((part, index) => part.hit ? <mark key={index}>{part.text}</mark> : <Fragment key={index}>{part.text}</Fragment>)}</>;
}

/**
 * ⌘P search (code-search guide, step 1): code mode streams ripgrep matches grouped by file with a
 * preview around the hit; file-name mode keeps the original filename search.
 */
export function CodeSearchModal({ send, cwd, workspaceLabel, activePath, recentFiles = [], fileSearch, onClose, onPreviewFile, onOpenLocation }: CodeSearchModalProps) {
	const t = useT();
	const dialogRef = useDialogFocus();
	const inputRef = useRef<HTMLInputElement>(null);
	const [mode, setMode] = useState<Mode>("code");
	const [query, setQuery] = useState("");
	const [toggles, setToggles] = useState<SearchToggles>({ caseSensitive: false, wholeWord: false, regex: false });
	const [include, setInclude] = useState("");
	const [active, setActive] = useState(0);
	const [attempt, setAttempt] = useState(0);
	const [matches, setMatches] = useState<WorkspaceCodeMatch[]>([]);
	const [wsFiles, setWsFiles] = useState<WorkspaceFileItem[]>([]);
	const [symbols, setSymbols] = useState<WorkspaceSymbolItem[]>([]);
	const [multiProject, setMultiProject] = useState(false);
	const [useLegacyWs, setUseLegacyWs] = useState(false);
	const [symbolUnsupported, setSymbolUnsupported] = useState(false);
	const [status, setStatus] = useState<{ pending: boolean; truncated?: boolean; error?: string }>({ pending: false });
	const reqRef = useRef(0);
	const fileReqRef = useRef(0);
	const listRef = useRef<HTMLDivElement>(null);
	const readLines = useFileLines();
	const symbolsEnabled = isLanguageApiAvailable();

	const q = query.trim();
	const pattern = useMemo(() => highlightPattern(q, toggles), [q, toggles]);
	const invalidRegex = mode === "code" && !!q && toggles.regex && pattern === null;

	useEffect(() => {
		requestAnimationFrame(() => inputRef.current?.focus());
		// Closing mid-search stops ripgrep now rather than at its time limit.
		return () => { send({ type: "search_content", reqId: nextRequestId(), query: "" }); };
		// eslint-disable-next-line react-hooks/exhaustive-deps -- mount/unmount only
	}, []);

	// Debounced request: prefers HTTP `/api/workspace-search` across every Workspace member project;
	// gracefully falls back to single-project WS/LSP queries on older servers returning 404.
	useEffect(() => {
		setActive(0);
		reqRef.current = nextRequestId();
		fileReqRef.current = 0;
		setMatches([]);
		setWsFiles([]);
		setSymbols([]);
		setSymbolUnsupported(false);
		setStatus({ pending: !!q && !invalidRegex });
		send({ type: "search_content", reqId: reqRef.current, query: "" });
		if (!q || invalidRegex) return;
		const controller = new AbortController();
		const runLegacy = () => {
			if (mode === "code") {
				const reqId = nextRequestId();
				reqRef.current = reqId;
				setMatches([]);
				setStatus({ pending: true });
				if (!send({ type: "search_content", reqId, query: q, ...toggles, include: include.split(",").map(glob => glob.trim()).filter(Boolean) })) setStatus({ pending: false, error: "" });
			} else if (mode === "file") {
				const reqId = Math.max(Date.now(), fileReqRef.current + 1);
				fileReqRef.current = reqId;
				setStatus({ pending: true });
				if (!send({ type: "search_files", reqId, query: q })) setStatus({ pending: false, error: "" });
			} else {
				setStatus({ pending: true });
				void languageWorkspaceSymbols({ cwd, query: q, activePath, signal: controller.signal }).then(res => {
					if (controller.signal.aborted) return;
					if (!res.ok) {
						if (res.unavailable) {
							setMode("code");
							setStatus({ pending: false });
							return;
						}
						setStatus({ pending: false, error: res.aborted ? undefined : (res.error ?? "") });
						return;
					}
					if (res.status && !res.status.supported) {
						setSymbolUnsupported(true);
						setSymbols([]);
						setStatus({ pending: false });
						return;
					}
					setSymbols(res.symbols.map(sym => ({ ...sym, projectCwd: cwd })));
					setStatus({ pending: false });
				});
			}
		};
		const timer = window.setTimeout(() => {
			if (useLegacyWs) {
				runLegacy();
				return;
			}
			setStatus({ pending: true });
			void fetch(withToken("/api/workspace-search"), {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					clientId: getClientId(),
					cwd,
					mode,
					query: q,
					activePath,
					...toggles,
					include: include.split(",").map(glob => glob.trim()).filter(Boolean),
				}),
				signal: controller.signal,
			}).then(async (res) => {
				if (controller.signal.aborted) return;
				const ct = res.headers.get("content-type") ?? "";
				if ((res.status === 404 || res.status === 405 || res.status === 501) && !ct.includes("application/json")) {
					setUseLegacyWs(true);
					runLegacy();
					return;
				}
				if (!ct.includes("application/json")) {
					setStatus({ pending: false, error: `HTTP ${res.status}` });
					return;
				}
				const json = await res.json() as {
					ok?: boolean;
					error?: string;
					multiProject?: boolean;
					truncated?: boolean;
					supported?: boolean;
					matches?: WorkspaceCodeMatch[];
					files?: WorkspaceFileItem[];
					symbols?: WorkspaceSymbolItem[];
				};
				if (controller.signal.aborted) return;
				setMultiProject(!!json.multiProject);
				if (!json.ok) {
					setStatus({ pending: false, error: json.error ?? "" });
					return;
				}
				if (mode === "code") {
					setMatches(Array.isArray(json.matches) ? json.matches : []);
					setStatus({ pending: false, truncated: json.truncated });
				} else if (mode === "file") {
					setWsFiles(Array.isArray(json.files) ? json.files : []);
					setStatus({ pending: false, truncated: json.truncated });
				} else {
					if (json.supported === false) {
						setSymbolUnsupported(true);
						setSymbols([]);
					} else {
						setSymbols(Array.isArray(json.symbols) ? json.symbols : []);
					}
					setStatus({ pending: false });
				}
			}).catch(() => {
				if (controller.signal.aborted) return;
				setStatus({ pending: false, error: "" });
			});
		}, mode === "symbol" ? 200 : 220);
		return () => { window.clearTimeout(timer); controller.abort(); };
		// eslint-disable-next-line react-hooks/exhaustive-deps -- send is stable
	}, [q, mode, toggles, include, invalidRegex, cwd, activePath, attempt, useLegacyWs]);

	useEffect(() => {
		const onBatch = (event: Event) => {
			const message = (event as CustomEvent<ContentResult>).detail;
			if (message.reqId !== reqRef.current || message.cwd !== cwd) return;
			if (message.matches.length) setMatches(previous => [...previous, ...message.matches]);
			if (message.done) setStatus({ pending: false, truncated: message.truncated, error: message.ok ? undefined : message.error || "" });
		};
		window.addEventListener(SEARCH_CONTENT_EVENT, onBatch);
		return () => window.removeEventListener(SEARCH_CONTENT_EVENT, onBatch);
	}, [cwd]);

	useEffect(() => { if (mode === "file" && fileSearch?.reqId === fileReqRef.current) setStatus({ pending: false, truncated: fileSearch.truncated, error: fileSearch.ok ? undefined : "" }); }, [fileSearch, mode]);

	const groups = useMemo(() => {
		const byProject = new Map<string, { projectCwd: string; projectName?: string; items: WorkspaceCodeMatch[] }>();
		for (const hit of matches) {
			const projCwd = hit.projectCwd ?? cwd;
			let bucket = byProject.get(projCwd);
			if (!bucket) {
				bucket = { projectCwd: projCwd, projectName: hit.projectName, items: [] };
				byProject.set(projCwd, bucket);
			}
			bucket.items.push(hit);
		}
		const out: { key: string; projectCwd: string; projectName?: string; path: string; name: string; dir: string; matches: WorkspaceCodeMatch[] }[] = [];
		for (const bucket of byProject.values()) {
			for (const g of groupMatches(bucket.items)) {
				out.push({
					key: `${bucket.projectCwd}\0${g.path}`,
					projectCwd: bucket.projectCwd,
					projectName: bucket.projectName,
					path: g.path,
					name: g.name,
					dir: g.dir,
					matches: g.matches as WorkspaceCodeMatch[],
				});
			}
		}
		return out;
	}, [matches, cwd]);
	const showRecent = !q && (mode === "code" || mode === "file") && recentFiles.length > 0;
	const recentMultiProject = new Set(recentFiles.map(file => file.cwd ?? cwd)).size > 1;
	const files: WorkspaceFileItem[] = mode === "file" && q
		? (useLegacyWs
			? (fileSearch?.reqId === fileReqRef.current && fileSearch.ok ? fileSearch.results.filter(result => result.type === "file").map(result => ({ projectCwd: cwd, path: result.path, name: result.path.split("/").at(-1) ?? result.path })) : [])
			: wsFiles)
		: [];
	const flat: { projectCwd: string; projectName?: string; path: string; line: number; col?: number; recent?: boolean; match?: WorkspaceCodeMatch; symbol?: WorkspaceSymbolItem }[] =
		showRecent
			? recentFiles.map(file => ({ projectCwd: file.cwd ?? cwd, projectName: file.projectName, path: file.path, line: 1, recent: true }))
			: mode === "code"
				? groups.flatMap(group => group.matches.map(match => ({ projectCwd: group.projectCwd, projectName: group.projectName, path: match.path, line: match.line, col: match.column, match })))
				: mode === "file"
					? files.map(file => ({ projectCwd: file.projectCwd, projectName: file.projectName, path: file.path, line: 1 }))
					: symbols.map(symbol => ({
						projectCwd: symbol.projectCwd ?? cwd,
						projectName: symbol.projectName,
						path: symbol.location.kind === "workspace" ? symbol.location.path : symbol.location.displayPath,
						line: symbol.location.line,
						col: symbol.location.col,
						symbol,
					}));
	const selected = flat[Math.min(active, flat.length - 1)];

	const open = useCallback((item: typeof selected) => {
		if (!item) return;
		const name = item.path.split("/").at(-1) ?? item.path;
		if (item.recent) onPreviewFile(item.path, name, item.projectCwd);
		else if (mode === "symbol" && item.symbol) {
			if (onOpenLocation) onOpenLocation(item.symbol.location, item.projectCwd);
			else if (item.symbol.location.kind === "workspace") {
				window.dispatchEvent(new CustomEvent("lite-ide:open-tool-file", { detail: { path: item.symbol.location.path, line: item.symbol.location.line, col: item.symbol.location.col } }));
			}
		} else if (mode === "code") onPreviewFile(item.path, name, item.projectCwd, item.line, item.col ?? 1);
		else onPreviewFile(item.path, name, item.projectCwd);
		onClose();
	}, [mode, onOpenLocation, onPreviewFile, onClose]);

	const switchMode = useCallback((target?: Mode) => {
		setMode(current => {
			if (target) return target;
			if (current === "code") return "file";
			if (current === "file") return symbolsEnabled ? "symbol" : "code";
			return "code";
		});
		setActive(0);
		inputRef.current?.focus();
	}, [symbolsEnabled]);

	useEffect(() => {
		const onKey = (event: KeyboardEvent) => {
			if (event.isComposing || event.keyCode === 229) return;
			if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); onClose(); }
			else if (event.key === "ArrowDown") { event.preventDefault(); setActive(index => Math.max(0, Math.min(index + 1, flat.length - 1))); }
			else if (event.key === "ArrowUp") { event.preventDefault(); setActive(index => Math.max(index - 1, 0)); }
			else if (event.key === "Enter" && !(event.target instanceof HTMLButtonElement)) { event.preventDefault(); open(selected); }
			else if (event.key === "Tab" && !event.shiftKey && event.target === inputRef.current) { event.preventDefault(); switchMode(); }
		};
		window.addEventListener("keydown", onKey, true);
		return () => window.removeEventListener("keydown", onKey, true);
	}, [flat.length, selected, open, onClose, switchMode]);

	// Keep the active row visible while moving with the keyboard.
	useEffect(() => { listRef.current?.querySelector(".cs-row.active")?.scrollIntoView({ block: "nearest" }); }, [active]);

	const [preview, setPreview] = useState<{ projectCwd: string; path: string; start: number; lines: string[] } | null | "unavailable">(null);
	useEffect(() => {
		if (!selected || (selected.symbol && selected.symbol.location.kind !== "workspace")) { setPreview(null); return; }
		let live = true;
		void readLines(selected.projectCwd, selected.path).then(lines => {
			if (!live) return;
			if (!lines) { setPreview("unavailable"); return; }
			const window_ = mode === "code" || mode === "symbol" ? previewWindow(lines.length, selected.line) : { start: 1, end: Math.min(lines.length, 40) };
			setPreview({ projectCwd: selected.projectCwd, path: selected.path, start: window_.start, lines: lines.slice(window_.start - 1, window_.end) });
		});
		return () => { live = false; };
	}, [selected?.projectCwd, selected?.path, selected?.line, selected?.symbol, mode, readLines]);

	const toggle = (key: keyof SearchToggles, label: string, glyph: ReactNode) => <button type="button" className={`cs-toggle${toggles[key] ? " on" : ""}`} aria-pressed={toggles[key]} title={label} aria-label={label} onClick={() => setToggles(current => ({ ...current, [key]: !current[key] }))}>{glyph}</button>;

	let empty: { text: string; sub?: string } | null = null;
	if (!q) empty = showRecent ? null : mode === "code" ? { text: t("csEmptyCode"), sub: t("csEmptyCodeSub") } : mode === "symbol" ? { text: t("csEmptySymbol"), sub: t("csEmptySymbolSub") } : { text: t("treeSearchHint") };
	else if (invalidRegex) empty = { text: t("csInvalidRegex") };
	else if (mode === "symbol" && symbolUnsupported) empty = { text: t("csSymbolUnsupported"), sub: t("csSymbolUnsupportedSub") };
	else if (status.error !== undefined) empty = { text: t("csError"), sub: status.error };
	else if (!flat.length) empty = status.pending ? { text: t("csSearching") } : { text: t("csNoResults"), sub: mode === "code" && (toggles.caseSensitive || toggles.wholeWord || include.trim()) ? t("csNoResultsSub") : undefined };

	const summary = !q ? "" : invalidRegex ? t("csInvalidRegex") : mode === "code" && matches.length ? t("csSummary", { n: matches.length, files: groups.length }) : mode === "file" && files.length ? t("csFileSummary", { n: files.length }) : mode === "symbol" && symbols.length ? t("csSymbolSummary", { n: symbols.length }) : "";
	const hasPreview = !!selected;
	const showScopeBar = mode === "code" || !!summary;
	const selectedName = selected ? (selected.path.split("/").at(-1) ?? selected.path) : "";
	const EmptyModeIcon = mode === "code" ? FiCode : mode === "file" ? FiFile : FiHash;
	let index = -1;

	return <div className="modal-backdrop gs-backdrop cs-backdrop" onClick={onClose}>
		<div className={`cs-modal${hasPreview ? " has-preview" : " is-compact"}`} role="dialog" aria-modal="true" aria-label={t("treeSearchFiles")} ref={dialogRef} tabIndex={-1} onClick={event => event.stopPropagation()}>
			<div className="cs-topbar">
				<div className="cs-modes" role="tablist" aria-label={t("csSwitchMode")}>
					<button type="button" role="tab" aria-selected={mode === "code"} className={mode === "code" ? "on" : ""} onClick={() => switchMode("code")}>
						<FiCode aria-hidden="true" />
						<span>{t("csModeCode")}</span>
					</button>
					<button type="button" role="tab" aria-selected={mode === "file"} className={mode === "file" ? "on" : ""} onClick={() => switchMode("file")}>
						<FiFile aria-hidden="true" />
						<span>{t("csModeFile")}</span>
					</button>
					{symbolsEnabled && <button type="button" role="tab" aria-selected={mode === "symbol"} className={mode === "symbol" ? "on" : ""} onClick={() => switchMode("symbol")}>
						<FiHash aria-hidden="true" />
						<span>{t("csModeSymbol")}</span>
					</button>}
				</div>
				<div className="cs-topbar-meta">
					<span className="cs-workspace-pill" title={workspaceLabel || t("csWorkspaceScope")}>
						<FiFolder aria-hidden="true" />
						<span>{workspaceLabel || t("csWorkspaceScope")}</span>
					</span>
					<button type="button" className="gs-close cs-close" title={t("close")} aria-label={t("close")} onClick={onClose}><FiX /></button>
				</div>
			</div>
			<div className="cs-head">
				<FiSearch className="cs-search-icon" aria-hidden="true" />
				<input ref={inputRef} type="text" value={query} spellCheck={false} aria-label={t(mode === "code" ? "csPlaceholderCode" : mode === "symbol" ? "csPlaceholderSymbol" : "treeSearchFiles")} placeholder={t(mode === "code" ? "csPlaceholderCode" : mode === "symbol" ? "csPlaceholderSymbol" : "treeSearchFiles")} onChange={event => setQuery(event.target.value)} />
				{query && (
					<button type="button" className="cs-clear" title={t("csClearQuery")} aria-label={t("csClearQuery")} onClick={() => { setQuery(""); inputRef.current?.focus(); }}>
						<FiX aria-hidden="true" />
					</button>
				)}
				{mode === "code" && <div className="cs-toggles">
					{toggle("caseSensitive", t("csCase"), "Aa")}
					{toggle("wholeWord", t("csWord"), <u>ab</u>)}
					{toggle("regex", t("csRegex"), ".*")}
				</div>}
			</div>
			{showScopeBar && <div className="cs-scope">
				{mode === "code" ? <label><FiFilter className="cs-scope-icon" aria-hidden="true" /><span>{t("csScope")}</span><input type="text" value={include} spellCheck={false} placeholder={t("csScopePlaceholder")} aria-label={t("csScope")} onChange={event => setInclude(event.target.value)} /></label> : <span />}
				{summary && <span className={`cs-summary${invalidRegex ? " error" : ""}`} aria-live="polite">{summary}{status.pending && flat.length ? ` · ${t("csSearching")}` : ""}</span>}
			</div>}
			<div className="cs-body">
				<div className="cs-results" ref={listRef}>
					{empty ? <div className="cs-empty">
						<div className="cs-empty-emblem" aria-hidden="true"><EmptyModeIcon /></div>
						<p role="status">{empty.text}</p>
						{empty.sub && <small>{empty.sub}</small>}
						{status.error !== undefined && <button type="button" className="btn" onClick={() => { inputRef.current?.focus(); setAttempt(value => value + 1); }}>{t("retry")}</button>}
					</div>
						: showRecent ? <section className="cs-group">
							<header className="cs-recent-head"><strong>{t("csRecentFiles")}</strong><em>{recentFiles.length}</em></header>
							{recentFiles.map(file => { index++; const own = index; const projCwd = file.cwd ?? cwd; return <button key={`${projCwd}\0${file.path}`} type="button" className={`cs-row cs-file${own === active ? " active" : ""}`} onMouseEnter={() => setActive(own)} onClick={() => open({ projectCwd: projCwd, projectName: file.projectName, path: file.path, line: 1, recent: true })}>
								<FileTreeIcon name={file.name} /><strong>{file.name}</strong>{recentMultiProject && file.projectName && <span className="cs-project-badge">{file.projectName}</span>}<span>{file.path.split("/").slice(0, -1).join("/")}</span>
							</button>; })}
						</section>
						: mode === "code" ? groups.map(group => <section key={group.key} className="cs-group">
							<header><FileTreeIcon name={group.name} /><strong>{group.name}</strong>{multiProject && group.projectName && <span className="cs-project-badge">{group.projectName}</span>}<span>{group.dir}</span><em>{group.matches.length}</em></header>
							{group.matches.map(match => { index++; const own = index; return <button key={`${match.line}:${match.column}`} type="button" className={`cs-row${own === active ? " active" : ""}`} onMouseEnter={() => setActive(own)} onClick={() => open({ projectCwd: group.projectCwd, projectName: group.projectName, path: match.path, line: match.line, col: match.column, match })}>
								<span className="cs-line">{match.line}</span><code><Highlighted text={match.text.trimStart()} ranges={match.ranges.map(([start, end]) => { const cut = match.text.length - match.text.trimStart().length; return [start - cut, end - cut] as [number, number]; })} /></code>
							</button>; })}
						</section>)
						: mode === "file" ? files.map(file => { index++; const own = index; const name = file.name || file.path.split("/").at(-1) || file.path; return <button key={`${file.projectCwd}\0${file.path}`} type="button" className={`cs-row cs-file${own === active ? " active" : ""}`} onMouseEnter={() => setActive(own)} onClick={() => open({ projectCwd: file.projectCwd, projectName: file.projectName, path: file.path, line: 1 })}>
							<FileTreeIcon name={name} /><strong>{pattern ? <Highlighted text={name} ranges={[...name.matchAll(new RegExp(pattern.source, "gi"))].map(hit => [hit.index!, hit.index! + hit[0].length] as [number, number])} /> : name}</strong>{multiProject && file.projectName && <span className="cs-project-badge">{file.projectName}</span>}<span>{file.path.split("/").slice(0, -1).join("/")}</span>
						</button>; })
						: symbols.map((sym, symIdx) => { index++; const own = index; const badge = symbolKindLabel(sym.kind); const locPath = sym.location.kind === "workspace" ? sym.location.path : sym.location.displayPath; const projCwd = sym.projectCwd ?? cwd; return <button key={`${projCwd}:${locPath}:${sym.location.line}:${sym.name}:${symIdx}`} type="button" className={`cs-row cs-file cs-symbol${own === active ? " active" : ""}`} onMouseEnter={() => setActive(own)} onClick={() => open({ projectCwd: projCwd, projectName: sym.projectName, path: locPath, line: sym.location.line, col: sym.location.col, symbol: sym })}>
							<span className={`lsp-sym-badge tone-${badge.tone}`} aria-hidden="true">{badge.short}</span>
							<strong>{sym.name}</strong>
							{multiProject && sym.projectName && <span className="cs-project-badge">{sym.projectName}</span>}
							<span>{sym.containerName ? `${sym.containerName} · ` : ""}{locPath}:{sym.location.line}</span>
						</button>; })}
					{!empty && status.truncated && <div className="cs-truncated">{mode === "code" ? t("csTruncated", { n: 500 }) : t("gsTruncated")}</div>}
				</div>
				{hasPreview && <div className="cs-preview" aria-label={selected?.path}>
					{selected && <div className="cs-preview-head"><FileTreeIcon name={selectedName} />{(multiProject || recentMultiProject) && selected.projectName && <span className="cs-project-badge">{selected.projectName}</span>}<code>{selected.path}</code>{(mode === "code" || mode === "symbol") && <span className="cs-preview-line-pill">{t("csLine", { n: selected.line })}</span>}</div>}
					{preview === "unavailable" ? <div className="cs-empty"><p>{t("csPreviewUnavailable")}</p></div>
						: preview && selected && preview.projectCwd === selected.projectCwd && preview.path === selected.path && <div className="cs-preview-code">{preview.lines.map((line, offset) => {
							const number = preview.start + offset;
							const hit = (mode === "code" || mode === "symbol") && number === selected.line;
							const ranges = hit && selected.match && selected.match.text === line ? selected.match.ranges : pattern && mode === "code" ? [...line.matchAll(pattern)].map(found => [found.index!, found.index! + found[0].length] as [number, number]).filter(([start, end]) => end > start) : [];
							return <div key={number} className={`cs-preview-line${hit ? " hit" : ""}`}><span>{number}</span><code><Highlighted text={line || " "} ranges={ranges} /></code></div>;
						})}</div>}
				</div>}
			</div>
			<div className="gs-foot cs-foot">
				<span className="cs-foot-hint"><kbd>↑</kbd><kbd>↓</kbd><span>{t("gsNavigate")}</span></span>
				<span className="cs-foot-hint"><kbd>Enter</kbd><span>{t(mode === "code" ? "csOpenLine" : "gsOpen")}</span></span>
				<span className="cs-foot-hint"><kbd>Tab</kbd><span>{t("csSwitchMode")}</span></span>
				<span className="cs-foot-hint"><kbd>Esc</kbd><span>{t("gsCloseHint")}</span></span>
				<span className="cs-foot-shortcut" aria-hidden="true"><kbd>Shift</kbd><kbd>Shift</kbd></span>
			</div>
		</div>
	</div>;
}
