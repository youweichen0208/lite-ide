import { type CSSProperties, memo, useEffect, useLayoutEffect, useRef, useState } from "react";
import { FiArrowLeft, FiArrowRight, FiPlus, FiSidebar, FiTerminal, FiX } from "react-icons/fi";
import { APPEARANCE_EVENT, getSceneMode } from "../appearance";
import { THEME_CHANGE_EVENT } from "../theme";
import { drawFrostCornerPatch } from "../winter-art";
import { randomUuid } from "../uuid";
import { useT } from "../i18n";
import type { ClientMessage } from "../types";
import type { PushNotice, TerminalMeta, WorkbenchState } from "../use-workbench";
import { TermXterm } from "./TermXterm";

function prepareCanvas(canvas: HTMLCanvasElement, width: number, height: number, dpr: number) {
	canvas.width = Math.round(width * dpr);
	canvas.height = Math.round(height * dpr);
	const ctx = canvas.getContext("2d");
	ctx?.scale(dpr, dpr);
	return ctx;
}

const FROST_TOP_RIGHT_SIZE = 64;
const FROST_BOTTOM_LEFT_SIZE = 48;

/** Crystalline corner frost framing the terminal card using two tiny corner canvases (~25 KB vs ~14 MB full-card surface). */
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
		const [topRight, bottomLeft] = el.querySelectorAll("canvas");
		if (!topRight || !bottomLeft) return;
		const doc = el.ownerDocument;
		const view = doc.defaultView ?? window;

		const draw = () => {
			const dpr = Math.min(2, view.devicePixelRatio || 1);
			const styles = view.getComputedStyle(el);
			const palette = {
				ink: styles.getPropertyValue("--winter-ice").trim(),
				glow: styles.getPropertyValue("--winter-snow").trim(),
				twig: styles.getPropertyValue("--winter-pine").trim(),
				powder: styles.getPropertyValue("--winter-powder").trim(),
				drift: styles.getPropertyValue("--winter-drift").trim(),
				frost: styles.getPropertyValue("--winter-frost").trim(),
			};
			const trCtx = prepareCanvas(topRight, FROST_TOP_RIGHT_SIZE, FROST_TOP_RIGHT_SIZE, dpr);
			if (trCtx) drawFrostCornerPatch(trCtx, FROST_TOP_RIGHT_SIZE, palette, "top-right");
			const blCtx = prepareCanvas(bottomLeft, FROST_BOTTOM_LEFT_SIZE, FROST_BOTTOM_LEFT_SIZE, dpr);
			if (blCtx) drawFrostCornerPatch(blCtx, FROST_BOTTOM_LEFT_SIZE, palette, "bottom-left");
		};
		const themeObserver = new MutationObserver(draw);
		themeObserver.observe(doc.documentElement, { attributes: true, attributeFilter: ["data-theme", "data-appearance"] });
		window.addEventListener(THEME_CHANGE_EVENT, draw);
		draw();
		return () => {
			themeObserver.disconnect();
			window.removeEventListener(THEME_CHANGE_EVENT, draw);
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
		>
			<canvas
				className="snowy-corner-tr"
				style={{ width: FROST_TOP_RIGHT_SIZE, height: FROST_TOP_RIGHT_SIZE } as CSSProperties}
			/>
			<canvas
				className="snowy-corner-bl"
				style={{ width: FROST_BOTTOM_LEFT_SIZE, height: FROST_BOTTOM_LEFT_SIZE } as CSSProperties}
			/>
		</div>
	);
});

export interface SnowyTerminalPaneProps {
	active: boolean;
	projectName: string;
	onToggleTerminal?: () => void;
	workbench: WorkbenchState;
	send: (msg: ClientMessage) => boolean;
	pushNotice: PushNotice;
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

/** winc-style multi-terminal interactive shell framed in the snowy winter scene.
 *  Automatically attaches to (or spawns) a live PTY per workspace directory and supports `+` multi-tabs. */
export function SnowyTerminalPane({ active, projectName, onToggleTerminal, workbench, send, pushNotice, terminal }: SnowyTerminalPaneProps) {
	const t = useT();
	const cwd = workbench.state?.workspaceRoot ?? workbench.state?.cwd ?? "";
	const workspaceId = workbench.state?.workspaceId ?? null;
	const autoSpawnedFor = useRef<string | null>(null);
	const [activeTerminalId, setActiveTerminalId] = useState<string | null>(null);

	const workspaceTerminals = workspaceId
		? workbench.terminals.filter((item) => item.workspaceId === workspaceId)
		: [];
	const selected = workspaceTerminals.find((item) => item.id === activeTerminalId) ?? null;
	const current = selected ?? workspaceTerminals.find((item) => item.running) ?? workspaceTerminals.at(-1) ?? null;
	const currentIndex = current ? workspaceTerminals.findIndex((item) => item.id === current.id) : -1;

	useEffect(() => {
		if (current && current.id !== activeTerminalId) {
			setActiveTerminalId(current.id);
		} else if (!current && activeTerminalId !== null) {
			setActiveTerminalId(null);
		}
	}, [current?.id, activeTerminalId]);

	// Auto-spawn a single shell for the active workspace once server terminal_list has arrived.
	useEffect(() => {
		if (!active || !workbench.ready || !workbench.terminalsLoaded || !workspaceId || !cwd) return;
		if (workbench.projectWorkspaces?.workspaces.length && !workbench.state?.workspaceRoot) return;
		if (workspaceTerminals.length > 0) {
			autoSpawnedFor.current = workspaceId;
			return;
		}
		if (autoSpawnedFor.current === workspaceId) return;
		autoSpawnedFor.current = workspaceId;
		const id = randomUuid();
		setActiveTerminalId(id);
		terminal.create({
			id,
			workspaceId,
			cwd,
			title: projectName || t("terminal"),
			cols: 80,
			rows: 24,
			running: true,
			exitCode: null,
			createShell: true,
		});
	}, [active, workbench.ready, workbench.terminalsLoaded, workspaceId, cwd, workspaceTerminals.length, terminal, projectName, t]);

	const createNewTerminal = () => {
		if (!workbench.ready || !workspaceId || !cwd) return;
		const id = randomUuid();
		setActiveTerminalId(id);
		terminal.create({
			id,
			workspaceId,
			cwd,
			title: projectName || t("terminal"),
			cols: 80,
			rows: 24,
			running: true,
			exitCode: null,
			createShell: true,
		});
	};

	const closeTerminalTab = (id: string) => {
		if (!workspaceId) return;
		if (workspaceTerminals.length <= 1) {
			// Respawn a clean shell if closing the last terminal tab.
			autoSpawnedFor.current = null;
		}
		send({ type: "terminal_kill", terminalId: id, workspaceId });
		terminal.close(id);
	};

	const stepTerminal = (delta: -1 | 1) => {
		if (workspaceTerminals.length <= 1 || currentIndex < 0) return;
		const nextIdx = (currentIndex + delta + workspaceTerminals.length) % workspaceTerminals.length;
		setActiveTerminalId(workspaceTerminals[nextIdx].id);
	};

	const displayBase = projectName || t("terminal");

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
						<header className="winc-terminal-header">
							<div className="winc-nav-arrows" role="group" aria-label={t("terminal")}>
								<button
									type="button"
									className="icon-btn winc-term-nav-btn"
									disabled={workspaceTerminals.length <= 1}
									aria-label={t("prevTerminal")}
									title={t("prevTerminal")}
									onClick={() => stepTerminal(-1)}
								>
									<FiArrowLeft aria-hidden="true" />
								</button>
								<button
									type="button"
									className="icon-btn winc-term-nav-btn"
									disabled={workspaceTerminals.length <= 1}
									aria-label={t("nextTerminal")}
									title={t("nextTerminal")}
									onClick={() => stepTerminal(1)}
								>
									<FiArrowRight aria-hidden="true" />
								</button>
							</div>
							<div className="winc-tabs-strip winc-term-tabs" role="tablist" aria-label={t("builtinTerminal")}>
								{workspaceTerminals.map((item, idx) => {
									const isActive = item.id === current?.id;
									const label = workspaceTerminals.length > 1 ? `${displayBase} · ${idx + 1}` : displayBase;
									return (
										<div
											key={item.id}
											role="tab"
											aria-selected={isActive}
											className={`winc-tab winc-term-tab${isActive ? " is-active" : ""}`}
											title={item.cwd}
										>
											<button
												type="button"
												className="winc-tab-main"
												onClick={() => setActiveTerminalId(item.id)}
											>
												<FiTerminal className="winc-term-tab-icon" aria-hidden="true" />
												<span className="winc-tab-name">{label}</span>
											</button>
											<button
												type="button"
												className="winc-tab-close"
												aria-label={`${t("closeTerminal")} · ${label}`}
												title={t("closeTerminal")}
												onClick={(event) => {
													event.stopPropagation();
													closeTerminalTab(item.id);
												}}
											>
												<FiX aria-hidden="true" />
											</button>
										</div>
									);
								})}
								<button
									type="button"
									className="icon-btn winc-tab-add winc-term-add-btn"
									disabled={!workbench.ready || !workspaceId || !cwd}
									aria-label={t("newTerminal")}
									title={t("newTerminal")}
									onClick={createNewTerminal}
								>
									<FiPlus aria-hidden="true" />
								</button>
							</div>
							{onToggleTerminal && (
								<button
									type="button"
									className="icon-btn winc-terminal-collapse-btn"
									aria-label={t("hideTerminal")}
									title={t("hideTerminal")}
									onClick={onToggleTerminal}
								>
									<FiSidebar aria-hidden="true" />
								</button>
							)}
						</header>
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
									pushNotice={pushNotice}
									pathStyle={current.pathStyle}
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
