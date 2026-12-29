import { Fragment, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { FiChevronDown, FiChevronRight, FiFilter, FiSearch, FiX } from "react-icons/fi";
import type { ClientMessage, ContentSearchMatch, ServerMessage } from "../types";
import { SEARCH_CONTENT_EVENT } from "../use-workbench";
import { groupMatches, highlightPattern, splitByRanges, type SearchToggles } from "../code-search-view";
import { useT } from "../i18n";
import { FileTreeIcon } from "./FileTreeIcon";

let searchSequence = Date.now();

type ContentResult = Extract<ServerMessage, { type: "search_content_result" }>;
type SearchMessage = Extract<ClientMessage, { type: "search_content" }>;

interface SideSearchPanelProps {
	cwd: string;
	send: (msg: SearchMessage) => boolean;
	onClose: () => void;
	onOpenMatch: (path: string, line: number, col: number) => void;
}

function Highlighted({ text, ranges }: { text: string; ranges: [number, number][] }) {
	return <>{splitByRanges(text, ranges).map((part, index) => part.hit ? <mark key={index}>{part.text}</mark> : <Fragment key={index}>{part.text}</Fragment>)}</>;
}

export function SideSearchPanel({ cwd, send, onClose, onOpenMatch }: SideSearchPanelProps) {
	const t = useT();
	const inputRef = useRef<HTMLInputElement>(null);
	const listRef = useRef<HTMLDivElement>(null);
	const reqRef = useRef(0);
	const [query, setQuery] = useState("");
	const [include, setInclude] = useState("");
	const [filterOpen, setFilterOpen] = useState(false);
	const [toggles, setToggles] = useState<SearchToggles>({ caseSensitive: false, wholeWord: false, regex: false });
	const [matches, setMatches] = useState<ContentSearchMatch[]>([]);
	const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
	const [active, setActive] = useState(0);
	const [attempt, setAttempt] = useState(0);
	const [status, setStatus] = useState<{ pending: boolean; truncated?: boolean; error?: string }>({ pending: false });
	const q = query.trim();
	const pattern = useMemo(() => highlightPattern(q, toggles), [q, toggles]);
	const invalidRegex = !!q && toggles.regex && pattern === null;

	useEffect(() => {
		inputRef.current?.focus();
		return () => { send({ type: "search_content", reqId: ++searchSequence, query: "" }); };
		// eslint-disable-next-line react-hooks/exhaustive-deps -- mount/unmount only
	}, []);

	useEffect(() => {
		setActive(0);
		setCollapsed(new Set());
		reqRef.current = ++searchSequence;
		setMatches([]);
		setStatus({ pending: !!q && !invalidRegex });
		send({ type: "search_content", reqId: reqRef.current, query: "" });
		if (!q || invalidRegex) return;
		const timer = window.setTimeout(() => {
			const reqId = ++searchSequence;
			reqRef.current = reqId;
			setStatus({ pending: true });
			if (!send({
				type: "search_content",
				reqId,
				query: q,
				...toggles,
				include: include.split(",").map(glob => glob.trim()).filter(Boolean),
			})) setStatus({ pending: false, error: "" });
		}, 300);
		return () => window.clearTimeout(timer);
		// eslint-disable-next-line react-hooks/exhaustive-deps -- send is stable
	}, [q, toggles, include, invalidRegex, cwd, attempt]);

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

	const groups = useMemo(() => groupMatches(matches), [matches]);
	const visibleMatches = useMemo(() => groups.flatMap(group => collapsed.has(group.path) ? [] : group.matches), [groups, collapsed]);
	const selected = visibleMatches[Math.min(active, visibleMatches.length - 1)];
	useEffect(() => {
		listRef.current?.querySelector(".side-search-match.active")?.scrollIntoView({ block: "nearest" });
	}, [active]);
	const summary = !q ? "" : invalidRegex ? t("csInvalidRegex") : matches.length ? t("csSummary", { n: matches.length, files: groups.length }) : "";
	const empty = !q
		? { text: t("csEmptyCode"), sub: t("csEmptyCodeSub") }
		: invalidRegex
			? { text: t("csInvalidRegex") }
			: status.error !== undefined
				? { text: t("csError"), sub: status.error }
				: !groups.length
					? { text: status.pending ? t("csSearching") : t("csNoResults"), sub: status.pending ? undefined : t("csNoResultsSub") }
					: null;

	const toggle = (key: keyof SearchToggles, label: string, glyph: ReactNode) => (
		<button type="button" className={`side-search-toggle${toggles[key] ? " on" : ""}`} aria-pressed={toggles[key]} title={label} aria-label={label} onClick={() => setToggles(current => ({ ...current, [key]: !current[key] }))}>{glyph}</button>
	);

	return (
		<section className="side-search" aria-label={t("treeSearchFiles")} onKeyDown={event => {
			if (event.nativeEvent.isComposing) return;
			if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); onClose(); }
			else if (event.key === "ArrowDown" && visibleMatches.length) { event.preventDefault(); setActive(index => Math.min(index + 1, visibleMatches.length - 1)); }
			else if (event.key === "ArrowUp" && visibleMatches.length) { event.preventDefault(); setActive(index => Math.max(index - 1, 0)); }
			else if (event.key === "Home" && visibleMatches.length) { event.preventDefault(); setActive(0); }
			else if (event.key === "End" && visibleMatches.length) { event.preventDefault(); setActive(visibleMatches.length - 1); }
			else if (event.key === "Enter" && selected && !(event.target instanceof HTMLButtonElement)) { event.preventDefault(); onOpenMatch(selected.path, selected.line, selected.column); }
		}}>
			<div className="side-search-controls">
				<div className="side-search-query">
					<FiSearch aria-hidden="true" />
					<input ref={inputRef} type="search" value={query} spellCheck={false} autoComplete="off" aria-label={t("csPlaceholderCode")} placeholder={t("csPlaceholderCode")} onChange={event => setQuery(event.target.value)} />
					{query && <button type="button" className="side-search-toggle" aria-label={t("close")} title={t("close")} onClick={() => { setQuery(""); inputRef.current?.focus(); }}><FiX /></button>}
					{toggle("caseSensitive", t("csCase"), "Aa")}
					{toggle("wholeWord", t("csWord"), <u>ab</u>)}
					{toggle("regex", t("csRegex"), ".*")}
					<button type="button" className={`side-search-toggle${filterOpen || include ? " on" : ""}`} aria-label={t("csScope")} title={t("csScope")} aria-expanded={filterOpen} onClick={() => setFilterOpen(open => !open)}><FiFilter /></button>
				</div>
				{filterOpen && <input className="side-search-include" type="text" value={include} spellCheck={false} aria-label={t("csScope")} placeholder={t("csScopePlaceholder")} onChange={event => setInclude(event.target.value)} />}
			</div>
			<div className="side-search-summary" role="status">{summary}{status.pending && groups.length ? ` · ${t("csSearching")}` : ""}</div>
			<div className="side-search-results" ref={listRef}>
				{empty ? <div className="side-search-empty"><p>{empty.text}</p>{empty.sub && <small>{empty.sub}</small>}{status.error !== undefined && <button type="button" onClick={() => { inputRef.current?.focus(); setAttempt(value => value + 1); }}>{t("retry")}</button>}</div>
					: groups.map(group => {
						const open = !collapsed.has(group.path);
						return <section className="side-search-group" key={group.path}>
							<button type="button" className="side-search-file" aria-expanded={open} onClick={() => setCollapsed(current => {
								const next = new Set(current);
								if (next.has(group.path)) next.delete(group.path); else next.add(group.path);
								return next;
							})}>
								{open ? <FiChevronDown aria-hidden="true" /> : <FiChevronRight aria-hidden="true" />}
								<FileTreeIcon name={group.name} />
								<strong>{group.name}</strong>
								<span className="side-search-dir" title={group.dir}>{group.dir}</span>
								<em>{group.matches.length}</em>
							</button>
							{open && group.matches.map(match => {
								const index = visibleMatches.indexOf(match);
								const text = match.text.trimStart();
								const cut = match.text.length - text.length;
								return <button id={`side-search-match-${index}`} key={`${match.line}:${match.column}`} type="button" className={`side-search-match${index === active ? " active" : ""}`} aria-selected={index === active} onMouseEnter={() => setActive(index)} onClick={() => onOpenMatch(match.path, match.line, match.column)}>
									<code><Highlighted text={text} ranges={match.ranges.map(([start, end]) => [start - cut, end - cut] as [number, number])} /></code>
									<span>{match.line}</span>
								</button>;
							})}
						</section>;
					})}
				{status.truncated && <div className="side-search-truncated">{t("csTruncated", { n: 500 })}</div>}
			</div>
		</section>
	);
}
