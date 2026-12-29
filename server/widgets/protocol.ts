import { isValidClientId } from "../client-id.js";
import { assertJsonValue, assertWidgetStateOps, jsonByteLength } from "./state.js";
import {
	MAX_WIDGET_HTML_BYTES,
	MAX_WIDGET_PRESENCE_BYTES,
	MAX_WIDGET_RUN_BYTES,
	WIDGET_PROTOCOL_VERSION,
	type WidgetClientMessage,
	type WidgetEdit,
	type WidgetRunValue,
} from "./types.js";

const ID_RE = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-5][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;

function object(input: unknown): Record<string, unknown> {
	if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("Widget message must be an object");
	return input as Record<string, unknown>;
}

function string(input: unknown, name: string, max = 200, allowEmpty = false): string {
	if (typeof input !== "string" || (!allowEmpty && !input.trim()) || Buffer.byteLength(input, "utf8") > max) throw new Error(`Invalid ${name}`);
	return input;
}

function id(input: unknown, name: string): string {
	const value = string(input, name, 64);
	if (!ID_RE.test(value)) throw new Error(`Invalid ${name}`);
	return value;
}

function requestId(input: unknown): string {
	return string(input, "requestId", 200);
}

function widgetId(input: unknown): string {
	return id(input, "widgetId");
}

function frameId(input: unknown): string {
	return id(input, "frameId");
}

function version(input: unknown): number {
	if (!Number.isInteger(input) || (input as number) < 1) throw new Error("Invalid widget version");
	return input as number;
}

export function assertWidgetName(input: unknown): string {
	const name = string(input, "widget name", 240).trim();
	if (!name || /[\u0000-\u001f\u007f]/.test(name)) throw new Error("Invalid widget name");
	return name;
}

export function assertWidgetHtml(input: unknown): string {
	if (typeof input !== "string") throw new Error("Invalid widget HTML");
	if (Buffer.byteLength(input, "utf8") > MAX_WIDGET_HTML_BYTES) throw new Error("Widget HTML exceeds 2 MiB");
	return input;
}

function edits(input: unknown): WidgetEdit[] {
	if (!Array.isArray(input) || input.length < 1 || input.length > 100) throw new Error("Widget edits must contain 1 to 100 replacements");
	return input.map(entry => {
		const item = object(entry);
		return { old: string(item.old, "edit old", MAX_WIDGET_HTML_BYTES), new: string(item.new, "edit new", MAX_WIDGET_HTML_BYTES, true) };
	});
}

function runValue(input: unknown): WidgetRunValue {
	assertJsonValue(input);
	if (jsonByteLength(input) > MAX_WIDGET_RUN_BYTES) throw new Error("Widget run result exceeds 1 MiB");
	if (input && typeof input === "object" && !Array.isArray(input) && input.type === "image") {
		if ((input.mimeType !== "image/png" && input.mimeType !== "image/jpeg") || typeof input.data !== "string") throw new Error("Invalid widget image result");
	}
	return input;
}

export function parseWidgetClientMessage(input: unknown): WidgetClientMessage {
	const msg = object(input);
	const type = string(msg.type, "widget message type", 40);
	switch (type) {
		case "hello": {
			const clientId = string(msg.clientId, "clientId", 100);
			if (!isValidClientId(clientId)) throw new Error("Invalid clientId");
			if (msg.protocolVersion !== WIDGET_PROTOCOL_VERSION) throw new Error("Widget protocol version mismatch");
			return { type, clientId, protocolVersion: WIDGET_PROTOCOL_VERSION };
		}
		case "ping": return { type };
		case "list": return { type, requestId: requestId(msg.requestId) };
		case "create": return { type, requestId: requestId(msg.requestId), name: assertWidgetName(msg.name), html: assertWidgetHtml(msg.html) };
		case "read": return { type, requestId: requestId(msg.requestId), widgetId: widgetId(msg.widgetId), ...(msg.version === undefined ? {} : { version: version(msg.version) }) };
		case "write": return { type, requestId: requestId(msg.requestId), widgetId: widgetId(msg.widgetId), html: assertWidgetHtml(msg.html) };
		case "edit": return { type, requestId: requestId(msg.requestId), widgetId: widgetId(msg.widgetId), edits: edits(msg.edits) };
		case "rename": return { type, requestId: requestId(msg.requestId), widgetId: widgetId(msg.widgetId), name: assertWidgetName(msg.name) };
		case "delete": return { type, requestId: requestId(msg.requestId), widgetId: widgetId(msg.widgetId) };
		case "rollback": return { type, requestId: requestId(msg.requestId), widgetId: widgetId(msg.widgetId), version: version(msg.version) };
		case "subscribe": return { type, widgetId: widgetId(msg.widgetId), frameId: frameId(msg.frameId) };
		case "unsubscribe": return { type, frameId: frameId(msg.frameId) };
		case "state_change": {
			assertWidgetStateOps(msg.ops);
			if (msg.baseRevision !== undefined && (!Number.isInteger(msg.baseRevision) || (msg.baseRevision as number) < 0)) throw new Error("Invalid baseRevision");
			return { type, requestId: requestId(msg.requestId), widgetId: widgetId(msg.widgetId), frameId: frameId(msg.frameId), ...(msg.baseRevision === undefined ? {} : { baseRevision: msg.baseRevision as number }), ops: msg.ops };
		}
		case "presence": {
			assertJsonValue(msg.value);
			if (jsonByteLength(msg.value) > MAX_WIDGET_PRESENCE_BYTES) throw new Error("Widget presence exceeds 4 KiB");
			if (typeof msg.visible !== "boolean") throw new Error("Invalid frame visibility");
			return { type, widgetId: widgetId(msg.widgetId), frameId: frameId(msg.frameId), visible: msg.visible, value: msg.value };
		}
		case "frame_error": return { type, widgetId: widgetId(msg.widgetId), frameId: frameId(msg.frameId), message: string(msg.message, "frame error", 4000) };
		case "run_result": {
			if (typeof msg.ok !== "boolean") throw new Error("Invalid run result status");
			return {
				type,
				runId: id(msg.runId, "runId"),
				widgetId: widgetId(msg.widgetId),
				frameId: frameId(msg.frameId),
				ok: msg.ok,
				...(msg.ok ? { value: runValue(msg.value) } : { error: string(msg.error, "run error", 4000) }),
			};
		}
		case "agent_prompt": return { type, requestId: requestId(msg.requestId), widgetId: widgetId(msg.widgetId), text: string(msg.text, "agent prompt", 64 * 1024) };
		case "agent_stop": return { type, widgetId: widgetId(msg.widgetId) };
		default: throw new Error(`Unknown widget message: ${type}`);
	}
}

export { WIDGET_PROTOCOL_VERSION };
