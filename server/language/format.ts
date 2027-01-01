import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { applyEdits, format as jsoncFormat, parseTree, type ParseError } from "jsonc-parser";
import { buildSafeLanguageEnv } from "./engines/typescript.js";

export interface FormattingOptionsInfo {
	tabSize: number;
	insertSpaces: boolean;
	eol: "\n" | "\r\n";
}

export interface LspTextEdit {
	range: {
		start: { line: number; character: number };
		end: { line: number; character: number };
	};
	newText: string;
}

const FOUR_SPACE_DEFAULT_EXTS = new Set([".py", ".pyi", ".pyw", ".java"]);
const TWO_SPACE_DEFAULT_EXTS = new Set([".json", ".jsonc", ".yml", ".yaml", ".css", ".scss", ".less", ".html", ".htm", ".xml", ".svg"]);
const MARKDOWN_EXTS = new Set([".md", ".markdown"]);

function fileExt(filePath: string): string {
	const base = filePath.split(/[\\/]/).pop()?.toLowerCase() ?? "";
	const dot = base.lastIndexOf(".");
	return dot >= 0 ? base.slice(dot) : "";
}

/** Detect indentation style, tab width, and line ending from the buffer itself. */
export function detectFormattingOptions(text: string, filePath: string): FormattingOptionsInfo {
	const eol: "\n" | "\r\n" = text.includes("\r\n") ? "\r\n" : "\n";
	const lines = text.split(/\r?\n/);
	let tabLines = 0;
	let spaceLines = 0;
	let twoSpaceSteps = 0;
	let fourSpaceSteps = 0;
	let prevSpaces = 0;
	let inspected = 0;

	for (const line of lines) {
		if (inspected >= 400) break;
		if (!line.trim()) continue;
		inspected++;
		if (line[0] === "\t") {
			tabLines++;
			prevSpaces = 0;
			continue;
		}
		const match = /^( +)/.exec(line);
		if (!match) {
			prevSpaces = 0;
			continue;
		}
		const count = match[1].length;
		if (count >= 2) {
			spaceLines++;
			const diff = prevSpaces > 0 && count > prevSpaces ? count - prevSpaces : count;
			if (diff === 2) twoSpaceSteps++;
			else if (diff === 4) fourSpaceSteps++;
			else if (count % 4 === 0) fourSpaceSteps++;
			else if (count % 2 === 0) twoSpaceSteps++;
		}
		prevSpaces = count;
	}

	const ext = fileExt(filePath);
	if (tabLines > spaceLines) {
		return { insertSpaces: false, tabSize: 4, eol };
	}
	if (tabLines > 0 && tabLines === spaceLines && !FOUR_SPACE_DEFAULT_EXTS.has(ext) && !TWO_SPACE_DEFAULT_EXTS.has(ext)) {
		return { insertSpaces: false, tabSize: 4, eol };
	}
	if (spaceLines > 0) {
		return {
			insertSpaces: true,
			tabSize: twoSpaceSteps > fourSpaceSteps ? 2 : fourSpaceSteps > 0 ? 4 : 2,
			eol,
		};
	}
	if (FOUR_SPACE_DEFAULT_EXTS.has(ext)) {
		return { insertSpaces: true, tabSize: 4, eol };
	}
	if (TWO_SPACE_DEFAULT_EXTS.has(ext)) {
		return { insertSpaces: true, tabSize: 2, eol };
	}
	return { insertSpaces: false, tabSize: 4, eol };
}

function buildLineStarts(text: string): number[] {
	const starts = [0];
	for (let i = 0; i < text.length; i++) {
		const ch = text.charCodeAt(i);
		if (ch === 10) {
			starts.push(i + 1);
		} else if (ch === 13) {
			if (i + 1 < text.length && text.charCodeAt(i + 1) === 10) {
				i++;
			}
			starts.push(i + 1);
		}
	}
	return starts;
}

function positionToOffset(text: string, starts: readonly number[], line: number, character: number): number {
	if (line < 0) return 0;
	if (line >= starts.length) return text.length;
	const lineStart = starts[line];
	const rawLineEnd = line + 1 < starts.length ? starts[line + 1] : text.length;
	let lineEnd = rawLineEnd;
	if (lineEnd > lineStart && text.charCodeAt(lineEnd - 1) === 10) lineEnd--;
	if (lineEnd > lineStart && text.charCodeAt(lineEnd - 1) === 13) lineEnd--;
	return Math.min(lineEnd, lineStart + Math.max(0, character));
}

/** Apply LSP UTF-16 TextEdits cleanly in reverse document order. */
export function applyLspTextEdits(text: string, edits: readonly LspTextEdit[]): string {
	if (!edits.length) return text;
	const starts = buildLineStarts(text);
	const resolved = edits.map((edit) => {
		const from = positionToOffset(text, starts, edit.range.start.line, edit.range.start.character);
		const to = positionToOffset(text, starts, edit.range.end.line, edit.range.end.character);
		return { from: Math.min(from, to), to: Math.max(from, to), newText: edit.newText };
	});
	resolved.sort((a, b) => b.from - a.from || b.to - a.to);
	let result = text;
	let lastStart = result.length;
	for (const edit of resolved) {
		const to = Math.min(edit.to, lastStart);
		if (edit.from > to) continue;
		result = result.slice(0, edit.from) + edit.newText + result.slice(to);
		lastStart = edit.from;
	}
	return result;
}

function ensureSingleTrailingNewline(text: string, eol: "\n" | "\r\n"): string {
	if (!text) return text;
	return text.endsWith("\n") ? text : `${text}${eol}`;
}

/** Format JSON / JSONC while preserving comments; leaves invalid documents untouched. */
export function formatJsonDocument(text: string, filePath: string): { formatted: boolean; text: string } {
	if (!text.trim()) return { formatted: false, text };
	const isJsonc = fileExt(filePath) === ".jsonc";
	const errors: ParseError[] = [];
	parseTree(text, errors, { allowTrailingComma: isJsonc, disallowComments: !isJsonc });
	if (errors.length > 0) return { formatted: false, text };
	const opts = detectFormattingOptions(text, filePath);
	const edits = jsoncFormat(text, undefined, {
		tabSize: opts.tabSize,
		insertSpaces: opts.insertSpaces,
		eol: opts.eol,
	});
	const next = ensureSingleTrailingNewline(applyEdits(text, edits), opts.eol);
	return { formatted: next !== text, text: next };
}

/**
 * Strip trailing horizontal whitespace on Python code/comment lines while strictly
 * preserving every line that begins or continues inside a triple-quoted string.
 */
export function formatPythonFallback(text: string): { formatted: boolean; text: string } {
	if (!text) return { formatted: false, text };
	const eol: "\n" | "\r\n" = text.includes("\r\n") ? "\r\n" : "\n";
	const endsWithNewline = text.endsWith("\n");
	const lines = text.split(/\r?\n/);
	if (endsWithNewline) lines.pop();

	let tripleQuote: "'''" | '"""' | null = null;
	const out: string[] = [];

	for (const line of lines) {
		const startedInMultiline = tripleQuote !== null;
		let inSingle: "'" | '"' | null = null;
		let escaped = false;
		let i = 0;

		while (i < line.length) {
			const ch = line[i];
			if (tripleQuote) {
				if (escaped) {
					escaped = false;
					i++;
					continue;
				}
				if (ch === "\\") {
					escaped = true;
					i++;
					continue;
				}
				if (line.startsWith(tripleQuote, i)) {
					tripleQuote = null;
					i += 3;
					continue;
				}
				i++;
				continue;
			}
			if (inSingle) {
				if (escaped) {
					escaped = false;
					i++;
					continue;
				}
				if (ch === "\\") {
					escaped = true;
					i++;
					continue;
				}
				if (ch === inSingle) {
					inSingle = null;
				}
				i++;
				continue;
			}
			if (ch === "#") break;
			if (line.startsWith('"""', i)) {
				tripleQuote = '"""';
				i += 3;
				continue;
			}
			if (line.startsWith("'''", i)) {
				tripleQuote = "'''";
				i += 3;
				continue;
			}
			if (ch === '"' || ch === "'") {
				inSingle = ch;
				i++;
				continue;
			}
			i++;
		}

		// Preserve lines that begin inside a multiline string or leave a multiline string open.
		const preserveTrailing = startedInMultiline || tripleQuote !== null;
		out.push(preserveTrailing ? line : line.replace(/[ \t]+$/, ""));
	}

	const next = out.length > 0 ? `${out.join(eol)}${eol}` : "";
	return { formatted: next !== text, text: next };
}

function runStdinFormatter(
	bin: string,
	args: string[],
	cwd: string,
	text: string,
	signal?: AbortSignal,
	timeoutMs = 2500,
): Promise<string | null> {
	return new Promise((resolve) => {
		if (signal?.aborted) { resolve(null); return; }
		let settled = false;
		const finish = (value: string | null) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			signal?.removeEventListener("abort", onAbort);
			resolve(value);
		};
		let child: ReturnType<typeof spawn>;
		try {
			child = spawn(bin, args, {
				cwd,
				env: buildSafeLanguageEnv({ PYTHONDONTWRITEBYTECODE: "1" }),
				stdio: ["pipe", "pipe", "ignore"],
				windowsHide: true,
			});
		} catch {
			resolve(null);
			return;
		}
		const onAbort = () => {
			try { child.kill(); } catch { /* ignore */ }
			finish(null);
		};
		const timer = setTimeout(onAbort, timeoutMs);
		signal?.addEventListener("abort", onAbort, { once: true });

		const chunks: Buffer[] = [];
		child.stdout?.on("data", (chunk: Buffer) => chunks.push(chunk));
		child.on("error", () => finish(null));
		child.on("close", (code) => {
			if (code !== 0) { finish(null); return; }
			const out = Buffer.concat(chunks).toString("utf8");
			finish(out.length > 0 || text.length === 0 ? out : null);
		});
		child.stdin?.on("error", () => { /* ignore EPIPE */ });
		child.stdin?.end(text, "utf8");
	});
}

function pythonFormatterCandidates(cwd: string, tool: "ruff" | "black"): string[] {
	const exe = process.platform === "win32" ? `${tool}.exe` : tool;
	const binDir = process.platform === "win32" ? "Scripts" : "bin";
	const candidates: string[] = [];
	const localVenv = join(cwd, ".venv", binDir, exe);
	const altVenv = join(cwd, "venv", binDir, exe);
	if (existsSync(localVenv)) candidates.push(localVenv);
	if (existsSync(altVenv)) candidates.push(altVenv);
	candidates.push(exe);
	return candidates;
}

/** Try formatting Python via `.venv` or `$PATH` `ruff` / `black`; returns null if unavailable. */
export async function tryExternalPythonFormatter(
	cwd: string,
	filePath: string,
	text: string,
	signal?: AbortSignal,
): Promise<string | null> {
	for (const bin of pythonFormatterCandidates(cwd, "ruff")) {
		const out = await runStdinFormatter(bin, ["format", "--stdin-filename", filePath, "-"], cwd, text, signal);
		if (out !== null) return out;
	}
	for (const bin of pythonFormatterCandidates(cwd, "black")) {
		const out = await runStdinFormatter(bin, ["--quiet", "--stdin-filename", filePath, "-"], cwd, text, signal);
		if (out !== null) return out;
	}
	return null;
}

/** Clean trailing horizontal whitespace and ensure a trailing newline (skips Markdown hard breaks). */
export function formatPlainCodeWhitespace(text: string, filePath: string): { formatted: boolean; text: string } {
	if (!text || MARKDOWN_EXTS.has(fileExt(filePath))) {
		return { formatted: false, text };
	}
	const eol: "\n" | "\r\n" = text.includes("\r\n") ? "\r\n" : "\n";
	const endsWithNewline = text.endsWith("\n");
	const lines = text.split(/\r?\n/);
	if (endsWithNewline) lines.pop();
	const cleaned = lines.map((line) => line.replace(/[ \t]+$/, ""));
	const next = cleaned.length > 0 ? `${cleaned.join(eol)}${eol}` : "";
	return { formatted: next !== text, text: next };
}
