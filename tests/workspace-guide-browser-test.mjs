import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";
import { PROTOCOL_VERSION } from "../dist/server/protocol-version.js";
import { profileEnv } from "./lib/fixture-env.mjs";
import { startIsolatedHarness } from "./lib/isolated-server.mjs";

const base = realpathSync(mkdtempSync(join(tmpdir(), "workspace-guide-browser-")));
const projects = ["project-a", "project-b"].map(name => join(base, name));
for (const path of projects) mkdirSync(path);
const server = await startIsolatedHarness({ env: { LITE_IDE_CWD: projects[0], ...profileEnv(join(base, "data")), LITE_IDE_TOKEN: "" } });
const socket = new WebSocket(`ws://127.0.0.1:${server.port}/ws`);
const messages = [];
let browser;
const wait = async test => {
	for (let index = 0; index < 500; index++) {
		const message = messages.find(test);
		if (message) return message;
		await new Promise(resolve => setTimeout(resolve, 20));
	}
	throw new Error(`Message timeout: ${messages.slice(-5).map(message => message.type)}`);
};
try {
	socket.on("message", raw => messages.push(JSON.parse(raw)));
	await new Promise((resolve, reject) => { socket.once("open", resolve); socket.once("error", reject); });
	socket.send(JSON.stringify({ type: "hello", protocolVersion: PROTOCOL_VERSION, clientId: "workspace-guide-test" }));
	await wait(message => message.type === "snapshot");
	socket.send(JSON.stringify({ type: "project_workspace_action", requestId: "create", revision: 0, action: { kind: "create", name: "Work" } }));
	assert.equal((await wait(message => message.requestId === "create")).ok, true);
	socket.send(JSON.stringify({ type: "project_workspace_action", requestId: "add-a", revision: 1, action: { kind: "add", id: messages.find(message => message.requestId === "create").workspaceId, path: projects[0] } }));
	assert.equal((await wait(message => message.requestId === "add-a")).ok, true);
	socket.send(JSON.stringify({ type: "project_workspace_action", requestId: "add-b", revision: 2, action: { kind: "add", id: messages.find(message => message.requestId === "create").workspaceId, path: projects[1] } }));
	assert.equal((await wait(message => message.requestId === "add-b")).ok, true);
	const catalog = await wait(message => message.type === "project_workspaces" && message.catalog.revision === 3);
	const root = catalog.catalog.workspaces[0].root;
	assert.match(readFileSync(join(root, "AGENTS.md"), "utf8"), /^# Workspace 工程约定/m);

	const { chromium } = await import("playwright-core");
	const { CHROME_PATH } = await import("./lib/chrome.mjs");
	browser = await chromium.launch({ executablePath: CHROME_PATH, headless: true });
	const page = await browser.newPage();
	page.setDefaultTimeout(10000);
	await page.goto(`http://127.0.0.1:${server.port}`);
	await page.locator(".conn-dot.ok").first().waitFor({ state: "attached" });
	for (const path of projects) await page.locator(`.project-item[title="${path}"]`).waitFor();
	const guide = page.locator(`.workspace-file-panel [data-tree-node="${join(root, "AGENTS.md")}"]`);
	await guide.waitFor();
	await guide.click();
	await page.locator(".ide-topbar .fp-file-name", { hasText: "AGENTS.md" }).waitFor();
	await page.waitForFunction(() => document.querySelector(".code-workspace")?.textContent?.includes("Workspace 工程约定"));
	await page.screenshot({ path: join(tmpdir(), "workspace-guide-browser.png") });
	console.log("PASS workspace guide: root node opens the real Workspace AGENTS.md");
} finally {
	await browser?.close();
	socket.close();
	await server.stop();
	rmSync(base, { recursive: true, force: true, maxRetries: 8 });
}
