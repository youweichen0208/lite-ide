import { useEffect, useMemo, useRef, useState } from "react";
import { FiDownload, FiX } from "react-icons/fi";
import { useT } from "../i18n";
import { MAX_WIDGET_DOWNLOAD_BYTES } from "../widgets/protocol";
import { sanitizeWidgetDownloadName, widgetFrameDocument } from "../widgets/frame-bridge";
import type { JsonValue, WidgetClientMessage, WidgetPresence, WidgetSource, WidgetStateOp, WidgetStateSnapshot } from "../widgets/protocol";

interface PendingDownload {
	requestId: string;
	blob: Blob;
	name: string;
}

export function WidgetFrame({ source, frameId, state, presence, active, onStateChange, onPresence, onSend, onRunResult, onError }: {
	source: WidgetSource;
	frameId: string;
	state: WidgetStateSnapshot;
	presence: WidgetPresence[];
	active: boolean;
	onStateChange(ops: WidgetStateOp[]): Promise<WidgetStateSnapshot>;
	onPresence(value: JsonValue): void;
	onSend(value: JsonValue): Promise<void>;
	onRunResult(message: Extract<WidgetClientMessage, { type: "run_result" }>): void;
	onError(message: string): void;
}) {
	const t = useT();
	const iframeRef = useRef<HTMLIFrameElement>(null);
	const latest = useRef({ state, presence, active, onStateChange, onPresence, onSend, onRunResult, onError });
	latest.current = { state, presence, active, onStateChange, onPresence, onSend, onRunResult, onError };
	const [download, setDownload] = useState<PendingDownload | null>(null);
	const document = useMemo(() => widgetFrameDocument(source.html, source.widget.id, frameId), [source.html, source.widget.id, frameId]);
	const post = (type: string, payload: Record<string, unknown> = {}) => {
		iframeRef.current?.contentWindow?.postMessage({ ...payload, channel: "lite-widget-host", widgetId: source.widget.id, frameId, type }, "*");
	};
	const postRef = useRef(post);
	postRef.current = post;
	const respond = (requestId: string, ok: boolean, value?: unknown, error?: string) => postRef.current("lite_result", { requestId, ok, value, error });

	useEffect(() => {
		const listener = (event: MessageEvent) => {
			if (event.source !== iframeRef.current?.contentWindow) return;
			const message = event.data;
			if (!message || message.channel !== "lite-widget" || message.widgetId !== source.widget.id || message.frameId !== frameId || typeof message.type !== "string") return;
			const requestId = typeof message.requestId === "string" ? message.requestId : "";
			if (message.type === "state_change") {
				void latest.current.onStateChange(message.ops).then(snapshot => respond(requestId, true, snapshot)).catch(error => respond(requestId, false, null, error.message));
			} else if (message.type === "presence") {
				latest.current.onPresence(message.value ?? null);
				if (requestId) respond(requestId, true, true);
			} else if (message.type === "send") {
				void latest.current.onSend(message.value).then(() => respond(requestId, true, true)).catch(error => respond(requestId, false, null, error.message));
			} else if (message.type === "download") {
				if (!(message.blob instanceof Blob) || message.blob.size > MAX_WIDGET_DOWNLOAD_BYTES || !requestId) {
					respond(requestId, false, null, "Invalid or oversized widget download");
				} else if (download) {
					respond(requestId, false, null, "Another widget download is waiting for confirmation");
				} else {
					setDownload({ requestId, blob: message.blob, name: sanitizeWidgetDownloadName(String(message.name ?? "widget-download")) });
				}
			} else if (message.type === "frame_error") {
				latest.current.onError(String(message.message ?? "Widget frame error"));
			} else if (message.type === "run_result" && typeof message.runId === "string") {
				latest.current.onRunResult({ type: "run_result", runId: message.runId, widgetId: source.widget.id, frameId, ok: message.ok === true, value: message.value, error: typeof message.error === "string" ? message.error : undefined });
			}
		};
		window.addEventListener("message", listener);
		return () => window.removeEventListener("message", listener);
	}, [source.widget.id, frameId, download]);

	useEffect(() => {
		const listener = (event: Event) => {
			const message = (event as CustomEvent<{ runId: string; widgetId: string; frameId: string; code: string }>).detail;
			if (message.widgetId !== source.widget.id || message.frameId !== frameId) return;
			postRef.current("lite_run", { runId: message.runId, code: message.code });
		};
		window.addEventListener("lite-widget:run", listener);
		return () => window.removeEventListener("lite-widget:run", listener);
	}, [source.widget.id, frameId]);

	useEffect(() => {
		postRef.current("lite_state", { state });
	}, [state]);
	useEffect(() => {
		postRef.current("lite_presence", { people: presence });
	}, [presence]);
	useEffect(() => {
		latest.current.onPresence(null);
	}, [active]);

	useEffect(() => {
		if (!download) return;
		respond(download.requestId, true, false);
		setDownload(null);
	}, [source.version]);

	const finishDownload = (save: boolean) => {
		if (!download) return;
		if (save) {
			const url = URL.createObjectURL(download.blob);
			const anchor = window.document.createElement("a");
			anchor.href = url;
			anchor.download = download.name;
			anchor.click();
			setTimeout(() => URL.revokeObjectURL(url), 1000);
		}
		respond(download.requestId, true, save);
		setDownload(null);
	};

	return <div className="widget-frame-host">
		<iframe
			ref={iframeRef}
			className="widget-frame"
			title={source.widget.name}
			sandbox="allow-scripts"
			referrerPolicy="no-referrer"
			srcDoc={document}
			onLoad={() => {
				postRef.current("lite_state", { state: latest.current.state });
				postRef.current("lite_presence", { people: latest.current.presence });
			}}
		/>
		{download && <div className="widget-download-backdrop">
			<div className="widget-download-dialog" role="dialog" aria-modal="true" aria-label={t("widgetsDownloadTitle")}>
				<FiDownload aria-hidden="true" />
				<h3>{t("widgetsDownloadTitle")}</h3>
				<p>{download.name}</p>
				<span>{t("widgetsDownloadSize", { size: Math.ceil(download.blob.size / 1024) })}</span>
				<div>
					<button type="button" className="button-secondary" onClick={() => finishDownload(false)}>{t("cancel")}</button>
					<button type="button" className="button-primary" onClick={() => finishDownload(true)}>{t("widgetsSave")}</button>
				</div>
				<button type="button" className="icon-btn widget-download-close" aria-label={t("close")} onClick={() => finishDownload(false)}><FiX /></button>
			</div>
		</div>}
	</div>;
}
