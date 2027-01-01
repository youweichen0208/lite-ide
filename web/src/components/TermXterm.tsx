import { useEffect, useRef } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { WebglAddon } from "@xterm/addon-webgl";
import "@xterm/xterm/css/xterm.css";
import type { ClientMessage, TerminalPathStyle } from "../types";
import { buildTermTheme, THEME_CHANGE_EVENT } from "../theme";
import { classifyTerminalPaste } from "../terminal-paste";
import { desktopAPI } from "../desktop";
import { formatTerminalPaths, parseTerminalUriList } from "../terminal-file-drop";
import { useT } from "../i18n";
import type { PushNotice } from "../use-workbench";

interface TermContainerElement extends HTMLDivElement {
	__xtermLines?: () => string[];
}

/** Ctrl+V (0x16)：TUI 的「从系统剪贴板贴图」按键，见下面的 paste 处理。 */
const CTRL_V = "\x16";

interface TermXtermProps {
	cols: number;
	rows: number;
	workspaceId: string;
	terminalId: string;
	/** Only a locally requested, new shell may start a PTY. */
	createShell?: boolean;
	/** Directory for a bare shell (from the snapshot at tab creation). */
	cwd: string;
	/** Whether this terminal is the visible one. */
	active: boolean;
	send: (msg: ClientMessage) => boolean;
	pushNotice: PushNotice;
	pathStyle?: TerminalPathStyle;
	register: (
		workspaceId: string,
		id: string,
		writer: { write(data: string): void; replace?(data: string): void; dispose(): void },
	) => () => void;
}

/** One renderer per workspace tab. Switching panels preserves scrollback.
 * Remounting an existing tab only reattaches to the server's PTY. */
export function TermXterm({
	cols,
	rows,
	workspaceId,
	terminalId,
	createShell,
	cwd,
	active,
	send,
	pushNotice,
	pathStyle,
	register,
}: TermXtermProps) {
	const t = useT();
	const containerRef = useRef<HTMLDivElement>(null);
	const activeRef = useRef(active);
	activeRef.current = active;
	const pathStyleRef = useRef(pathStyle);
	pathStyleRef.current = pathStyle;
	const pushNoticeRef = useRef(pushNotice);
	pushNoticeRef.current = pushNotice;
	const tRef = useRef(t);
	tRef.current = t;
	const onVisible = useRef<(() => void) | null>(null);
	const webglRef = useRef<WebglAddon | null>(null);
	const syncWebglRef = useRef<(() => void) | null>(null);
	// Only consume the local request once the visible tab has a measured grid.
	const needsShell = useRef(createShell);

	useEffect(() => {
		const container = containerRef.current;
		if (!container) return;

		const term = new Terminal({
			// Replay contains cursor-addressed output. Hidden terminals cannot fit
			// to the DOM, so start at the PTY size before registering the writer.
			cols,
			rows,
			theme: buildTermTheme(container),
			fontFamily: getComputedStyle(container).getPropertyValue("--terminal-font").trim(),
			fontSize: 14,
			lineHeight: Number.parseFloat(getComputedStyle(container).getPropertyValue("--terminal-line-height")) || 1.1,
			customGlyphs: true,
			rescaleOverlappingGlyphs: true,
			// xterm halves this target for ANSI dim text: 9 preserves a 4.5
			// minimum for muted CLI descriptions on both light and dark surfaces.
			minimumContrastRatio: 9,
			cursorBlink: true,
			scrollback: 3000,
		});
		const fit = new FitAddon();
		term.loadAddon(fit);
		term.open(container);

		// Attach WebglAddon only while this terminal tab is active and the document is visible,
		// so background tabs and hidden windows release their GPU glyph atlas and framebuffer memory.
		const syncWebgl = () => {
			const shouldUseWebgl = activeRef.current && !document.hidden;
			if (!shouldUseWebgl) {
				if (webglRef.current) {
					try { webglRef.current.dispose(); } catch { /* ignore */ }
					webglRef.current = null;
				}
				return;
			}
			if (webglRef.current) return;
			try {
				const addon = new WebglAddon();
				addon.onContextLoss(() => {
					addon.dispose();
					if (webglRef.current === addon) webglRef.current = null;
				});
				term.loadAddon(addon);
				webglRef.current = addon;
			} catch {
				webglRef.current = null;
			}
		};
		syncWebglRef.current = syncWebgl;
		syncWebgl();
		document.addEventListener("visibilitychange", syncWebgl);

		const hostEl = container as TermContainerElement;
		hostEl.__xtermLines = () => {
			const buf = term.buffer.active;
			const lines: string[] = [];
			for (let i = 0; i < buf.length; i++) {
				lines.push(buf.getLine(i)?.translateToString(true) ?? "");
			}
			return lines;
		};

		// Re-theme the canvas when the active theme or light/dark appearance changes.
		const onThemeChange = () => {
			term.options.theme = buildTermTheme(container);
		};
		window.addEventListener(THEME_CHANGE_EVENT, onThemeChange);
		const attrObserver = new MutationObserver(onThemeChange);
		attrObserver.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme", "data-appearance"] });

		// xterm maps Ctrl+V to ^V (0x16, readline quoted-insert) and Ctrl+C to
		// ^C, preventDefault()ing both, so the browser's native copy/paste never
		// fires. Returning false skips xterm's key handling entirely:
		//   · Ctrl+V / Cmd+V → browser-native paste (event lands on xterm's
		//     helper textarea and is forwarded to the shell)
		//   · Ctrl+C with a selection → copy instead of ^C (text staged in the
		//     helper textarea, same trick as xterm's own right-click copy; no
		//     clipboard-API permission needed, works over plain http)
		term.attachCustomKeyEventHandler((event) => {
			if (event.type !== "keydown") return true;
			const key = event.key?.toLowerCase();
			if ((event.ctrlKey || event.metaKey) && key === "v") {
				return false;
			}
			if (event.ctrlKey && !event.shiftKey && !event.altKey && key === "c") {
				if (term.hasSelection()) {
					const ta = term.textarea;
					if (ta) {
						ta.value = term.getSelection();
						ta.select();
					}
					return false;
				}
			}
			return true;
		});

		// 图片粘贴：xterm 的原生 paste 只搬纯文本（剪贴板里只有图片时它送出
		// 空串，什么都不会发生），而 codex / Claude Code 这类 TUI 的贴图是
		// 「收到 Ctrl+V 按键后自己读系统剪贴板」。所以剪贴板里只有图片时在
		// 捕获阶段拦下 paste，把 ^V 转发给前台程序（本地部署时两端同一台
		// 机器，TUI 读到的就是用户刚复制的图）。有文本时照旧交给 xterm。
		const onPaste = (event: ClipboardEvent) => {
			const data = event.clipboardData;
			if (!data) return;
			const types: (string | null)[] = [];
			for (const item of Array.from(data.items ?? [])) types.push(item.type);
			for (const file of Array.from(data.files ?? [])) types.push(file.type);
			if (classifyTerminalPaste(data.getData("text/plain"), types) !== "image") return;
			event.preventDefault();
			event.stopPropagation();
			send({ type: "terminal_input", terminalId, workspaceId, data: CTRL_V });
		};
		container.addEventListener("paste", onPaste, true);

		const onDragOver = (event: DragEvent) => {
			const transfer = event.dataTransfer;
			if (!transfer || (!transfer.types.includes("Files") && !transfer.types.includes("text/uri-list"))) return;
			event.preventDefault();
			transfer.dropEffect = "copy";
		};
		const onDrop = (event: DragEvent) => {
			const transfer = event.dataTransfer;
			if (!transfer || (!transfer.types.includes("Files") && !transfer.types.includes("text/uri-list"))) return;
			event.preventDefault();
			event.stopPropagation();
			const style = pathStyleRef.current;
			if (!style) {
				pushNoticeRef.current("warning", tRef.current("terminalDropNotReady"));
				return;
			}
			const files = Array.from(transfer.files);
			let paths: string[] | null = null;
			if (files.length > 0 && desktopAPI?.getPathForFile) {
				const desktopPaths: string[] = [];
				let complete = true;
				for (const file of files) {
					try {
						const path = desktopAPI.getPathForFile(file);
						if (!path) { complete = false; break; }
						desktopPaths.push(path);
					} catch {
						complete = false;
						break;
					}
				}
				if (complete) paths = desktopPaths;
			}
			if (paths === null) paths = parseTerminalUriList(transfer.getData("text/uri-list"), desktopAPI?.platform ?? navigator.platform);
			if (!paths || paths.length === 0 || (files.length > 0 && paths.length !== files.length)) {
				pushNoticeRef.current("warning", tRef.current("terminalDropUnavailable"));
				return;
			}
			const data = formatTerminalPaths(paths, style);
			if (data === null) {
				pushNoticeRef.current("warning", tRef.current("terminalDropUnsafe"));
				return;
			}
			send({ type: "terminal_input", terminalId, workspaceId, data });
			term.focus();
		};
		container.addEventListener("dragover", onDragOver, true);
		container.addEventListener("drop", onDrop, true);
		const offNativeDrop = desktopAPI?.onFileDrop?.(({ paths, x, y }) => {
			if (!activeRef.current || !paths.length) return;
			const rect = container.getBoundingClientRect();
			if (x < rect.left || x > rect.right || y < rect.top || y > rect.bottom) return;
			const style = pathStyleRef.current;
			if (!style) {
				pushNoticeRef.current("warning", tRef.current("terminalDropNotReady"));
				return;
			}
			const data = formatTerminalPaths(paths, style);
			if (data === null) {
				pushNoticeRef.current("warning", tRef.current("terminalDropUnsafe"));
				return;
			}
			send({ type: "terminal_input", terminalId, workspaceId, data });
			term.focus();
		});

		// Hold fit/resize until replayed scrollback is written at the PTY's original
		// grid size, so wide lines from the previous layout never wrap prematurely.
		let awaitingReplay = !needsShell.current;
		let replayFallback: number | null = null;
		let frame = 0;
		let focusOnFit = false;

		const scheduleFit = () => {
			if (frame || !activeRef.current || awaitingReplay) return;
			frame = requestAnimationFrame(() => {
				frame = 0;
				if (!activeRef.current || awaitingReplay || !container.clientWidth || !container.clientHeight) return;
				const size = fit.proposeDimensions();
				if (!size || !Number.isFinite(size.cols) || !Number.isFinite(size.rows)) {
					scheduleFit();
					return;
				}
				const changed = term.cols !== size.cols || term.rows !== size.rows;
				if (changed) fit.fit();
				const grid = { terminalId, workspaceId, cols: term.cols, rows: term.rows };
				if (needsShell.current) {
					if (send({ type: "terminal_create", ...grid, cwd })) needsShell.current = false;
				} else if (changed || focusOnFit) {
					send({ type: "terminal_resize", ...grid });
				}
				if (focusOnFit) term.focus();
				focusOnFit = false;
			});
		};

		const finishReplay = () => {
			if (!awaitingReplay) return;
			awaitingReplay = false;
			if (replayFallback !== null) {
				window.clearTimeout(replayFallback);
				replayFallback = null;
			}
			scheduleFit();
		};

		// Suppress xterm's automatic query replies (DA1/OSC 11/DECRQM) while writing
		// historical scrollback replay so stale capability responses never leak into zsh.
		let suppressReplayInput = false;

		const unregister = register(workspaceId, terminalId, {
			write: (data) => term.write(data),
			replace: (data) => {
				term.reset();
				suppressReplayInput = true;
				term.write(data, () => {
					suppressReplayInput = false;
					if (awaitingReplay) finishReplay();
				});
			},
			dispose: () => term.dispose(),
		});
		if (!needsShell.current) {
			send({ type: "terminal_replay", terminalId, workspaceId });
			replayFallback = window.setTimeout(finishReplay, 300);
		}
		let disposed = false;
		if (document.fonts?.ready) {
			void document.fonts.ready.then(() => {
				if (!disposed) scheduleFit();
			});
		}
		onVisible.current = () => {
			focusOnFit = true;
			scheduleFit();
		};

		const onData = term.onData((data) => {
			if (suppressReplayInput) return;
			send({ type: "terminal_input", terminalId, workspaceId, data });
		});

		let ro: ResizeObserver | null = null;
		if (typeof ResizeObserver !== "undefined") {
			ro = new ResizeObserver(scheduleFit);
			ro.observe(container);
		}

		return () => {
			disposed = true;
			cancelAnimationFrame(frame);
			if (replayFallback !== null) window.clearTimeout(replayFallback);
			onVisible.current = null;
			onData.dispose();
			container.removeEventListener("paste", onPaste, true);
			container.removeEventListener("dragover", onDragOver, true);
			container.removeEventListener("drop", onDrop, true);
			offNativeDrop?.();
			document.removeEventListener("visibilitychange", syncWebgl);
			syncWebglRef.current = null;
			window.removeEventListener(THEME_CHANGE_EVENT, onThemeChange);
			attrObserver.disconnect();
			ro?.disconnect();
			unregister();
			delete hostEl.__xtermLines;
			webglRef.current?.dispose();
			webglRef.current = null;
			// Unmounting happens when switching conversations/views; the PTY is
			// persistent and is killed only by an explicit close action or agent tool.
			term.dispose();
		};
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [workspaceId, terminalId, send, register]);

	// Becoming visible: re-fit (size may have changed while hidden) and focus.
	useEffect(() => {
		syncWebglRef.current?.();
		if (active) onVisible.current?.();
	}, [active, workspaceId, terminalId, send, register]);

	return (
		<div
			ref={containerRef}
			className={`term-xterm ${active ? "" : "hidden"}`}
		/>
	);
}
