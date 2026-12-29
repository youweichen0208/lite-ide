import { useState } from "react";
import { FiAlertCircle, FiCheck, FiCopy, FiGrid, FiTerminal, FiX } from "react-icons/fi";
import { useT } from "../i18n";
import { useWidgets } from "../widgets/use-widgets";
import { WidgetGallery } from "./WidgetGallery";
import { WidgetHost } from "./WidgetHost";

const TERMINAL_WIDGET_CMD = 'node "$LITE_IDE_BIN" widget mcp-config';

export function WidgetStudio({ scopeKey, active, onActivate, onClose }: { scopeKey: string; active: boolean; onActivate?: () => void; onClose(): void }) {
	const t = useT();
	const [copied, setCopied] = useState(false);
	const controller = useWidgets(scopeKey, active, onActivate);

	const copyCommand = () => {
		void navigator.clipboard?.writeText(TERMINAL_WIDGET_CMD).then(() => {
			setCopied(true);
			setTimeout(() => setCopied(false), 1800);
		}).catch(() => {});
	};

	return <section className="widget-studio" aria-label={t("widgets")}>
		<header className="widget-studio-header">
			<div className="widget-studio-title"><FiGrid aria-hidden="true" /><strong>{t("widgets")}</strong><span className={`widget-connection ${controller.status}`} aria-label={t(`widgetsConnection_${controller.status}`)} /></div>
			<WidgetGallery controller={controller} />
			<button type="button" className="icon-btn" aria-label={t("close")} title={t("close")} onClick={onClose}><FiX /></button>
		</header>
		<div className="widget-studio-body">
			<main className="widget-canvas-area">
				{controller.selectedId ? <WidgetHost controller={controller} active={active} /> : <div className="widget-empty">
					<FiGrid aria-hidden="true" />
					<h2>{t("widgetsEmptyTitle")}</h2>
					<p>{t("widgetsEmptyHint")}</p>
					<div className="widget-empty-cmd">
						<FiTerminal aria-hidden="true" />
						<code>{TERMINAL_WIDGET_CMD}</code>
						<button type="button" className="icon-btn" aria-label={t(copied ? "widgetsCopied" : "widgetsCopyCommand")} title={t(copied ? "widgetsCopied" : "widgetsCopyCommand")} onClick={copyCommand}>
							{copied ? <FiCheck aria-hidden="true" /> : <FiCopy aria-hidden="true" />}
						</button>
					</div>
				</div>}
			</main>
		</div>
		{(controller.error || controller.frameErrors.length > 0) && (
			<div className="widget-runtime-error" role="alert">
				<FiAlertCircle aria-hidden="true" />
				<span>{controller.error || controller.frameErrors[controller.frameErrors.length - 1]}</span>
				{controller.frameErrors.length > 0 && (
					<button type="button" className="icon-btn" aria-label={t("close")} title={t("close")} onClick={controller.clearFrameErrors}>
						<FiX aria-hidden="true" />
					</button>
				)}
			</div>
		)}
	</section>;
}
