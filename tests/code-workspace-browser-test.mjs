import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright-core";
import { CHROME_PATH } from "./lib/chrome.mjs";
import { contrastRatios } from "./lib/contrast.mjs";
import { startIsolatedHarness } from "./lib/isolated-server.mjs";
import { wikiFixtureEnv } from "./lib/fixture-env.mjs";

const root = mkdtempSync(join(tmpdir(), "code-workspace-"));
const cwd = join(root, "lite-ide");
mkdirSync(join(cwd, "code"), { recursive: true });
mkdirSync("tests/scratch", { recursive: true });
const source = `# Sample script with a long line to test horizontal scrolling.
import math
import torch

def causal_attention(x, weights):
    """x: [batch, sequence, features]"""
    q, k, v = (x @ weight for weight in weights)
    scores = q @ k.transpose(-2, -1) / math.sqrt(q.size(-1))
    return scores.softmax(dim=-1) @ v

def verify_attention():
    generator = torch.Generator().manual_seed(0)
    x = torch.randn(2, 4, 8, dtype=torch.float64)
    weights = [torch.randn(8, 8) for _ in range(3)]
    out = causal_attention(x, weights)
    print("PASS: attention shape", tuple(out.shape))
`;
writeFileSync(join(cwd, "code/attention_demo.py"), source);
writeFileSync(join(cwd, "code/autograd_demo.py"), "import torch\nx = torch.tensor(1.0)\n");
writeFileSync(join(cwd, "README.md"), "# 学习计划\n");
writeFileSync(join(cwd, "large.py"), 'print("hello")\n'.repeat(1000));
writeFileSync(join(cwd, "docker-compose.yml"), '# Local server\nservices:\n  lite-ide:\n    image: lite-ide:latest\n    ports:\n      - "127.0.0.1:8787:8787"\n');

let server, browser;
try {
	server = await startIsolatedHarness({ env: { LITE_IDE_CWD: cwd, ...wikiFixtureEnv(join(root, "data")) } });
	browser = await chromium.launch({ executablePath: CHROME_PATH });
	const page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, reducedMotion: "reduce" });
	page.setDefaultTimeout(12000);
	const errors = [];
	page.on("pageerror", error => errors.push(error.message));
	await page.goto("http://127.0.0.1:" + server.port);
	await page.locator(".conn-dot.ok").first().waitFor({ state: "attached" });
	const workspace = page.locator("section.code-workspace");
	const tree = page.locator(".panel-files");
	const toggle = page.locator(".workspace-files-toggle");
	const editor = workspace.locator(".fp-editor");
	const more = workspace.locator(".fp-more");
	const codeTheme = more.locator("select");
	const current = path => tree.locator('[data-tree-node="' + path + '"][aria-current=page]').waitFor();
	const tab = name => workspace.locator(".code-tab-select", { hasText: name });
	const select = name => tree.locator("button.file-name", { hasText: name }).click();
	const waitForText = text => page.waitForFunction(value => (document.querySelector(".code-workspace .cm-content")?.textContent ?? "").includes(value), text);
	const theme = value => page.evaluate(theme => {
		document.documentElement.dataset.theme = theme;
		document.documentElement.dataset.appearance = theme === "graphite" ? "dark" : "light";
	}, value);
	const background = () => workspace.locator(".fp-code-editor .cm-editor").evaluate(node => getComputedStyle(node).backgroundColor);
	const checkContrast = async selector => {
		const samples = await contrastRatios(page, selector);
		for (const sample of samples) assert(sample.ratio >= 4.5, JSON.stringify(sample));
	};
	const checkGeometry = () => workspace.evaluate(node => {
		const first = node.querySelector(".cm-line");
		const view = node.querySelector(".fp-code-editor");
		const scroller = node.querySelector(".cm-scroller");
		const box = first.getBoundingClientRect(), rect = view.getBoundingClientRect();
		const style = getComputedStyle(scroller);
		return [Math.round(box.left - rect.left), Math.round(box.top - rect.top), style.fontSize, style.lineHeight, style.tabSize];
	});
	await page.locator('.panel-files [data-tree-node="docker-compose.yml"]').click();
	await waitForText("services:");
	await current("docker-compose.yml");
	assert.equal(await background(), "rgb(255, 255, 255)");
	for (const name of ["graphite", "mist", "sage", "oat", "warm"]) {
		await theme(name);
		assert.equal(await background(), await workspace.locator(".fp-title-row").evaluate(node => getComputedStyle(node).backgroundColor), name);
		await checkContrast(".code-workspace .cm-content :is(.hljs-comment, .hljs-attr, .hljs-string), .code-workspace .cm-lineNumbers .cm-gutterElement");
		await checkContrast(".panel-files :is(.file-name-text, .file-dir-main)");
		assert.equal(await workspace.locator(".fp-title-row").evaluate(el => el.scrollWidth <= el.clientWidth), true);
	}
	const editing = await checkGeometry();
	await workspace.getByRole("button", { name: "只读", exact: true }).click();
	await workspace.locator(".fp-editor-readonly").waitFor();
	const readOnly = await checkGeometry();
	assert(Math.abs(readOnly[0] - editing[0]) <= 1 && readOnly[1] === editing[1] && readOnly[2] === editing[2] && readOnly[3] === editing[3] && readOnly[4] === editing[4], JSON.stringify({ editing, readOnly }));
	await checkContrast(".code-workspace .cm-content :is(.hljs-comment, .hljs-attr, .hljs-string), .code-workspace .cm-lineNumbers .cm-gutterElement");
	await workspace.getByRole("button", { name: "编辑", exact: true }).click();
	await editor.waitFor();

	await more.locator("summary").click();
	assert.equal(await codeTheme.inputValue(), "workspace");
	await codeTheme.selectOption("dark");
	const dark = await background();
	assert.notEqual(dark, "rgb(255, 255, 255)");
	await checkContrast(".code-workspace .cm-content :is(.hljs-comment, .hljs-string, .hljs-attr), .code-workspace .cm-line");
	await theme("graphite");
	await codeTheme.selectOption("light");
	assert.equal(await background(), "rgb(255, 255, 255)");
	await page.emulateMedia({ colorScheme: "light" });
	await codeTheme.selectOption("system");
	assert.equal(await background(), "rgb(255, 255, 255)");
	await page.emulateMedia({ colorScheme: "dark" });
	assert.equal(await background(), dark);
	await theme("warm");
	await codeTheme.selectOption("workspace");
	assert.equal(await background(), "rgb(255, 255, 255)");
	assert.equal(await page.evaluate(() => localStorage.getItem("lite-ide:code-theme")), null);
	await page.keyboard.press("Escape");
	assert.equal(await more.evaluate(node => node.open), false);
	assert(await workspace.isVisible());
	await more.locator("summary").click();
	await editor.click();
	assert.equal(await more.evaluate(node => node.open), false);
	await workspace.locator(".code-tab-close").click();
	await workspace.locator(".code-workspace-empty").waitFor();

	await tree.locator('.file-dir-main', { hasText: "code" }).click();
	await tree.locator('button.file-name', { hasText: "attention_demo.py" }).click();
	await waitForText("causal_attention");
	await current("code/attention_demo.py");
	await checkContrast(".code-workspace .cm-line span");
	await select("autograd_demo.py");
	await waitForText("tensor");
	await tab("attention_demo.py").click();
	await waitForText("causal_attention");
	await editor.fill(source + "# saved\n");
	await tab("attention_demo.py").click();
	await select("attention_demo.py");
	assert.equal(await workspace.locator(".fp-leave").count(), 0);
	await select("autograd_demo.py");
	await workspace.locator(".fp-leave").getByRole("button", { name: "取消", exact: true }).click();
	assert((await editor.innerText()).includes("# saved"));
	await current("code/attention_demo.py");
	await select("autograd_demo.py");
	await workspace.getByRole("button", { name: "保存后继续", exact: true }).click();
	await waitForText("tensor");
	assert(readFileSync(join(cwd, "code/attention_demo.py"), "utf8").includes("# saved"));
	await tab("attention_demo.py").click();
	await waitForText("causal_attention");
	await page.screenshot({ path: "tests/scratch/code-workspace-desktop.png" });
	await page.keyboard.press("Control+p");
	await page.locator(".cs-modal").waitFor();
	await page.keyboard.press("Escape");
	await page.locator(".cs-modal").waitFor({ state: "detached" });
	assert(await workspace.isVisible());
	await select("README.md");
	await workspace.locator(".code-markdown-editor .fp-rich-document").waitFor();
	assert.equal(await page.locator("dialog.wiki-document-dialog").count(), 0);
	await tab("README.md").waitFor();
	await workspace.locator(".fp-back").click();
	await tree.locator("button.file-name", { hasText: "attention_demo.py" }).click();
	await editor.waitFor();

	// Mobile single-pane: left sidebar drawer (Projects + Files) overlays cleanly and code pane scrolls horizontally without overflow.
	await page.setViewportSize({ width: 390, height: 844 });
	await page.locator('.drawer-left[data-fluid-drawer="overlay"]').waitFor({ state: "attached" });
	await toggle.click();
	await page.locator('.drawer-left[role="dialog"]').waitFor();
	await page.keyboard.press("Escape");
	await page.locator('.drawer-left[role="dialog"]').waitFor({ state: "detached" });
	assert(await workspace.isVisible());
	const scroller = workspace.locator(".cm-scroller");
	await scroller.evaluate(el => { el.scrollLeft = 120; el.dispatchEvent(new Event("scroll", { bubbles: true })); });
	assert.equal(await scroller.evaluate(el => el.scrollLeft), 120);
	await scroller.evaluate(el => { el.scrollLeft = 0; el.dispatchEvent(new Event("scroll", { bubbles: true })); });
	await page.screenshot({ path: "tests/scratch/code-workspace-mobile.png" });
	await editor.fill("unsaved");
	await page.setViewportSize({ width: 320, height: 640 });
	assert(await workspace.locator(".fp-title-row").evaluate(el => el.scrollWidth <= el.clientWidth));
	await workspace.locator(".fp-back").click();
	await workspace.getByRole("button", { name: "放弃修改", exact: true }).click();

	await page.setViewportSize({ width: 1280, height: 840 });
	await page.evaluate(() => localStorage.setItem("lite-ide:lang", "en"));
	await page.reload();
	await page.locator('.panel-files [data-tree-node="large.py"]').click();
	await waitForText("hello");
	for (let i = 0; i < 10; i++) {
		await more.locator("summary").click();
		await more.getByRole("button", { name: "Increase font size" }).click();
	}
	const zoomed = await checkGeometry();
	assert.equal(parseFloat(zoomed[2]), 2 * parseFloat(editing[2]));
	await workspace.locator(".cm-scroller").evaluate(el => { el.scrollTop = el.scrollHeight; });
	await workspace.locator('.cm-line[data-line="1000"]').waitFor();
	const gap = await workspace.evaluate(() => {
		const numEl = [...document.querySelectorAll(".code-workspace .cm-lineNumbers .cm-gutterElement")].find(el => el.textContent?.trim() === "1000");
		const lineEl = document.querySelector('.code-workspace .cm-line[data-line="1000"]');
		const number = document.createRange();
		number.selectNodeContents(numEl);
		return lineEl.getBoundingClientRect().left - number.getBoundingClientRect().right;
	});
	assert(gap >= 10, `four-digit line numbers must not overlap code at 200% (gap=${gap})`);
	await workspace.locator(".cm-scroller").evaluate(el => { el.scrollTop = 0; });
	await workspace.getByRole("button", { name: "Read only", exact: true }).click();
	await workspace.locator(".fp-editor-readonly").waitFor();
	assert.deepEqual(await checkGeometry(), zoomed);
	await workspace.getByRole("button", { name: "Edit", exact: true }).click();
	await editor.fill("draft");
	await page.setViewportSize({ width: 320, height: 640 });
	await more.locator("summary").click();
	await more.getByRole("combobox", { name: "Code file colors" }).waitFor();
	assert(await more.locator(".fp-more-actions").evaluate(el => {
		const rect = el.getBoundingClientRect();
		return rect.left >= 0 && rect.right <= innerWidth && el.scrollWidth <= el.clientWidth;
	}), "English file actions must fit next to the save button at 320px");
	assert.deepEqual(errors, []);
	console.log("PASS code workspace: five themes, overrides, syntax contrast, line geometry, nested files, drafts, search and mobile drawer");
} finally {
	await browser?.close();
	await server?.stop();
	rmSync(root, { recursive: true, force: true, maxRetries: 10 });
}
