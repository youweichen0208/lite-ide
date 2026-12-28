import { describe, expect, it } from "vitest";
import {
	computeHunkRollback,
	fileDiffHunks,
	fileDiffMarkers,
	liveFileDiffMarkers,
	liveFileDiffState,
} from "../../web/src/file-diff-markers.js";

function applyChange(text: string, change: ReturnType<typeof computeHunkRollback>): string {
	if (!change) return text;
	return text.slice(0, change.from) + change.insert + text.slice(change.to);
}

describe("fileDiffMarkers", () => {
	it("marks additions, replacements and deletions at new-file lines", () => {
		const diff = [
			"diff --git a/code.ts b/code.ts", "--- a/code.ts", "+++ b/code.ts",
			"@@ -2,5 +2,5 @@", " context", "-old", "+new", "+extra", " next", "-removed", " final",
		].join("\n");
		expect([...fileDiffMarkers(diff)]).toEqual([[3, "changed"], [4, "added"], [6, "deleted"]]);
	});
});

describe("fileDiffHunks & computeHunkRollback", () => {
	it("extracts exact deleted and modified lines per hunk and rolls each back cleanly", () => {
		const diff = [
			"diff --git a/code.ts b/code.ts", "--- a/code.ts", "+++ b/code.ts",
			"@@ -1,6 +1,5 @@", " line1", "-old2", "+new2", "+extra3", " line3", "-goneA", "-goneB", " line6",
		].join("\n");
		const hunks = fileDiffHunks(diff, 5);
		expect(hunks).toEqual([
			{ startLine: 2, endLine: 3, kind: "changed", oldLines: ["old2"], newLineCount: 2 },
			{ startLine: 5, endLine: 5, kind: "deleted", oldLines: ["goneA", "goneB"], newLineCount: 0 },
		]);

		const current = ["line1", "new2", "extra3", "line3", "line6"].join("\n");
		// Rollback deleted hunk at line 5 -> inserts goneA, goneB before line6
		const afterDelRestore = applyChange(current, computeHunkRollback(current, hunks[1]));
		expect(afterDelRestore).toBe(["line1", "new2", "extra3", "line3", "goneA", "goneB", "line6"].join("\n"));

		// Rollback changed hunk lines 2..3 -> replaces new2+extra3 with old2
		const afterChangeRestore = applyChange(current, computeHunkRollback(current, hunks[0]));
		expect(afterChangeRestore).toBe(["line1", "old2", "line3", "line6"].join("\n"));
	});

	it("handles pure deletion at EOF and pure addition rollback", () => {
		const base = ["a", "b", "c"].join("\n");
		const draftDeletedEof = ["a", "b"].join("\n");
		const delState = liveFileDiffState(base, draftDeletedEof, "");
		const delHunk = delState.hunksByLine.get(2)!;
		expect(delHunk).toMatchObject({ startLine: 2, kind: "deleted", oldLines: ["c"], insertAfter: true });
		expect(applyChange(draftDeletedEof, computeHunkRollback(draftDeletedEof, delHunk))).toBe(base);

		const draftAdded = ["a", "x", "y", "b", "c"].join("\n");
		const addState = liveFileDiffState(base, draftAdded, "");
		const addHunk = addState.hunksByLine.get(2)!;
		expect(addHunk).toMatchObject({ startLine: 2, endLine: 3, kind: "added", oldLines: [], newLineCount: 2 });
		expect(applyChange(draftAdded, computeHunkRollback(draftAdded, addHunk))).toBe(base);
	});
});

describe("liveFileDiffMarkers", () => {
	it("marks live unsaved edits immediately on a clean file", () => {
		const base = ["a", "b", "c", "d"].join("\n");
		const draft = ["a", "b-edited", "c", "inserted", "d"].join("\n");
		expect([...liveFileDiffMarkers(base, draft, "")]).toEqual([
			[2, "changed"],
			[4, "added"],
		]);
	});

	it("preserves and shifts existing Git markers and deleted line previews alongside live edits", () => {
		const base = ["l1", "l2", "l3", "l4", "l5", "l6"].join("\n");
		const savedDiff = [
			"diff --git a/f.yml b/f.yml", "--- a/f.yml", "+++ b/f.yml",
			"@@ -2,5 +2,4 @@", " l2", "-gone", " l3", " l4", " l5",
		].join("\n");
		const draft = ["l1", "l2", "l3", "ddwdA", "l4", "l5", "l6"].join("\n");
		const state = liveFileDiffState(base, draft, savedDiff);
		expect(state.markers.get(3)).toBe("deleted");
		expect(state.hunksByLine.get(3)?.oldLines).toEqual(["gone"]);
		expect(state.markers.get(4)).toBe("added");
	});

	it("returns exact saved diff markers when draft matches disk", () => {
		const base = ["a", "b", "c"].join("\n");
		const savedDiff = [
			"diff --git a/a.ts b/a.ts", "--- a/a.ts", "+++ b/a.ts",
			"@@ -1,2 +1,3 @@", " a", "+b", " c",
		].join("\n");
		expect([...liveFileDiffMarkers(base, base, savedDiff)]).toEqual([[2, "added"]]);
	});
});
