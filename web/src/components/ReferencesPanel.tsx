import { memo, useMemo, useState } from "react";
import { FiChevronRight, FiFile, FiX } from "react-icons/fi";
import { useT } from "../i18n";
import type { LanguageLocation } from "../language-client";

export interface ReferencesState {
	symbolLabel: string;
	locations: LanguageLocation[];
	loading: boolean;
	error?: string;
}

interface RefGroup {
	key: string;
	label: string;
	items: LanguageLocation[];
}

export const ReferencesPanel = memo(function ReferencesPanel({
	state,
	onOpenLocation,
	onClose,
}: {
	state: ReferencesState;
	onOpenLocation: (location: LanguageLocation) => void;
	onClose: () => void;
}) {
	const t = useT();
	const [collapsed, setCollapsed] = useState<Set<string>>(new Set());

	const groups = useMemo<RefGroup[]>(() => {
		const map = new Map<string, RefGroup>();
		for (const loc of state.locations) {
			const key = loc.kind === "workspace" ? `ws:${loc.path}` : `ext:${loc.token}`;
			const label = loc.kind === "workspace" ? loc.path : loc.displayPath;
			let group = map.get(key);
			if (!group) {
				group = { key, label, items: [] };
				map.set(key, group);
			}
			group.items.push(loc);
		}
		return [...map.values()];
	}, [state.locations]);

	const toggleGroup = (key: string) => {
		setCollapsed(prev => {
			const next = new Set(prev);
			if (next.has(key)) next.delete(key);
			else next.add(key);
			return next;
		});
	};

	return (
		<section className="references-panel" aria-label={t("codeReferences")}>
			<header className="references-header">
				<span className="references-summary">
					{state.loading
						? t("codeReferencesLoading")
						: t("codeReferencesSummary", {
							symbol: state.symbolLabel || t("codeReferences"),
							count: state.locations.length,
							files: groups.length,
						})}
				</span>
				<button type="button" className="references-close" aria-label={t("close")} title={t("close")} onClick={onClose}>
					<FiX aria-hidden="true" />
				</button>
			</header>
			<div
				className="references-body"
				role="tree"
				aria-label={t("codeReferences")}
				onKeyDown={(event) => {
					const btn = (event.target as HTMLElement).closest<HTMLButtonElement>("button.ref-row");
					if (!btn) return;
					if (event.key === "ArrowDown" || event.key === "ArrowUp") {
						event.preventDefault();
						const nodes = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>("button.ref-row"));
						const idx = nodes.indexOf(btn);
						nodes[idx + (event.key === "ArrowDown" ? 1 : -1)]?.focus();
					}
				}}
			>
				{state.error ? (
					<div className="references-empty" role="alert">{state.error}</div>
				) : state.loading && state.locations.length === 0 ? (
					<div className="references-empty">{t("loading")}</div>
				) : groups.length === 0 ? (
					<div className="references-empty">{t("codeReferencesEmpty")}</div>
				) : (
					groups.map(group => {
						const open = !collapsed.has(group.key);
						return (
							<div className="ref-group" key={group.key} role="treeitem" aria-expanded={open}>
								<button type="button" className="ref-file-head" onClick={() => toggleGroup(group.key)}>
									<span className={`tree-caret ${open ? "open" : ""}`}><FiChevronRight aria-hidden="true" /></span>
									<FiFile className="ref-file-icon" aria-hidden="true" />
									<span className="ref-file-path" title={group.label}>{group.label}</span>
									<span className="ref-file-count">{group.items.length}</span>
								</button>
								{open && (
									<div className="ref-group-items" role="group">
										{group.items.map((loc, idx) => (
											<button
												key={`${group.key}:${loc.line}:${loc.col}:${idx}`}
												type="button"
												className="ref-row"
												onClick={() => onOpenLocation(loc)}
											>
												<span className="ref-line-num">{loc.line}:{loc.col}</span>
												<code className="ref-preview">{loc.preview || loc.name}</code>
											</button>
										))}
									</div>
								)}
							</div>
						);
					})
				)}
			</div>
		</section>
	);
});
