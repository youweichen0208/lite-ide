/** Native Electron desktop rendering and layout smoke test for Lite IDE. */
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { _electron as electron } from "playwright-core";
import { fixtureDataDir } from "./lib/fixture-env.mjs";
import { testEnv } from "./lib/test-env.mjs";

const base = mkdtempSync(join(tmpdir(), "lite-ide-rendering-"));
const cwd = join(base, "project");
const output = resolve(process.env.LITE_IDE_RENDER_OUTPUT || "tests/scratch/rendering");
mkdirSync(cwd, { recursive: true });
mkdirSync(output, { recursive: true });
writeFileSync(join(cwd, "README.md"), "# Lite IDE Desktop Rendering\n\n中文与 English 混排渲染验收。\n");
writeFileSync(join(cwd, "app.ts"), "export function greet(name: string): string {\n\treturn `hello ${name}`;\n}\n");

let app;
try {
	const scales = process.platform === "win32" ? [1, 1.25] : [1];
	for (const scale of scales) {
		const executablePath = process.argv[2] ? resolve(process.argv[2]) : undefined;
		const dataDir = fixtureDataDir(join(base, `data-${scale}`));
		app = await electron.launch({
			...(executablePath ? { executablePath } : {}),
			args: [
				...(executablePath ? [] : ["."]),
				`--force-device-scale-factor=${scale}`,
				`--user-data-dir=${join(base, `profile-${scale}`)}`,
			],
			env: {
				...testEnv(),
				HOME: base,
				USERPROFILE: base,
				LITE_IDE_CWD: cwd,
				LITE_IDE_DATA_DIR: dataDir,
			},
		});

		let page;
		for (let i = 0; i < 200; i++) {
			page = app.windows().find((p) => p.url().startsWith("http://127.0.0.1:"));
			if (page) break;
			await sleep(100);
		}
		assert(page, "Lite IDE desktop window started");
		page.setDefaultTimeout(20000);

		const pageErrors = [];
		page.on("pageerror", (err) => pageErrors.push(err.message));

		await page.locator(".ide-workbench-root").waitFor();
		await page.locator(".ide-shell").waitFor();

		const hasDesktopClass = await page.evaluate(() => document.documentElement.classList.contains("lite-desktop"));
		assert.equal(hasDesktopClass, true, "Desktop window must set lite-desktop class");

		const title = await page.title();
		assert.equal(title, "Lite IDE");

		// On narrow virtual displays (e.g. 1024x768 Windows CI runners), the left sidebar starts collapsed in overlay mode.
		const fileRow = page.locator(".panel-files .file-name", { hasText: "app.ts" });
		if (!(await fileRow.isVisible().catch(() => false))) {
			const toggle = page.locator(".ide-topbar .project-panel-toggle");
			if (await toggle.isVisible().catch(() => false)) await toggle.click();
		}
		await fileRow.waitFor();
		await fileRow.click();
		await page.locator(".cm-editor").waitFor();
		const innerWidth = await page.evaluate(() => window.innerWidth);
		if (innerWidth >= 900) {
			await page.locator(".snowy-terminal-pane .xterm-screen").waitFor();
		}

		const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
		assert(overflow <= 1, `Desktop horizontal overflow at scale ${scale}: ${overflow}`);

		if (process.platform === "darwin") {
			const clearanceTarget = innerWidth >= 1180
				? page.locator(".winc-left-header .project-panel-toggle")
				: page.locator(".ide-topbar .project-panel-toggle");
			const box = await clearanceTarget.boundingBox();
			assert(box && box.x >= 80, `macOS traffic-light clearance failed (innerWidth=${innerWidth}): x=${box?.x}`);
		}

		for (const theme of ["warm", "graphite"]) {
			await page.evaluate((t) => {
				localStorage.setItem("lite-ide:theme", t);
				window.dispatchEvent(new StorageEvent("storage", { key: "lite-ide:theme" }));
			}, theme);
			await sleep(150);
			await page.screenshot({ path: join(output, `${process.platform}-scale${scale}-${theme}.png`) });
		}

		assert.deepEqual(pageErrors, [], `Unexpected desktop page errors: ${pageErrors.join("; ")}`);
		await app.close();
		app = null;
	}
	console.log(`PASS native Electron rendering (${process.platform}, scales=${scales.join(",")})`);
} finally {
	try { await app?.close(); } catch { /* ignore */ }
	try { rmSync(base, { recursive: true, force: true, maxRetries: 15, retryDelay: 200 }); } catch { /* Windows temp dir cleanup best-effort */ }
}
