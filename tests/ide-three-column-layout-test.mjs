/** Pure IDE + IDEA File Tree + CodeMirror 6 + LSP + Snowy Terminal end-to-end verification:
 *  - Zero legacy brand wordmark, zero chat pane, zero redundant Projects card
 *  - Unified 260px left sidebar (Workspace switcher + IDEA-style Files tree) collapsing to 56px rail
 *  - Inline Markdown editing tab (no modal dialog) & CodeMirror 6 editing
 *  - Right-hand single-pane minimal Snowy Terminal (pixel snow canvas, live PTY echo, Clear/Restart, TopBar toggle)
 *  - Review toggle, Settings modal, dynamic breakpoints, zero horizontal overflow, zero page errors. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright-core";
import { CHROME_PATH } from "./lib/chrome.mjs";
import { startIsolatedHarness } from "./lib/isolated-server.mjs";
import { workspaceFixture } from "./lib/workbench-navigation.mjs";

const root = mkdtempSync(join(tmpdir(), "pi-ide-snowy-"));
const cwd = join(root, "demo");
const outsideCwd = join(root, "outside-project");
mkdirSync(join(cwd, "src"), { recursive: true });
mkdirSync(outsideCwd, { recursive: true });
writeFileSync(join(outsideCwd, "leaked.txt"), "must not appear in workspace\n");
writeFileSync(join(cwd, "README.md"), "# IDE Layout\n\nInline markdown tab.\n");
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

	// Send real shell command (including DECRQM CSI ? 2026 $ p used by omp/Claude/Neovim TUIs)
	// to verify xterm's production bundle never crashes with `ReferenceError: i is not defined`.
	await page.locator(".snowy-terminal-pane .xterm-helper-textarea").focus();
	await page.keyboard.type("printf '\\033[?2026$p\\033[?2048$pDECRQM_OK\\n'; echo SNOWY_PTY_ALIVE");
	await page.keyboard.press("Enter");
	await page.waitForFunction(() => {
		const host = document.querySelector(".snowy-terminal-pane .term-xterm");
		const lines = host?.__xtermLines?.();
		if (lines) return lines.some((l) => l.includes("DECRQM_OK")) && lines.some((l) => l.includes("SNOWY_PTY_ALIVE"));
		const text = document.querySelector(".snowy-terminal-pane .xterm-rows")?.textContent ?? "";
		return text.includes("DECRQM_OK") && text.includes("SNOWY_PTY_ALIVE");
	});
	const firstRowText = await page.locator(".snowy-terminal-pane .term-xterm").evaluate((host) => {
		const lines = host.__xtermLines?.();
		if (lines) return (lines[0] ?? "").trim();
		return (host.querySelector(".xterm-rows > div")?.textContent ?? "").trim();
	});
	assert.notEqual(firstRowText, "%", "Fresh zsh terminal must not strand an inverted PROMPT_SP `%` on line 1");

	// Spawn a second terminal tab via `+` and close it cleanly
	await page.locator(".winc-term-add-btn").click();
	await page.waitForFunction(() => document.querySelectorAll(".winc-term-tab").length === 2);
	await page.locator(".winc-term-tab").nth(1).locator(".winc-tab-close").click();
	await page.waitForFunction(() => document.querySelectorAll(".winc-term-tab").length === 1);

	// Collapse terminal from right-card header button and restore from bottom status bar
	await page.locator(".winc-terminal-collapse-btn").click();
	assert.equal(await page.locator(".snowy-terminal-pane").count(), 0);
	await page.locator(".footer-terminal-btn").click();
	await page.locator('.snowy-terminal-pane[data-running="true"]').waitFor();
	await page.locator(".code-workspace-empty .code-empty-search").waitFor();
	await page.locator(".code-workspace-empty .code-empty-shortcuts").waitFor();
	if (process.env.PI_IDE_SHOT_DIR) {
		mkdirSync(process.env.PI_IDE_SHOT_DIR, { recursive: true });
		await page.screenshot({ path: join(process.env.PI_IDE_SHOT_DIR, "empty-1440-light.png") });
		await page.evaluate(() => { document.documentElement.dataset.appearance = "dark"; });
		await page.waitForTimeout(150);
		await page.screenshot({ path: join(process.env.PI_IDE_SHOT_DIR, "empty-1440-dark.png") });
		await page.evaluate(() => { document.documentElement.dataset.appearance = "light"; });
	}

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

	assert.deepEqual(errors, [], `Unexpected page errors: ${errors.join("; ")}`);
	console.log("PASS pure IDE workbench: IDEA file tree, 56px rail, inline Markdown, CodeMirror 6, Snowy Terminal PTY, Review, Settings, responsive layout");
} finally {
	await browser?.close();
	await server?.stop();
	try { rmSync(root, { recursive: true, force: true, maxRetries: 15, retryDelay: 200 }); } catch { /* Windows temp dir cleanup best-effort */ }
}
