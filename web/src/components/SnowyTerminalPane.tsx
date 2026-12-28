import { type CSSProperties, memo, useEffect, useLayoutEffect, useRef, useState } from "react";
import { FiTerminal } from "react-icons/fi";
import { APPEARANCE_EVENT, getSceneMode } from "../appearance";
import { THEME_CHANGE_EVENT } from "../theme";
import { makeWinterScene, SNOW_CAP_SKY } from "../winter-art";
import { randomUuid } from "../uuid";
import { useT } from "../i18n";
import type { ClientMessage } from "../types";
import type { TerminalMeta, WorkbenchState } from "../use-workbench";
import { TermXterm } from "./TermXterm";

function prepareCanvas(canvas: HTMLCanvasElement, width: number, height: number, dpr: number) {
	canvas.width = Math.round(width * dpr);
	canvas.height = Math.round(height * dpr);
	const ctx = canvas.getContext("2d");
	ctx?.scale(dpr, dpr);
	return ctx;
}

/** Pixel-art winter snowfall, snowdrift ridge, pine trees, and crystalline corner frost
 *  framing the terminal card (inspired by the winter snow theme, zero Pi branding). */
const SnowyTerminalScene = memo(function SnowyTerminalScene() {
	const host = useRef<HTMLDivElement>(null);
	const [mode, setMode] = useState(getSceneMode);

	useEffect(() => {
		const sync = () => setMode(getSceneMode());
		window.addEventListener(APPEARANCE_EVENT, sync);
		return () => window.removeEventListener(APPEARANCE_EVENT, sync);
	}, []);

	useLayoutEffect(() => {
		const el = host.current;
		if (!el || mode === "off") return;
		const [rim, sky] = el.querySelectorAll("canvas");
		const doc = el.ownerDocument;
		const view = doc.defaultView ?? window;
		const reduce = view.matchMedia("(prefers-reduced-motion: reduce)");
		let frame = 0, last = 0, elapsed = 0, visible = false;
		let drift: ((seconds: number) => void) | undefined;

		const animate = (now: number) => {
			if (now - last >= 1000 / 30 - 1) {
				if (last) elapsed += Math.min(100, now - last) / 1000;
				last = now;
				drift?.(elapsed);
			}
			frame = view.requestAnimationFrame(animate);
		};
		const sync = () => {
			view.cancelAnimationFrame(frame);
			last = 0;
			if (reduce.matches && elapsed > 0) {
				elapsed = 0;
				drift?.(elapsed);
			}
			if (visible && drift && !doc.hidden && !reduce.matches && mode === "auto") {
				frame = view.requestAnimationFrame(animate);
			}
		};
		const draw = () => {
			const width = el.clientWidth, height = el.clientHeight;
			const dpr = Math.min(2, view.devicePixelRatio);
			if (!width || !height) { drift = undefined; sync(); return; }
			const styles = view.getComputedStyle(el);
			const surface = prepareCanvas(rim, width, height + SNOW_CAP_SKY, dpr);
			const air = prepareCanvas(sky, width, SNOW_CAP_SKY, dpr);
			if (surface && air) {
				drift = makeWinterScene(surface, air, width, height, {
					ink: styles.getPropertyValue("--winter-ice").trim(),
					glow: styles.getPropertyValue("--winter-snow").trim(),
					twig: styles.getPropertyValue("--winter-pine").trim(),
					powder: styles.getPropertyValue("--winter-powder").trim(),
					drift: styles.getPropertyValue("--winter-drift").trim(),
					frost: styles.getPropertyValue("--winter-frost").trim(),
				});
				drift(elapsed);
			}
			sync();
		};
		const size = new ResizeObserver(draw);
		const intersection = new IntersectionObserver(([entry]) => { visible = entry.isIntersecting; sync(); });
		const themeObserver = new MutationObserver(draw);
		themeObserver.observe(doc.documentElement, { attributes: true, attributeFilter: ["data-theme", "data-appearance"] });
		size.observe(el);
		intersection.observe(sky);
		doc.addEventListener("visibilitychange", sync);
		reduce.addEventListener("change", sync);
		window.addEventListener(THEME_CHANGE_EVENT, draw);
		view.addEventListener("resize", draw);
		return () => {
			view.cancelAnimationFrame(frame);
			themeObserver.disconnect();
			size.disconnect();
			intersection.disconnect();
			doc.removeEventListener("visibilitychange", sync);
			reduce.removeEventListener("change", sync);
			window.removeEventListener(THEME_CHANGE_EVENT, draw);
			view.removeEventListener("resize", draw);
		};
	}, [mode]);

	if (mode === "off") return null;
	return (
		<div
			ref={host}
			className="snowy-terminal-scene"
			data-season="winter"
			data-mode={mode}
			aria-hidden="true"
			style={{ "--scene-sky": `${SNOW_CAP_SKY}px` } as CSSProperties}
		>
			<canvas style={{ top: -SNOW_CAP_SKY, height: `calc(100% + ${SNOW_CAP_SKY}px)` }} />
			<canvas className="season-sky" style={{ top: -SNOW_CAP_SKY, height: SNOW_CAP_SKY }} />
		</div>
	);
});

export interface SnowyTerminalPaneProps {
	active: boolean;
	workbench: WorkbenchState;
	send: (msg: ClientMessage) => boolean;
	terminal: {
		create: (meta: TerminalMeta) => void;
		close: (id: string) => void;
		register: (
			workspaceId: string,
			id: string,
			writer: { write(data: string): void; replace?(data: string): void; dispose(): void },
		) => () => void;
	};
}

/** Single-pane minimalist interactive shell framed in the snowy winter scene.
 *  Automatically attaches to (or spawns) one live PTY per workspace directory. */
export function SnowyTerminalPane({ active, workbench, send, terminal }: SnowyTerminalPaneProps) {
	const t = useT();
	const cwd = workbench.state?.cwd ?? "";
	const workspaceId = workbench.state?.workspaceId ?? null;
	const autoSpawnedFor = useRef<string | null>(null);

	const workspaceTerminals = workspaceId
		? workbench.terminals.filter((item) => item.workspaceId === workspaceId)
		: [];
	const current = workspaceTerminals.find((item) => item.running) ?? workspaceTerminals.at(-1) ?? null;

	// Auto-spawn a single shell for the active workspace once server terminal_list has arrived.
	useEffect(() => {
		if (!active || !workbench.ready || !workbench.terminalsLoaded || !workspaceId || !cwd) return;
		if (workspaceTerminals.length > 0) {
			autoSpawnedFor.current = workspaceId;
			return;
		}
		if (autoSpawnedFor.current === workspaceId) return;
		autoSpawnedFor.current = workspaceId;
		terminal.create({
			id: randomUuid(),
			workspaceId,
			cwd,
			title: t("terminal"),
			cols: 80,
			rows: 24,
			running: true,
			exitCode: null,
			createShell: true,
		});
	}, [active, workbench.ready, workbench.terminalsLoaded, workspaceId, cwd, workspaceTerminals.length, terminal, t]);

	return (
		<section
			className="snowy-terminal-pane"
			data-running={current?.running ? "true" : "false"}
			aria-label={t("builtinTerminal")}
		>
			<div className="snowy-terminal-stage">
				<div className="snowy-terminal-frame">
					<SnowyTerminalScene />
					<div className="snowy-terminal-card">
						<div
							className="snowy-terminal-body"
							onKeyDown={(event) => {
								event.stopPropagation();
							}}
						>
							{current ? (
								<TermXterm
									key={`${current.workspaceId}:${current.id}`}
									workspaceId={current.workspaceId}
									terminalId={current.id}
									cols={current.cols}
									rows={current.rows}
									createShell={current.createShell}
									cwd={current.cwd}
									active={active}
									send={send}
									register={terminal.register}
								/>
							) : (
								<div className="snowy-term-empty">
									<FiTerminal aria-hidden="true" />
									<span>{t("connecting")}</span>
								</div>
							)}
						</div>
					</div>
				</div>
			</div>
		</section>
	);
}
