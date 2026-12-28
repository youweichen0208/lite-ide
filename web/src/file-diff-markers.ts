export type FileDiffMarker = "added" | "changed" | "deleted";

export interface DiffHunk {
	/** 1-based start line in the current document (for pure deletions, the anchor line). */
	startLine: number;
	/** 1-based inclusive end line in the current document (equals startLine for pure deletions). */
	endLine: number;
	kind: FileDiffMarker;
	/** Exact removed / pre-edit lines (without leading `-`). Empty for pure additions. */
	oldLines: string[];
	/** Number of current-document lines covered by this hunk (0 for pure deletions). */
	newLineCount: number;
	/** When a deletion occurred strictly after the last line of the file, insert after `startLine`. */
	insertAfter?: boolean;
}

export interface FileDiffState {
	markers: Map<number, FileDiffMarker>;
	hunksByLine: Map<number, DiffHunk>;
}

/** Parse a unified diff into contiguous change hunks (with exact removed/previous lines). */
export function fileDiffHunks(diff: string, docLineCount?: number): DiffHunk[] {
	const hunks: DiffHunk[] = [];
	let line = 0;
	let inHunk = false;
	let pendingOld: string[] = [];
	let pendingNewStart = 0;
	let pendingNewCount = 0;

	const flushBlock = () => {
		if (pendingOld.length === 0 && pendingNewCount === 0) return;
		if (pendingNewCount === 0) {
			const clampedAfter = docLineCount !== undefined && docLineCount > 0 && line > docLineCount;
			const anchor = clampedAfter ? docLineCount : Math.max(1, line);
			hunks.push({
				startLine: anchor,
				endLine: anchor,
				kind: "deleted",
				oldLines: pendingOld,
				newLineCount: 0,
				...(clampedAfter ? { insertAfter: true } : {}),
			});
		} else {
			hunks.push({
				startLine: pendingNewStart,
				endLine: pendingNewStart + pendingNewCount - 1,
				kind: pendingOld.length > 0 ? "changed" : "added",
				oldLines: pendingOld,
				newLineCount: pendingNewCount,
			});
		}
		pendingOld = [];
		pendingNewStart = 0;
		pendingNewCount = 0;
	};

	for (const text of diff.split("\n")) {
		const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(text);
		if (hunk) {
			flushBlock();
			line = Number(hunk[1]);
			inHunk = true;
			continue;
		}
		if (text.startsWith("diff --git ") || text.startsWith("--- ") || text.startsWith("+++ ")) {
			flushBlock();
			inHunk = false;
			continue;
		}
		if (!inHunk) continue;
		if (text.startsWith("\\")) continue;
		if (text.startsWith("-")) {
			if (pendingNewCount > 0) flushBlock();
			pendingOld.push(text.slice(1));
			continue;
		}
		if (text.startsWith("+")) {
			if (pendingNewCount === 0) pendingNewStart = line;
			pendingNewCount++;
			line++;
			continue;
		}
		flushBlock();
		if (text.startsWith(" ")) line++;
	}
	flushBlock();
	return hunks;
}

function indexHunks(hunks: readonly DiffHunk[]): FileDiffState {
	const markers = new Map<number, FileDiffMarker>();
	const hunksByLine = new Map<number, DiffHunk>();
	for (const hunk of hunks) {
		if (hunk.kind === "deleted") {
			if (!markers.has(hunk.startLine)) {
				markers.set(hunk.startLine, "deleted");
				hunksByLine.set(hunk.startLine, hunk);
			}
			continue;
		}
		for (let l = hunk.startLine; l <= hunk.endLine; l++) {
			// When a replacement block has more new lines than old lines, preserve exact
			// line-level `changed` vs `added` distinction while sharing the owning DiffHunk.
			const lineKind: FileDiffMarker =
				hunk.kind === "changed" && l - hunk.startLine >= hunk.oldLines.length ? "added" : hunk.kind;
			markers.set(l, lineKind);
			hunksByLine.set(l, hunk);
		}
	}
	return { markers, hunksByLine };
}

/** Map a unified diff's new-file line numbers to editor gutter markers. */
export function fileDiffMarkers(diff: string): Map<number, FileDiffMarker> {
	return indexHunks(fileDiffHunks(diff)).markers;
}

const MAX_LCS_CELLS = 200_000;

/**
 * Combine saved Git diff hunks (aligned to `baseText`) with live unsaved in-editor edits
 * (`draftText`) so added/modified/deleted lines show gutter markers AND clickable hunk
 * previews immediately while typing, before saving to disk.
 */
export function liveFileDiffState(
	baseText: string,
	draftText: string,
	savedDiff: string,
): FileDiffState {
	const oldLines = baseText.split("\n");
	const savedHunks = savedDiff ? fileDiffHunks(savedDiff, oldLines.length) : [];
	if (draftText === baseText) return indexHunks(savedHunks);

	const newLines = draftText.split("\n");
	const oldLen = oldLines.length;
	const newLen = newLines.length;

	// Trim identical prefix & suffix so typical live edits only diff a few lines in <0.1ms.
	let prefix = 0;
	while (prefix < oldLen && prefix < newLen && oldLines[prefix] === newLines[prefix]) {
		prefix++;
	}
	let suffix = 0;
	while (
		suffix < oldLen - prefix &&
		suffix < newLen - prefix &&
		oldLines[oldLen - 1 - suffix] === newLines[newLen - 1 - suffix]
	) {
		suffix++;
	}

	const hunks: DiffHunk[] = [];
	const delta = newLen - oldLen;
	const suffixStartOld = oldLen - suffix + 1;

	// Carry over saved Git hunks that sit completely inside the unchanged prefix or suffix.
	for (const hunk of savedHunks) {
		if (hunk.endLine <= prefix) {
			hunks.push(hunk);
		} else if (hunk.startLine >= suffixStartOld) {
			const shiftedStart = hunk.startLine + delta;
			const shiftedEnd = hunk.endLine + delta;
			if (shiftedStart >= 1 && shiftedEnd <= newLen) {
				hunks.push({ ...hunk, startLine: shiftedStart, endLine: shiftedEnd });
			}
		}
	}

	const oldMidLen = oldLen - prefix - suffix;
	const newMidLen = newLen - prefix - suffix;

	if (oldMidLen === 0 && newMidLen > 0) {
		hunks.push({
			startLine: prefix + 1,
			endLine: prefix + newMidLen,
			kind: "added",
			oldLines: [],
			newLineCount: newMidLen,
		});
		return indexHunks(hunks);
	}
	if (newMidLen === 0 && oldMidLen > 0) {
		const insertAfter = prefix >= newLen;
		const anchor = Math.max(1, Math.min(prefix + 1, newLen));
		hunks.push({
			startLine: anchor,
			endLine: anchor,
			kind: "deleted",
			oldLines: oldLines.slice(prefix, prefix + oldMidLen),
			newLineCount: 0,
			...(insertAfter ? { insertAfter: true } : {}),
		});
		return indexHunks(hunks);
	}

	// Large paste fallback: mark the edited window in O(n) without allocating an LCS table.
	if (oldMidLen * newMidLen > MAX_LCS_CELLS) {
		hunks.push({
			startLine: prefix + 1,
			endLine: prefix + newMidLen,
			kind: "changed",
			oldLines: oldLines.slice(prefix, prefix + oldMidLen),
			newLineCount: newMidLen,
		});
		return indexHunks(hunks);
	}

	// Exact LCS DP over the trimmed middle window.
	const cols = newMidLen + 1;
	const dp = new Int32Array((oldMidLen + 1) * cols);
	for (let i = oldMidLen - 1; i >= 0; i--) {
		const oldLine = oldLines[prefix + i];
		const row = i * cols;
		const nextRow = (i + 1) * cols;
		for (let j = newMidLen - 1; j >= 0; j--) {
			if (oldLine === newLines[prefix + j]) {
				dp[row + j] = dp[nextRow + j + 1] + 1;
			} else {
				const down = dp[nextRow + j];
				const right = dp[row + j + 1];
				dp[row + j] = down >= right ? down : right;
			}
		}
	}

	let i = 0;
	let j = 0;
	let pendingOld: string[] = [];
	let pendingNewStart = 0;
	let pendingNewCount = 0;

	const flushBlock = () => {
		if (pendingOld.length === 0 && pendingNewCount === 0) return;
		if (pendingNewCount === 0) {
			const insertAfter = prefix + j >= newLen;
			const anchor = Math.max(1, Math.min(prefix + j + 1, newLen));
			hunks.push({
				startLine: anchor,
				endLine: anchor,
				kind: "deleted",
				oldLines: pendingOld,
				newLineCount: 0,
				...(insertAfter ? { insertAfter: true } : {}),
			});
		} else {
			hunks.push({
				startLine: pendingNewStart,
				endLine: pendingNewStart + pendingNewCount - 1,
				kind: pendingOld.length > 0 ? "changed" : "added",
				oldLines: pendingOld,
				newLineCount: pendingNewCount,
			});
		}
		pendingOld = [];
		pendingNewStart = 0;
		pendingNewCount = 0;
	};

	const savedByOldLine = indexHunks(savedHunks).hunksByLine;
	const emittedSaved = new Set<DiffHunk>();

	while (i < oldMidLen || j < newMidLen) {
		if (i < oldMidLen && j < newMidLen && oldLines[prefix + i] === newLines[prefix + j]) {
			flushBlock();
			const oldLineNo = prefix + i + 1;
			const savedHunk = savedByOldLine.get(oldLineNo);
			if (savedHunk && !emittedSaved.has(savedHunk) && savedHunk.startLine === savedHunk.endLine) {
				emittedSaved.add(savedHunk);
				const mappedLine = prefix + j + 1;
				hunks.push({ ...savedHunk, startLine: mappedLine, endLine: mappedLine });
			}
			i++;
			j++;
		} else if (i < oldMidLen && (j === newMidLen || dp[(i + 1) * cols + j] >= dp[i * cols + j + 1])) {
			if (pendingNewCount > 0) flushBlock();
			pendingOld.push(oldLines[prefix + i]);
			i++;
		} else {
			if (pendingNewCount === 0) pendingNewStart = prefix + j + 1;
			pendingNewCount++;
			j++;
		}
	}
	flushBlock();
	return indexHunks(hunks);
}

/** Convenience wrapper returning only the line-marker map. */
export function liveFileDiffMarkers(
	baseText: string,
	draftText: string,
	savedDiff: string,
): Map<number, FileDiffMarker> {
	return liveFileDiffState(baseText, draftText, savedDiff).markers;
}

export interface HunkRollbackChange {
	from: number;
	to: number;
	insert: string;
}

/**
 * Compute an exact character-offset change (`{ from, to, insert }`) to revert a single
 * `DiffHunk` against `docText`, suitable for a single undoable CodeMirror transaction.
 */
export function computeHunkRollback(docText: string, hunk: DiffHunk): HunkRollbackChange | null {
	const lines = docText.split("\n");
	const totalLines = lines.length;
	const lineStart = (lineNo: number): number => {
		let offset = 0;
		for (let i = 0; i < lineNo - 1 && i < totalLines; i++) {
			offset += lines[i].length + 1;
		}
		return offset;
	};
	const lineEnd = (lineNo: number): number => {
		const idx = Math.max(0, Math.min(totalLines - 1, lineNo - 1));
		return lineStart(idx + 1) + lines[idx].length;
	};

	if (hunk.kind === "deleted") {
		if (hunk.oldLines.length === 0) return null;
		const anchor = Math.max(1, Math.min(totalLines, hunk.startLine));
		if (hunk.insertAfter) {
			const pos = lineEnd(anchor);
			return { from: pos, to: pos, insert: `\n${hunk.oldLines.join("\n")}` };
		}
		const pos = lineStart(anchor);
		return { from: pos, to: pos, insert: `${hunk.oldLines.join("\n")}\n` };
	}

	const start = Math.max(1, Math.min(totalLines, hunk.startLine));
	const end = Math.max(start, Math.min(totalLines, hunk.endLine));

	if (hunk.kind === "changed") {
		return {
			from: lineStart(start),
			to: lineEnd(end),
			insert: hunk.oldLines.join("\n"),
		};
	}

	// Pure addition: remove lines `start..end` cleanly including the adjacent newline.
	if (start === 1 && end === totalLines) {
		return { from: 0, to: docText.length, insert: "" };
	}
	if (end < totalLines) {
		return { from: lineStart(start), to: lineEnd(end) + 1, insert: "" };
	}
	return { from: lineStart(start) - 1, to: lineEnd(end), insert: "" };
}
