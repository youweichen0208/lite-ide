/** Pure IDE + IDEA File Tree + CodeMirror 6 + LSP + Snowy Terminal end-to-end verification:
 *  - Zero legacy brand wordmark, zero chat pane, zero redundant Projects card
 *  - Unified 260px left sidebar (Workspace switcher + IDEA-style Files tree) collapsing to 56px rail
 *  - Inline Markdown editing tab (no modal dialog) & CodeMirror 6 editing
 *  - Right-hand single-pane minimal Snowy Terminal (pixel snow canvas, live PTY echo, Clear/Restart, TopBar toggle)
 *  - Review toggle, Settings modal, dynamic breakpoints, zero horizontal overflow, zero page errors. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { chromium } from "playwright-core";
import { CHROME_PATH } from "./lib/chrome.mjs";
import { startIsolatedHarness } from "./lib/isolated-server.mjs";
import { workspaceFixture } from "./lib/workbench-navigation.mjs";

const testTemp = process.platform === "win32" ? (process.env.RUNNER_TEMP || tmpdir()) : "/tmp";
const root = mkdtempSync(join(testTemp, "s-"));
const cwd = join(root, "demo");
const outsideCwd = join(root, "outside-project");
mkdirSync(join(cwd, "src"), { recursive: true });
mkdirSync(outsideCwd, { recursive: true });
writeFileSync(join(outsideCwd, "leaked.txt"), "must not appear in workspace\n");
writeFileSync(join(cwd, "README.md"), "# IDE Layout\n\nInline markdown tab.\n");
const dropPath = join(cwd, "drop target's.md");
writeFileSync(dropPath, "# Terminal drop target\n");
writeFileSync(join(cwd, "src/index.ts"), "export const greeting = 'hello';\n");
writeFileSync(join(cwd, "src/utils.ts"), [
	"/**",
	" * Validate a client identifier token.",
	" */",
	"const CLIENT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;",
	"",
	"export function isValidClientId(value: unknown): value is string {",
	"\treturn typeof value === \"string\" && CLIENT_ID_RE.test(value);",
	"}",
	"",
].join("\n"));
writeFileSync(join(cwd, "src/user.py"), [
	"from dataclasses import dataclass",
	"",
	"@dataclass",
	"class User:",
	"    name: str",
	"    age: int",
	"    email: str",
	"",
	"",
].join("\n"));
execFileSync("git", ["init", "-q"], { cwd });
execFileSync("git", ["add", "."], { cwd });
execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "init"], { cwd });
writeFileSync(join(cwd, "src/index.ts"), "export const greeting = 'hi';\n");

let server, browser;
try {
	// Start with LITE_IDE_CWD pointing outside the configured workspace to verify outside projects never leak into the workspace tree.
	server = await startIsolatedHarness({ env: { ...workspaceFixture(join(root, "data"), [cwd]), LITE_IDE_CWD: outsideCwd } });
	browser = await chromium.launch({ executablePath: CHROME_PATH });
	const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, reducedMotion: "reduce" });
	page.setDefaultTimeout(15_000);
	const errors = [];
	page.on("pageerror", err => errors.push(err.message));
	const terminalRequests = [];
	const terminalLists = [];
	page.on("websocket", socket => {
		socket.on("framesent", ({ payload }) => {
			const msg = JSON.parse(String(payload));
			if (msg.type === "terminal_create" || msg.type === "terminal_kill" || msg.type === "terminal_resize") terminalRequests.push(msg);
		});
		socket.on("framereceived", ({ payload }) => {
			const msg = JSON.parse(String(payload));
			if (msg.type === "terminal_list") terminalLists.push(msg);
		});
	});

	await page.goto(`http://127.0.0.1:${server.port}`);
	await page.locator(".conn-dot.ok").first().waitFor({ state: "attached" });
	await page.locator(".panel-files .tree-root.project-item.active").waitFor();
	await page.waitForTimeout(200);
	const renderedRoots = (await page.locator(".panel-files .tree-root").allTextContents()).map(s => s.trim());
	assert.deepEqual(renderedRoots, ["demo"], `Workspace file tree must not include outside startup cwd: got ${JSON.stringify(renderedRoots)}`);
	assert.equal(await page.locator(".notices .notice").count(), 0, "Auto-switching from outside startup cwd must not emit a spurious terminal error notice");

	// 1. Clean IDE chrome: zero legacy wordmark, zero chat pane, zero redundant Projects card
	assert.equal(await page.locator(".brand-wordmark, .compact-brand").count(), 0, "legacy brand wordmark removed");
	assert.equal(await page.locator(".chat-pane, .chat-session-bar, .inputbar").count(), 0, "Pi chat pane removed");
	assert.equal(await page.locator(".drawer-left .workspace-projects-bar").count(), 0, "Redundant Projects header removed");
	assert.equal(await page.locator(".drawer-left .panel-projects").count(), 0, "Redundant Projects card removed");
	assert.equal(Math.round((await page.locator(".drawer-left").boundingBox()).width), 260);
	const leftHeaderBox = await page.locator(".winc-left-header").boundingBox();
	const editorHeaderBox = await page.locator(".ide-topbar").boundingBox();
	const termHeaderBox = await page.locator(".winc-terminal-header").boundingBox();
	assert(Math.abs(leftHeaderBox.y - editorHeaderBox.y) <= 1 && Math.abs(editorHeaderBox.y - termHeaderBox.y) <= 1,
		`Three card headers must align flush at top (left=${leftHeaderBox.y}, editor=${editorHeaderBox.y}, term=${termHeaderBox.y})`);
	assert(Math.abs((leftHeaderBox.y + leftHeaderBox.height) - (editorHeaderBox.y + editorHeaderBox.height)) <= 1
		&& Math.abs((editorHeaderBox.y + editorHeaderBox.height) - (termHeaderBox.y + termHeaderBox.height)) <= 1,
		`Three card header dividers must align horizontally`);

	// 2. IDEA-style folder semantics & indentation + winc Git folder dot
	const demoBox = await page.locator(".panel-files .tree-root").boundingBox();
	const srcBox = await page.locator('.panel-files [data-tree-node="src"]').boundingBox();
	assert(srcBox.x > demoBox.x + 12, `src (${srcBox.x}) should indent under root (${demoBox.x})`);
	assert.equal(await page.locator('.panel-files [data-tree-node="src"] .tree-folder-source').count(), 1, "src renders as IDEA blue source folder");
	await page.locator('.panel-files .file-item:has([data-tree-node="src"]) .tree-folder-dot.m').waitFor();

	// 3. Left sidebar collapses to fixed 56px rail, collapsed workspace picker pops out unclipped, and expands back cleanly
	await page.locator(".winc-left-header .project-panel-toggle").click();
	assert.equal(Math.round((await page.locator(".drawer-left").boundingBox()).width), 56);
	await page.locator(".compact-workspace-trigger").click();
	await page.locator(".workspace-picker").waitFor();
	const pickerBox = await page.locator(".workspace-picker").boundingBox();
	assert(pickerBox && pickerBox.width >= 220, `Collapsed workspace picker must not be clipped to 56px rail, got width ${pickerBox?.width}`);
	const clippedAncestor = await page.locator(".workspace-picker").evaluate((el) => {
		let cur = el.parentElement;
		while (cur && cur !== document.body) {
			const cs = getComputedStyle(cur);
			if (cs.overflowX === "hidden" || cs.overflowX === "clip") {
				const pr = cur.getBoundingClientRect();
				const er = el.getBoundingClientRect();
				if (er.right > pr.right + 1) return `${cur.className} (right ${pr.right} < ${er.right})`;
			}
			cur = cur.parentElement;
		}
		return null;
	});
	assert.equal(clippedAncestor, null, `Collapsed workspace picker clipped by ancestor: ${clippedAncestor}`);
	if (process.env.PI_IDE_SHOT_DIR) {
		mkdirSync(process.env.PI_IDE_SHOT_DIR, { recursive: true });
		await page.screenshot({ path: join(process.env.PI_IDE_SHOT_DIR, "collapsed-picker-1440-light.png") });
	}
	await page.keyboard.press("Escape");
	await page.locator(".workspace-picker").waitFor({ state: "detached" });
	assert.equal(await page.evaluate(() => localStorage.getItem("pi-left-collapsed")), "true");
	await page.locator(".compact-project-shortcut").click();
	assert.equal(Math.round((await page.locator(".drawer-left").boundingBox()).width), 260);
	assert.equal(await page.evaluate(() => localStorage.getItem("pi-left-collapsed")), "false");

	// 4. Right-hand Snowy Terminal with winc 38px header: snow scene + live interactive PTY + multi-terminal `+` + collapse/restore toggle
	await page.locator(".snowy-terminal-pane .snowy-terminal-scene canvas").first().waitFor();
	await page.locator(".snowy-terminal-pane .winc-terminal-header .winc-term-tab.is-active").waitFor();
	await page.locator('.snowy-terminal-pane[data-running="true"]').waitFor();
	const workspaceTerminalRoot = await page.locator(".winc-term-tab.is-active").getAttribute("title");
	assert(workspaceTerminalRoot);
	assert.notEqual(realpathSync(workspaceTerminalRoot), realpathSync(cwd), "terminal starts at the Workspace root, not inside the project");
	assert.deepEqual(readdirSync(workspaceTerminalRoot), ["AGENTS.md", "demo"], "Workspace root contains AGENTS.md and only its project links");
	assert.equal(realpathSync(join(workspaceTerminalRoot, "demo")), realpathSync(cwd));
	await page.locator(".snowy-terminal-pane .xterm-screen").waitFor();
	const termBox = await page.locator(".ide-terminal-column").boundingBox();
	assert(termBox.width >= 400, `Default right terminal width should be >=400px, got ${termBox.width}`);
	const explorerCard = await page.locator(".winc-left-card").boundingBox();
	const editorCard = await page.locator(".workbench-stage-primary").boundingBox();
	const terminalCard = await page.locator(".snowy-terminal-card").boundingBox();
	const gapLeft = Math.round(editorCard.x - (explorerCard.x + explorerCard.width));
	const gapRight = Math.round(terminalCard.x - (editorCard.x + editorCard.width));
	const outerLeft = Math.round(explorerCard.x);
	assert(outerLeft === 8 && Math.abs(gapLeft - gapRight) <= 1 && gapLeft === 8,
		`Island spacing must be symmetric at 8px (outerLeft=${outerLeft}px, gapLeft=${gapLeft}px, gapRight=${gapRight}px)`);
	assert(Math.abs(explorerCard.y - editorCard.y) <= 1 && Math.abs(editorCard.y - terminalCard.y) <= 1,
		`All three floating cards must align flush at top (left=${explorerCard.y}, editor=${editorCard.y}, term=${terminalCard.y})`);

	const dropOutput = `DROP_OK:${dropPath}`;
	const terminalResizer = page.locator(".ide-terminal-resizer");
	await terminalResizer.focus();
	await page.keyboard.press("Home");
	for (let i = 0; i < 19; i++) await page.keyboard.press("ArrowLeft");
	for (let i = 0; i < 100 && !terminalRequests.some(msg => msg.type === "terminal_resize" && msg.cols > dropOutput.length); i++) {
		await page.waitForTimeout(20);
	}
	assert(terminalRequests.some(msg => msg.type === "terminal_resize" && msg.cols > dropOutput.length), "terminal must be wide enough for an exact DROP_OK line");
	for (let i = 0; i < 100 && !terminalLists.some(msg => msg.terminals.length > 0 && msg.terminals.every(item => item.pathStyle)); i++) {
		await page.waitForTimeout(20);
	}
	assert(terminalLists.some(msg => msg.terminals.length > 0 && msg.terminals.every(item => item.pathStyle)),
		"terminal_list must expose the selected shell's pathStyle before a drop");
	await page.locator(".snowy-terminal-pane .xterm-helper-textarea").focus();
	await page.keyboard.type("node -p \"'DROP_OK:' + process.argv[1]\" ");
	await page.locator(".snowy-terminal-pane .term-xterm").evaluate((host, uri) => {
		const dataTransfer = new DataTransfer();
		dataTransfer.setData("text/uri-list", uri);
		host.dispatchEvent(new DragEvent("dragover", { bubbles: true, cancelable: true, dataTransfer }));
		host.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer }));
	}, pathToFileURL(dropPath).href);
	await page.waitForTimeout(200);
	let terminalLines = await page.locator(".snowy-terminal-pane .term-xterm").evaluate(host => host.__xtermLines?.() ?? []);
	assert(!terminalLines.includes(dropOutput), "drop must not execute the command before manual Enter");
	await page.keyboard.press("Enter");
	await page.waitForFunction(expected => document.querySelector(".snowy-terminal-pane .term-xterm")?.__xtermLines?.().includes(expected), dropOutput);

	const browserOnlyName = "browser-only drop.txt";
	await page.locator(".snowy-terminal-pane .term-xterm").evaluate((host, name) => {
		const dataTransfer = new DataTransfer();
		dataTransfer.items.add(new File(["not uploaded"], name, { type: "text/plain" }));
		host.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer }));
	}, browserOnlyName);
	const unavailableNotice = page.locator(".notices .notice").filter({
		hasText: /The full local file path is unavailable|无法获取本地文件的完整路径/,
	});
	await unavailableNotice.waitFor();
	terminalLines = await page.locator(".snowy-terminal-pane .term-xterm").evaluate(host => host.__xtermLines?.() ?? []);
	assert(!terminalLines.some(line => line.includes(browserOnlyName)), "a browser-only File must not insert its filename as a path");
	await unavailableNotice.locator(".notice-close").click();
	await unavailableNotice.waitFor({ state: "detached" });
	const resizeBox = await terminalResizer.boundingBox();
	const resizeX = resizeBox.x + resizeBox.width / 2, resizeY = resizeBox.y + resizeBox.height / 2;
	await page.mouse.move(resizeX, resizeY);
	await page.mouse.down();
	await page.mouse.move(resizeX + 320, resizeY, { steps: 5 });
	await page.mouse.up();
	await page.waitForFunction(() => document.querySelector(".ide-terminal-resizer")?.getAttribute("aria-valuenow") === "440");

	// Send real shell command (including DECRQM CSI ? 2026 $ p used by omp/Claude/Neovim TUIs)
	// to verify xterm's production bundle never crashes with `ReferenceError: i is not defined`.
	await page.locator(".snowy-terminal-pane .xterm-helper-textarea").focus();
	await page.keyboard.type("ls -1; cd demo; printf '\\033[?2026$p\\033[?2048$pDECRQM_OK\\n'; echo SNOWY_PTY_ALIVE");
	await page.keyboard.press("Enter");
	await page.waitForFunction(() => {
		const host = document.querySelector(".snowy-terminal-pane .term-xterm");
		const lines = host?.__xtermLines?.();
		if (lines) return lines.some((l) => l.trim() === "demo") && lines.some((l) => l.includes("DECRQM_OK")) && lines.some((l) => l.includes("SNOWY_PTY_ALIVE"));
		const text = document.querySelector(".snowy-terminal-pane .xterm-rows")?.textContent ?? "";
		return text.includes("demo") && text.includes("DECRQM_OK") && text.includes("SNOWY_PTY_ALIVE");
	});
	const firstRowText = await page.locator(".snowy-terminal-pane .term-xterm").evaluate((host) => {
		const lines = host.__xtermLines?.();
		if (lines) return (lines[0] ?? "").trim();
		return (host.querySelector(".xterm-rows > div")?.textContent ?? "").trim();
	});
	assert.notEqual(firstRowText, "%", "Fresh zsh terminal must not strand an inverted PROMPT_SP `%` on line 1");

	// A full-screen TUI remains intact after raw output exceeds the retained stream window.
	const fullScreenCommand = `node -e "const w=s=>process.stdout.write(s);w('\\x1b[?1049h\\x1b[H\\x1b[2J/init: generate AGENTS.md');for(let i=0;i<2500;i++)w('\\x1b[10;1H'+'x'.repeat(100));w('\\x1b[20;1HThought for 3s, edited 2 files\\x1b[45;1H> ');setTimeout(()=>{},60000)"`;
	await page.locator(".snowy-terminal-pane .xterm-helper-textarea").focus();
	await page.keyboard.press("Control+c");
	await page.waitForTimeout(100);
	await page.keyboard.type(fullScreenCommand);
	await page.keyboard.press("Enter");
	await page.waitForFunction(() => {
		const lines = document.querySelector(".snowy-terminal-pane .term-xterm")?.__xtermLines?.();
		return lines?.[0]?.includes("/init: generate AGENTS.md") && lines.some(line => line.includes("Thought for 3s, edited 2 files"));
	});
	const readFullscreenLines = () => page.locator(".snowy-terminal-pane .term-xterm").evaluate(host => host.__xtermLines?.() ?? []);
	const beforeFullscreenReplay = await readFullscreenLines();
	await page.locator(".winc-terminal-collapse-btn").click();
	await page.locator(".footer-terminal-btn").click();
	await page.locator(".snowy-terminal-pane .xterm-screen").waitFor();
	await page.waitForFunction(() => document.querySelector(".snowy-terminal-pane .term-xterm")?.__xtermLines?.().some(line => line.includes("Thought for 3s, edited 2 files")));
	const withoutTrailingBlankRows = lines => {
		const trimmed = lines.map(line => line.trimEnd());
		let end = trimmed.length;
		while (end > 0 && trimmed[end - 1] === "") end--;
		return trimmed.slice(0, end);
	};
	assert.deepEqual(withoutTrailingBlankRows(await readFullscreenLines()), withoutTrailingBlankRows(beforeFullscreenReplay),
		"alternate-screen replay must restore the complete screen after raw stream truncation");
	if (process.env.PI_IDE_SHOT_DIR) {
		mkdirSync(process.env.PI_IDE_SHOT_DIR, { recursive: true });
		await page.waitForTimeout(200);
		await page.screenshot({ path: join(process.env.PI_IDE_SHOT_DIR, "terminal-replay-restored.png") });
	}
	const createsBeforeRespawn = terminalRequests.filter(msg => msg.type === "terminal_create").length;
	await page.locator(".winc-term-tab.is-active .winc-tab-close").click();
	for (let i = 0; i < 100 && terminalRequests.filter(msg => msg.type === "terminal_create").length <= createsBeforeRespawn; i++) await page.waitForTimeout(20);
	assert.equal(terminalRequests.filter(msg => msg.type === "terminal_create").length, createsBeforeRespawn + 1,
		"closing the full-screen fixture respawns a clean shell");
	await page.locator(".snowy-terminal-pane .xterm-screen").waitFor();

	// Keep two tabs after closing a third: reopening must neither resurrect the closed PTY nor double the survivors.
	for (const count of [2, 3]) {
		const createsBefore = terminalRequests.filter(msg => msg.type === "terminal_create").length;
		await page.locator(".winc-term-add-btn").click();
		await page.waitForFunction(count => document.querySelectorAll(".winc-term-tab").length === count, count);
		for (let i = 0; i < 50 && terminalRequests.filter(msg => msg.type === "terminal_create").length <= createsBefore; i++) await page.waitForTimeout(20);
		assert.equal(terminalRequests.filter(msg => msg.type === "terminal_create").length, createsBefore + 1);
	}
	const terminalIdsBeforeClose = new Set(terminalRequests.filter(msg => msg.type === "terminal_create").map(msg => msg.terminalId));
	const killsBeforeClose = terminalRequests.filter(msg => msg.type === "terminal_kill").length;
	await page.locator(".winc-term-tab").nth(2).locator(".winc-tab-close").click();
	await page.waitForFunction(() => document.querySelectorAll(".winc-term-tab").length === 2);
	assert.equal(terminalRequests.filter(msg => msg.type === "terminal_kill").length, killsBeforeClose + 1, "closing a tab kills exactly one server PTY");

	// Collapse terminal from right-card header button and restore from bottom status bar
	await page.locator(".winc-terminal-collapse-btn").click();
	assert.equal(await page.locator(".snowy-terminal-pane").count(), 0);
	await page.locator(".footer-terminal-btn").click();
	await page.locator('.snowy-terminal-pane[data-running="true"]').waitFor();
	assert.equal(await page.locator(".winc-term-tab").count(), 2, "reopening the panel keeps exactly the two surviving terminals");
	assert.deepEqual(new Set(terminalRequests.filter(msg => msg.type === "terminal_create").map(msg => msg.terminalId)), terminalIdsBeforeClose, JSON.stringify(terminalRequests));
	await page.locator(".code-workspace-empty .code-empty-card").waitFor();
	assert.equal(await page.locator(".code-workspace-empty .code-empty-search").count(), 0, "Search box removed from empty card");
	assert.equal(await page.locator(".code-workspace-empty .code-empty-shortcuts").count(), 0, "Shortcuts list moved out of empty card into Help popover");
	await page.locator(".ide-editor-header .winc-help-btn").click();
	await page.locator(".winc-help-popover .winc-help-shortcuts").waitFor();
	const helpShortcutsText = await page.locator(".winc-help-popover .winc-help-shortcuts").innerText();
	assert(helpShortcutsText.includes("Shift") && helpShortcutsText.includes("Ctrl") && helpShortcutsText.includes("Alt") && helpShortcutsText.includes("←") && helpShortcutsText.includes("→"), `Missing Shift/Ctrl Alt ← → shortcut hint: ${helpShortcutsText}`);
	assert(helpShortcutsText.includes("S") && /格式化|format/i.test(helpShortcutsText), `Missing Ctrl S auto format shortcut hint: ${helpShortcutsText}`);
	assert(/滚轮|Wheel/i.test(helpShortcutsText) && /字号|font/i.test(helpShortcutsText), `Missing Ctrl+Wheel zoom shortcut hint: ${helpShortcutsText}`);
	if (process.env.PI_IDE_SHOT_DIR) {
		mkdirSync(process.env.PI_IDE_SHOT_DIR, { recursive: true });
		await page.screenshot({ path: join(process.env.PI_IDE_SHOT_DIR, "empty-1440-light.png") });
		await page.evaluate(() => { document.documentElement.dataset.appearance = "dark"; });
		await page.waitForTimeout(150);
		await page.screenshot({ path: join(process.env.PI_IDE_SHOT_DIR, "empty-1440-dark.png") });
		await page.evaluate(() => { document.documentElement.dataset.appearance = "light"; });
	}
	await page.keyboard.press("Escape");
	await page.locator(".winc-help-popover").waitFor({ state: "hidden" });

	// 5. Inline Markdown opens inside CodeWorkspace using 1:1 OpenWiki editor (with built-in collapsible outline, no modal, no view-switch pill); source view lives in `…` menu
	await page.locator('.panel-files [data-tree-node="README.md"]').click();
	await page.locator(".code-workspace .openwiki-host .ProseMirror").waitFor();
	await page.locator(".code-workspace .openwiki-host .outline").waitFor();
	assert.equal(await page.locator(".wiki-document-dialog[open]").count(), 0, "Markdown never opens a modal dialog");
	assert.equal(await page.locator(".fp-view-switch").count(), 0, "Preview/Source and ReadOnly/Edit pills removed");
	assert.equal(await page.locator(".code-workspace .fp-title-row").count(), 0, "File header merged into TopBar with no duplicate second row");
	await page.locator(".ide-topbar .fp-more > summary").click();
	await page.locator(".ide-topbar .fp-more-actions").getByRole("button", { name: "源码" }).click();
	await page.locator(".code-workspace .fp-code-editor").waitFor();
	assert.equal(await page.locator(".ide-topbar .fp-more-actions button", { hasText: /缩小字号|放大字号|Increase font|Decrease font/ }).count(), 0, "Menu zoom buttons removed in favor of Ctrl+Wheel");
	await page.locator(".code-workspace .fp-embedded").evaluate((el) => {
		el.dispatchEvent(new WheelEvent("wheel", { deltaY: -120, ctrlKey: true, bubbles: true, cancelable: true }));
	});
	await page.locator(".fp-zoom-toast", { hasText: "110%" }).waitFor();
	assert.equal(await page.locator(".code-workspace .fp").evaluate((el) => el.style.getPropertyValue("--fp-zoom")), "1.1");
	await page.waitForTimeout(70);
	await page.locator(".code-workspace .fp-embedded").evaluate((el) => {
		el.dispatchEvent(new WheelEvent("wheel", { deltaY: 120, ctrlKey: true, bubbles: true, cancelable: true }));
	});
	await page.locator(".fp-zoom-toast", { hasText: "100%" }).waitFor();
	assert.equal(await page.locator(".code-workspace .fp").evaluate((el) => el.style.getPropertyValue("--fp-zoom")), "1");

	// 5b. Live unsaved edit shows green bar & clickable red deletion popover (with Rollback), plus IDEA Git Blame + File Git History
	await page.locator('.panel-files [data-tree-node="src"]').click();
	await page.locator('.panel-files [data-tree-node="src/utils.ts"]').click();
	await page.locator(".code-workspace .fp-code-editor").waitFor();
	await page.locator('.code-workspace .cm-line[data-line="6"]').click();
	await page.keyboard.press("End");
	await page.keyboard.press("Enter");
	await page.keyboard.type("// live unsaved edit");
	await page.locator(".fp-cm-diff-gutter .fp-edit-marker.added").first().waitFor();
	await page.locator(".fp-cm-diff-gutter .fp-edit-marker.added").first().click();
	await page.locator(".diff-hunk-popover .diff-hunk-btn.is-rollback").click();
	await page.locator(".diff-hunk-popover").waitFor({ state: "detached" });
	assert.equal(await page.locator(".fp-cm-diff-gutter .fp-edit-marker.added").count(), 0, "Rollback removes added line cleanly");

	// Delete line 4 (CLIENT_ID_RE) -> click red deletion triangle -> inspect deleted code -> rollback restores line 4
	await page.locator('.code-workspace .cm-line[data-line="4"]').click();
	await page.keyboard.press("Home");
	await page.keyboard.down("Shift");
	await page.keyboard.press("ArrowDown");
	await page.keyboard.up("Shift");
	await page.keyboard.press("Backspace");
	const redTriangle = page.locator(".fp-cm-diff-gutter .fp-edit-marker.deleted").first();
	await redTriangle.waitFor();
	await redTriangle.click();
	await page.locator(".diff-hunk-popover .diff-hunk-code", { hasText: "CLIENT_ID_RE" }).waitFor();
	if (process.env.PI_IDE_SHOT_DIR) {
		mkdirSync(process.env.PI_IDE_SHOT_DIR, { recursive: true });
		await page.screenshot({ path: join(process.env.PI_IDE_SHOT_DIR, "diff-hunk-popover-light.png") });
		await page.evaluate(() => { document.documentElement.dataset.appearance = "dark"; });
		await page.waitForTimeout(150);
		await page.screenshot({ path: join(process.env.PI_IDE_SHOT_DIR, "diff-hunk-popover-dark.png") });
		await page.evaluate(() => { document.documentElement.dataset.appearance = "light"; });
	}
	await page.locator(".diff-hunk-popover .diff-hunk-btn.is-rollback").click();
	await page.locator(".diff-hunk-popover").waitFor({ state: "detached" });
	await page.locator('.code-workspace .cm-line[data-line="4"]', { hasText: "CLIENT_ID_RE" }).waitFor();
	await page.locator(".ide-topbar .fp-title-row").getByRole("button", { name: "追溯" }).click();
	await page.locator(".fp-cm-blame-gutter .fp-blame-cell.is-head").first().waitFor();
	await page.locator(".fp-cm-blame-gutter .fp-blame-cell.is-head").first().click();
	await page.locator(".git-history-dock .git-history-row.selected").waitFor();
	await page.locator(".git-history-dock .git-history-patch .add").first().waitFor();
	if (process.env.PI_IDE_SHOT_DIR) {
		await page.screenshot({ path: join(process.env.PI_IDE_SHOT_DIR, "git-ide-1440-light.png") });
		await page.evaluate(() => { document.documentElement.dataset.appearance = "dark"; });
		await page.waitForTimeout(150);
		await page.screenshot({ path: join(process.env.PI_IDE_SHOT_DIR, "git-ide-1440-dark.png") });
		await page.evaluate(() => { document.documentElement.dataset.appearance = "light"; });
	}
	await page.locator(".git-history-dock").getByRole("button", { name: "关闭" }).click();
	await page.locator(".git-history-dock").waitFor({ state: "detached" });

	// 5b-search. Inline workspace content search: grouped matches, collapse, scope, keyboard and match navigation.
	await page.locator(".winc-left-header .topbar-search-btn").click();
	await page.locator(".side-search").waitFor();
	assert.equal(await page.locator(".cs-modal").count(), 0, "Sidebar search must not open the quick-open modal");
	assert.equal(await page.locator(".panel-files").count(), 0, "Search replaces the file tree inline");
	await page.locator(".side-search-query input").fill("value");
	await page.locator(".side-search-file", { hasText: "utils.ts" }).waitFor();
	await page.locator(".side-search-summary", { hasText: "2 处匹配 · 1 个文件" }).waitFor();
	assert.equal(await page.locator(".side-search-file em").innerText(), "2");
	assert.equal(await page.locator(".side-search-match").count(), 2);
	assert.equal(await page.locator(".side-search-match mark").first().innerText(), "value");
	await page.locator(".side-search-file").click();
	assert.equal(await page.locator(".side-search-match").count(), 0, "File header collapses all its matches");
	await page.locator(".side-search-file").click();
	assert.equal(await page.locator(".side-search-match").count(), 2);
	await page.locator('.side-search-toggle[aria-label="范围"]').click();
	await page.locator(".side-search-include").fill("*.py");
	await page.locator(".side-search-empty", { hasText: "没有找到匹配结果" }).waitFor();
	await page.locator(".side-search-include").fill("*.ts");
	await page.locator(".side-search-file", { hasText: "utils.ts" }).waitFor();
	await page.locator(".side-search-query input").focus();
	await page.keyboard.press("ArrowDown");
	assert.equal(await page.locator(".side-search-match").nth(1).getAttribute("aria-selected"), "true");
	await page.keyboard.press("Enter");
	await page.locator(".ide-topbar .fp-file-name", { hasText: "utils.ts" }).waitFor();
	await page.locator('.code-workspace .cm-line[data-line="7"].from-tool').waitFor();
	assert.equal(await page.locator(".side-search").count(), 1, "Opening a match keeps the search panel and results intact");
	await page.locator(".side-search-query input").focus();
	await page.keyboard.press("Escape");
	await page.locator(".side-search").waitFor({ state: "detached" });
	await page.locator(".panel-files").waitFor();
	if (process.env.PI_IDE_SHOT_DIR) {
		await page.locator(".winc-left-header .topbar-search-btn").click();
		await page.locator(".side-search-query input").fill("value");
		await page.locator(".side-search-file", { hasText: "utils.ts" }).waitFor();
		await page.screenshot({ path: join(process.env.PI_IDE_SHOT_DIR, "inline-search-1440-light.png") });
		await page.evaluate(() => { document.documentElement.dataset.appearance = "dark"; });
		await page.waitForTimeout(150);
		await page.screenshot({ path: join(process.env.PI_IDE_SHOT_DIR, "inline-search-1440-dark.png") });
		await page.evaluate(() => { document.documentElement.dataset.appearance = "light"; });
		await page.locator(".side-search-query input").focus();
		await page.keyboard.press("Escape");
		await page.locator(".side-search").waitFor({ state: "detached" });
	}

	// 5c. winc multi-tab strip, Back/Forward arrows, Recent Files in Cmd+P, Python semantic highlighting
	await page.locator('.panel-files [data-tree-node="src/user.py"]').click();
	await page.locator(".code-workspace .fp-code-editor .cm-sem-control").first().waitFor();
	assert.equal(await page.locator(".ide-editor-header .winc-tab").count(), 3, "Multi-tab strip keeps README.md, utils.ts, and user.py open");
	assert(await page.locator(".code-workspace .fp-code-editor .cm-sem-module").count() >= 1, "Python import module highlighted");
	assert(await page.locator(".code-workspace .fp-code-editor .cm-sem-decorator").count() >= 2, "Python decorator & imported symbol highlighted");
	assert(await page.locator(".code-workspace .fp-code-editor .cm-sem-type").count() >= 3, "Python type annotations highlighted");
	if (process.env.PI_IDE_SHOT_DIR) {
		await page.screenshot({ path: join(process.env.PI_IDE_SHOT_DIR, "python-syntax-1440-light.png") });
		await page.evaluate(() => { document.documentElement.dataset.appearance = "dark"; });
		await page.waitForTimeout(150);
		await page.screenshot({ path: join(process.env.PI_IDE_SHOT_DIR, "python-syntax-1440-dark.png") });
		await page.evaluate(() => { document.documentElement.dataset.appearance = "light"; });
	}
	// Clicking an inactive tab switches immediately; closing a tab removes it cleanly
	await page.locator(".ide-editor-header .winc-tab", { hasText: "utils.ts" }).locator(".winc-tab-main").click();
	await page.locator(".ide-topbar .fp-file-name", { hasText: "utils.ts" }).waitFor();
	await page.locator(".ide-editor-header .winc-tab", { hasText: "README.md" }).locator(".winc-tab-close").click();
	assert.equal(await page.locator(".ide-editor-header .winc-tab").count(), 2, "Closing README.md tab leaves 2 open tabs");
	await page.locator(".ide-topbar .code-nav-back").click();
	await page.locator(".ide-topbar .fp-file-name", { hasText: "user.py" }).waitFor();
	await page.locator(".ide-topbar .code-nav-forward").click();
	await page.locator(".ide-topbar .fp-file-name", { hasText: "utils.ts" }).waitFor();
	await page.keyboard.press("Control+p");
	await page.locator(".cs-modal .cs-recent-head").waitFor();
	await page.locator(".cs-modal .cs-row.cs-file", { hasText: "user.py" }).click();
	await page.locator(".ide-topbar .fp-file-name", { hasText: "user.py" }).waitFor();

	// 6. Left-card SCM Changes (Review) & Bottom-bar Settings modal work cleanly
	await page.locator(".winc-left-scm-btn").click();
	await page.locator(".changes-panel").waitFor();
	await page.locator(".winc-left-scm-btn").click();
	await page.locator(".code-workspace").waitFor();

	await page.locator(".topbar-settings-btn").click();
	await page.locator(".ide-settings-modal").waitFor();
	await page.keyboard.press("Escape");
	await page.locator(".ide-settings-modal").waitFor({ state: "detached" });

	// 7. Dynamic breakpoints, zero ghost left column in overlay mode, & zero horizontal overflow
	for (const width of [1440, 1180, 1024, 768]) {
		await page.setViewportSize({ width, height: 900 });
		if (width < 1180) {
			await page.waitForFunction(
				() => document.querySelector(".drawer-left")?.getAttribute("data-fluid-drawer") === "overlay",
				null,
				{ timeout: 5000 },
			);
			await page.waitForFunction(
				() => {
					const el = document.querySelector(".ide-main-column");
					return !!el && el.getBoundingClientRect().x <= 1;
				},
				null,
				{ timeout: 5000 },
			);
		} else {
			await page.waitForTimeout(80);
		}
		const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
		assert(overflow <= 1, `Horizontal overflow at ${width}px: ${overflow}`);
		if (width < 1180) {
			const mainBox = await page.locator(".ide-main-column").boundingBox();
			assert(mainBox && mainBox.x <= 1, `Overlay drawer must not reserve a ghost left column at ${width}px, got mainBox.x=${mainBox?.x}`);
		}
	}
	if (process.env.PI_IDE_SHOT_DIR) {
		await page.screenshot({ path: join(process.env.PI_IDE_SHOT_DIR, "narrow-768-light.png") });
	}

	// 8. Electron macOS desktop titlebar clearance: traffic lights (x:18..70, y:17..29) must never collide with sidebar toggle or workspace switcher
	await page.setViewportSize({ width: 1440, height: 900 });
	await page.evaluate(() => {
		document.documentElement.classList.add("lite-desktop", "lite-desktop-darwin");
	});
	await page.waitForTimeout(80);
	const macToggleBox = await page.locator(".winc-left-header .project-panel-toggle").boundingBox();
	const macTriggerBox = await page.locator(".compact-workspace-trigger").boundingBox();
	assert(macToggleBox && macToggleBox.x >= 80, `macOS desktop sidebar toggle must clear traffic lights (>=80px), got x=${macToggleBox?.x}`);
	assert(macTriggerBox && macTriggerBox.y >= 42, `macOS desktop workspace trigger must sit below traffic lights (>=42px), got y=${macTriggerBox?.y}`);
	if (process.env.PI_IDE_SHOT_DIR) {
		await page.screenshot({ path: join(process.env.PI_IDE_SHOT_DIR, "desktop-darwin-1440-light.png") });
	}
	await page.locator(".winc-left-header .project-panel-toggle").click();
	await page.waitForTimeout(80);
	const macCollapsedToggle = await page.locator(".ide-topbar .project-panel-toggle").boundingBox();
	const macCollapsedTrigger = await page.locator(".compact-workspace-trigger").boundingBox();
	assert(macCollapsedToggle && macCollapsedToggle.x >= 80, `Collapsed macOS Editor header toggle must clear traffic lights (>=80px), got x=${macCollapsedToggle?.x}`);
	assert(macCollapsedTrigger && macCollapsedTrigger.y >= 42, `Collapsed macOS workspace trigger must sit below traffic lights (>=42px), got y=${macCollapsedTrigger?.y}`);
	await page.locator(".compact-project-shortcut").click();
	await page.evaluate(() => {
		document.documentElement.classList.remove("lite-desktop", "lite-desktop-darwin");
	});

	// 9. Fresh launch with zero workspaces, then create, add, share, and remove explicit project memberships.
	let emptyServer;
	try {
		const emptyDataDir = join(root, "empty-data");
		mkdirSync(emptyDataDir, { recursive: true });
		emptyServer = await startIsolatedHarness({
			env: { LITE_IDE_DATA_DIR: emptyDataDir, LITE_IDE_CWD: outsideCwd },
		});
		const emptyPage = await browser.newPage({ viewport: { width: 1440, height: 900 }, reducedMotion: "reduce" });
		emptyPage.setDefaultTimeout(15_000);
		emptyPage.on("pageerror", err => errors.push(err.message));
		await emptyPage.goto(`http://127.0.0.1:${emptyServer.port}`);
		await emptyPage.locator(".conn-dot.ok").first().waitFor({ state: "attached" });
		await emptyPage.locator(".winc-empty-state .workspace-start-create").waitFor();
		assert.equal(await emptyPage.locator(".panel-files .tree-root").count(), 0, "Zero-workspace launch must not render a fallback default directory");
		assert.equal(await emptyPage.locator(".winc-tree-toolbar-host").count(), 0, "Zero-workspace launch must hide file-tree toolbar icons");
		if (process.env.PI_IDE_SHOT_DIR) {
			mkdirSync(process.env.PI_IDE_SHOT_DIR, { recursive: true });
			await emptyPage.screenshot({ path: join(process.env.PI_IDE_SHOT_DIR, "empty-workspace-1440-light.png") });
			await emptyPage.evaluate(() => { document.documentElement.dataset.appearance = "dark"; });
			await emptyPage.waitForTimeout(150);
			await emptyPage.screenshot({ path: join(process.env.PI_IDE_SHOT_DIR, "empty-workspace-1440-dark.png") });
			await emptyPage.evaluate(() => { document.documentElement.dataset.appearance = "light"; });
		}
		const workspaceSelected = (name) => emptyPage.locator(".compact-workspace-trigger").getByText(name, { exact: true }).waitFor();
		const samePath = (left, right) => {
			if (left === right) return true;
			try { return realpathSync(left) === realpathSync(right); } catch { return false; }
		};
		const expectRoots = async (expected) => {
			let titles = [];
			for (let i = 0; i < 100; i++) {
				titles = await emptyPage.locator(".panel-files .tree-root").evaluateAll((roots) => roots.map((root) => root.getAttribute("title")));
				if (titles.length === expected.length && titles.every((title, index) => samePath(title, expected[index]))) break;
				await emptyPage.waitForTimeout(20);
			}
			assert(titles.length === expected.length && titles.every((title, index) => samePath(title, expected[index])),
				`Workspace roots must identify ${JSON.stringify(expected)}, got ${JSON.stringify(titles)}`);
		};
		const switcher = emptyPage.locator(".compact-workspace-trigger");
		const picker = emptyPage.locator(".workspace-picker");

		// Creation starts empty and never implicitly restores the requester's current project.
		await emptyPage.locator(".winc-empty-state .workspace-start-create").click();
		const wsDialog = emptyPage.locator(".workspace-name-dialog");
		await wsDialog.waitFor();
		await wsDialog.locator("input").fill("My App");
		await wsDialog.locator('button:not([type="button"])').click();
		await workspaceSelected("My App");
		await expectRoots([]);
		await emptyPage.locator(".winc-empty-state .workspace-start-create").click();
		const folderPicker = emptyPage.locator(".fpk-modal");
		await folderPicker.waitFor();
		await folderPicker.locator(".fpk-modal-foot input").fill(outsideCwd);
		await folderPicker.locator(".fpk-open-btn").click();
		await folderPicker.waitFor({ state: "detached" });
		await emptyPage.locator(".panel-files .tree-root.active").waitFor();
		await expectRoots([outsideCwd]);
		if (process.env.PI_IDE_SHOT_DIR) {
			await emptyPage.screenshot({ path: join(process.env.PI_IDE_SHOT_DIR, "empty-project-1440-light.png") });
		}

		// Recreating a deleted same-named group stays empty after reopening the persisted catalog.
		await switcher.click();
		await picker.locator(".workspace-list-row").hover();
		await picker.locator(".workspace-list-row .lp-menu-trigger").click();
		emptyPage.once("dialog", dialog => dialog.accept());
		await emptyPage.getByRole("menuitem", { name: "删除分组", exact: true }).click();
		await emptyPage.locator(".winc-empty-state .workspace-start-create").click();
		await wsDialog.waitFor();
		await wsDialog.locator("input").fill("My App");
		await wsDialog.locator('button:not([type="button"])').click();
		await workspaceSelected("My App");
		await expectRoots([]);
		await emptyPage.reload();
		await emptyPage.locator(".conn-dot.ok").first().waitFor({ state: "attached" });
		await workspaceSelected("My App");
		await expectRoots([]);
		assert.equal(readFileSync(join(outsideCwd, "leaked.txt"), "utf8"), "must not appear in workspace\n");
		await emptyPage.close();
	} finally {
		await emptyServer?.stop();
	}

	// Verify frameless desktop window controls on Windows and Linux (Issue #1: minimize/maximize/close).
	for (const platform of ["win32", "linux"]) {
		const desktopPage = await browser.newPage({ viewport: { width: 1440, height: 900 } });
		desktopPage.on("pageerror", (err) => errors.push(`[${platform}] ${err.message}`));
		await desktopPage.addInitScript((plat) => {
			let maximized = false;
			const listeners = new Set();
			const actions = [];
			window.__desktopActions = actions;
			window.__pickedDirs = [];
			window.electronAPI = {
				platform: plat,
				windowAction(action) {
					actions.push(action);
					if (action === "toggle-maximize") {
						maximized = !maximized;
						for (const cb of listeners) cb({ maximized, fullscreen: false, visible: true, fullscreenSettling: false });
					}
				},
				async pickDirectory(defaultPath) {
					window.__pickedDirs.push(defaultPath ?? null);
					return null;
				},
				onWindowState(cb) {
					listeners.add(cb);
					cb({ maximized, fullscreen: false, visible: true, fullscreenSettling: false });
					return () => listeners.delete(cb);
				},
			};
		}, platform);
		await desktopPage.goto(`http://127.0.0.1:${server.port}`, { waitUntil: "networkidle" });
		await desktopPage.locator(".conn-dot.ok").first().waitFor({ state: "attached" });
		const controls = desktopPage.locator(".desktop-window-controls");
		await controls.waitFor({ state: "visible" });
		const controlsBox = await controls.boundingBox();
		assert(controlsBox && controlsBox.width >= 68 && controlsBox.height >= 24,
			`${platform} desktop window controls must be visible, got ${JSON.stringify(controlsBox)}`);
		if (platform === "win32") {
			const toggleBox = await desktopPage.locator(".winc-left-header .project-panel-toggle").boundingBox();
			assert(toggleBox && controlsBox.x + controlsBox.width <= toggleBox.x + 1,
				`win32 window controls must clear sidebar toggle (right=${controlsBox.x + controlsBox.width}, toggleX=${toggleBox?.x})`);
			const fills = await controls.locator("button").evaluateAll((btns) =>
				btns.map((btn) => getComputedStyle(btn, "::before").backgroundColor),
			);
			assert.equal(fills.length, 3, "win32 must render 3 caption buttons");
			for (const fill of fills) {
				assert(fill && fill !== "rgba(0, 0, 0, 0)" && fill !== "transparent",
					`win32 caption dot must have a visible fill, got ${fill}`);
			}
			// Direct "Add project folder" button in sidebar calls native desktop directory picker.
			const addBtn = desktopPage.locator(".winc-workspace-row .winc-add-project-btn");
			await addBtn.waitFor({ state: "visible" });
			await addBtn.click();
			await desktopPage.waitForFunction(() => window.__pickedDirs.length === 1);
			// Collapsing the sidebar keeps the selected workspace icon visible in the 56px rail.
			await desktopPage.locator(".winc-left-header .project-panel-toggle").click();
			const railIconBox = await desktopPage.locator(".compact-navigation.directory-collapsed .compact-workspace-trigger .winc-ws-icon").boundingBox();
			assert(railIconBox && railIconBox.width >= 18 && railIconBox.height >= 18,
				`Collapsed 56px rail must keep workspace icon visible, got ${JSON.stringify(railIconBox)}`);
			await desktopPage.locator(".ide-topbar .project-panel-toggle").click();
		} else {
			assert(controlsBox.x + controlsBox.width <= 1440, `linux window controls must fit inside viewport`);
		}
		await controls.locator(".desktop-window-minimize").click();
		const zoomBtn = controls.locator(".desktop-window-zoom");
		assert.equal(await zoomBtn.getAttribute("aria-pressed"), "false");
		await zoomBtn.click();
		assert.equal(await zoomBtn.getAttribute("aria-pressed"), "true");
		await zoomBtn.click();
		assert.equal(await zoomBtn.getAttribute("aria-pressed"), "false");
		await controls.locator(".desktop-window-close").click();
		const recorded = await desktopPage.evaluate(() => window.__desktopActions);
		assert.deepEqual(recorded, ["minimize", "toggle-maximize", "toggle-maximize", "close"]);
		await desktopPage.close();
	}

	assert.deepEqual(errors, [], `Unexpected page errors: ${errors.join("; ")}`);
	console.log("PASS pure IDE workbench: IDEA file tree, 56px rail, inline Markdown, CodeMirror 6, Snowy Terminal PTY, Review, Settings, responsive layout");
} finally {
	await browser?.close();
	await server?.stop();
	try { rmSync(root, { recursive: true, force: true, maxRetries: 15, retryDelay: 200 }); } catch { /* Windows temp dir cleanup best-effort */ }
}
