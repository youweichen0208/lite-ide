import { memo, useMemo, useState } from "react";
import { FiChevronRight } from "react-icons/fi";
import { useT } from "../i18n";
import { symbolKindLabel, type LanguageSymbol } from "../language-client";

interface FlatSymbol {
	symbol: LanguageSymbol;
	depth: number;
	key: string;
}

function flattenSymbols(list: LanguageSymbol[], depth = 0, prefix = ""): FlatSymbol[] {
	const out: FlatSymbol[] = [];
	for (let i = 0; i < list.length; i++) {
		const sym = list[i];
		const key = `${prefix}${i}:${sym.name}:${sym.selectionLine}:${sym.selectionCol}`;
		out.push({ symbol: sym, depth, key });
		if (sym.children?.length) {
			out.push(...flattenSymbols(sym.children, depth + 1, `${key}/`));
		}
	}
	return out;
}

export const CodeOutline = memo(function CodeOutline({
	symbols,
	loading,
	fileName,
	onSelect,
}: {
	symbols: LanguageSymbol[];
	loading: boolean;
	fileName?: string;
	onSelect: (line: number, col: number) => void;
}) {
	const t = useT();
	const [open, setOpen] = useState(true);
	const flat = useMemo(() => flattenSymbols(symbols), [symbols]);

	return (
		<section className={`code-outline${open ? " open" : ""}`} aria-label={t("codeOutline")}>
			<button
				type="button"
				className="code-outline-toggle"
				aria-expanded={open}
				onClick={() => setOpen(v => !v)}
			>
				<span className={`tree-caret ${open ? "open" : ""}`}><FiChevronRight aria-hidden="true" /></span>
				<span className="code-outline-title">{t("codeOutline")}</span>
				{fileName && <span className="code-outline-file" title={fileName}>{fileName}</span>}
				{!loading && flat.length > 0 && <span className="code-outline-count">{flat.length}</span>}
			</button>
			{open && (
				<div
					className="code-outline-list"
					role="tree"
					aria-label={t("codeOutline")}
					onKeyDown={(event) => {
						const btn = (event.target as HTMLElement).closest<HTMLButtonElement>("button.code-outline-item");
						if (!btn) return;
						if (event.key === "ArrowDown" || event.key === "ArrowUp") {
							event.preventDefault();
							const nodes = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>("button.code-outline-item"));
							const idx = nodes.indexOf(btn);
							nodes[idx + (event.key === "ArrowDown" ? 1 : -1)]?.focus();
						}
					}}
				>
					{loading && flat.length === 0 ? (
						<div className="code-outline-empty">{t("loading")}</div>
					) : flat.length === 0 ? (
						<div className="code-outline-empty">{t("codeOutlineEmpty")}</div>
					) : (
						flat.map(({ symbol, depth, key }) => {
							const badge = symbolKindLabel(symbol.kind);
							return (
								<button
									key={key}
									type="button"
									role="treeitem"
									className="code-outline-item"
									style={{ paddingLeft: 10 + depth * 12 }}
									title={`${symbol.name}${symbol.detail ? ` — ${symbol.detail}` : ""} (L${symbol.selectionLine})`}
									onClick={() => onSelect(symbol.selectionLine, symbol.selectionCol)}
								>
									<span className={`lsp-sym-badge tone-${badge.tone}`} aria-hidden="true">{badge.short}</span>
									<span className="code-outline-name">{symbol.name}</span>
									<span className="code-outline-line">{symbol.selectionLine}</span>
								</button>
							);
						})
					)}
				</div>
			)}
		</section>
	);
});
