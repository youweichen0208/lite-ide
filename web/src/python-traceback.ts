export interface TracebackHit {
	prefix: string;
	linkText: string;
	suffix: string;
	relPath: string;
	line: number;
}

const TRACEBACK_RE = /^(\s*)(File "([^"]+)", line (\d+))(.*)$/;

/** Parse a Python traceback frame line and map it to a workspace-relative path when inside `cwd`. */
export function parsePythonTracebackLine(lineText: string, cwd: string): TracebackHit | null {
	const match = TRACEBACK_RE.exec(lineText);
	if (!match) return null;
	const [, prefix, linkText, rawPath, lineStr, suffix] = match;
	const line = Number.parseInt(lineStr, 10);
	if (!Number.isFinite(line) || line < 1) return null;
	const normCwd = cwd.replaceAll("\\", "/").replace(/\/+$/, "");
	const normPath = rawPath.replaceAll("\\", "/");
	let relPath: string | null = null;
	if (normPath.startsWith(`${normCwd}/`)) {
		relPath = normPath.slice(normCwd.length + 1);
	} else if (!normPath.startsWith("/") && !/^[A-Za-z]:\//.test(normPath) && !normPath.startsWith("<")) {
		relPath = normPath.replace(/^\.\//, "");
	}
	if (!relPath || relPath.startsWith("..")) return null;
	return { prefix, linkText, suffix, relPath, line };
}
