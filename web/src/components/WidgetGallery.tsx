import { useRef, useState } from "react";
import { FiPlus, FiTrash2 } from "react-icons/fi";
import { useT } from "../i18n";
import type { WidgetsController } from "../widgets/use-widgets";

export function WidgetGallery({ controller }: { controller: WidgetsController }) {
	const t = useT();
	const [name, setName] = useState("");
	const [html, setHtml] = useState("<!doctype html>\n<style>body{font:16px system-ui;padding:24px}</style>\n<button>Hello Widget</button>");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	const detailsRef = useRef<HTMLDetailsElement>(null);
	const source = controller.source;
	const run = (action: () => Promise<unknown>) => {
		setBusy(true);
		setError("");
		void action().catch(reason => setError(reason instanceof Error ? reason.message : String(reason))).finally(() => setBusy(false));
	};
	return <>
		<div className="widget-gallery-controls">
			<select aria-label={t("widgets")} value={controller.selectedId ?? ""} onChange={event => event.target.value && run(() => controller.open(event.target.value))}>
				<option value="">{t("widgetsOpen")}</option>
				{controller.widgets.map(widget => <option key={widget.id} value={widget.id}>{widget.name}</option>)}
			</select>
			{controller.selectedId && <button type="button" className="icon-btn" disabled={busy} aria-label={t("widgetsDelete")} title={t("widgetsDelete")} onClick={() => {
				if (window.confirm(t("widgetsDeleteConfirm"))) run(() => controller.remove(controller.selectedId!));
			}}><FiTrash2 /></button>}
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
		{source && source.widget.versions.length > 1 && <label className="widget-version-select">{t("widgetsVersions")}
			<select value="" disabled={busy} onChange={event => { if (event.target.value) run(() => controller.rollback(Number(event.target.value))); }}>
				<option value="">{t("widgetsRollback")}</option>
				{source.widget.versions.filter(version => version !== source.widget.currentVersion).reverse().map(version => <option key={version} value={version}>v{version}</option>)}
			</select>
		</label>}
		{error && <div className="widget-gallery-error" role="alert">{error}</div>}
	</>;
}
