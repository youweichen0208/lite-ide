import { useEffect, useRef, useState } from "react";
import { FiCheck, FiChevronDown, FiClock, FiEdit2, FiPlus, FiTrash2, FiX } from "react-icons/fi";
import { useT } from "../i18n";
import type { WidgetsController } from "../widgets/use-widgets";

export function WidgetGallery({ controller }: { controller: WidgetsController }) {
	const t = useT();
	const [name, setName] = useState("");
	const [html, setHtml] = useState("<!doctype html>\n<style>body{font:16px system-ui;padding:24px}</style>\n<button>Hello Widget</button>");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	const [pickerOpen, setPickerOpen] = useState(false);
	const [versionOpen, setVersionOpen] = useState(false);
	const [renamingId, setRenamingId] = useState<string | null>(null);
	const [renameDraft, setRenameDraft] = useState("");
	const [deletingId, setDeletingId] = useState<string | null>(null);
	const detailsRef = useRef<HTMLDetailsElement>(null);
	const pickerWrapRef = useRef<HTMLDivElement>(null);
	const versionWrapRef = useRef<HTMLDivElement>(null);
	const renameInputRef = useRef<HTMLInputElement>(null);
	const source = controller.source;
	const activeWidget = controller.widgets.find(widget => widget.id === controller.selectedId) ?? source?.widget ?? null;

	const run = (action: () => Promise<unknown>) => {
		setBusy(true);
		setError("");
		void action().catch(reason => setError(reason instanceof Error ? reason.message : String(reason))).finally(() => setBusy(false));
	};

	const closePicker = () => {
		setPickerOpen(false);
		setRenamingId(null);
		setDeletingId(null);
	};

	useEffect(() => {
		if (!pickerOpen && !versionOpen) return;
		const onPointerDown = (event: PointerEvent) => {
			const target = event.target as Node;
			if (pickerOpen && pickerWrapRef.current && !pickerWrapRef.current.contains(target)) closePicker();
			if (versionOpen && versionWrapRef.current && !versionWrapRef.current.contains(target)) setVersionOpen(false);
		};
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.key !== "Escape") return;
			if (renamingId) {
				event.stopPropagation();
				setRenamingId(null);
				return;
			}
			if (deletingId) {
				event.stopPropagation();
				setDeletingId(null);
				return;
			}
			if (pickerOpen) {
				event.stopPropagation();
				closePicker();
			}
			if (versionOpen) {
				event.stopPropagation();
				setVersionOpen(false);
			}
		};
		document.addEventListener("pointerdown", onPointerDown);
		document.addEventListener("keydown", onKeyDown);
		return () => {
			document.removeEventListener("pointerdown", onPointerDown);
			document.removeEventListener("keydown", onKeyDown);
		};
	}, [pickerOpen, versionOpen, renamingId, deletingId]);

	useEffect(() => {
		if (!renamingId) return;
		requestAnimationFrame(() => {
			renameInputRef.current?.focus();
			renameInputRef.current?.select();
		});
	}, [renamingId]);

	const beginRename = (widgetId: string, currentName: string) => {
		setVersionOpen(false);
		setPickerOpen(true);
		setDeletingId(null);
		setRenamingId(widgetId);
		setRenameDraft(currentName);
	};

	const beginDelete = (widgetId: string) => {
		setVersionOpen(false);
		setPickerOpen(true);
		setRenamingId(null);
		setDeletingId(widgetId);
	};

	const commitRename = (widgetId: string) => {
		const trimmed = renameDraft.trim();
		if (!trimmed) return;
		run(() => controller.rename(trimmed, widgetId).then(() => {
			setRenamingId(null);
		}));
	};

	const confirmDelete = (widgetId: string) => {
		const wasSelected = widgetId === controller.selectedId;
		run(() => controller.remove(widgetId).then(() => {
			setDeletingId(null);
			if (wasSelected || controller.widgets.length <= 1) closePicker();
		}));
	};

	return <>
		<div className="widget-gallery-controls">
			<div className="widget-picker-wrap" ref={pickerWrapRef}>
				<button
					type="button"
					className={`widget-picker-trigger${pickerOpen ? " is-open" : ""}`}
					aria-haspopup="menu"
					aria-expanded={pickerOpen}
					aria-label={t("widgets")}
					disabled={busy}
					onClick={() => {
						setVersionOpen(false);
						if (pickerOpen) closePicker();
						else setPickerOpen(true);
					}}
				>
					<span className="widget-picker-label">{activeWidget ? activeWidget.name : t("widgetsOpen")}</span>
					{activeWidget && <span className="widget-picker-ver">v{activeWidget.currentVersion}</span>}
					<FiChevronDown className={`widget-picker-chevron${pickerOpen ? " is-open" : ""}`} aria-hidden="true" />
				</button>

				{pickerOpen && (
					<div className="widget-picker" role="menu" aria-label={t("widgets")}>
						<div className="widget-picker-head">
							<span>{t("widgets")}</span>
							<em>{controller.widgets.length}</em>
						</div>
						<div className="widget-picker-list">
							{controller.widgets.length === 0 ? (
								<div className="widget-picker-empty">{t("widgetsEmptyList")}</div>
							) : (
								controller.widgets.map(widget => {
									const isSelected = widget.id === controller.selectedId;
									const isRenaming = renamingId === widget.id;
									const isDeleting = deletingId === widget.id;

									if (isRenaming) {
										return (
											<form
												key={widget.id}
												className="widget-picker-row is-editing"
												onSubmit={event => {
													event.preventDefault();
													commitRename(widget.id);
												}}
											>
												<input
													ref={renameInputRef}
													className="widget-picker-rename-input"
													aria-label={t("widgetsRename")}
													placeholder={t("widgetsRenamePlaceholder")}
													value={renameDraft}
													maxLength={120}
													disabled={busy}
													onChange={event => setRenameDraft(event.target.value)}
												/>
												<button type="submit" className="widget-picker-action is-confirm" disabled={busy || !renameDraft.trim()} aria-label={t("widgetsSave")} title={t("widgetsSave")}>
													<FiCheck aria-hidden="true" />
												</button>
												<button type="button" className="widget-picker-action" disabled={busy} aria-label={t("cancel")} title={t("cancel")} onClick={() => setRenamingId(null)}>
													<FiX aria-hidden="true" />
												</button>
											</form>
										);
									}

									if (isDeleting) {
										return (
											<div key={widget.id} className="widget-picker-row is-deleting">
												<span className="widget-picker-delete-name" title={widget.name}>{widget.name}</span>
												<button type="button" className="widget-picker-delete-confirm" disabled={busy} onClick={() => confirmDelete(widget.id)}>
													{t("widgetsDeleteConfirmShort")}
												</button>
												<button type="button" className="widget-picker-action" disabled={busy} aria-label={t("cancel")} title={t("cancel")} onClick={() => setDeletingId(null)}>
													<FiX aria-hidden="true" />
												</button>
											</div>
										);
									}

									return (
										<div key={widget.id} className={`widget-picker-row${isSelected ? " is-active" : ""}`}>
											<button
												type="button"
												role="menuitemradio"
												aria-checked={isSelected}
												className="widget-picker-item"
												onClick={() => {
													closePicker();
													if (!isSelected) run(() => controller.open(widget.id));
												}}
											>
												<span className="widget-picker-check" aria-hidden="true">{isSelected && <FiCheck />}</span>
												<span className="widget-picker-name">{widget.name}</span>
												<span className="widget-picker-ver">v{widget.currentVersion}</span>
											</button>
											<div className="widget-picker-actions">
												<button
													type="button"
													className="widget-picker-action"
													disabled={busy}
													aria-label={`${t("widgetsRename")} · ${widget.name}`}
													title={t("widgetsRename")}
													onClick={event => {
														event.stopPropagation();
														beginRename(widget.id, widget.name);
													}}
												>
													<FiEdit2 aria-hidden="true" />
												</button>
												<button
													type="button"
													className="widget-picker-action is-danger"
													disabled={busy}
													aria-label={`${t("widgetsDelete")} · ${widget.name}`}
													title={t("widgetsDelete")}
													onClick={event => {
														event.stopPropagation();
														beginDelete(widget.id);
													}}
												>
													<FiTrash2 aria-hidden="true" />
												</button>
											</div>
										</div>
									);
								})
							)}
						</div>
					</div>
				)}
			</div>

			{activeWidget && (
				<div className="widget-active-actions">
					<button
						type="button"
						className="icon-btn widget-rename-btn"
						disabled={busy}
						aria-label={t("widgetsRename")}
						title={t("widgetsRename")}
						onClick={() => beginRename(activeWidget.id, activeWidget.name)}
					>
						<FiEdit2 aria-hidden="true" />
					</button>
					<button
						type="button"
						className="icon-btn widget-delete-btn"
						disabled={busy}
						aria-label={t("widgetsDelete")}
						title={t("widgetsDelete")}
						onClick={() => beginDelete(activeWidget.id)}
					>
						<FiTrash2 aria-hidden="true" />
					</button>
				</div>
			)}
		</div>

		<details className="widget-new-html" ref={detailsRef}>
			<summary><FiPlus aria-hidden="true" />{t("widgetsCreateHtml")}</summary>
			<form onSubmit={event => {
				event.preventDefault();
				run(() => controller.create(name, html).then(() => {
					setName("");
					if (detailsRef.current) detailsRef.current.open = false;
				}));
			}}>
				<label>{t("widgetsHtmlName")}<input value={name} onChange={event => setName(event.target.value)} required maxLength={120} placeholder={t("widgetsUntitled")} /></label>
				<label>{t("widgetsHtmlSource")}<textarea value={html} onChange={event => setHtml(event.target.value)} spellCheck={false} required /></label>
				<button type="submit" className="button-primary" disabled={busy || !name.trim()}>{t("widgetsCreate")}</button>
			</form>
		</details>

		{source && source.widget.versions.length > 1 && (
			<div className="widget-version-select" ref={versionWrapRef}>
				<button
					type="button"
					className={`widget-picker-trigger widget-version-trigger${versionOpen ? " is-open" : ""}`}
					aria-haspopup="menu"
					aria-expanded={versionOpen}
					aria-label={t("widgetsVersions")}
					disabled={busy}
					onClick={() => {
						closePicker();
						setVersionOpen(open => !open);
					}}
				>
					<FiClock aria-hidden="true" />
					<span>v{source.widget.currentVersion}</span>
					<FiChevronDown className={`widget-picker-chevron${versionOpen ? " is-open" : ""}`} aria-hidden="true" />
				</button>
				{versionOpen && (
					<div className="widget-picker widget-version-picker" role="menu" aria-label={t("widgetsVersions")}>
						<div className="widget-picker-head">
							<span>{t("widgetsVersions")}</span>
							<em>{source.widget.versions.length}</em>
						</div>
						<div className="widget-picker-list">
							{[...source.widget.versions].reverse().map(version => {
								const isCurrent = version === source.widget.currentVersion;
								return (
									<div key={version} className={`widget-picker-row${isCurrent ? " is-active" : ""}`}>
										<button
											type="button"
											role="menuitemradio"
											aria-checked={isCurrent}
											data-version={version}
											className="widget-picker-item"
											disabled={busy || isCurrent}
											onClick={() => {
												setVersionOpen(false);
												run(() => controller.rollback(version));
											}}
										>
											<span className="widget-picker-check" aria-hidden="true">{isCurrent && <FiCheck />}</span>
											<span className="widget-picker-name">v{version}</span>
											{isCurrent && <span className="widget-picker-ver">{t("widgetsVersionCurrent")}</span>}
										</button>
									</div>
								);
							})}
						</div>
					</div>
				)}
			</div>
		)}

		{error && <div className="widget-gallery-error" role="alert">{error}</div>}
	</>;
}
