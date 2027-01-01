/** Stage 4 end-to-end Playwright verification:
 *  CM6 read-only Cmd/Ctrl+F, F12 & Cmd/Ctrl+Click definition (single, multi-picker & external .d.ts),
 *  Shift+F12 references bottom panel, Hover tooltip, Cmd+P Symbol search,
 *  Back/Forward history, unsupported-language notice, and old-server HTML 404 graceful degradation. */
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright-core";
import { CHROME_PATH } from "./lib/chrome.mjs";
import { startIsolatedHarness } from "./lib/isolated-server.mjs";
import { workspaceFixture } from "./lib/workbench-navigation.mjs";

const root = mkdtempSync(join(tmpdir(), "pi-code-nav-"));
const cwd = join(root, "demo");
mkdirSync(join(cwd, "src"), { recursive: true });
writeFileSync(join(cwd, "tsconfig.json"), JSON.stringify({
	compilerOptions: { target: "ES2022", module: "NodeNext", moduleResolution: "NodeNext", strict: true, noEmit: true },
	include: ["src/**/*.ts"],
}));
writeFileSync(join(cwd, "src/math.ts"), [
	"/** Add two numbers together. */",
	"export function calcTotal(a: number, b: number): number {",
	"\treturn a + b;",
	"}",
	"",
	"export function overloaded(x: string): string;",
	"export function overloaded(x: number): number;",
	"export function overloaded(x: string | number): string | number {",
	"\treturn x;",
	"}",
	"",
].join("\n"));
writeFileSync(join(cwd, "src/app.ts"), [
	"import { calcTotal, overloaded } from './math.js';",
	"",
	"export function formatSummary(values: Array<number>): string {",
	"\tconst total = calcTotal(values[0] ?? 0, values[1] ?? 0);",
	"\tconst echo = overloaded(total);",
	"\treturn `total=${echo}`;",
	"}",
	"",
].join("\n"));
writeFileSync(join(cwd, "notes.txt"), "Plain text file without a language server.\n");

const shotDir = process.env.PI_NAV_SHOT_DIR || "";
let server, browser;
try {
	server = await startIsolatedHarness({ env: workspaceFixture(join(root, "data"), [cwd]) });
	browser = await chromium.launch({ executablePath: CHROME_PATH });
	const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, reducedMotion: "reduce" });
	page.setDefaultTimeout(15_000);
	const errors = [];
	page.on("pageerror", err => errors.push(err.message));

	await page.goto(`http://127.0.0.1:${server.port}`);
	await page.locator(".conn-dot.ok").first().waitFor({ state: "attached" });
	await page.locator(".panel-files .tree-root").waitFor();

	// Open src/app.ts
	await page.locator('.panel-files [data-tree-node="src"]').click();
	await page.locator('.panel-files [data-tree-node="src/app.ts"]').click();
	await page.locator(".code-workspace .fp-editor").waitFor();

	// 1. The code file opens without the removed left-sidebar Outline panel.
	assert.equal(await page.locator(".code-outline").count(), 0);
	await page.locator('.code-workspace .cm-line[data-line="3"]', { hasText: "formatSummary" }).waitFor();

	// Helper: click exact token inside a CM6 line
	const clickToken = async (lineNo, tokenText, modifiers = []) => {
		const line = page.locator(`.code-workspace .cm-line[data-line="${lineNo}"]`);
		await line.waitFor();
		const pos = await line.evaluate((el, needle) => {
			const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
			let node;
			while ((node = walker.nextNode())) {
				const idx = (node.textContent ?? "").indexOf(needle);
				if (idx >= 0) {
					const range = document.createRange();
					range.setStart(node, idx + 1);
					range.setEnd(node, idx + Math.min(needle.length, 3));
					const rect = range.getBoundingClientRect();
					return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
				}
			}
			return null;
		}, tokenText);
		assert(pos, `Token '${tokenText}' not found on line ${lineNo}`);
		for (const mod of modifiers) await page.keyboard.down(mod);
		await page.mouse.click(pos.x, pos.y);
		for (const mod of modifiers) await page.keyboard.up(mod);
		return pos;
	};

	// 2. Hover tooltip on calcTotal (line 4)
	const hoverPos = await clickToken(4, "calcTotal");
	await page.mouse.move(10, 10);
	await page.mouse.move(hoverPos.x, hoverPos.y);
	await page.locator(".cm-lsp-hover").waitFor();
	assert((await page.locator(".cm-lsp-hover").innerText()).includes("calcTotal"));

	// 3. F12 Go-to-Definition on calcTotal -> jumps to src/math.ts line 2
	await clickToken(4, "calcTotal");
	await page.keyboard.press("F12");
	await page.locator(".ide-topbar .fp-file-name", { hasText: "math.ts" }).waitFor();
	await page.locator('.code-workspace .cm-line[data-line="2"].from-tool').waitFor();

	// 4. Back / Forward navigation buttons in unified TopBar
	await page.locator(".code-nav-back").click();
	await page.locator(".ide-topbar .fp-file-name", { hasText: "app.ts" }).waitFor();
	await page.locator(".code-nav-forward").click();
	await page.locator(".ide-topbar .fp-file-name", { hasText: "math.ts" }).waitFor();
	await page.locator(".code-nav-back").click();
	await page.locator(".ide-topbar .fp-file-name", { hasText: "app.ts" }).waitFor();

	// 5. Both Cmd+Click (Meta) and Ctrl+Click (Control) Go-to-Definition work on macOS & cross-platform,
	//    plus macOS Ctrl+Cmd+Left/Right, Ctrl+Cmd+horizontal wheel, Cmd+[/], Ctrl+Alt+Left, and Declaration -> Usages jump-back
	await clickToken(4, "calcTotal", ["Meta"]);
	await page.locator(".ide-topbar .fp-file-name", { hasText: "math.ts" }).waitFor();
	await page.keyboard.press("Control+Meta+ArrowLeft");
	await page.locator(".ide-topbar .fp-file-name", { hasText: "app.ts" }).waitFor();
	await page.locator('.code-workspace .cm-line[data-line="4"].from-tool').waitFor();
	await page.keyboard.press("Control+Meta+ArrowRight");
	await page.locator(".ide-topbar .fp-file-name", { hasText: "math.ts" }).waitFor();
	await page.evaluate(() => {
		window.dispatchEvent(new WheelEvent("wheel", { deltaX: -48, deltaY: 0, ctrlKey: true, metaKey: true, cancelable: true }));
	});
	await page.locator(".ide-topbar .fp-file-name", { hasText: "app.ts" }).waitFor();
	await page.keyboard.press("Meta+]");
	await page.locator(".ide-topbar .fp-file-name", { hasText: "math.ts" }).waitFor();
	await page.keyboard.press("Control+Alt+ArrowLeft");
	await page.locator(".ide-topbar .fp-file-name", { hasText: "app.ts" }).waitFor();
	await page.keyboard.press("Control+Alt+ArrowRight");
	await page.locator(".ide-topbar .fp-file-name", { hasText: "math.ts" }).waitFor();
	await page.keyboard.press("Control+Alt+ArrowLeft");
	await page.locator(".ide-topbar .fp-file-name", { hasText: "app.ts" }).waitFor();
	await clickToken(4, "calcTotal", ["Control"]);
	await page.locator(".ide-topbar .fp-file-name", { hasText: "math.ts" }).waitFor();

	// 5b. Ctrl+Click on the calcTotal declaration opens the Winc-style usages Peek without navigating.
	await clickToken(2, "calcTotal", ["Control"]);
	const usagePeek = page.locator(".lsp-def-picker.is-usages");
	await usagePeek.waitFor();
	assert.equal(await usagePeek.getAttribute("role"), "dialog");
	assert((await page.locator(".ide-topbar .fp-file-name").innerText()).includes("math.ts"), "Peek leaves the source document open");
	const peekTitle = await usagePeek.locator(".lsp-def-picker-title").innerText();
	assert(peekTitle.includes("calcTotal") && /引用|usages/.test(peekTitle), `Unexpected Peek title: ${peekTitle}`);
	assert.equal(await usagePeek.locator(".lsp-def-picker-source").innerText(), "src/math.ts");
	assert.match(await usagePeek.locator(".lsp-def-picker-count").innerText(), /^2 处引用$|^2 usages$/);
	const usageRows = usagePeek.locator(".lsp-def-picker-row");
	assert.equal(await usageRows.count(), 2);
	assert.equal(await usagePeek.locator(".lsp-def-picker-row", { hasText: "app.ts" }).count(), 2);
	assert.equal(await usagePeek.locator(".lsp-def-badge").count(), 0, "Usage rows omit declaration badges");
	assert.equal(await usageRows.nth(0).getAttribute("aria-selected"), "true");
	const initialFooter = await usagePeek.locator(".lsp-def-picker-fullpath").innerText();
	assert(initialFooter.includes("src/app.ts:"), `Unexpected initial Peek footer: ${initialFooter}`);
	const initialLine = Number((await usageRows.nth(0).locator(".lsp-def-picker-line").innerText()).replace(":", ""));
	await usagePeek.locator(`.lsp-def-peek-code .cm-line.from-tool[data-line="${initialLine}"]`).waitFor();
	const initialPreviewLines = await usagePeek.locator(".lsp-def-peek-code .cm-line").allTextContents();
	assert(initialPreviewLines.some(text => text.includes("export function formatSummary")), "Peek renders real src/app.ts source");
	const previewTextColor = await usagePeek.locator(".lsp-def-peek-code .cm-content").evaluate(el => getComputedStyle(el).color);
	const syntaxColors = await usagePeek.locator(".lsp-def-peek-code .cm-line span").evaluateAll(spans => spans.map(span => getComputedStyle(span).color));
	assert(syntaxColors.some(color => color !== previewTextColor), "Peek applies the workspace syntax-highlight palette");
	const initialLineNumbers = await usagePeek.locator(".lsp-def-peek-code .cm-lineNumbers .cm-gutterElement").allTextContents();
	assert(initialLineNumbers.some(text => text.trim() === String(initialLine)), "Peek shows the selected source's real line numbers");

	await page.keyboard.press("ArrowDown");
	await page.waitForFunction(() => document.querySelectorAll(".lsp-def-picker.is-usages .lsp-def-picker-row")[1]?.getAttribute("aria-selected") === "true");
	assert.equal(await usageRows.nth(0).getAttribute("aria-selected"), "false");
	const selectedRow = usageRows.nth(1);
	assert((await selectedRow.innerText()).includes("app.ts"));
	const selectedLine = Number((await selectedRow.locator(".lsp-def-picker-line").innerText()).replace(":", ""));
	const selectedLocation = `src/app.ts:${selectedLine}`;
	await page.waitForFunction(expected => (document.querySelector(".lsp-def-picker-fullpath")?.textContent ?? "").includes(expected), selectedLocation);
	const selectedFooter = await usagePeek.locator(".lsp-def-picker-fullpath").innerText();
	assert.notEqual(selectedFooter, initialFooter, "ArrowDown updates the footer location");
	await usagePeek.locator(`.lsp-def-peek-code .cm-line.from-tool[data-line="${selectedLine}"]`).waitFor();

	if (shotDir) {
		mkdirSync(shotDir, { recursive: true });
		await page.screenshot({ path: join(shotDir, "usage-peek-1440-light.png") });
		await page.evaluate(() => { document.documentElement.dataset.appearance = "dark"; });
		await page.waitForTimeout(150);
		await page.screenshot({ path: join(shotDir, "usage-peek-1440-dark.png") });
		await page.evaluate(() => { document.documentElement.dataset.appearance = "light"; });
	}

	await page.keyboard.press("Enter");
	await usagePeek.waitFor({ state: "detached" });
	await page.locator(".ide-topbar .fp-file-name", { hasText: "app.ts" }).waitFor();
	await page.locator(`.code-workspace .cm-line.from-tool[data-line="${selectedLine}"]`).waitFor();
	await page.keyboard.press("Meta+[");
	await page.locator(".ide-topbar .fp-file-name", { hasText: "math.ts" }).waitFor();

	await clickToken(2, "calcTotal", ["Control"]);
	const reopenedPeek = page.locator(".lsp-def-picker.is-usages");
	await reopenedPeek.waitFor();
	await page.keyboard.press("Escape");
	await reopenedPeek.waitFor({ state: "detached" });
	assert((await page.locator(".ide-topbar .fp-file-name").innerText()).includes("math.ts"), "Escape only dismisses the Peek");

	// 6. Shift+F12 Find References on calcTotal -> opens bottom dock References tab with both files
	await clickToken(2, "calcTotal");
	await page.keyboard.press("Shift+F12");
	await page.locator(".references-panel").waitFor();
	await page.locator(".ref-file-path", { hasText: "src/math.ts" }).waitFor();
	await page.locator(".ref-file-path", { hasText: "src/app.ts" }).waitFor();
	if (shotDir) {
		mkdirSync(shotDir, { recursive: true });
		await page.screenshot({ path: join(shotDir, "nav-1440-light.png") });
		await page.evaluate(() => { document.documentElement.dataset.appearance = "dark"; });
		await page.waitForTimeout(150);
		await page.screenshot({ path: join(shotDir, "nav-1440-dark.png") });
		await page.evaluate(() => { document.documentElement.dataset.appearance = "light"; });
	}
	// Click reference in src/app.ts -> opens src/app.ts
	await page.locator(".ref-group", { hasText: "src/app.ts" }).locator(".ref-row").first().click();
	await page.locator(".ide-topbar .fp-file-name", { hasText: "app.ts" }).waitFor();
	await page.locator('.code-workspace .cm-line[data-line="1"].from-tool').waitFor();

	// 7. External read-only .d.ts definition (Array on line 3) -> opens read-only tab, NO currentFile chip
	await clickToken(3, "Array");
	await page.keyboard.press("F12");
	// Array has multiple declarations across lib.*.d.ts -> either direct external tab or multi-definition Peek
	await page.waitForFunction(() =>
		!!document.querySelector(".lsp-def-picker") || !!document.querySelector(".fp-external-doc"),
	);
	if (await page.locator(".lsp-def-picker").count()) {
		const definitionPeek = page.locator(".lsp-def-picker.is-peek.is-definitions");
		await definitionPeek.waitFor();
		assert.equal(await definitionPeek.getAttribute("role"), "dialog");
		assert.equal(await definitionPeek.locator(".lsp-def-picker-list").getAttribute("role"), "listbox");
		const definitionTitle = await definitionPeek.locator(".lsp-def-picker-title").innerText();
		assert(definitionTitle.includes("Array") && /定义|definitions/.test(definitionTitle), `Unexpected definition Peek title: ${definitionTitle}`);
		assert.equal(await definitionPeek.locator(".lsp-def-picker-source").innerText(), "src/app.ts");
		const definitionRows = definitionPeek.locator(".lsp-def-picker-row");
		const definitionCount = await definitionRows.count();
		assert(definitionCount > 1, "Array opens multiple definitions");
		assert.match(await definitionPeek.locator(".lsp-def-picker-count").innerText(), new RegExp(`^${definitionCount} 个定义$|^${definitionCount} definitions$`));
		assert.equal(await definitionPeek.locator(".lsp-def-badge").count(), definitionCount, "Definition rows retain declaration badges");
		await definitionPeek.locator(".lsp-def-peek-code .cm-line.from-tool").waitFor();
		const definitionPreviewLines = await definitionPeek.locator(".lsp-def-peek-code .cm-line").allTextContents();
		assert(definitionPreviewLines.some(text => text.includes("Array")), "Definition Peek renders the selected external declaration");
		const definitionLineNumbers = await definitionPeek.locator(".lsp-def-peek-code .cm-lineNumbers .cm-gutterElement").allTextContents();
		assert(definitionLineNumbers.some(text => /^\d+$/.test(text.trim())), "Definition Peek shows real external-file line numbers");
		assert((await definitionPeek.locator(".lsp-def-picker-fullpath").innerText()).includes(".d.ts:"));
		if (shotDir) {
			mkdirSync(shotDir, { recursive: true });
			await page.screenshot({ path: join(shotDir, "def-picker-1440-light.png") });
			await page.evaluate(() => { document.documentElement.dataset.appearance = "dark"; });
			await page.waitForTimeout(150);
			await page.screenshot({ path: join(shotDir, "def-picker-1440-dark.png") });
			await page.evaluate(() => { document.documentElement.dataset.appearance = "light"; });
		}
		await definitionRows.first().click();
	}
	await page.locator(".fp-readonly-badge").waitFor();
	assert.equal(await page.locator(".inputbox .attach-chip.current-file").count(), 0, "External read-only declaration must not attach currentFile chip");

	// 8. Double-Shift opens Search Everywhere modal (and Cmd/Ctrl+P stays an alias)
	await page.keyboard.press("Shift");
	await page.keyboard.press("Shift");
	await page.locator(".cs-modal").waitFor();
	await page.keyboard.press("Escape");
	await page.locator(".cs-modal").waitFor({ state: "detached" });

	await page.keyboard.press("Control+p");
	await page.locator(".cs-modal").waitFor();
	await page.locator('.cs-modes [role="tab"]', { hasText: "符号" }).click();
	await page.locator(".cs-head input").fill("formatSummary");
	await page.locator(".cs-symbol", { hasText: "formatSummary" }).waitFor();
	await page.locator(".cs-symbol", { hasText: "formatSummary" }).first().click();
	await page.locator(".ide-topbar .fp-file-name", { hasText: "app.ts" }).waitFor();

	// 8b. Ctrl+S auto-formats via tsgo LSP and saves cleanly to disk
	await page.locator(".code-workspace .fp-editor").click();
	await page.keyboard.press("End");
	await page.keyboard.press("Enter");
	await page.keyboard.type("const badFmt:number=1+2;");
	await page.keyboard.press("Control+s");
	await page.waitForFunction(() => (document.querySelector(".code-workspace .fp-editor")?.textContent ?? "").includes("const badFmt: number = 1 + 2;"));
	await page.waitForTimeout(350);
	const savedAppTs = readFileSync(join(cwd, "src/app.ts"), "utf8");
	assert(savedAppTs.includes("const badFmt: number = 1 + 2;"), `Expected Ctrl+S to auto-format and save src/app.ts, got:\n${savedAppTs}`);

	// 9. CM6 Cmd/Ctrl+F works directly inside the unified editable code editor (no read-only/edit toggle pill)
	assert.equal(await page.locator(".code-workspace .fp-view-switch").count(), 0, "ReadOnly/Edit toggle removed");
	await page.locator(".code-workspace .fp-editor").click();
	await page.keyboard.press(process.platform === "darwin" ? "Meta+f" : "Control+f");
	await page.locator(".code-workspace .cm-search").waitFor();
	assert.equal(await page.locator(".chat-pane .search-bar").count(), 0, "CM6 Cmd+F must not open chat SearchBar");
	await page.keyboard.press("Escape");
	await page.locator(".code-workspace .cm-search").waitFor({ state: "detached" });

	// 10. Unsupported file (notes.txt) shows clean notice on F12, while FooterBar LSP indicator stays workspace-aware
	await page.locator('.panel-files [data-tree-node="notes.txt"]').click();
	await page.locator(".ide-topbar .fp-file-name", { hasText: "notes.txt" }).waitFor();
	await page.locator(".code-workspace .fp-editor").click();
	await page.keyboard.press("F12");
	await page.locator(".fp-lsp-notice", { hasText: "不支持" }).waitFor();

	// 10b. FooterBar LSP Status Inspector: live status, active probe (latency ms), PID, config, restart, Escape close
	const lspTrigger = page.locator(".statusbar .lsp-status-trigger");
	await lspTrigger.waitFor();
	const triggerText = (await lspTrigger.textContent()) ?? "";
	assert(triggerText.includes("LSP TS"), `FooterBar should show workspace TS LSP even on notes.txt, got: ${triggerText}`);
	await lspTrigger.click();
	const lspPopover = page.locator(".lsp-status-popover");
	await lspPopover.waitFor();
	assert((await lspPopover.textContent())?.includes("TypeScript 7.1.2"), "Popover displays TS 7.1.2 engine");
	assert((await lspPopover.textContent())?.includes("tsconfig.json"), "Popover displays tsconfig.json");
	await lspPopover.getByRole("button", { name: /健康检测|立即启动/ }).click();
	await page.waitForFunction(() => (document.querySelector(".lsp-status-popover")?.textContent ?? "").includes(" ms"));
	assert((await lspPopover.locator("code").textContent())?.match(/^\d+$/), "Popover displays numeric LSP PID");
	if (shotDir) {
		await page.screenshot({ path: join(shotDir, "lsp-inspector-1440-light.png") });
		await page.evaluate(() => { document.documentElement.dataset.appearance = "dark"; });
		await page.waitForTimeout(150);
		await page.screenshot({ path: join(shotDir, "lsp-inspector-1440-dark.png") });
		await page.evaluate(() => { document.documentElement.dataset.appearance = "light"; });
	}
	await lspPopover.getByRole("button", { name: "重启" }).click();
	await page.waitForFunction(() => (document.querySelector(".statusbar .lsp-status-trigger")?.textContent ?? "").includes("就绪"));
	await page.keyboard.press("Escape");
	await lspPopover.waitFor({ state: "detached" });

	assert.deepEqual(errors, [], `Unexpected page errors: ${errors.join("; ")}`);

	// 11. Old server returning HTML 404 for /api/language/* degrades silently (0 errors, 0 toasts)
	const legacyPage = await browser.newPage({ viewport: { width: 1440, height: 900 } });
	legacyPage.setDefaultTimeout(12_000);
	const legacyErrors = [];
	let legacyLangRequests = 0;
	legacyPage.on("pageerror", err => legacyErrors.push(err.message));
	legacyPage.on("console", msg => {
		if (msg.type() === "error" && !msg.text().startsWith("Failed to load resource:")) legacyErrors.push(msg.text());
	});
	await legacyPage.route("**/api/language/*", route => {
		legacyLangRequests++;
		return route.fulfill({
			status: 404,
			contentType: "text/html; charset=utf-8",
			body: "<!DOCTYPE html><html><body>Cannot POST /api/language/status</body></html>",
		});
	});
	await legacyPage.goto(`http://127.0.0.1:${server.port}`);
	await legacyPage.locator(".conn-dot.ok").first().waitFor({ state: "attached" });
	await legacyPage.locator('.panel-files [data-tree-node="src"]').click();
	await legacyPage.locator('.panel-files [data-tree-node="src/app.ts"]').click();
	await legacyPage.locator(".code-workspace .fp-editor").waitFor();
	await legacyPage.waitForTimeout(400);
	assert.equal(await legacyPage.locator(".code-outline").count(), 0, "Outline hides cleanly on old server 404");
	assert.equal(await legacyPage.locator(".fp-lsp-status").count(), 0, "LSP status badge hides cleanly on old server 404");
	assert.equal(await legacyPage.locator(".statusbar .lsp-status-trigger").count(), 0, "FooterBar LSP indicator hides cleanly on old server 404");
	assert.equal(await legacyPage.locator(".notices .notice").count(), 0, "No error toast on old server 404");
	const afterFirst = legacyLangRequests;
	await legacyPage.locator('.panel-files [data-tree-node="src/math.ts"]').click();
	await legacyPage.locator(".ide-topbar .fp-file-name", { hasText: "math.ts" }).waitFor();
	await legacyPage.waitForTimeout(300);
	assert.equal(legacyLangRequests, afterFirst, "Once 404 is detected, subsequent file opens send zero /api/language requests");
	assert.deepEqual(legacyErrors, [], `Old server 404 must produce zero JS errors: ${legacyErrors.join("; ")}`);

	console.log("PASS Stage 4 code navigation: hover, F12, Cmd+Click, definition/usages Peek, Back/Forward, Shift+F12 references, external .d.ts read-only, Cmd+P symbol, read-only Cmd+F, unsupported notice, and 404 graceful degradation");
} finally {
	await browser?.close();
	await server?.stop();
	try { rmSync(root, { recursive: true, force: true, maxRetries: 15, retryDelay: 200 }); } catch { /* Windows temp dir cleanup best-effort */ }
}
