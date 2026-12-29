import { describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { parseWidgetClientMessage, WIDGET_PROTOCOL_VERSION } from "../../server/widgets/protocol.js";

const requestId = "req-1";
const widgetId = randomUUID();
const frameId = randomUUID();

describe("widget wire protocol", () => {
	it("parses supported messages without trusting TypeScript casts", () => {
		expect(parseWidgetClientMessage({ type: "hello", clientId: randomUUID(), protocolVersion: WIDGET_PROTOCOL_VERSION })).toMatchObject({ type: "hello" });
		expect(parseWidgetClientMessage({ type: "create", requestId, name: "Tasks", html: "<p>Hello</p>" })).toMatchObject({ type: "create", name: "Tasks" });
		expect(parseWidgetClientMessage({ type: "state_change", requestId, widgetId, frameId, ops: [{ op: "set", path: ["done"], value: true }] })).toMatchObject({ type: "state_change" });
		expect(parseWidgetClientMessage({ type: "subscribe", widgetId, frameId })).toEqual({ type: "subscribe", widgetId, frameId });
	});

	it.each([
		null,
		[],
		{},
		{ type: "create", requestId, name: [], html: "ok" },
		{ type: "read", requestId, widgetId: "../../escape" },
		{ type: "subscribe", widgetId, frameId: {} },
		{ type: "state_change", requestId, widgetId, frameId, ops: [{ op: "set", path: ["__proto__"], value: true }] },
		{ type: "agent_prompt", requestId, widgetId, text: [] },
	])("rejects malformed input %#", input => {
		expect(() => parseWidgetClientMessage(input)).toThrow();
	});

	it("enforces source and payload limits", () => {
		expect(() => parseWidgetClientMessage({ type: "create", requestId, name: "Large", html: "x".repeat(2 * 1024 * 1024 + 1) })).toThrow(/2 MiB/i);
		expect(() => parseWidgetClientMessage({ type: "hello", clientId: randomUUID(), protocolVersion: 999 })).toThrow(/protocol/i);
	});
});
