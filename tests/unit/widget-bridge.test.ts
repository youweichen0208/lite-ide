import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { WidgetBridge, callWidgetBridge } from "../../server/widgets/bridge.js";
import { runWidgetCli } from "../../server/widgets/cli.js";
import { WidgetHub, type WidgetConnection } from "../../server/widgets/hub.js";
import { startWidgetMcpServer } from "../../server/widgets/mcp-server.js";
import { WidgetStore } from "../../server/widgets/store.js";
import type { WidgetMeta, WidgetServerMessage } from "../../server/widgets/types.js";

let root = "";
let scopeA = "";
let scopeB = "";
let store: WidgetStore;
let hub: WidgetHub;
let bridge: WidgetBridge;
let quiesced = false;

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "lite-widget-bridge-"));
	scopeA = join(root, "scope-a");
	scopeB = join(root, "scope-b");
	mkdirSync(scopeA);
	mkdirSync(scopeB);
	mkdirSync(join(root, "data"));
	store = new WidgetStore(join(root, "data"));
	hub = new WidgetHub(store);
	quiesced = false;
	bridge = new WidgetBridge({
		hub,
		dataDir: join(root, "data"),
		port: 19999,
		isQuiesced: () => quiesced,
		listen: false,
	});
});

afterEach(() => {
	bridge.close();
	hub.dispose();
	rmSync(root, { recursive: true, force: true });
});

function captureOutput() {
	const out = new PassThrough();
	let text = "";
	out.on("data", (chunk) => { text += chunk.toString("utf8"); });
	return { stream: out, text: () => text };
}

describe("WidgetBridge, CLI & MCP server", () => {
	it("enforces workspace-scoped tokens, quiesce, and full widget lifecycle", async () => {
		const tokenA = bridge.issueScopeToken(scopeA);
		const tokenB = bridge.issueScopeToken(scopeB);
		const clientA = bridge.inProcessClient(tokenA);
		const clientB = bridge.inProcessClient(tokenB);

		await expect(callWidgetBridge("list", {}, bridge.inProcessClient("bad-token")))
			.rejects.toThrow(/unauthorized/i);

		const created = await callWidgetBridge<{ widget: WidgetMeta; version: number }>(
			"make",
			{ name: "Board", html: "<main>v1</main>" },
			clientA,
		);
		expect(created.version).toBe(1);
		expect(hub.lastOpened(scopeA)).toBe(created.widget.id);

		// Scope B cannot see or mutate Scope A's widgets.
		const listB = await callWidgetBridge<{ widgets: WidgetMeta[] }>("list", {}, clientB);
		expect(listB.widgets).toEqual([]);
		await expect(callWidgetBridge("read", { widgetId: created.widget.id }, clientB)).rejects.toThrow(/not found/i);

		// Edit, state, rollback, and quiesce enforcement in Scope A.
		await callWidgetBridge("edit", { widgetId: created.widget.id, edits: [{ old: "v1", new: "v2" }] }, clientA);
		const readV2 = await callWidgetBridge<{ html: string; version: number }>("read", { widgetId: created.widget.id }, clientA);
		expect(readV2.version).toBe(2);
		expect(readV2.html).toContain("v2");

		const nextState = await callWidgetBridge<{ revision: number; value: Record<string, unknown> }>(
			"change_state",
			{ widgetId: created.widget.id, ops: [{ op: "set", path: ["count"], value: 7 }] },
			clientA,
		);
		expect(nextState.value).toEqual({ count: 7 });

		quiesced = true;
		await expect(callWidgetBridge("write", { widgetId: created.widget.id, html: "<p>blocked</p>" }, clientA))
			.rejects.toThrow(/paused/i);
		quiesced = false;

		const rolled = await callWidgetBridge<WidgetMeta>("rollback", { widgetId: created.widget.id, version: 1 }, clientA);
		expect(rolled.currentVersion).toBe(3);
		const readV3 = await callWidgetBridge<{ html: string; version: number }>("read", { widgetId: created.widget.id }, clientA);
		expect(readV3.html).toBe("<main>v1</main>");
	});

	it("auto-selects an open frame for run and returns native MCP image content", async () => {
		const tokenA = bridge.issueScopeToken(scopeA);
		const clientA = bridge.inProcessClient(tokenA);
		const created = await callWidgetBridge<{ widget: WidgetMeta }>(
			"make",
			{ name: "Canvas", html: "<canvas id='c'></canvas>" },
			clientA,
		);
		const widgetId = created.widget.id;
		const frameId = randomUUID();
		const messages: WidgetServerMessage[] = [];
		const conn: WidgetConnection = {
			clientId: randomUUID(),
			scopeRoot: scopeA,
			send: (msg) => {
				messages.push(msg);
				if (msg.type === "widget_run") {
					hub.resolveRun(conn, {
						type: "run_result",
						runId: msg.runId,
						widgetId,
						frameId,
						ok: true,
						value: { type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" },
					});
				}
			},
		};
		await hub.subscribe(conn, widgetId, frameId);

		const input = new PassThrough();
		const output = new PassThrough();
		const responses: Array<Record<string, unknown>> = [];
		let lineBuf = "";
		output.on("data", (chunk) => {
			lineBuf += chunk.toString("utf8");
			let nl: number;
			while ((nl = lineBuf.indexOf("\n")) >= 0) {
				const line = lineBuf.slice(0, nl).trim();
				lineBuf = lineBuf.slice(nl + 1);
				if (line) responses.push(JSON.parse(line) as Record<string, unknown>);
			}
		});
		const mcp = startWidgetMcpServer({ input, output, bridge: clientA, version: "0.2.0-test" });
		const waitResponse = async (id: number) => {
			for (let i = 0; i < 100; i++) {
				const found = responses.find((r) => r.id === id);
				if (found) return found;
				await new Promise((r) => setTimeout(r, 15));
			}
			throw new Error(`Timed out waiting for MCP response ${id}`);
		};
		try {
			input.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } }) + "\n");
			const init = await waitResponse(1);
			expect((init.result as { protocolVersion: string }).protocolVersion).toBe("2025-03-26");

			input.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }) + "\n");
			const listed = await waitResponse(2);
			const names = ((listed.result as { tools: Array<{ name: string }> }).tools).map((t) => t.name);
			expect(names).toContain("widget_make");
			expect(names).toContain("widget_change_state");
			expect(names).toContain("widget_run");

			input.write(JSON.stringify({
				jsonrpc: "2.0",
				id: 3,
				method: "tools/call",
				params: { name: "widget_run", arguments: { widgetId, code: "return capture()" } },
			}) + "\n");
			const runResp = await waitResponse(3);
			expect(runResp.result).toEqual({
				content: [{ type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" }],
			});

			input.write(JSON.stringify({
				jsonrpc: "2.0",
				id: 4,
				method: "tools/call",
				params: { name: "widget_nonexistent", arguments: {} },
			}) + "\n");
			const errResp = await waitResponse(4);
			expect((errResp.result as { isError: boolean }).isError).toBe(true);
		} finally {
			mcp.close();
		}
		expect(messages.some((m) => m.type === "widget_run")).toBe(true);
	});

	it("supports CLI commands including make, edit, change-state --set, and mcp-config", async () => {
		const tokenA = bridge.issueScopeToken(scopeA);
		const clientA = bridge.inProcessClient(tokenA);

		const makeOut = captureOutput();
		await runWidgetCli(["make", "--name", "CLI Demo", "--html", "<div id='x'>one</div>"], { bridge: clientA, stdout: makeOut.stream });
		const made = JSON.parse(makeOut.text()) as { widget: WidgetMeta };
		expect(made.widget.name).toBe("CLI Demo");

		const editOut = captureOutput();
		await runWidgetCli(["edit", made.widget.id, "--old", "one", "--new", "two"], { bridge: clientA, stdout: editOut.stream });
		const readOut = captureOutput();
		await runWidgetCli(["read", made.widget.id, "--html-only"], { bridge: clientA, stdout: readOut.stream });
		expect(readOut.text().trim()).toBe("<div id='x'>two</div>");

		const stateOut = captureOutput();
		await runWidgetCli(
			["change-state", made.widget.id, "--set", 'tasks={"a":{"done":false,"title":"Ship"}}', "--set", "tasks.a.done=true"],
			{ bridge: clientA, stdout: stateOut.stream },
		);
		expect(JSON.parse(stateOut.text()).value).toEqual({ tasks: { a: { done: true, title: "Ship" } } });

		const cfgOut = captureOutput();
		await runWidgetCli(["mcp-config"], { stdout: cfgOut.stream, binPath: "/opt/lite-ide/bin/lite-ide.mjs" });
		expect(cfgOut.text()).toContain("claude mcp add lite-ide-widgets");
		expect(cfgOut.text()).toContain("widget-mcp");
	});
});
