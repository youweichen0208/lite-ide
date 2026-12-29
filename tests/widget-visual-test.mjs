import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright-core";
import { CHROME_PATH } from "./lib/chrome.mjs";
import { startIsolatedHarness } from "./lib/isolated-server.mjs";
import { profileEnv } from "./lib/fixture-env.mjs";

const root = mkdtempSync(join(tmpdir(), "lite-widget-visual-"));
const cwd = join(root, "project");
mkdirSync(cwd);
const shots = process.env.PI_IDE_SHOT_DIR ?? "tests/scratch/widgets-visual";
mkdirSync(shots, { recursive: true });
let server;
let browser;

try {
	server = await startIsolatedHarness({ env: { LITE_IDE_CWD: cwd, ...profileEnv(join(root, "data")) } });
	browser = await chromium.launch({ executablePath: CHROME_PATH });
	const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, reducedMotion: "reduce" });
	page.setDefaultTimeout(15_000);
	await page.goto(`http://127.0.0.1:${server.port}`);
	await page.locator(".conn-dot.ok").first().waitFor({ state: "attached" });
	await page.locator(".footer-widgets-btn").click();
	await page.locator(".widget-new-html summary").click();
	await page.locator(".widget-new-html input").fill("Responsive Widget");
	await page.locator(".widget-new-html textarea").fill(`<style>body{font:16px system-ui;padding:24px;background:Canvas;color:CanvasText}section{border:1px solid GrayText;border-radius:12px;padding:24px}</style><section><h1>Widget canvas</h1><p>Responsive sandbox content</p><button>Action</button></section>`);
	await page.locator(".widget-new-html button[type=submit]").click();
	await page.frameLocator(".widget-frame").locator("section").waitFor();
	assert.equal(await page.locator(".widget-new-html").evaluate(element => element.open), false);

	for (const theme of ["warm", "graphite"]) {
		await page.evaluate(themeName => {
			localStorage.setItem("lite-ide:theme", themeName);
			localStorage.setItem("lite-ide:theme-follow", "0");
			window.dispatchEvent(new StorageEvent("storage", { key: "lite-ide:theme" }));
		}, theme);
		await page.waitForTimeout(100);
		assert.equal(await page.locator("html").getAttribute("data-theme"), theme);
		for (const width of [1440, 1180, 768]) {
			await page.setViewportSize({ width, height: 900 });
			await page.waitForTimeout(120);
			const geometry = await page.evaluate(() => {
				const studio = document.querySelector(".widget-studio").getBoundingClientRect();
				const canvas = document.querySelector(".widget-canvas-area").getBoundingClientRect();
				const agent = document.querySelector(".widget-agent-panel").getBoundingClientRect();
				return {
					viewport: innerWidth,
					pageWidth: document.documentElement.scrollWidth,
					studio: { x: studio.x, width: studio.width, height: studio.height },
					canvasWidth: canvas.width,
					agentWidth: agent.width,
				};
			});
			assert(geometry.pageWidth <= width, `horizontal overflow at ${width}/${theme}: ${JSON.stringify(geometry)}`);
			assert(geometry.studio.width > 300 && geometry.studio.height > 400, `Studio collapsed at ${width}/${theme}`);
			assert(geometry.canvasWidth > 200, `canvas collapsed at ${width}/${theme}: ${geometry.canvasWidth}`);
			assert(geometry.agentWidth >= 270, `agent collapsed at ${width}/${theme}: ${geometry.agentWidth}`);
			await page.screenshot({ path: join(shots, `widget-${width}-${theme}.png`), fullPage: true });
		}
	}
	console.log(`PASS Widget visual geometry at 1440/1180/768 in light and dark themes; screenshots: ${shots}`);
} finally {
	await browser?.close();
	await server?.stop();
	rmSync(root, { recursive: true, force: true });
}
