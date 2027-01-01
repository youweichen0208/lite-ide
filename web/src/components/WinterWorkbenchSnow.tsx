import { memo, useEffect, useLayoutEffect, useRef, useState } from "react";
import { APPEARANCE_EVENT, getSceneMode } from "../appearance";
import { THEME_CHANGE_EVENT } from "../theme";
import { makeWorkbenchSnow, type IslandSnowRect, type WorkbenchSnowLayout } from "../winter-art";

function collectWorkbenchSnowLayout(doc: Document): WorkbenchSnowLayout {
	const islands: IslandSnowRect[] = [];
	let editorRect: WorkbenchSnowLayout["editorRect"] = null;

	const addRect = (selector: string, kind: IslandSnowRect["kind"]) => {
		const el = doc.querySelector<HTMLElement>(selector);
		if (!el) return;
		const r = el.getBoundingClientRect();
		if (r.width < 48 || r.height < 48) return;
		const rect: IslandSnowRect = { x: r.left, y: r.top, width: r.width, height: r.height, kind };
		islands.push(rect);
		if (kind === "editor") {
			editorRect = { x: r.left, y: r.top, width: r.width, height: r.height };
		}
	};

	addRect(".ide-shell > .drawer-left:not([data-fluid-drawer='overlay']) .winc-left-card", "sidebar");
	addRect(".ide-shell .ide-body > .workbench-stage > .workbench-stage-primary", "editor");
	addRect(".ide-shell .ide-body > .workbench-stage > .py-run-panel", "console");

	return { islands, editorRect };
}

/** Ambient whole-workbench snowfall + delicate snowdrift roofs resting atop the floating IDE islands.
 *  Respects Settings scene mode ("auto" / "static" / "off") and prefers-reduced-motion. */
export const WinterWorkbenchSnow = memo(function WinterWorkbenchSnow() {
	const canvasRef = useRef<HTMLCanvasElement>(null);
	const [mode, setMode] = useState(getSceneMode);

	useEffect(() => {
		const sync = () => setMode(getSceneMode());
		window.addEventListener(APPEARANCE_EVENT, sync);
		return () => window.removeEventListener(APPEARANCE_EVENT, sync);
	}, []);

	useLayoutEffect(() => {
		const canvas = canvasRef.current;
		if (!canvas || mode === "off") return;
		const doc = canvas.ownerDocument;
		const view = doc.defaultView ?? window;
		const reduce = view.matchMedia("(prefers-reduced-motion: reduce)");

		let frame = 0;
		let last = 0;
		let elapsed = 0;
		let render: ((seconds: number) => void) | undefined;
		let layoutCache: WorkbenchSnowLayout = { islands: [], editorRect: null };
		let layoutRaf = 0;

		const refreshLayout = () => {
			layoutCache = collectWorkbenchSnowLayout(doc);
			if (render && (mode !== "auto" || reduce.matches)) {
				render(elapsed);
			}
		};

		const scheduleLayoutRefresh = () => {
			if (layoutRaf) return;
			layoutRaf = view.requestAnimationFrame(() => {
				layoutRaf = 0;
				refreshLayout();
			});
		};

		const animate = (now: number) => {
			if (now - last >= 1000 / 15 - 1) {
				if (last) elapsed += Math.min(120, now - last) / 1000;
				last = now;
				render?.(elapsed);
			}
			frame = view.requestAnimationFrame(animate);
		};

		let focused = doc.hasFocus();
		const syncLoop = () => {
			view.cancelAnimationFrame(frame);
			last = 0;
			if (reduce.matches && elapsed > 0) {
				elapsed = 0;
				render?.(elapsed);
			}
			if (render && focused && !doc.hidden && !reduce.matches && mode === "auto") {
				frame = view.requestAnimationFrame(animate);
			}
		};
		const onFocus = () => { focused = true; syncLoop(); };
		const onBlur = () => { focused = false; syncLoop(); };

		const setup = () => {
			const width = view.innerWidth;
			const height = view.innerHeight;
			if (!width || !height) {
				render = undefined;
				syncLoop();
				return;
			}
			// Soft ambient snowflakes look identical at 1x while cutting full-viewport GPU IOSurface memory by 4x.
			const dpr = 1;
			canvas.width = Math.round(width * dpr);
			canvas.height = Math.round(height * dpr);
			const ctx = canvas.getContext("2d");
			if (!ctx) return;
			ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

			const styles = view.getComputedStyle(doc.documentElement);
			const palette = {
				ink: styles.getPropertyValue("--winter-ice").trim(),
				glow: styles.getPropertyValue("--winter-snow").trim(),
				twig: styles.getPropertyValue("--winter-pine").trim(),
				powder: styles.getPropertyValue("--winter-powder").trim(),
				drift: styles.getPropertyValue("--winter-drift").trim(),
				frost: styles.getPropertyValue("--winter-frost").trim(),
			};
			if (!palette.ink || !palette.frost) {
				render = undefined;
				syncLoop();
				return;
			}
			const dark = doc.documentElement.getAttribute("data-appearance") === "dark";
			layoutCache = collectWorkbenchSnowLayout(doc);
			render = makeWorkbenchSnow(ctx, width, height, palette, dark, () => layoutCache);
			render(elapsed);
			syncLoop();
		};

		const themeObserver = new MutationObserver(setup);
		themeObserver.observe(doc.documentElement, {
			attributes: true,
			attributeFilter: ["data-theme", "data-appearance"],
		});

		const shellResize = new ResizeObserver(scheduleLayoutRefresh);
		const observeEl = (selector: string) => {
			const el = doc.querySelector<HTMLElement>(selector);
			if (el) shellResize.observe(el);
			return el;
		};
		const drawerLeft = observeEl(".ide-shell > .drawer-left");
		const stage = observeEl(".ide-shell .ide-body > .workbench-stage");
		observeEl(".ide-shell .sidebar-files-section");
		observeEl(".ide-shell .ide-body > .workbench-stage > .workbench-stage-primary");

		const layoutMutation = new MutationObserver(scheduleLayoutRefresh);
		if (stage) {
			layoutMutation.observe(stage, { childList: true });
		}
		if (drawerLeft) {
			layoutMutation.observe(drawerLeft, { attributes: true, attributeFilter: ["class", "data-fluid-drawer"] });
		}

		doc.addEventListener("visibilitychange", syncLoop);
		view.addEventListener("focus", onFocus);
		view.addEventListener("blur", onBlur);
		reduce.addEventListener("change", syncLoop);
		window.addEventListener(THEME_CHANGE_EVENT, setup);
		view.addEventListener("resize", setup);
		setup();

		return () => {
			view.cancelAnimationFrame(frame);
			if (layoutRaf) view.cancelAnimationFrame(layoutRaf);
			themeObserver.disconnect();
			shellResize.disconnect();
			layoutMutation.disconnect();
			doc.removeEventListener("visibilitychange", syncLoop);
			view.removeEventListener("focus", onFocus);
			view.removeEventListener("blur", onBlur);
			reduce.removeEventListener("change", syncLoop);
			window.removeEventListener(THEME_CHANGE_EVENT, setup);
			view.removeEventListener("resize", setup);
		};
	}, [mode]);

	if (mode === "off") return null;
	return <canvas ref={canvasRef} className="winter-workbench-snow" aria-hidden="true" />;
});
