import { useEffect, useMemo, useRef, useState } from "react";
import { FiSend, FiSquare } from "react-icons/fi";
import { useT } from "../i18n";
import type { WidgetsController } from "../widgets/use-widgets";

interface TimelineItem { key: string; role: "user" | "assistant" | "tool" | "error"; text: string }

export function WidgetAgentPanel({ controller }: { controller: WidgetsController }) {
	const t = useT();
	const [input, setInput] = useState("");
	const [submitting, setSubmitting] = useState(false);
	const scrollRef = useRef<HTMLDivElement>(null);
	const timeline = useMemo(() => {
		const items: TimelineItem[] = [];
		let assistant = "";
		const flush = () => {
			if (!assistant.trim()) return;
			items.push({ key: `assistant-${items.length}`, role: "assistant", text: assistant });
			assistant = "";
		};
		for (const entry of controller.agentEvents) {
			if (!entry.event || typeof entry.event !== "object" || Array.isArray(entry.event) || !("type" in entry.event)) continue;
			const event = entry.event as { type?: unknown; text?: unknown; delta?: unknown; label?: unknown; error?: unknown };
			if (event.type === "user" && typeof event.text === "string") { flush(); items.push({ key: `user-${entry.seq}`, role: "user", text: event.text }); }
			else if (event.type === "text_delta" && typeof event.delta === "string") assistant += event.delta;
			else if (event.type === "tool" && typeof event.label === "string") { flush(); items.push({ key: `tool-${entry.seq}`, role: "tool", text: event.label }); }
			else if (event.type === "error" || event.type === "agent_error") { flush(); items.push({ key: `error-${entry.seq}`, role: "error", text: String(event.error ?? "Agent error") }); }
			else if (event.type === "agent_settled") flush();
		}
		flush();
		return items;
	}, [controller.agentEvents]);
	useEffect(() => { scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight }); }, [timeline, controller.agentRunning]);
	const submit = () => {
		const text = input.trim();
		if (!text || submitting || controller.agentRunning) return;
		setSubmitting(true);
		void controller.prompt(text).then(() => setInput("")).catch(() => {}).finally(() => setSubmitting(false));
	};
	return <aside className="widget-agent-panel" aria-label={t("widgetsAssistant")}>
		<div className="widget-agent-heading"><strong>{t("widgetsAssistant")}</strong>{controller.agentRunning && <span>{t("widgetsThinking")}</span>}</div>
		<div className="widget-agent-timeline" ref={scrollRef}>
			{!timeline.length && <div className="widget-agent-empty">
				<p>{t("widgetsEmptyHint")}</p>
				<button type="button" onClick={() => setInput(t("widgetsTodoExample"))}>{t("widgetsTodoExample")}</button>
				<button type="button" onClick={() => setInput(t("widgetsBoardExample"))}>{t("widgetsBoardExample")}</button>
			</div>}
			{timeline.map(item => <div key={item.key} className={`widget-agent-message ${item.role}`}>
				<span>{item.role === "user" ? t("widgetsYou") : item.role === "assistant" ? t("widgetsAssistant") : item.role === "tool" ? t("widgetsTool") : t("widgetsError")}</span>
				<p>{item.text}</p>
			</div>)}
		</div>
		{controller.error && <div className="widget-agent-error" role="alert">{controller.error}</div>}
		<div className="widget-agent-composer">
			<textarea aria-label={t("widgetsPromptPlaceholder")} placeholder={t("widgetsPromptPlaceholder")} value={input} onChange={event => setInput(event.target.value)} onKeyDown={event => {
				if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); submit(); }
			}} />
			{controller.agentRunning ? <button type="button" className="icon-btn" aria-label={t("widgetsStop")} title={t("widgetsStop")} onClick={controller.stop}><FiSquare /></button> : <button type="button" className="icon-btn primary" aria-label={t("widgetsSend")} title={t("widgetsSend")} disabled={!input.trim() || submitting} onClick={submit}><FiSend /></button>}
		</div>
	</aside>;
}
