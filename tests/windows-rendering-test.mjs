/** Native Electron desktop rendering and layout smoke test for Lite IDE. */
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { _electron as electron } from "playwright-core";
import { testEnv } from "./lib/test-env.mjs";
import { workspaceFixture } from "./lib/workbench-navigation.mjs";

const testTemp = process.platform === "win32" ? (process.env.RUNNER_TEMP || tmpdir()) : "/tmp";
const base = mkdtempSync(join(testTemp, "r-"));
const cwd = join(base, "project");
const output = resolve(process.env.LITE_IDE_RENDER_OUTPUT || "tests/scratch/rendering");
mkdirSync(cwd, { recursive: true });
mkdirSync(output, { recursive: true });
writeFileSync(join(cwd, "README.md"), "# Lite IDE Desktop Rendering\n\n中文与 English 混排渲染验收。\n");
writeFileSync(join(cwd, "app.ts"), "export function greet(name: string): string {\n\treturn `hello ${name}`;\n}\n");
const dropPath = join(cwd, "drop target's.md");
writeFileSync(dropPath, "# Electron terminal drop target\n");

let app;
try {
	const scales = process.platform === "win32" ? [1, 1.25] : [1];
	for (const scale of scales) {
		const executablePath = process.argv[2] ? resolve(process.argv[2]) : undefined;
		app = await electron.launch({
			...(executablePath ? { executablePath } : {}),
			args: [
				...(executablePath ? [] : ["."]),
				`--force-device-scale-factor=${scale}`,
				`--user-data-dir=${join(base, `profile-${scale}`)}`,
			],
			env: {
				...testEnv(),
				...workspaceFixture(join(base, `data-${scale}`), [cwd]),
				HOME: base,
				USERPROFILE: base,
				LITE_IDE_CWD: cwd,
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
		const terminalLists = [];
		const terminalResizes = [];
		page.on("websocket", socket => {
			socket.on("framereceived", ({ payload }) => {
				const msg = JSON.parse(String(payload));
				if (msg.type === "terminal_list") terminalLists.push(msg);
			});
			socket.on("framesent", ({ payload }) => {
				const msg = JSON.parse(String(payload));
				if (msg.type === "terminal_resize") terminalResizes.push(msg);
			});
		});
		await page.reload();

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
			const dropOutput = `DROP_OK:${dropPath}`;
			const terminalResizer = page.locator(".ide-terminal-resizer");
			await terminalResizer.focus();
			await page.keyboard.press("Home");
			for (let i = 0; i < 19; i++) await page.keyboard.press("ArrowLeft");
			for (let i = 0; i < 100 && !terminalResizes.some(msg => msg.cols > dropOutput.length); i++) await sleep(20);
			assert(terminalResizes.some(msg => msg.cols > dropOutput.length), "Electron terminal must be wide enough for an exact DROP_OK line");
			for (let i = 0; i < 100 && !terminalLists.some(msg => msg.terminals.length > 0 && msg.terminals.every(item => item.pathStyle)); i++) {
				await sleep(20);
			}
			assert(terminalLists.some(msg => msg.terminals.length > 0 && msg.terminals.every(item => item.pathStyle)),
				"Electron terminal_list must expose pathStyle before a drop");

			await page.evaluate(() => {
				const input = document.createElement("input");
				input.id = "terminal-drop-test-file";
				input.type = "file";
				input.hidden = true;
				document.body.append(input);
			});
			const fileInput = page.locator("#terminal-drop-test-file");
			await fileInput.setInputFiles(dropPath);
			await page.locator(".snowy-terminal-pane .xterm-helper-textarea").focus();
			await page.keyboard.type("node -p \"'DROP_OK:' + process.argv[1]\" ");
			await page.locator(".snowy-terminal-pane .term-xterm").evaluate((host) => {
				const input = document.querySelector("#terminal-drop-test-file");
				const dataTransfer = new DataTransfer();
				for (const file of input.files) dataTransfer.items.add(file);
				host.dispatchEvent(new DragEvent("dragover", { bubbles: true, cancelable: true, dataTransfer }));
				host.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer }));
			});
			await fileInput.evaluate(input => input.remove());
			await sleep(200);
			const terminalLines = await page.locator(".snowy-terminal-pane .term-xterm").evaluate(host => host.__xtermLines?.() ?? []);
			assert(!terminalLines.includes(dropOutput), "Electron drop must not execute the command before manual Enter");
			await page.keyboard.press("Enter");
			await page.waitForFunction(expected => document.querySelector(".snowy-terminal-pane .term-xterm")?.__xtermLines?.().includes(expected), dropOutput);
			await terminalResizer.focus();
			await page.keyboard.press("End");
			await page.waitForFunction(() => document.querySelector(".ide-terminal-resizer")?.getAttribute("aria-valuenow") === "320");
			for (let width = 344; width <= 440; width += 24) {
				await page.keyboard.press("ArrowLeft");
				await page.waitForFunction(expected => document.querySelector(".ide-terminal-resizer")?.getAttribute("aria-valuenow") === String(expected), width);
			}
		}

		const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
		assert(overflow <= 1, `Desktop horizontal overflow at scale ${scale}: ${overflow}`);

		if (process.platform === "darwin") {
			assert.equal(await page.locator(".desktop-window-controls").count(), 0, "macOS uses native traffic lights instead of custom controls");
			const clearanceTarget = innerWidth >= 1180
				? page.locator(".winc-left-header .project-panel-toggle")
				: page.locator(".ide-topbar .project-panel-toggle");
			const box = await clearanceTarget.boundingBox();
			assert(box && box.x >= 80, `macOS traffic-light clearance failed (innerWidth=${innerWidth}): x=${box?.x}`);
		} else {
			const controls = page.locator(".desktop-window-controls");
			await controls.waitFor({ state: "visible" });
			const controlsBox = await controls.boundingBox();
			assert(controlsBox && controlsBox.width >= 68 && controlsBox.height >= 24, `Desktop window controls missing or collapsed: ${JSON.stringify(controlsBox)}`);
			for (const selector of [".desktop-window-close", ".desktop-window-minimize", ".desktop-window-zoom"]) {
				const btn = controls.locator(selector);
				await btn.waitFor({ state: "visible" });
				const btnBox = await btn.boundingBox();
				assert(btnBox && btnBox.width >= 20 && btnBox.height >= 24, `Window control button ${selector} missing: ${JSON.stringify(btnBox)}`);
			}
			if (process.platform === "win32") {
				const clearanceTarget = innerWidth >= 1180
					? page.locator(".winc-left-header .project-panel-toggle")
					: page.locator(".ide-topbar .project-panel-toggle");
				const toggleBox = await clearanceTarget.boundingBox();
				assert(toggleBox && controlsBox.x + controlsBox.width <= toggleBox.x + 1,
					`Windows window controls overlap sidebar toggle (controlsRight=${controlsBox.x + controlsBox.width}, toggleX=${toggleBox?.x})`);
				const zoomBtn = controls.locator(".desktop-window-zoom");
				const beforePressed = await zoomBtn.getAttribute("aria-pressed");
				await zoomBtn.click();
				await page.waitForFunction(
					prev => document.querySelector(".desktop-window-zoom")?.getAttribute("aria-pressed") !== prev,
					beforePressed,
				);
				await zoomBtn.click();
				await page.waitForFunction(
					expected => document.querySelector(".desktop-window-zoom")?.getAttribute("aria-pressed") === expected,
					beforePressed,
				);
			}
		}

		for (const theme of ["warm", "graphite"]) {
			await page.evaluate((t) => {
				localStorage.setItem("lite-ide:theme", t);
				window.dispatchEvent(new StorageEvent("storage", { key: "lite-ide:theme" }));
			}, theme);
			await sleep(150);
			await page.screenshot({ path: join(output, `${process.platform}-scale${scale}-${theme}.png`) });
		}

		await page.locator(".footer-widgets-btn").click();
		await page.locator(".widget-new-html summary").click();
		await page.locator(".widget-new-html input").fill("Electron Widget");
		await page.locator(".widget-new-html textarea").fill(`<button id="counter" style="margin:24px;padding:12px">Clicked 0</button><script>const button=document.querySelector('#counter');lite.state.watch(state=>button.textContent='Clicked '+(state.clicks||0));button.onclick=()=>lite.state.change(draft=>draft.clicks=(draft.clicks||0)+1);</script>`);
		await page.locator(".widget-new-html button[type=submit]").click();
		const widgetButton = page.frameLocator(".widget-frame").locator("#counter");
		await widgetButton.waitFor();
		await widgetButton.click();
		await widgetButton.filter({ hasText: "Clicked 1" }).waitFor();
		assert.equal(await widgetButton.textContent(), "Clicked 1");
		const electronWidgetFrame = page.frames().find(frame => frame !== page.mainFrame());
		assert(electronWidgetFrame, "Electron widget frame exists");
		assert.equal(await electronWidgetFrame.evaluate(() => location.origin), "null");
		await page.screenshot({ path: join(output, `${process.platform}-scale${scale}-widget.png`) });
		await page.locator(".winc-tab.is-widget .winc-tab-close").click();
		await page.locator(".cm-editor").waitFor();

		assert.deepEqual(pageErrors, [], `Unexpected desktop page errors: ${pageErrors.join("; ")}`);
		await app.close();
		app = null;
	}
	console.log(`PASS native Electron rendering (${process.platform}, scales=${scales.join(",")})`);
} finally {
	try { await app?.close(); } catch { /* ignore */ }
	try { rmSync(base, { recursive: true, force: true, maxRetries: 15, retryDelay: 200 }); } catch { /* Windows temp dir cleanup best-effort */ }
}
