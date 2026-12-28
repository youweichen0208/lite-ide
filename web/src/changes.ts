export interface ChangeLine {
	marker: " " | "+" | "-";
	text: string;
	oldLine?: number;
	newLine?: number;
}

export interface ChangedFile {
	path: string;
	oldPath?: string;
	op?: "create" | "update" | "delete" | "move";
	firstChangedLine?: number;
	added: number;
	removed: number;
	counted: boolean;
	lines: ChangeLine[];
	binary?: boolean;
	unlocated?: boolean;
	truncated?: boolean;
}

export interface ReviewTurn {
	id: string;
	anchor: string;
	title: string;
	files: ChangedFile[];
	omitted: number;
}

const MAX_HUNK_LINES = 2000;

function readUnifiedHunk(rows: readonly string[], startIndex: number): { lines: ChangeLine[]; next: number; truncated: boolean } | null {
	const header = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(rows[startIndex] ?? "");
	if (!header) return null;
	let oldLine = Number(header[1]);
	let newLine = Number(header[2]);
	const lines: ChangeLine[] = [];
	let truncated = false;
	let i = startIndex + 1;
	for (; i < rows.length; i++) {
		const row = rows[i];
		if (row.startsWith("diff --git ") || row.startsWith("@@")) break;
		if (row.startsWith("\\")) continue;
		const prefix = row[0];
		if (prefix !== " " && prefix !== "+" && prefix !== "-") break;
		if (lines.length >= MAX_HUNK_LINES) {
			truncated = true;
			continue;
		}
		const text = row.slice(1);
		if (prefix === "+") lines.push({ marker: "+", text, newLine: newLine++ });
		else if (prefix === "-") lines.push({ marker: "-", text, oldLine: oldLine++ });
		else lines.push({ marker: " ", text, oldLine: oldLine++, newLine: newLine++ });
	}
	return { lines, next: i, truncated };
}

function pathName(value: string, stripPrefix = true): string {
	let path = value.replace(/\t.*$/, "");
	if (path.startsWith('"')) try { path = JSON.parse(path); } catch { /* ignore */ }
	return stripPrefix ? path.replace(/^[ab]\//, "") : path;
}

/** Parse Git patches without treating header-looking source lines as metadata. */
export function parseUnifiedDiff(text: string): ChangedFile[] {
	const files: ChangedFile[] = [];
	let file: ChangedFile | undefined;
	const rows = text.split(/\r?\n/);
	for (let index = 0; index < rows.length; index++) {
		const raw = rows[index];
		if (raw.startsWith("diff --git ")) {
			file = { path: "", added: 0, removed: 0, counted: true, lines: [] };
			files.push(file);
			const match = /^diff --git ("(?:[^"\\]|\\.)*"|a\/.*?) ("(?:[^"\\]|\\.)*"|b\/.*)$/.exec(raw);
			if (match) { file.oldPath = pathName(match[1]); file.path = pathName(match[2]); }
			continue;
		}
		if (!file) continue;
		if (raw.startsWith("@@")) {
			const hunk = readUnifiedHunk(rows, index);
			if (!hunk) { file.truncated = true; continue; }
			if (hunk.truncated) file.truncated = true;
			for (const line of hunk.lines) {
				file.lines.push(line);
				if (line.marker === "+") file.added++;
				if (line.marker === "-") file.removed++;
			}
			index = hunk.next - 1;
			continue;
		}
		if (raw.startsWith("+++ ") && raw !== "+++ /dev/null") file.path = pathName(raw.slice(4));
		else if (raw.startsWith("--- ") && raw !== "--- /dev/null") file.oldPath = pathName(raw.slice(4));
		else if (raw.startsWith("deleted file mode ") || raw === "+++ /dev/null") file.op = "delete";
		else if (raw.startsWith("new file mode ") || raw === "--- /dev/null") file.op = "create";
		else if (raw.startsWith("rename from ")) file.oldPath = pathName(raw.slice(12), false);
		else if (raw.startsWith("rename to ")) { file.path = pathName(raw.slice(10), false); file.op = "move"; }
		else if (raw.startsWith("Binary files ") || raw === "GIT binary patch") file.binary = true;
		else if (raw === "\\ Preview truncated") file.truncated = true;
	}
	for (const item of files) if (item.binary || item.truncated || !item.lines.length) item.counted = false;
	return files.filter((item) => item.path);
}

/** Word LCS with a bounded matrix; huge lines use the shared prefix/suffix. */
export function changedWords(text: string, peer: string): { text: string; changed: boolean }[] {
	const words = text.match(/\s+|[\p{L}\p{N}_]+|[^\s\p{L}\p{N}_]/gu) ?? [];
	const other = peer.match(/\s+|[\p{L}\p{N}_]+|[^\s\p{L}\p{N}_]/gu) ?? [];
	const shared = new Set<number>();
	if (words.length * other.length <= 250000) {
		const width = other.length + 1;
		const matrix = new Uint32Array((words.length + 1) * width);
		for (let i = words.length - 1; i >= 0; i--) for (let j = other.length - 1; j >= 0; j--) {
			matrix[i * width + j] = words[i] === other[j] ? matrix[(i + 1) * width + j + 1] + 1 : Math.max(matrix[(i + 1) * width + j], matrix[i * width + j + 1]);
		}
		for (let i = 0, j = 0; i < words.length && j < other.length;) {
			if (words[i] === other[j]) { shared.add(i++); j++; }
			else if (matrix[(i + 1) * width + j] >= matrix[i * width + j + 1]) i++;
			else j++;
		}
	} else {
		let start = 0, end = 0;
		while (start < words.length && start < other.length && words[start] === other[start]) shared.add(start++);
		while (end < words.length - start && end < other.length - start && words.at(-end - 1) === other.at(-end - 1)) { shared.add(words.length - end - 1); end++; }
	}
	const parts: { text: string; changed: boolean }[] = [];
	words.forEach((word, index) => {
		const changed = !shared.has(index);
		const last = parts.at(-1);
		if (last?.changed === changed) last.text += word;
		else parts.push({ text: word, changed });
	});
	return parts;
}

export type VisibleDiff = { kind: "line"; index: number } | { kind: "gap"; start: number; end: number };
export function foldDiff(lines: ChangeLine[]): VisibleDiff[] {
	const rows: VisibleDiff[] = [];
	for (let index = 0; index < lines.length;) {
		if (lines[index].marker !== " ") { rows.push({ kind: "line", index: index++ }); continue; }
		let end = index;
		while (end < lines.length && lines[end].marker === " ") end++;
		const startHidden = index === 0 ? index : Math.min(index + 3, end);
		const endHidden = end === lines.length ? end : Math.max(startHidden, end - 3);
		if (endHidden - startHidden > 4) {
			for (let n = index; n < startHidden; n++) rows.push({ kind: "line", index: n });
			rows.push({ kind: "gap", start: startHidden, end: endHidden });
			for (let n = endHidden; n < end; n++) rows.push({ kind: "line", index: n });
		} else for (let n = index; n < end; n++) rows.push({ kind: "line", index: n });
		index = end;
	}
	return rows;
}
