import type { Extension } from "@codemirror/state";
import { EditorView, hoverTooltip, keymap, type Tooltip } from "@codemirror/view";
import type { LanguageHover, LanguageLocation } from "./language-client";

export interface LspEditorCallbacks {
	onDefinition: (line: number, col: number, anchorRect: { left: number; top: number; bottom: number }, symbolLabel: string) => void;
	onReferences: (line: number, col: number, symbolLabel: string) => void;
	onHover: (line: number, col: number, signal: AbortSignal) => Promise<LanguageHover | null>;
}

function isNavModifier(event: MouseEvent | KeyboardEvent): boolean {
	return (event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey;
}

function wordAt(view: EditorView, pos: number): string {
	const line = view.state.doc.lineAt(pos);
	const offset = pos - line.from;
	const left = /[A-Za-z0-9_$]*$/.exec(line.text.slice(0, offset))?.[0] ?? "";
	const right = /^[A-Za-z0-9_$]*/.exec(line.text.slice(offset))?.[0] ?? "";
	return left + right;
}

function renderHoverMarkdown(markdown: string): HTMLElement {
	const root = document.createElement("div");
	root.className = "cm-lsp-hover";
	const blocks = markdown.split(/```([^\n]*)\n([\s\S]*?)```/g);
	for (let i = 0; i < blocks.length; i++) {
		if (i % 3 === 0) {
			const text = blocks[i].trim();
			if (!text) continue;
			for (const para of text.split(/\n{2,}/)) {
				const p = document.createElement("p");
				p.textContent = para.replace(/`([^`]+)`/g, "$1");
				root.append(p);
			}
		} else if (i % 3 === 2) {
			const pre = document.createElement("pre");
			const code = document.createElement("code");
			code.textContent = blocks[i].replace(/\n$/, "");
			pre.append(code);
			root.append(pre);
		}
	}
	if (!root.childNodes.length) {
		root.textContent = markdown;
	}
	return root;
}

/**
 * Create CodeMirror 6 extensions for IDE navigation:
 * - F12: go to definition
 * - Shift-F12: find references
 * - Cmd/Ctrl+Click: go to definition with pointer cursor cue while modifier is held
 * - Hover tooltip: debounced, abortable type/doc preview
 */
export function createLspEditorExtensions(callbacks: LspEditorCallbacks): Extension[] {
	let activeHoverAbort: AbortController | null = null;

	const triggerDefAt = (view: EditorView, pos: number) => {
		const lineInfo = view.state.doc.lineAt(pos);
		const line = lineInfo.number;
		const col = pos - lineInfo.from + 1;
		const coords = view.coordsAtPos(pos);
		const rect = view.dom.getBoundingClientRect();
		callbacks.onDefinition(line, col, {
			left: coords?.left ?? rect.left + 80,
			top: coords?.top ?? rect.top + 40,
			bottom: coords?.bottom ?? rect.top + 60,
		}, wordAt(view, pos));
	};

	const triggerRefsAt = (view: EditorView, pos: number) => {
		const lineInfo = view.state.doc.lineAt(pos);
		const line = lineInfo.number;
		const col = pos - lineInfo.from + 1;
		callbacks.onReferences(line, col, wordAt(view, pos));
	};

	const keys = keymap.of([
		{
			key: "F12",
			run(view) {
				triggerDefAt(view, view.state.selection.main.head);
				return true;
			},
		},
		{
			key: "Shift-F12",
			run(view) {
				triggerRefsAt(view, view.state.selection.main.head);
				return true;
			},
		},
	]);

	let suppressContextMenu = false;

	const cmdClick = EditorView.domEventHandlers({
		keydown(event, view) {
			if (isNavModifier(event)) view.dom.classList.add("cm-lsp-mod-down");
		},
		keyup(event, view) {
			if (!isNavModifier(event)) view.dom.classList.remove("cm-lsp-mod-down");
		},
		mousemove(event, view) {
			view.dom.classList.toggle("cm-lsp-mod-down", isNavModifier(event));
		},
		mouseleave(_event, view) {
			view.dom.classList.remove("cm-lsp-mod-down");
		},
		blur(_event, view) {
			view.dom.classList.remove("cm-lsp-mod-down");
		},
		mousedown(event, view) {
			if (event.button !== 0 || !isNavModifier(event)) return false;
			const pos = view.posAtCoords({ x: event.clientX, y: event.clientY });
			if (pos === null) return false;
			event.preventDefault();
			if (event.ctrlKey) {
				suppressContextMenu = true;
				window.setTimeout(() => { suppressContextMenu = false; }, 200);
			}
			triggerDefAt(view, pos);
			return true;
		},
		contextmenu(event) {
			if (suppressContextMenu || (event.ctrlKey && event.button === 0)) {
				suppressContextMenu = false;
				event.preventDefault();
				return true;
			}
			return false;
		},
	});

	const hover = hoverTooltip(async (view, pos): Promise<Tooltip | null> => {
		activeHoverAbort?.abort();
		const controller = new AbortController();
		activeHoverAbort = controller;
		const lineInfo = view.state.doc.lineAt(pos);
		const line = lineInfo.number;
		const col = pos - lineInfo.from + 1;
		const result = await callbacks.onHover(line, col, controller.signal);
		if (controller.signal.aborted || !result?.markdown) return null;
		let from = pos;
		let to = pos;
		if (result.range) {
			const startLine = view.state.doc.line(Math.max(1, Math.min(result.range.line, view.state.doc.lines)));
			const endLine = view.state.doc.line(Math.max(1, Math.min(result.range.endLine, view.state.doc.lines)));
			from = Math.min(startLine.to, startLine.from + Math.max(0, result.range.col - 1));
			to = Math.min(endLine.to, endLine.from + Math.max(0, result.range.endCol - 1));
		}
		return {
			pos: from,
			end: to > from ? to : undefined,
			above: true,
			create() {
				return { dom: renderHoverMarkdown(result.markdown) };
			},
		};
	}, { hoverTime: 300 });

	return [keys, cmdClick, hover];
}

export type { LanguageLocation };
