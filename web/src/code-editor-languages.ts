import { css } from "@codemirror/lang-css";
import { html } from "@codemirror/lang-html";
import { java } from "@codemirror/lang-java";
import { javascript } from "@codemirror/lang-javascript";
import { json } from "@codemirror/lang-json";
import { markdown } from "@codemirror/lang-markdown";
import { python } from "@codemirror/lang-python";
import { HighlightStyle, syntaxHighlighting, syntaxTree } from "@codemirror/language";
import { RangeSetBuilder, type Extension } from "@codemirror/state";
import { Decoration, ViewPlugin, type DecorationSet, type EditorView, type ViewUpdate } from "@codemirror/view";
import { tags as t } from "@lezer/highlight";
import { highlightHtml, langFromPath } from "./hljs-lite";

/**
 * Vivid multi-hue syntax highlight palette mapped strictly to `--file-code-*`
 * CSS design tokens across light & dark themes:
 * - module / control flow keywords (`from`, `import`, `export`, `return`, `if`): magenta-purple
 * - declaration keywords (`class`, `def`, `function`, `const`, `typeof`): crimson-red
 * - decorators, annotations & property/method names (`@dataclass`, `.test`): indigo-violet
 * - functions & imported modules (`dataclasses`, `isValidClientId`): cobalt blue
 * - classes & types (`User`, `str`, `int`, `unknown`, `string`): ocean teal
 * - strings (emerald), regexps (rose), numbers (burnt orange), declarations (terracotta)
 */
export const codeFileHighlightStyle = syntaxHighlighting(HighlightStyle.define([
	// Comments & JSDoc
	{ tag: [t.comment, t.lineComment, t.blockComment], color: "var(--file-code-comment)", fontStyle: "italic" },
	{ tag: [t.docComment, t.processingInstruction], color: "var(--file-code-doc, var(--file-code-comment))", fontStyle: "italic" },
	// Module & control-flow keywords (magenta-purple: from, import, export, return, if, for, await)
	{ tag: [t.moduleKeyword, t.controlKeyword], color: "var(--file-code-control, var(--file-code-keyword))", fontWeight: "500" },
	// Declaration & operator keywords (crimson-red: class, def, function, const, let, typeof, is)
	{ tag: [t.definitionKeyword, t.keyword, t.operatorKeyword, t.modifier], color: "var(--file-code-keyword)", fontWeight: "500" },
	// Decorators & annotations (indigo-violet: @dataclass, @Override)
	{ tag: [t.meta, t.annotation], color: "var(--file-code-property, var(--file-code-keyword))" },
	// Constants, booleans, null, self/this
	{ tag: [t.bool, t.null, t.atom, t.self, t.constant(t.variableName), t.constant(t.propertyName), t.special(t.variableName)], color: "var(--file-code-constant, var(--file-code-number))" },
	// Strings vs RegExp & escapes (distinct hues!)
	{ tag: [t.string, t.docString, t.character, t.attributeValue], color: "var(--file-code-string)" },
	{ tag: [t.regexp, t.escape, t.special(t.string)], color: "var(--file-code-regexp, var(--file-code-number))" },
	// Numbers & units
	{ tag: [t.number, t.integer, t.float, t.unit], color: "var(--file-code-number)" },
	// Functions & labels (cobalt blue)
	{ tag: [t.function(t.variableName), t.function(t.definition(t.variableName)), t.labelName], color: "var(--file-code-function, var(--file-code-type))" },
	// Types, classes, namespaces & HTML/JSX tags (ocean teal)
	{ tag: [t.typeName, t.className, t.namespace, t.tagName, t.macroName, t.standard(t.typeName)], color: "var(--file-code-type)" },
	// Object properties, method names & HTML/JSX attributes (indigo-violet)
	{ tag: [t.propertyName, t.definition(t.propertyName), t.function(t.propertyName), t.attributeName], color: "var(--file-code-property, var(--file-code-variable))" },
	// Variable declarations (warm terracotta-amber) vs local/field variables (crisp ink)
	{ tag: [t.definition(t.variableName)], color: "var(--file-code-constant, var(--file-code-variable))" },
	{ tag: [t.variableName, t.local(t.variableName)], color: "var(--file-code-variable, var(--file-code-fg))" },
	// Operators & punctuation
	{ tag: [t.operator, t.compareOperator, t.logicOperator, t.arithmeticOperator, t.bitwiseOperator, t.updateOperator, t.definitionOperator, t.typeOperator], color: "var(--file-code-operator, var(--file-code-fg))" },
	{ tag: [t.punctuation, t.separator, t.bracket, t.angleBracket, t.squareBracket, t.paren, t.brace], color: "var(--file-code-punctuation, var(--file-code-comment))" },
	// Markdown / Prose inside code editor
	{ tag: [t.heading, t.strong], color: "var(--file-code-keyword)", fontWeight: "600" },
	{ tag: t.emphasis, fontStyle: "italic" },
	{ tag: t.link, color: "var(--file-code-function, var(--file-code-string))", textDecoration: "underline" },
	{ tag: t.invalid, color: "var(--red)" },
]));

const pySemControlMark = Decoration.mark({ class: "cm-sem-control" });
const pySemModuleMark = Decoration.mark({ class: "cm-sem-module" });
const pySemDecoratorMark = Decoration.mark({ class: "cm-sem-decorator" });
const pySemTypeMark = Decoration.mark({ class: "cm-sem-type" });

const PY_NON_TYPE_CONSTANTS = new Set(["None", "True", "False"]);

function buildPythonSemanticDecorations(view: EditorView): DecorationSet {
	const tree = syntaxTree(view.state);
	const doc = view.state.doc;
	const marks: Array<{ from: number; to: number; mark: Decoration }> = [];
	for (const { from, to } of view.visibleRanges) {
		tree.iterate({
			from,
			to,
			enter(node) {
				if (node.name === "ImportStatement") {
					let seenFrom = false;
					let seenImport = false;
					for (let child = node.node.firstChild; child; child = child.nextSibling) {
						if (child.name === "from") {
							seenFrom = true;
							marks.push({ from: child.from, to: child.to, mark: pySemControlMark });
						} else if (child.name === "import") {
							seenImport = true;
							marks.push({ from: child.from, to: child.to, mark: pySemControlMark });
						} else if (child.name === "as") {
							marks.push({ from: child.from, to: child.to, mark: pySemControlMark });
						} else if (child.name === "VariableName" || child.name === "MemberExpression") {
							// `from <module> import <symbol>` -> module is cobalt blue, symbol is indigo-violet;
							// `import <module>` -> module is cobalt blue.
							marks.push({
								from: child.from,
								to: child.to,
								mark: seenFrom && seenImport ? pySemDecoratorMark : pySemModuleMark,
							});
						}
					}
					return false;
				}
				if (node.name === "Decorator") {
					// Highlight `@dataclass` / `@app.route` (up to argument list) in indigo-violet.
					for (let child = node.node.firstChild; child; child = child.nextSibling) {
						if (child.name === "At" || child.name === "VariableName" || child.name === "MemberExpression") {
							marks.push({ from: child.from, to: child.to, mark: pySemDecoratorMark });
						} else if (child.name === "CallExpression") {
							const callee = child.firstChild;
							if (callee) marks.push({ from: callee.from, to: callee.to, mark: pySemDecoratorMark });
						}
					}
					return false;
				}
				if (node.name === "TypeDef") {
					// Color type annotation identifiers (`: str`, `: int`, `-> User`, `list[str]`) in ocean teal.
					node.node.cursor().iterate((inner) => {
						if (inner.name === "VariableName") {
							const text = doc.sliceString(inner.from, inner.to);
							if (!PY_NON_TYPE_CONSTANTS.has(text)) {
								marks.push({ from: inner.from, to: inner.to, mark: pySemTypeMark });
							}
						}
					});
					return false;
				}
				return undefined;
			},
		});
	}
	marks.sort((a, b) => a.from - b.from || a.to - b.to);
	const builder = new RangeSetBuilder<Decoration>();
	let lastTo = -1;
	for (const item of marks) {
		if (item.from >= lastTo && item.to > item.from) {
			builder.add(item.from, item.to, item.mark);
			lastTo = item.to;
		}
	}
	return builder.finish();
}

const pythonSemanticHighlight = ViewPlugin.fromClass(class {
	decorations: DecorationSet;
	constructor(view: EditorView) {
		this.decorations = buildPythonSemanticDecorations(view);
	}
	update(update: ViewUpdate) {
		if (update.docChanged || update.viewportChanged || syntaxTree(update.startState) !== syntaxTree(update.state)) {
			this.decorations = buildPythonSemanticDecorations(update.view);
		}
	}
}, {
	decorations: plugin => plugin.decorations,
});

function decodeEntityLength(htmlStr: string, pos: number): { advanceHtml: number; chars: number } {
	const semi = htmlStr.indexOf(";", pos + 1);
	if (semi > pos + 1 && semi - pos <= 10) {
		const entity = htmlStr.slice(pos + 1, semi);
		if (entity === "amp" || entity === "lt" || entity === "gt" || entity === "quot" || entity === "apos" || entity.startsWith("#")) {
			if (entity.startsWith("#")) {
				const codePoint = entity[1]?.toLowerCase() === "x"
					? Number.parseInt(entity.slice(2), 16)
					: Number.parseInt(entity.slice(1), 10);
				if (Number.isFinite(codePoint)) {
					return { advanceHtml: semi - pos + 1, chars: codePoint > 0xffff ? 2 : 1 };
				}
			}
			return { advanceHtml: semi - pos + 1, chars: 1 };
		}
	}
	return { advanceHtml: 1, chars: 1 };
}

/**
 * Parse hljs HTML span output into CodeMirror mark decorations without touching the DOM.
 * Operates strictly on visible viewport slices to keep large files responsive.
 */
function buildHljsDecorations(view: EditorView, lang: string): DecorationSet {
	const builder = new RangeSetBuilder<Decoration>();
	const doc = view.state.doc;
	const docLen = doc.length;
	for (const range of view.visibleRanges) {
		// Expand to whole line boundaries so line-oriented grammars (YAML, diff, bash) stay accurate.
		const startLine = doc.lineAt(Math.max(0, range.from));
		const endLine = doc.lineAt(Math.min(docLen, range.to));
		const from = startLine.from;
		const to = endLine.to;
		if (to <= from) continue;
		const slice = doc.sliceString(from, to);
		const htmlStr = highlightHtml(slice, lang);
		if (!htmlStr) continue;

		const classStack: string[] = [];
		let docPos = from;
		let i = 0;
		while (i < htmlStr.length && docPos <= to) {
			if (htmlStr[i] === "<") {
				const close = htmlStr.indexOf(">", i + 1);
				if (close === -1) break;
				const tag = htmlStr.slice(i + 1, close);
				if (tag.startsWith("/")) {
					classStack.pop();
				} else {
					const match = /class="([^"]+)"/.exec(tag);
					classStack.push(match ? match[1] : "");
				}
				i = close + 1;
				continue;
			}
			const segStart = docPos;
			while (i < htmlStr.length && htmlStr[i] !== "<") {
				if (htmlStr[i] === "&") {
					const { advanceHtml, chars } = decodeEntityLength(htmlStr, i);
					i += advanceHtml;
					docPos += chars;
				} else {
					i++;
					docPos++;
				}
			}
			const classes = classStack.filter(Boolean).join(" ");
			const segEnd = Math.min(docPos, to);
			if (classes && segEnd > segStart) {
				builder.add(segStart, segEnd, Decoration.mark({ class: classes }));
			}
		}
	}
	return builder.finish();
}

function hljsViewportHighlight(lang: string): Extension {
	return ViewPlugin.fromClass(class {
		decorations: DecorationSet;
		private timer: number | null = null;
		constructor(private view: EditorView) {
			this.decorations = buildHljsDecorations(view, lang);
		}
		update(update: ViewUpdate) {
			if (update.viewportChanged) {
				this.clearTimer();
				this.decorations = buildHljsDecorations(update.view, lang);
				return;
			}
			if (update.docChanged) {
				// Map existing decorations immediately so syntax doesn't flicker while typing.
				this.decorations = this.decorations.map(update.changes);
				const visibleSize = update.view.visibleRanges.reduce((sum, r) => sum + (r.to - r.from), 0);
				if (visibleSize <= 12000) {
					this.clearTimer();
					this.decorations = buildHljsDecorations(update.view, lang);
				} else {
					this.clearTimer();
					this.timer = window.setTimeout(() => {
						this.timer = null;
						this.decorations = buildHljsDecorations(this.view, lang);
						this.view.update([]);
					}, 80);
				}
			}
		}
		destroy() {
			this.clearTimer();
		}
		private clearTimer() {
			if (this.timer !== null) {
				window.clearTimeout(this.timer);
				this.timer = null;
			}
		}
	}, {
		decorations: plugin => plugin.decorations,
	});
}

/** Return the best CodeMirror 6 language extension for a filename/path. */
export function codeLanguageExtension(name: string): Extension {
	const base = name.split(/[\\/]/).pop()?.toLowerCase() ?? "";
	const dot = base.lastIndexOf(".");
	const ext = dot >= 0 ? base.slice(dot + 1) : "";
	switch (ext) {
		case "ts":
		case "mts":
		case "cts":
			return javascript({ typescript: true });
		case "tsx":
			return javascript({ typescript: true, jsx: true });
		case "js":
		case "mjs":
		case "cjs":
			return javascript();
		case "jsx":
			return javascript({ jsx: true });
		case "py":
		case "pyi":
		case "pyw":
			return [python(), pythonSemanticHighlight];
		case "java":
			return java();
		case "json":
		case "jsonc":
			return json();
		case "css":
		case "scss":
		case "less":
			return css();
		case "html":
		case "htm":
		case "xml":
		case "svg":
			return html();
		case "md":
		case "markdown":
			return markdown();
		default: {
			const hljsLang = langFromPath(name);
			return hljsLang ? hljsViewportHighlight(hljsLang) : [];
		}
	}
}
