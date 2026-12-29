import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright-core";
import WebSocket from "ws";
import { CHROME_PATH } from "./lib/chrome.mjs";
import { startIsolatedHarness } from "./lib/isolated-server.mjs";
import { profileEnv } from "./lib/fixture-env.mjs";

const root = mkdtempSync(join(tmpdir(), "lite-widget-browser-"));
const cwd = join(root, "project");
mkdirSync(cwd);
const data = join(root, "data");
let server;
let browser;

const html = `<!doctype html><style>body{font:16px system-ui;padding:24px}button{padding:10px;margin:4px}canvas{border:1px solid}</style><button id="counter">Clicked 0</button><span id="people">0</span><button id="download">Download</button><button id="boom">Boom</button><canvas id="board" width="20" height="20"></canvas><script>
const button = document.querySelector('#counter');
lite.state.watch((state) => { button.textContent = 'Clicked ' + (state.clicks || 0); });
button.onclick = () => lite.state.change((draft) => { draft.clicks = (draft.clicks || 0) + 1; });
lite.presence.watch((people) => { document.querySelector('#people').textContent = people.length; });
document.querySelector('#download').onclick = () => lite.download(new Blob(['widget export'], {type:'text/plain'}), 'counter.txt');
document.querySelector('#boom').onclick = () => { throw new Error('widget boom'); };
</script>`;

function trackWidgets(page) {
	const sent = [];
	const received = [];
	page.on("websocket", socket => {
		if (!socket.url().includes("/ws/widgets")) return;
		socket.on("framesent", ({ payload }) => { try { sent.push(JSON.parse(String(payload))); } catch {} });
		socket.on("framereceived", ({ payload }) => { try { received.push(JSON.parse(String(payload))); } catch {} });
	});
	return { sent, received };
}

async function createPage() {
	const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, reducedMotion: "reduce" });
	page.setDefaultTimeout(15_000);
	const traffic = trackWidgets(page);
	await page.goto(`http://127.0.0.1:${server.port}`);
	await page.locator(".conn-dot.ok").first().waitFor({ state: "attached" });
	await page.locator(".footer-widgets-btn").click();
	await page.locator(".widget-studio").waitFor();
	return { page, ...traffic };
}

async function openCounter(page, label = "Persistence Counter") {
	await page.locator(".widget-picker-trigger").first().click();
	await page.locator(".widget-picker .widget-picker-item", { hasText: label }).click();
	const frame = page.frameLocator(".widget-frame");
	await frame.locator("#counter").waitFor();
	return frame;
}

async function writeVersion(clientId, widgetId, nextHtml) {
	const ws = new WebSocket(`ws://127.0.0.1:${server.port}/ws/widgets`);
	await new Promise((resolve, reject) => { ws.once("open", resolve); ws.once("error", reject); });
	const ready = new Promise(resolve => ws.once("message", function listener(raw) {
		const message = JSON.parse(String(raw));
		if (message.type === "ready") resolve(message);
	}));
	ws.send(JSON.stringify({ type: "hello", clientId, protocolVersion: 1 }));
	await ready;
	const requestId = randomUUID();
	const result = new Promise((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error("write timed out")), 5000);
		ws.on("message", function listener(raw) {
			const message = JSON.parse(String(raw));
			if (message.requestId !== requestId) return;
			clearTimeout(timer);
			resolve(message);
		});
	});
	ws.send(JSON.stringify({ type: "write", requestId, widgetId, html: nextHtml }));
	const response = await result;
	ws.close();
	assert.equal(response.ok, true);
}

try {
	server = await startIsolatedHarness({ env: { LITE_IDE_CWD: cwd, ...profileEnv(data) } });
	browser = await chromium.launch({ executablePath: CHROME_PATH });
	const first = await createPage();
	const page = first.page;
	const errors = [];
	page.on("pageerror", error => errors.push(error.message));
	await page.locator(".widget-new-html summary").click();
	await page.locator(".widget-new-html input").fill("Persistence Counter");
	await page.locator(".widget-new-html textarea").fill(html);
	await page.locator(".widget-new-html button[type=submit]").click();
	let frame = page.frameLocator(".widget-frame");
	await frame.locator("#counter").waitFor();
	assert.equal(first.received.filter(message => message.type === "agent_event" && message.event?.type === "agent_settled").length, 0, "idle subscriptions must not emit completion events");
	assert.equal(await frame.locator("#counter").textContent(), "Clicked 0");
	await frame.locator("#counter").click();
	for (let i = 0; i < 100 && (await frame.locator("#counter").textContent()) !== "Clicked 1"; i++) await page.waitForTimeout(25);
	assert.equal(await frame.locator("#counter").textContent(), "Clicked 1");

	const widgetFrame = page.frames().find(item => item !== page.mainFrame());
	assert(widgetFrame, "sandboxed widget frame exists");
	const sandbox = await widgetFrame.evaluate(() => ({
		origin: location.origin,
		cookie: (() => { try { return document.cookie || "empty"; } catch { return "blocked"; } })(),
		parentStorage: (() => { try { return parent.localStorage.getItem("token") ?? "readable"; } catch { return "blocked"; } })(),
	}));
	assert.equal(sandbox.origin, "null");
	assert.equal(sandbox.cookie, "blocked");
	assert.equal(sandbox.parentStorage, "blocked");

	const runId = randomUUID();
	const subscription = first.sent.filter(message => message.type === "subscribe").at(-1);
	assert(subscription, "frame subscription was sent");
	await page.evaluate(({ runId, subscription }) => {
		window.dispatchEvent(new CustomEvent("lite-widget:run", { detail: {
			runId, widgetId: subscription.widgetId, frameId: subscription.frameId,
			code: `const canvas=document.querySelector('#board'); const ctx=canvas.getContext('2d'); ctx.fillStyle='#ff0000'; ctx.fillRect(0,0,20,20); return {type:'image',mimeType:'image/png',data:canvas.toDataURL('image/png').split(',')[1]};`,
		} }));
	}, { runId, subscription });
	for (let i = 0; i < 100 && !first.sent.some(message => message.type === "run_result" && message.runId === runId); i++) await page.waitForTimeout(25);
	const runResult = first.sent.find(message => message.type === "run_result" && message.runId === runId);
	assert(runResult, "image run result crossed the real frame bridge");
	assert.equal(runResult.value.mimeType, "image/png");
	assert(runResult.value.data.startsWith("iVBOR"));

	let downloads = 0;
	page.on("download", () => { downloads++; });
	await frame.locator("#download").click();
	await page.locator(".widget-download-dialog").waitFor();
	await page.locator(".widget-download-dialog .button-secondary").click();
	assert.equal(downloads, 0);
	await frame.locator("#download").click();
	const downloadEvent = page.waitForEvent("download");
	await page.locator(".widget-download-dialog .button-primary").click();
	const download = await downloadEvent;
	assert.equal(download.suggestedFilename(), "counter.txt");
	assert.equal(readFileSync(await download.path(), "utf8"), "widget export");

	await frame.locator("#boom").click();
	await page.locator(".widget-runtime-error").waitFor();
	assert.match(await page.locator(".widget-runtime-error").textContent(), /widget boom/);
	assert.equal(await page.locator(".widget-agent-panel").count(), 0, "Widget Studio must stay a pure canvas without a duplicate AI sidebar");

	await page.reload();
	await page.locator(".conn-dot.ok").first().waitFor({ state: "attached" });
	await page.locator(".footer-widgets-btn").click();
	frame = await openCounter(page);
	assert.equal(await frame.locator("#counter").textContent(), "Clicked 1");

	const second = await createPage();
	const secondFrame = await openCounter(second.page);
	assert.equal(await secondFrame.locator("#counter").textContent(), "Clicked 1");
	for (let i = 0; i < 100 && (await frame.locator("#people").textContent()) !== "2"; i++) await page.waitForTimeout(25);
	assert.equal(await frame.locator("#people").textContent(), "2");
	await second.page.bringToFront();
	await secondFrame.locator("#counter").click();
	await frame.locator("#counter").filter({ hasText: "Clicked 2" }).waitFor();
	await secondFrame.locator("#counter").filter({ hasText: "Clicked 2" }).waitFor();
	assert.equal(await frame.locator("#counter").textContent(), "Clicked 2");
	assert.equal(await secondFrame.locator("#counter").textContent(), "Clicked 2");

	const clientId = await page.evaluate(() => sessionStorage.getItem("lite-ide-client-id"));
	const widgetId = subscription.widgetId;
	await writeVersion(clientId, widgetId, html.replaceAll("Clicked", "Version 2"));
	for (let i = 0; i < 100 && (await frame.locator("#counter").textContent()) !== "Version 2: 2".replace(":", ""); i++) await page.waitForTimeout(25);
	assert.equal(await frame.locator("#counter").textContent(), "Version 2 2");
	await page.locator(".widget-version-trigger").click();
	await page.locator('.widget-version-picker [data-version="1"]').click();
	for (let i = 0; i < 100 && (await frame.locator("#counter").textContent()) !== "Clicked 2"; i++) await page.waitForTimeout(25);
	assert.equal(await frame.locator("#counter").textContent(), "Clicked 2");

	// Custom Antigravity Widget Picker supports inline rename and inline delete without native browser dialogs.
	await page.locator(".widget-rename-btn").click();
	await page.locator(".widget-picker-rename-input").fill("Renamed Counter");
	await page.locator(".widget-picker-rename-input").press("Enter");
	await page.locator(".widget-picker-trigger .widget-picker-label", { hasText: "Renamed Counter" }).waitFor();
	await page.keyboard.press("Escape");
	await page.locator(".widget-picker").waitFor({ state: "detached" });

	// Terminal agent bridge: a process inside the right-hand PTY terminal can create, open, mutate state, and run code inside the live browser widget.
	writeFileSync(join(cwd, "term-widget-make.mjs"), `
import { execFileSync } from "node:child_process";
const bin = process.env.LITE_IDE_BIN;
if (!bin || !process.env.LITE_IDE_WIDGET_BRIDGE || !process.env.LITE_IDE_WIDGET_TOKEN) throw new Error("Missing widget bridge env");
const html = '<!doctype html><div id="term-val">Count 0</div><script>lite.state.watch(s=>{document.querySelector("#term-val").textContent="Count "+(s.count||0);});</script>';
const made = JSON.parse(execFileSync(process.execPath, [bin, "widget", "make", "--name", "Terminal Board", "--html", html], { encoding: "utf8" }));
execFileSync(process.execPath, [bin, "widget", "change-state", made.widget.id, "--set", "count=42"], { encoding: "utf8" });
console.log("TERM_WIDGET_ID:" + made.widget.id);
`);
	writeFileSync(join(cwd, "term-widget-run.mjs"), `
import { execFileSync, spawn } from "node:child_process";
const bin = process.env.LITE_IDE_BIN;
const list = JSON.parse(execFileSync(process.execPath, [bin, "widget", "list"], { encoding: "utf8" }));
const target = list.widgets.find(w => w.name === "Terminal Board");
if (!target) throw new Error("Terminal Board not found");
const out = execFileSync(process.execPath, [bin, "widget", "run", target.id, "--code", 'return document.querySelector("#term-val").textContent'], { encoding: "utf8" });
const mcp = spawn(process.execPath, [bin, "widget-mcp"], { stdio: ["pipe", "pipe", "pipe"] });
const mcpLines = [];
let buf = "";
mcp.stdout.on("data", chunk => {
	buf += chunk.toString("utf8");
	let nl;
	while ((nl = buf.indexOf("\\n")) >= 0) {
		const line = buf.slice(0, nl).trim();
		buf = buf.slice(nl + 1);
		if (line) mcpLines.push(JSON.parse(line));
	}
});
mcp.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } }) + "\\n");
mcp.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "widget_state", arguments: { widgetId: target.id } } }) + "\\n");
mcp.stdin.end();
await new Promise(resolve => mcp.once("close", resolve));
const stateResp = mcpLines.find(m => m.id === 2);
const state = JSON.parse(stateResp.result.content[0].text);
console.log("TERM_WIDGET_RUN:" + JSON.parse(out).value + "|MCP_COUNT:" + state.value.count);
`);
	await second.page.close();
	await page.bringToFront();
	await page.locator(".snowy-terminal-pane .xterm-screen").waitFor();
	await page.locator(".snowy-terminal-pane .xterm-helper-textarea").focus();
	await page.keyboard.type("node term-widget-make.mjs");
	await page.keyboard.press("Enter");
	await frame.locator("#term-val").filter({ hasText: "Count 42" }).waitFor({ timeout: 15_000 });
	await page.locator(".snowy-terminal-pane .xterm-helper-textarea").focus();
	await page.keyboard.type("node term-widget-run.mjs");
	await page.keyboard.press("Enter");
	try {
		await page.waitForFunction(() => {
			const lines = document.querySelector(".snowy-terminal-pane .term-xterm")?.__xtermLines?.() ?? [];
			return lines.join("").includes("TERM_WIDGET_RUN:Count 42|MCP_COUNT:42");
		});
	} catch (error) {
		const lines = await page.locator(".snowy-terminal-pane .term-xterm").evaluate(host => host.__xtermLines?.() ?? []);
		throw new Error(`${error.message}\nTerminal lines:\n${lines.filter(Boolean).join("\n")}`);
	}

	// Inline delete removes the active widget cleanly via the Antigravity picker confirmation.
	await page.locator(".widget-delete-btn").click();
	await page.locator(".widget-picker-delete-confirm").click();
	await page.locator(".widget-empty").waitFor();
	await page.locator(".widget-picker-trigger").first().click();
	assert.equal(await page.locator(".widget-picker .widget-picker-item", { hasText: "Terminal Board" }).count(), 0);
	assert.equal(await page.locator(".widget-picker .widget-picker-item", { hasText: "Renamed Counter" }).count(), 1);
	await page.keyboard.press("Escape");

	assert(errors.every(error => error.includes("widget boom")), `Unexpected host page errors: ${errors.join("\n")}`);
	console.log("PASS widget sandbox, run/image bridge, downloads, errors, Presence, persistence, synchronization, version rollback and terminal bridge");
} finally {
	await browser?.close();
	await server?.stop();
	rmSync(root, { recursive: true, force: true });
}
