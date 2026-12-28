import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright-core";
import { CHROME_PATH } from "./lib/chrome.mjs";
import { profileEnv } from "./lib/fixture-env.mjs";
import { startIsolatedHarness } from "./lib/isolated-server.mjs";

const root = mkdtempSync(join(tmpdir(), "lite-ide-download-"));
const cwd = join(root, "workspace");
mkdirSync(cwd, { recursive: true });
const name = "报告.zip";
const bytes = Buffer.from("PK\u0003\u0004\0zipcontent-测试内容");
writeFileSync(join(cwd, name), bytes);

let server;
let browser;
try {
	server = await startIsolatedHarness({ env: { LITE_IDE_CWD: cwd, ...profileEnv(join(root, "data")) } });
	browser = await chromium.launch({ executablePath: CHROME_PATH, headless: true });
	const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, acceptDownloads: true });
	const page = await context.newPage();
	await page.addInitScript(() => localStorage.setItem("lite-ide:lang", "en"));
	await page.goto(`http://127.0.0.1:${server.port}/`, { waitUntil: "networkidle" });
	await page.waitForSelector(".file-name");
	await page.locator(".file-name", { hasText: name }).click();

	const option = page.locator(".fp-more-actions").getByRole("button", { name: /Download/ });
	const menu = page.locator(".fp-more summary");
	await page.evaluate(() => {
		window.showSaveFilePicker = async ({ suggestedName }) => ({
			createWritable: async () => ({
				async write(blob) { window.captured = { suggestedName, bytes: [...new Uint8Array(await blob.arrayBuffer())] }; },
				async close() { window.saved = true; },
			}),
		});
	});
	await menu.click();
	await option.click();
	await page.waitForFunction(() => window.saved);
	assert.deepEqual(await page.evaluate(() => window.captured), { suggestedName: name, bytes: [...bytes] });
	await page.evaluate(() => { window.showSaveFilePicker = undefined; });
	await menu.click();
	const [download] = await Promise.all([
		page.waitForEvent("download"),
		option.click(),
	]);
	assert.equal(await download.failure(), null);
	assert.equal(download.suggestedFilename(), name);
	assert.deepEqual(await readFile(await download.path()), bytes);
	console.log("PASS browser download preserved Unicode filename and binary bytes");
} finally {
	await browser?.close();
	await server?.stop();
	rmSync(root, { recursive: true, force: true });
}
