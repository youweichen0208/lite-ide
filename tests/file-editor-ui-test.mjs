import { openPanelShortcut, openWorkbenchView } from "./lib/workbench-navigation.mjs";
/** Real browser + isolated backend, zero model tokens. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { profileEnv } from "./lib/fixture-env.mjs";
import { rmSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright-core";
import { CHROME_PATH } from "./lib/chrome.mjs";
import { startIsolatedHarness } from "./lib/isolated-server.mjs";
import { setTimeout as sleep } from "node:timers/promises";

const root = mkdtempSync(join(tmpdir(), "file-editor-ui-"));
const cwd = join(root, "workspace");
mkdirSync(cwd);
execFileSync("git", ["init", "-q"], { cwd });
mkdirSync(join(cwd, "sub"));
writeFileSync(join(cwd, "sub", "note.txt"), "# Original\n");
for (let n = 0; n < 100; n++) writeFileSync(join(cwd, "sub", `z${String(n).padStart(3, "0")}.txt`), String(n));
writeFileSync(join(cwd, "code.ts"), "export const value = 42;\n");
writeFileSync(join(cwd, "large.txt"), "a".repeat(512 * 1024 + 1));
writeFileSync(join(cwd, "clip.mp4"), "");
writeFileSync(join(cwd, "binary.bin"), Buffer.from([0, 1, 2]));
writeFileSync(join(cwd, "pixel.png"), Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64"));
const otherCwd = join(root, "other");
mkdirSync(otherCwd);
writeFileSync(join(otherCwd, "note.txt"), "other workspace");
writeFileSync(join(otherCwd, "second.txt"), "second file");
let server, browser;
try {
	const env = profileEnv(join(root, "data"));
	writeFileSync(join(env.LITE_IDE_DATA_DIR, "project-workspaces.json"), JSON.stringify({
		revision: 1, workspaces: [{ id: "fixture", name: "Workspace", paths: [cwd, otherCwd] }],
	}));
	server = await startIsolatedHarness({ env: { ...env, LITE_IDE_CWD: cwd } });
	browser = await chromium.launch({ executablePath: CHROME_PATH || undefined });
	const page = await browser.newPage({ viewport: { width: 1440, height: 950 } });
	page.setDefaultTimeout(12000);
	await page.addInitScript(() => {
		window.electronAPI = {
			platform: "darwin",
			windowAction() {},
			onWindowState() { return () => {}; },
			async browser() { return { revision: 1, tabs: [{ id: 1, title: "New tab", url: "about:blank" }], active: 1 }; },
			onBrowser() { return () => {}; },
		};
	});
	const startEditing = () => page.locator(".fp-editor").waitFor();
	const errors = [];
	let socket, upstream, disconnectSave = false;
	const reads = [];
	const incoming = [];
	const outgoing = [];
	await page.routeWebSocket("**/ws", (route) => {
		socket = route;
		upstream = route.connectToServer();
		route.onMessage((wire) => {
			const msg = JSON.parse(wire.toString());
			outgoing.push(msg);
			if (disconnectSave && msg.type === "write_file") { disconnectSave = false; upstream.close(); route.close(); return; }
			upstream.send(wire);
		});
		upstream.onMessage((wire) => {
			const msg = JSON.parse(wire.toString());
			if (msg.type === "file_content") reads.push(msg);
			if (msg.type === "file_result" || msg.type === "cwd_result") incoming.push(msg);
			route.send(wire);
		});
	});
	page.on("pageerror", (error) => errors.push(error.message));
	await page.goto("http://127.0.0.1:" + server.port);
	await page.locator(".panel-files .tree-root").waitFor();
	assert.equal(await page.locator('.unified-nav [data-nav-id=chat]').getAttribute('aria-current'), 'page');
	const toggle = page.locator(".workspace-files-toggle");
	assert.equal(await toggle.getAttribute("aria-expanded"), "true");
	await page.locator(".panel-files").waitFor();
	const drawerWidth = Math.round((await page.locator(".drawer-left").boundingBox()).width);
	await page.locator(".file-dir-main", { hasText: "sub" }).click();
	await page.locator(".file-name", { hasText: "note.txt" }).click();
	await startEditing();
	// Check side-by-side three-column widths across desktop viewports.
	for (const width of [1180, 1280, 1440, 1600]) {
		await page.setViewportSize({ width, height: 950 });
		await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
		const stageW = (await page.locator(".workbench-stage").boundingBox()).width;
		const chatW = (await page.locator(".chat-pane").boundingBox()).width;
		assert(stageW >= 480 && chatW >= 360, `balanced stage (${stageW}) and chat (${chatW}) at ${width}`);
	}
	await page.setViewportSize({ width: 1440, height: 950 });
	const initialChatWidth = Math.round((await page.locator(".chat-pane").boundingBox()).width);
	const resize = await page.locator(".resize-chat").boundingBox();
	await page.mouse.move(resize.x + resize.width / 2, resize.y + 100);
	await page.mouse.down();
	await page.mouse.move(resize.x - 40, resize.y + 100);
	await page.mouse.up();
	const resizedChatWidth = Math.round((await page.locator(".chat-pane").boundingBox()).width);
	assert(resizedChatWidth > initialChatWidth + 30);
	const editor = page.locator(".fp-editor");
	const editorText = () => editor.evaluate(node => node.textContent ?? "");
	await editor.fill("# Draft preview\n");

	assert.equal(readFileSync(join(cwd, "sub/note.txt"), "utf8"), "# Original\n");

	await editor.focus();
	await page.keyboard.press("Control+s");
	await page.waitForFunction(() => document.querySelector(".fp-header-status")?.textContent?.includes("已保存"));
	assert.equal(readFileSync(join(cwd, "sub/note.txt"), "utf8"), "# Draft preview\n");
	console.log("✓ inline editor and confirmed save to disk");
	await editor.fill("retained draft");
	writeFileSync(join(cwd, "sub/note.txt"), "external update");
	await page.locator(".fp-header-save").click();
	await page.locator(".fp-notice", { hasText: "磁盘内容已改变" }).waitFor();
	assert.equal(await editorText(), "retained draft");
	assert.equal(readFileSync(join(cwd, "sub/note.txt"), "utf8"), "external update");
	await page.locator(".fp-back").click();
	await page.locator(".fp-leave").getByRole("button", { name: "取消", exact: true }).click();
	assert.equal(await editorText(), "retained draft");
	await page.locator(".fp-back").click();
	await page.getByRole("button", { name: "保存后继续", exact: true }).click();
	await page.locator(".fp-header-status", { hasText: "保存失败" }).waitFor();
	assert.equal(await editorText(), "retained draft");
	page.once("dialog", (dialog) => dialog.accept());
	await page.getByRole("button", { name: "覆盖磁盘文件", exact: true }).click();
	await page.waitForFunction(() => document.querySelector(".fp-header-status")?.textContent?.includes("已保存"));
	assert.equal(readFileSync(join(cwd, "sub/note.txt"), "utf8"), "retained draft");
	await page.locator(".fp-back").click();
	await page.locator(".code-workspace-empty").waitFor();
	await page.locator(".file-name", { hasText: "note.txt" }).waitFor();
	assert.equal(await page.locator(".file-dir-main", { hasText: "sub" }).evaluate((node) => node.closest('[role="treeitem"]').getAttribute("aria-expanded")), "true");

	console.log("✓ conflict, failed save retains draft, cancel departure, explicit overwrite, directory restoration");
	assert.equal(Math.round((await page.locator(".drawer-left").boundingBox()).width), drawerWidth);
	const target = page.locator(".file-name", { hasText: "z050.txt" });
	await target.scrollIntoViewIfNeeded();
	const scroll = await page.locator(".panel-files .panel-body").evaluate((node) => node.scrollTop);
	assert(scroll > 0);
	await target.click();
	await startEditing();
	assert.equal(await editor.count(), 1);
	assert.equal(Math.round((await page.locator(".chat-pane").boundingBox()).width), resizedChatWidth);
	await page.locator(".fp-back").click();
	await target.waitFor();
	assert.equal(await page.locator(".panel-files .panel-body").evaluate((node) => node.scrollTop), scroll);
	console.log("✓ remembered widths and directory scroll preservation");

	await page.locator(".file-dir-main", { hasText: "sub" }).click();
	for (const name of ["large.txt", "binary.bin", "pixel.png", "clip.mp4"]) {
		await page.locator(".file-name", { hasText: name }).click();
		await page.waitForFunction(() => !document.querySelector(".fp-empty")?.textContent?.includes("加载"));
		if (name === "pixel.png" || name === "clip.mp4") await page.locator(".fp-media").waitFor();
		else await page.locator(name === "large.txt" ? ".fp-editor-readonly" : ".fp-hex").waitFor();
		assert.equal(await page.locator(".fp-editor").count(), 0);
		await page.locator(".fp-back").click();
	}
	console.log("✓ image/video containers, binary and truncated file read-only");
	await page.locator(".file-name", { hasText: "code.ts" }).click();
	await page.locator(".fp-code-editor .cm-line span").first().waitFor();
	assert.equal(await page.locator(".fp-code-editor .cm-lineNumbers .cm-gutterElement").filter({ hasText: "1" }).first().textContent(), "1");
	assert.equal(await editor.count(), 1);
	await page.locator(".fp-back").click();
	await page.locator(".code-workspace-empty").waitFor();
	// Reopen the same path with a new request id; an old response must not reset the draft.
	await page.locator(".file-dir-main", { hasText: "sub" }).click();
	await page.locator(".file-name", { hasText: "note.txt" }).click();
	await startEditing();
	await editor.waitFor();
	await editor.fill("protected draft");
	socket.send(JSON.stringify(reads[0]));
	await sleep(150);
	assert.equal(await editorText(), "protected draft");
	const element = await editor.elementHandle();
	await editor.click();
	await editor.press("Home");
	await editor.press("ArrowRight");
	await editor.press("ArrowRight");
	await editor.press("ArrowRight");
	// Bottom terminal docks below the code pane; opening and closing it preserves editor DOM & draft.
	const terminalFocus = page.locator(".term-xterm:not(.hidden) .xterm-helper-textarea:focus");
	await openWorkbenchView(page, "terminal");
	await terminalFocus.waitFor({ state: "attached" });
	assert(await editor.isVisible(), "code editor remains visible above the docked bottom terminal");
	await page.locator(".bottom-terminal-tools .tool-panel-hide").click();
	await page.locator(".bottom-terminal-tools").waitFor({ state: "hidden" });
	assert.equal(await editorText(), "protected draft");
	assert(await element.evaluate(node => node.isConnected));
	for (const view of ["review", "nodes"]) {
		await openWorkbenchView(page, view);
		assert.equal(await editor.isVisible(), false, "draft hidden in " + view);
		if (view === "review") {
			assert.equal(await page.locator(".inputbox .attach-chip.current-file").count(), 0, "currentFile chip pauses while Review covers code");
		}
		await openWorkbenchView(page, "chat");
		assert.equal(await editorText(), "protected draft");
		assert(await element.evaluate(node => node.isConnected));
	}
	assert.equal(await editorText(), "protected draft");
	assert.equal(await element.evaluate((node) => node === document.querySelector(".fp-editor")), true);
	for (let n = 0; n < 5; n++) socket.send(JSON.stringify({ type: "notice", level: "info", text: "render-" + n }));
	await sleep(100);
	assert.equal(await element.evaluate((node) => node === document.querySelector(".fp-editor")), true);
	// Opening Embedded Browser preserves the dirty code draft hidden in the middle slot and pauses currentFile chip.
	await openWorkbenchView(page, "browser");
	await page.locator(".embedded-browser").waitFor();
	assert.equal(await editor.isVisible(), false, "code editor stays mounted but hidden behind Browser");
	assert.equal(await page.locator(".inputbox .attach-chip.current-file").count(), 0, "currentFile chip pauses while Browser covers code");
	await openWorkbenchView(page, "browser");
	await page.locator(".embedded-browser").waitFor({ state: "detached" });
	assert.equal(await editorText(), "protected draft");
	assert(await element.evaluate(node => node.isConnected));
	// A chat shortcut cannot save the file editor.
	await page.locator(".inputbar textarea").evaluate((node) => {
		node.focus();
		node.dispatchEvent(new KeyboardEvent("keydown", { key: "s", ctrlKey: true, bubbles: true, cancelable: true }));
	});
	assert.equal(readFileSync(join(cwd, "sub/note.txt"), "utf8"), "retained draft");
	disconnectSave = true;
	await editor.focus();
	await page.keyboard.press("Control+s");
	await page.locator(".fp-header-status", { hasText: "保存失败" }).waitFor();
	assert.equal(await editorText(), "protected draft");
	await sleep(1800);
	await page.locator(".fp-back").click();
	await page.getByRole("button", { name: "放弃修改", exact: true }).click();
	await page.setViewportSize({ width: 390, height: 844 });
	await page.locator('.drawer-left[data-fluid-drawer="overlay"]:not(.open)').waitFor({ state: "attached" });
	await toggle.click();
	await page.locator(".drawer-left.open").waitFor();
	const note = page.locator(".file-name", { hasText: "note.txt" });
	if (!await note.isVisible()) await page.locator(".file-dir-main", { hasText: "sub" }).click();
	await note.click();
	await startEditing();
	await editor.fill("mobile draft");
	await page.locator(".fp-back").click();
	await page.getByRole("button", { name: "放弃修改", exact: true }).click();
	await page.setViewportSize({ width: 1440, height: 950 });
	await page.locator(".drawer-left:not([data-fluid-drawer])").waitFor();
	await openPanelShortcut(page, "files");
	await page.locator(".file-name", { hasText: "note.txt" }).click();
	await startEditing();
	await editor.fill("workspace draft");
	// Open Review (auto-collapses sidebar), re-open sidebar to switch projects, and verify hidden-code reveal guard.
	await openWorkbenchView(page, "review");
	await page.locator(".changes-panel").waitFor();
	if (await page.locator(".app.left-collapsed").count()) await page.locator(".project-panel-toggle").click();
	const switchProject = () => page.locator(".project-item[title=" + JSON.stringify(otherCwd) + "]").click();
	await switchProject();
	await page.locator(".fp-leave").waitFor();
	assert(await editor.isVisible(), "leaving while Review hides a dirty draft reveals the code pane first");
	await page.locator(".fp-leave").getByRole("button", { name: "取消", exact: true }).click();
	assert.equal(await editorText(), "workspace draft");
	await switchProject();
	await page.getByRole("button", { name: "保存后继续", exact: true }).click();
	await openPanelShortcut(page, "files");
	await page.locator(".file-name", { hasText: "note.txt" }).waitFor().catch(async (error) => {
		console.error(await page.locator("body").innerText(), outgoing.slice(-10), incoming.slice(-10));
		throw error;
	});
	await page.locator(".file-name", { hasText: "note.txt" }).click();
	await startEditing();
	await page.waitForFunction(() => document.querySelector(".fp-editor")?.textContent === "other workspace");
	assert.equal(readFileSync(join(cwd, "sub/note.txt"), "utf8"), "workspace draft");
	socket.send(JSON.stringify({ ...reads[0], path: "note.txt" }));
	await sleep(150);
	assert.equal(await editorText(), "other workspace");
	console.log("✓ project departure save/cancel, hidden-code reveal guard and workspace response isolation");
	await editor.click();
	await editor.press("Home");
	await editor.press("Shift+End");
	await page.locator(".fp-quote-selection").click();
	await page.locator(".attach-chip.lines").waitFor();
	await page.locator(".fp-reference").click();
	await page.locator(".attach-chip.reference").waitFor();
	await editor.fill("search departure draft");
	await openWorkbenchView(page, "terminal");
	await terminalFocus.waitFor({ state: "attached" });
	await page.locator(".bottom-terminal-tools .tool-panel-hide").click();
	await page.locator(".bottom-terminal-tools").waitFor({ state: "hidden" });
	await page.locator('.unified-nav [data-nav-id="terminal"]').press("Control+k");
	await page.locator(".gs-input-row input").fill("second");
	await page.locator(".gs-item", { hasText: "second.txt" }).click();
	await page.getByRole("button", { name: "放弃修改", exact: true }).click();
	await page.locator(".fp-code-editor").waitFor();
	await startEditing();
	await page.waitForFunction(() => document.querySelector(".fp-editor")?.textContent === "second file");
	assert.equal(await page.locator(".fp-overlay").count(), 0);
	console.log("✓ line and whole-file attachments, global search with unsaved departure");

	assert.deepEqual(errors, []);
	console.log("✓ narrow drawer stays open and discard navigation");
} finally {
	await browser?.close();
	await server?.stop();
	rmSync(root, { recursive: true, force: true, maxRetries: 10 });
}
