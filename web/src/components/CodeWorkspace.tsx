import { memo, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { FiCode, FiFolder, FiSearch } from "react-icons/fi";
import { APPEARANCE_EVENT, getSceneMode } from "../appearance";
import { useT } from "../i18n";
import { THEME_CHANGE_EVENT } from "../theme";
import { makeEmptyCanvasSnow } from "../winter-art";
import type { PreviewFile } from "./FilePreview";

/** Calm, low-contrast falling snowdots + slim wavy snowdrift along the empty editor canvas. */
const WinterEmptyBackdrop = memo(function WinterEmptyBackdrop() {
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
		const host = canvas.parentElement;
		if (!host) return;
		const doc = canvas.ownerDocument;
		const view = doc.defaultView ?? window;
		const reduce = view.matchMedia("(prefers-reduced-motion: reduce)");
		let frame = 0, last = 0, elapsed = 0, visible = true;
		let render: ((seconds: number) => void) | undefined;

		const animate = (now: number) => {
			if (now - last >= 1000 / 24 - 1) {
				if (last) elapsed += Math.min(120, now - last) / 1000;
				last = now;
				render?.(elapsed);
			}
			frame = view.requestAnimationFrame(animate);
		};
		const sync = () => {
			view.cancelAnimationFrame(frame);
			last = 0;
			if (reduce.matches && elapsed > 0) {
				elapsed = 0;
				render?.(elapsed);
			}
			if (visible && render && !doc.hidden && !reduce.matches && mode === "auto") {
				frame = view.requestAnimationFrame(animate);
			}
		};
		const setup = () => {
			const width = host.clientWidth;
			const height = host.clientHeight;
			if (!width || !height) { render = undefined; sync(); return; }
			const dpr = Math.min(2, view.devicePixelRatio || 1);
			canvas.width = Math.round(width * dpr);
			canvas.height = Math.round(height * dpr);
			const ctx = canvas.getContext("2d");
			if (!ctx) return;
			ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
			const styles = view.getComputedStyle(host);
			render = makeEmptyCanvasSnow(ctx, width, height, {
				ink: styles.getPropertyValue("--winter-ice").trim(),
				glow: styles.getPropertyValue("--winter-snow").trim(),
				twig: styles.getPropertyValue("--winter-pine").trim(),
				powder: styles.getPropertyValue("--winter-powder").trim(),
				drift: styles.getPropertyValue("--winter-drift").trim(),
				frost: styles.getPropertyValue("--winter-frost").trim(),
			});
			render(elapsed);
			sync();
		};

		const ro = new ResizeObserver(setup);
		const io = new IntersectionObserver(([entry]) => { visible = entry.isIntersecting; sync(); });
		const mo = new MutationObserver(setup);
		ro.observe(host);
		io.observe(canvas);
		mo.observe(doc.documentElement, { attributes: true, attributeFilter: ["data-theme", "data-appearance"] });
		doc.addEventListener("visibilitychange", sync);
		reduce.addEventListener("change", sync);
		window.addEventListener(THEME_CHANGE_EVENT, setup);
		view.addEventListener("resize", setup);
		setup();
		return () => {
			view.cancelAnimationFrame(frame);
			ro.disconnect();
			io.disconnect();
			mo.disconnect();
			doc.removeEventListener("visibilitychange", sync);
			reduce.removeEventListener("change", sync);
			window.removeEventListener(THEME_CHANGE_EVENT, setup);
			view.removeEventListener("resize", setup);
		};
	}, [mode]);

	if (mode === "off") return null;
	return <canvas ref={canvasRef} className="code-empty-snow-canvas" aria-hidden="true" />;
});

export function CodeWorkspace({
	file,
	children,
	filesDocked,
	onOpenFiles,
	onSearchFiles,
}: {
	file: PreviewFile | null;
	children: ReactNode;
	filesDocked: boolean;
	onOpenFiles: () => void;
	onSearchFiles: () => void;
}) {
	const t = useT();
	const root = useRef<HTMLElement>(null);

	const mac = /Mac|iPhone|iPad/.test(navigator.platform);
	const modKey = mac ? "⌘" : "Ctrl";
	const altKey = mac ? "⌥" : "Alt";

	return (
		<section
			ref={root}
			className="code-workspace design-workspace"
			aria-label={t("codeWorkspaceTitle")}
			onPointerDownCapture={event => {
				const menu = event.currentTarget.querySelector<HTMLDetailsElement>(".fp-more[open]");
				if (menu && !menu.contains(event.target as Node)) menu.open = false;
			}}
			onKeyDown={event => {
				if (event.key !== "Escape" || event.defaultPrevented || event.nativeEvent.isComposing) return;
				const menu = event.currentTarget.querySelector<HTMLDetailsElement>(".fp-more[open]");
				if (menu) {
					event.preventDefault();
					menu.open = false;
					menu.querySelector("summary")?.focus({ preventScroll: true });
				}
			}}
		>
			<div className="code-workspace-document">
				{file ? children : (
					<div className="code-workspace-empty" role="status">
						<WinterEmptyBackdrop />
						<div className="code-empty-card">
							<div className="code-empty-emblem" aria-hidden="true">
								<FiCode className="code-empty-icon" />
							</div>
							<div className="code-empty-copy">
								<h2>{t("codeEmptyTitle")}</h2>
								<p>{t("codeEmptyHint")}</p>
							</div>
							<div className="code-empty-actions">
								<button type="button" className="code-empty-search" onClick={onSearchFiles}>
									<FiSearch className="code-empty-search-icon" aria-hidden="true" />
									<span className="code-empty-search-label">{t("codeEmptySearchPlaceholder")}</span>
									<span className="code-empty-keys" aria-hidden="true">
										<kbd>{modKey}</kbd>
										<kbd>P</kbd>
									</span>
								</button>
								{!filesDocked && (
									<button type="button" className="code-empty-secondary" onClick={onOpenFiles}>
										<FiFolder aria-hidden="true" />
										<span>{t("codeEmptyOpenFiles")}</span>
									</button>
								)}
							</div>
							<dl className="code-empty-shortcuts" aria-label={t("codeEmptyTitle")}>
								<div className="code-empty-shortcut-row">
									<dt>{t("codeEmptyShortcutDef")}</dt>
									<dd>
										<kbd>F12</kbd>
										<span className="code-empty-key-sep">/</span>
										<kbd>{modKey}</kbd>
										<kbd>{t("codeEmptyClickKey")}</kbd>
									</dd>
								</div>
								<div className="code-empty-shortcut-row">
									<dt>{t("codeEmptyShortcutRefs")}</dt>
									<dd>
										<kbd>{mac ? "⇧" : "Shift"}</kbd>
										<kbd>F12</kbd>
									</dd>
								</div>
								<div className="code-empty-shortcut-row">
									<dt>{t("codeEmptyShortcutSidebar")}</dt>
									<dd>
										<kbd>{modKey}</kbd>
										<kbd>B</kbd>
									</dd>
								</div>
								<div className="code-empty-shortcut-row">
									<dt>{t("codeEmptyShortcutHistory")}</dt>
									<dd>
										<kbd>{altKey}</kbd>
										<kbd>←</kbd>
										<kbd>→</kbd>
									</dd>
								</div>
							</dl>
						</div>
					</div>
				)}
			</div>
		</section>
	);
}
