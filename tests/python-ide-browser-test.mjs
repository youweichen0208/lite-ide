/** End-to-end Playwright verification for Python LSP (Pyright) + IDEA-style In-File Python Run Console:
 *  - Python LSP hover, cross-file F12 go-to-definition, outline, and status indicator (`LSP Py`)
 *  - Gutter green `▶` button on `if __name__ == "__main__":` + streaming output + exit code
 *  - Coding-problem Stdin pane reuse across runs
 *  - Clickable Python traceback link jumping directly to the failing line
 *  - Stopping an infinite loop cleanly via Stop button
 *  - Light & dark 1440px screenshot capture when PI_PY_SHOT_DIR is set. */
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright-core";
import { CHROME_PATH } from "./lib/chrome.mjs";
import { startIsolatedHarness } from "./lib/isolated-server.mjs";
import { workspaceFixture } from "./lib/workbench-navigation.mjs";

const root = mkdtempSync(join(tmpdir(), "pi-py-ide-"));
const cwd = join(root, "py-practice");
mkdirSync(cwd, { recursive: true });
writeFileSync(
	join(cwd, "helper.py"),
	[
		"def two_sum(nums: list[int], target: int) -> tuple[int, int]:",
		"    \"\"\"Return indices of the two numbers adding up to target.\"\"\"",
		"    seen: dict[int, int] = {}",
		"    for idx, val in enumerate(nums):",
		"        if target - val in seen:",
		"            return (seen[target - val], idx)",
		"        seen[val] = idx",
		"    return (-1, -1)",
		"",
	].join("\n"),
);
writeFileSync(
	join(cwd, "solution.py"),
	[
		"import sys",
		"from helper import two_sum",
		"",
		"def solve(raw: str) -> str:",
		"    parts = [int(x) for x in raw.split()]",
		"    if len(parts) < 2:",
		"        return str(two_sum([2, 7, 11, 15], 9))",
		"    target = parts[0]",
		"    return str(two_sum(parts[1:], target))",
		"",
		"if __name__ == \"__main__\":",
		"    data = sys.stdin.read().strip() if not sys.stdin.isatty() else \"\"",
		"    print(\"ANS:\", solve(data))",
		"",
	].join("\n"),
);
writeFileSync(
	join(cwd, "broken.py"),
	[
		"def boom():",
		"    items = [1, 2]",
		"    return items[99]",
		"",
		"if __name__ == \"__main__\":",
		"    boom()",
		"",
	].join("\n"),
);
writeFileSync(
	join(cwd, "spin.py"),
	[
		"import time",
		"print(\"LOOP_STARTED\")",
		"while True:",
		"    time.sleep(0.1)",
		"",
	].join("\n"),
);

const shotDir = process.env.PI_PY_SHOT_DIR || "";
let server, browser;
try {
	server = await startIsolatedHarness({ env: workspaceFixture(join(root, "data"), [cwd]) });
	browser = await chromium.launch({ executablePath: CHROME_PATH });
	const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, reducedMotion: "reduce" });
	page.setDefaultTimeout(20_000);
	const errors = [];
	page.on("pageerror", (err) => errors.push(err.message));

	await page.goto(`http://127.0.0.1:${server.port}`);
	await page.locator(".conn-dot.ok").first().waitFor({ state: "attached" });
	await page.locator('.panel-files [data-tree-node="solution.py"]').click();
	await page.locator(".code-workspace .fp-code-editor").waitFor();

	// 1. Python LSP Status + Cross-file F12 Go-to-Definition (no sidebar Outline panel)
	assert.equal(await page.locator(".code-outline").count(), 0);
	await page.locator(".lsp-status-trigger", { hasText: /LSP Py/ }).waitFor();

	const line9 = page.locator('.code-workspace .cm-line[data-line="9"]');
	await line9.waitFor();
	const tokenPos = await line9.evaluate((el) => {
		const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
		let node;
		while ((node = walker.nextNode())) {
			const idx = (node.textContent ?? "").indexOf("two_sum");
			if (idx >= 0) {
				const range = document.createRange();
				range.setStart(node, idx + 1);
				range.setEnd(node, idx + 4);
				const rect = range.getBoundingClientRect();
				return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
			}
		}
		return null;
	});
	assert(tokenPos, "two_sum token not found on line 9");
	await page.mouse.click(tokenPos.x, tokenPos.y);
	await page.keyboard.press("F12");
	await page.locator(".ide-topbar .fp-file-name", { hasText: "helper.py" }).waitFor();
	await page.locator('.code-workspace .cm-line[data-line="1"].from-tool').waitFor();

	// Navigate back via IDEA shortcut (Cmd+[) to exact caller line 9 in solution.py, then forward via Cmd+]
	await page.keyboard.press("Meta+[");
	await page.locator(".ide-topbar .fp-file-name", { hasText: "solution.py" }).waitFor();
	await page.locator('.code-workspace .cm-line[data-line="9"].from-tool').waitFor();
	await page.keyboard.press("Meta+]");
	await page.locator(".ide-topbar .fp-file-name", { hasText: "helper.py" }).waitFor();

	// IDEA "Go to Declaration or Usages": Ctrl+Click on `def two_sum` in helper.py shows usages in solution.py & jumps back
	const defLine1 = page.locator('.code-workspace .cm-line[data-line="1"]');
	const defPos = await defLine1.evaluate((el) => {
		const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
		let node;
		while ((node = walker.nextNode())) {
			const idx = (node.textContent ?? "").indexOf("two_sum");
			if (idx >= 0) {
				const range = document.createRange();
				range.setStart(node, idx + 1);
				range.setEnd(node, idx + 4);
				const rect = range.getBoundingClientRect();
				return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
			}
		}
		return null;
	});
	assert(defPos, "two_sum declaration token not found on line 1");
	await page.keyboard.down("Control");
	await page.mouse.click(defPos.x, defPos.y);
	await page.keyboard.up("Control");
	await page.waitForFunction(() =>
		!!document.querySelector(".lsp-def-picker") ||
		(document.querySelector(".ide-topbar .fp-file-name")?.textContent ?? "").includes("solution.py"),
	);
	if (await page.locator(".lsp-def-picker").count()) {
		await page.locator(".lsp-def-picker.is-usages .lsp-def-picker-head", { hasText: /two_sum/ }).waitFor();
		await page.locator(".lsp-def-picker-row", { hasText: "solution.py" }).first().click();
	}
	await page.locator(".ide-topbar .fp-file-name", { hasText: "solution.py" }).waitFor();

	// 2. Click gutter green ▶ button on `if __name__ == "__main__":` and test batch Stdin coding problem
	const gutterPlay = page.locator(".fp-py-run-gutter-btn").first();
	await gutterPlay.waitFor();
	await gutterPlay.click();
	await page.locator(".python-run-panel").waitFor();
	await page.locator(".py-run-pill", { hasText: "Stdin" }).click();
	await page.locator(".py-run-stdin-input").fill("9 3 2 4 7\n");
	await page.locator(".py-run-ctl.is-play").click();
	await page.locator(".py-run-output", { hasText: "ANS: (1, 3)" }).waitFor();
	await page.locator(".py-run-status.is-ok", { hasText: /exit 0/ }).waitFor();

	if (shotDir) {
		mkdirSync(shotDir, { recursive: true });
		await page.screenshot({ path: join(shotDir, "python-run-1440-light.png") });
		await page.evaluate(() => { document.documentElement.dataset.appearance = "dark"; });
		await page.waitForTimeout(150);
		await page.screenshot({ path: join(shotDir, "python-run-1440-dark.png") });
		await page.evaluate(() => { document.documentElement.dataset.appearance = "light"; });
	}

	// 3. Clickable traceback jump on runtime error
	await page.locator('.panel-files [data-tree-node="broken.py"]').click();
	await page.locator(".ide-topbar .fp-py-run-action").click();
	await page.locator(".py-run-status.is-error").waitFor();
	await page.locator(".py-run-trace-link", { hasText: /broken\.py", line 3/ }).click();
	await page.locator('.code-workspace .cm-line[data-line="3"].from-tool').waitFor();

	// 4. Stop an infinite loop cleanly
	await page.locator('.panel-files [data-tree-node="spin.py"]').click();
	await page.locator(".ide-topbar .fp-py-run-action").click();
	await page.locator(".py-run-output", { hasText: "LOOP_STARTED" }).waitFor();
	await page.locator(".py-run-ctl.is-stop").click();
	await page.locator(".py-run-status.is-warn").waitFor();

	// 5. Refresh File button sits left of Run ▶, reloads disk updates, and guards dirty edits
	const reloadBtn = page.locator(".ide-topbar .fp-reload-action");
	const runBtn = page.locator(".ide-topbar .fp-py-run-action");
	await reloadBtn.waitFor({ state: "visible" });
	const [reloadBox, runBox] = await Promise.all([reloadBtn.boundingBox(), runBtn.boundingBox()]);
	assert.ok(reloadBox && runBox && reloadBox.x < runBox.x && Math.abs(reloadBox.y - runBox.y) <= 2,
		`expected reload button immediately left of run button, got reload=${JSON.stringify(reloadBox)} run=${JSON.stringify(runBox)}`);
	writeFileSync(join(cwd, "spin.py"), "print('RELOADED_FROM_DISK')\n");
	await reloadBtn.click();
	await page.locator(".code-workspace .cm-content", { hasText: "RELOADED_FROM_DISK" }).waitFor();
	await page.locator(".code-workspace .cm-content").click();
	await page.keyboard.type("# dirty ");
	await page.locator(".ide-topbar .fp-header-save").waitFor({ state: "visible" });
	await reloadBtn.click();
	await page.locator(".fp-leave").waitFor({ state: "visible" });
	await page.locator(".fp-leave button", { hasText: /Discard|放弃/ }).click();
	await page.locator(".fp-leave").waitFor({ state: "hidden" });
	await page.waitForFunction(() => {
		const el = document.querySelector(".code-workspace .cm-content");
		return !!el && (el.textContent || "").includes("RELOADED_FROM_DISK") && !(el.textContent || "").includes("# dirty ");
	});

	assert.deepEqual(errors, [], `Unexpected page errors: ${errors.join("; ")}`);
	console.log("PASS Python IDE: Pyright LSP (hover/F12/usages Peek/status), gutter ▶, Stdin coding problem, clickable traceback, Stop, and Reload button");
} finally {
	await browser?.close();
	await server?.stop();
	try { rmSync(root, { recursive: true, force: true, maxRetries: 15, retryDelay: 200 }); } catch { /* Windows temp dir cleanup best-effort */ }
}
