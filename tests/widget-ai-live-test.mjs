import assert from "node:assert/strict";
import { cpSync, existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright-core";
import { CHROME_PATH } from "./lib/chrome.mjs";
import { startIsolatedHarness } from "./lib/isolated-server.mjs";

if (process.env.LITE_IDE_WIDGET_LIVE_TEST !== "1") {
	console.log("SKIP set LITE_IDE_WIDGET_LIVE_TEST=1 to run the real provider widget test");
	process.exit(0);
}

const root = mkdtempSync(join(tmpdir(), "lite-widget-live-"));
const cwd = join(root, "project");
mkdirSync(cwd);
let server;
let browser;
let page;
const agentEvents = [];

async function waitForSettled(page, start, text) {
	const deadline = Date.now() + 600_000;
	while (Date.now() < deadline) {
		const entries = agentEvents.slice(start);
		const promptIndex = entries.findIndex(entry => entry.event.type === "user" && entry.event.text === text);
		const promptEntry = promptIndex >= 0 ? entries[promptIndex] : null;
		const currentEvents = promptEntry
			? entries.slice(promptIndex + 1).filter(entry => entry.widgetId === promptEntry.widgetId).map(entry => entry.event)
			: [];
		const error = currentEvents.find(event => event.type === "agent_error");
		if (error) throw new Error(`Widget agent failed: ${error.error}`);
		const startedIndex = currentEvents.findIndex(event => event.type === "agent_start");
		if (startedIndex >= 0 && currentEvents.slice(startedIndex + 1).some(event => event.type === "agent_settled")) {
			const domError = page.locator(".widget-agent-message.error, .widget-agent-error");
			if (await domError.count()) throw new Error(`Widget agent failed: ${await domError.allTextContents()}`);
			return;
		}
		const requestError = page.locator(".widget-agent-error");
		if (await requestError.count()) throw new Error(`Widget agent failed: ${await requestError.textContent()}`);
		await page.waitForTimeout(250);
	}
	throw new Error("Widget agent did not settle within 600s");
}

async function prompt(page, text) {
	const start = agentEvents.length;
	await page.locator(".widget-agent-composer textarea").fill(text);
	await page.locator(".widget-agent-composer button.primary").click();
	await page.waitForTimeout(750);
	await waitForSettled(page, start, text);
}

try {
	server = await startIsolatedHarness({
		env: {
			LITE_IDE_CWD: cwd,
			LITE_IDE_DATA_DIR: join(root, "data"),
			LITE_IDE_WIDGET_MODEL: process.env.LITE_IDE_WIDGET_MODEL,
			PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
			ARK_API_KEY: process.env.ARK_API_KEY,
			ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,
			HOME: process.env.HOME,
			USERPROFILE: process.env.USERPROFILE ?? process.env.HOME,
		},
		timeoutMs: 30_000,
	});
	browser = await chromium.launch({ executablePath: CHROME_PATH });
	page = await browser.newPage({ viewport: { width: 1440, height: 900 }, reducedMotion: "reduce" });
	page.on("websocket", socket => {
		if (!socket.url().includes("/ws/widgets")) return;
		socket.on("framereceived", ({ payload }) => {
			try {
				const message = JSON.parse(String(payload));
				if (message.type === "agent_event") {
					agentEvents.push({ widgetId: message.widgetId, event: message.event });
					if (message.event.type !== "text_delta") console.log("Widget agent:", message.event.type, message.event.label ?? "");
				}
			} catch {}
		});
	});
	page.setDefaultTimeout(180_000);
	await page.goto(`http://127.0.0.1:${server.port}`);
	await page.locator(".conn-dot.ok").first().waitFor({ state: "attached" });
	await page.locator(".footer-widgets-btn").click();
	await page.locator(".widget-agent-composer textarea").waitFor();
	await prompt(page, `Use widget_write exactly once on the current blank widget to create a polished, compact to-do app. Exact test contract: input#new-task, button#add-task, ul#tasks. Each li must have data-task-id, checkbox.task-toggle, span.task-text, and button.task-delete. Store state as {tasks:{[id]:{id,text,done}}}. Use lite.state.watch and lite.state.change. Do not use localStorage or parent APIs. After widget_write succeeds, end your turn immediately without any other tools or validation; the browser will validate it.`);
	const frame = page.frameLocator(".widget-frame");
	await frame.locator("#new-task").waitFor();
	await frame.locator("#new-task").fill("Manual task");
	await frame.locator("#add-task").click();
	await frame.locator("#tasks li").waitFor({ timeout: 12_000 }).catch(async () => {
		await prompt(page, `The real user entered "Manual task" in input#new-task and clicked button#add-task, but no li appeared and the input was not cleared. Inspect widget_read, widget_errors and widget_state, find the actual event-handler bug, and fix it with widget_edit or widget_write. Keep the exact selectors. After one successful edit or write, end your turn immediately without extra validation.`);
		await frame.locator("#new-task").fill("Manual task");
		await frame.locator("#add-task").click();
	});
	await frame.locator("#tasks li").waitFor({ timeout: 20_000 });
	assert.equal(await frame.locator("#tasks li").count(), 1);

	await prompt(page, `Use widget_change_state on the current widget. Add a task with id "ai-task", text "AI task", done false. Then use widget_change_state again to set tasks.ai-task.done to true. Do not rewrite the HTML. After the requested state changes or run, end your turn immediately without extra validation or other tools.`);
	await frame.locator('#tasks li[data-task-id="ai-task"] .task-toggle').waitFor();
	assert.equal(await frame.locator('#tasks li[data-task-id="ai-task"] .task-toggle').isChecked(), true);
	assert.equal(await frame.locator('#tasks li[data-task-id="ai-task"] .task-text').textContent(), "AI task");

	await prompt(page, `Use widget_make exactly once to create and open a separate whiteboard widget. Exact test contract: canvas#board with CSS width 600px and height 400px and matching backing dimensions, button#clear, button#export, and several color buttons. Support pointer drawing and lite.download for export. Do not modify the to-do widget. After widget_make succeeds, end your turn immediately without any other tools or validation.`);
	await frame.locator("canvas#board").waitFor();
	await prompt(page, `Use widget_frames then widget_run on the current whiteboard. In widget_run, get canvas#board, fill a red (#ff0000) rectangle from (0,0) to (20,20), and return {type:"image",mimeType:"image/png",data:canvas.toDataURL("image/png").split(",")[1]}. Do not rewrite the HTML. After the requested state changes or run, end your turn immediately without extra validation or other tools.`);
	const pixel = await page.frames().find(item => item !== page.mainFrame()).evaluate(() => {
		const canvas = document.querySelector("#board");
		if (!(canvas instanceof HTMLCanvasElement)) return null;
		return [...canvas.getContext("2d").getImageData(10, 10, 1, 1).data];
	});
	assert.deepEqual(pixel, [255, 0, 0, 255]);
	if (process.env.PI_IDE_SHOT_DIR) {
		mkdirSync(process.env.PI_IDE_SHOT_DIR, { recursive: true });
		await page.screenshot({ path: join(process.env.PI_IDE_SHOT_DIR, "widget-ai-live.png") });
	}
	console.log("PASS real model generated and operated a to-do widget and a visual whiteboard");
} catch (error) {
	console.error(error);
	if (page) {
		console.error("Agent timeline:", await page.locator(".widget-agent-timeline").allTextContents().catch(() => []));
		console.error("Agent events:", JSON.stringify(agentEvents.slice(-30), null, 2));
		const shotDir = process.env.PI_IDE_SHOT_DIR ?? root;
		mkdirSync(shotDir, { recursive: true });
		const agentData = join(shotDir, "widget-agent-data");
		rmSync(agentData, { recursive: true, force: true });
		if (existsSync(join(root, "data", "widgets"))) cpSync(join(root, "data", "widgets"), agentData, { recursive: true });
		const currentFrame = page.frames().find(item => item !== page.mainFrame());
		if (currentFrame) {
			writeFileSync(join(shotDir, "widget-ai-failure.html"), await currentFrame.locator("html").evaluate(element => element.outerHTML).catch(() => "Unavailable"));
			console.error("Widget state:", JSON.stringify(await currentFrame.evaluate(() => globalThis.lite?.state?.get?.()).catch(() => null)));
		}
		await page.screenshot({ path: join(shotDir, "widget-ai-failure.png"), fullPage: true }).catch(() => {});
	}
	if (server?.logs) console.error(server.logs.slice(-5000));
	process.exitCode = 1;
} finally {
	await browser?.close();
	await server?.stop();
	rmSync(root, { recursive: true, force: true });
}
