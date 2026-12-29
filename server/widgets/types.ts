export const WIDGET_PROTOCOL_VERSION = 1;
export const MAX_WIDGET_HTML_BYTES = 2 * 1024 * 1024;
export const MAX_WIDGET_STATE_BYTES = 1024 * 1024;
export const MAX_WIDGET_RUN_BYTES = 1024 * 1024;
export const MAX_WIDGET_PRESENCE_BYTES = 4 * 1024;
export const MAX_WIDGET_DOWNLOAD_BYTES = 32 * 1024 * 1024;

export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };
export type JsonObject = { [key: string]: JsonValue };

export interface WidgetMeta {
	id: string;
	name: string;
	createdAt: number;
	updatedAt: number;
	currentVersion: number;
	versions: number[];
}

export interface WidgetSource {
	widget: WidgetMeta;
	version: number;
	html: string;
}

export type WidgetStateOp =
	| { op: "set"; path: string[]; value: JsonValue }
	| { op: "delete"; path: string[] };

export interface WidgetStateSnapshot {
	revision: number;
	value: JsonObject;
}

export interface WidgetPresence {
	frameId: string;
	clientId: string;
	since: number;
	visible: boolean;
	value: JsonValue;
}

export interface WidgetFrameInfo extends WidgetPresence {
	widgetId: string;
	version: number;
}

export interface WidgetEdit {
	old: string;
	new: string;
}

export interface WidgetImageResult {
	type: "image";
	mimeType: "image/png" | "image/jpeg";
	data: string;
}

export type WidgetRunValue = JsonValue | WidgetImageResult;

export type WidgetClientMessage =
	| { type: "hello"; clientId: string; protocolVersion: number }
	| { type: "ping" }
	| { type: "list"; requestId: string }
	| { type: "create"; requestId: string; name: string; html: string }
	| { type: "read"; requestId: string; widgetId: string; version?: number }
	| { type: "write"; requestId: string; widgetId: string; html: string }
	| { type: "edit"; requestId: string; widgetId: string; edits: WidgetEdit[] }
	| { type: "rename"; requestId: string; widgetId: string; name: string }
	| { type: "delete"; requestId: string; widgetId: string }
	| { type: "rollback"; requestId: string; widgetId: string; version: number }
	| { type: "subscribe"; widgetId: string; frameId: string }
	| { type: "unsubscribe"; frameId: string }
	| { type: "state_change"; requestId: string; widgetId: string; frameId: string; baseRevision?: number; ops: WidgetStateOp[] }
	| { type: "presence"; widgetId: string; frameId: string; visible: boolean; value: JsonValue }
	| { type: "frame_error"; widgetId: string; frameId: string; message: string }
	| { type: "run_result"; runId: string; widgetId: string; frameId: string; ok: boolean; value?: WidgetRunValue; error?: string }
	| { type: "agent_prompt"; requestId: string; widgetId: string; text: string }
	| { type: "agent_stop"; widgetId: string };

export type WidgetServerMessage =
	| { type: "ready"; protocolVersion: number }
	| { type: "pong" }
	| { type: "widget_list"; requestId?: string; widgets: WidgetMeta[] }
	| { type: "widget_result"; requestId: string; ok: boolean; widget?: WidgetMeta; state?: WidgetStateSnapshot; value?: WidgetRunValue; error?: string }
	| { type: "widget_source"; requestId: string; source: WidgetSource }
	| { type: "widget_state"; widgetId: string; state: WidgetStateSnapshot }
	| { type: "widget_presence"; widgetId: string; people: WidgetPresence[] }
	| { type: "widget_version"; widgetId: string; widget: WidgetMeta }
	| { type: "widget_deleted"; widgetId: string }
	| { type: "widget_run"; runId: string; widgetId: string; frameId: string; code: string }
	| { type: "widget_open"; widgetId: string }
	| { type: "agent_event"; widgetId: string; event: JsonValue };
