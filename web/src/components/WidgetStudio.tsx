import { FiGrid, FiMessageSquare, FiX } from "react-icons/fi";
import { useState } from "react";
import { useT } from "../i18n";
import { useWidgets } from "../widgets/use-widgets";
import { WidgetAgentPanel } from "./WidgetAgentPanel";
import { WidgetGallery } from "./WidgetGallery";
import { WidgetHost } from "./WidgetHost";

export function WidgetStudio({ scopeKey, active, onClose }: { scopeKey: string; active: boolean; onClose(): void }) {
	const t = useT();
	const [agentOpen, setAgentOpen] = useState(true);
	const controller = useWidgets(scopeKey, active);
	return <section className="widget-studio" aria-label={t("widgets")}>
		<header className="widget-studio-header">
			<div className="widget-studio-title"><FiGrid aria-hidden="true" /><strong>{t("widgets")}</strong><span className={`widget-connection ${controller.status}`} aria-label={t(`widgetsConnection_${controller.status}`)} /></div>
			<WidgetGallery controller={controller} />
			<button type="button" className="icon-btn" aria-pressed={agentOpen} aria-label={t("widgetsToggleAgent")} title={t("widgetsToggleAgent")} onClick={() => setAgentOpen(open => !open)}><FiMessageSquare /></button>
			<button type="button" className="icon-btn" aria-label={t("close")} title={t("close")} onClick={onClose}><FiX /></button>
		</header>
		<div className="widget-studio-body">
			<main className="widget-canvas-area">
				{controller.selectedId ? <WidgetHost controller={controller} active={active} /> : <div className="widget-empty">
					<FiGrid aria-hidden="true" />
					<h2>{t("widgetsEmptyTitle")}</h2>
					<p>{t("widgetsEmptyHint")}</p>
					<button type="button" className="button-primary" onClick={() => void controller.prompt(t("widgetsTodoExample")).catch(() => {})}>{t("widgetsTodoExample")}</button>
				</div>}
			</main>
			{agentOpen && <WidgetAgentPanel controller={controller} />}
		</div>
	</section>;
}
