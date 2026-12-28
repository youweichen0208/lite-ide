import { describe, expect, it } from "vitest";
import { EMPTY_NAV_HISTORY, pushNavigation, stepNavigation, type CodeNavTarget } from "../../web/src/code-navigation.js";

const ws = (path: string, line = 1, col = 1): CodeNavTarget => ({
	kind: "workspace",
	cwd: "/repo",
	path,
	name: path.split("/").at(-1) || path,
	line,
	col,
});

describe("code-navigation history stack", () => {
	it("replaces initial line-1 placeholder with actual jump origin and navigates back/forward cleanly", () => {
		let state = pushNavigation(EMPTY_NAV_HISTORY, null, ws("src/app.ts", 1, 1));
		expect(state.entries).toHaveLength(1);

		// Jump from src/app.ts:42 to src/math.ts:10 -> replaces placeholder src/app.ts:1 with src/app.ts:42
		state = pushNavigation(state, ws("src/app.ts", 42, 12), ws("src/math.ts", 10, 5));
		expect(state.entries.map((e) => `${e.name}:${e.line}`)).toEqual(["app.ts:42", "math.ts:10"]);
		expect(state.index).toBe(1);

		// Back returns directly to src/app.ts:42 with no stale app.ts:1 behind it
		const back1 = stepNavigation(state, -1);
		expect(back1.target).toMatchObject({ path: "src/app.ts", line: 42, col: 12 });
		expect(back1.next.index).toBe(0);
		expect(stepNavigation(back1.next, -1).target).toBeNull();

		// Forward returns to src/math.ts:10
		const fwd1 = stepNavigation(back1.next, 1);
		expect(fwd1.target).toMatchObject({ path: "src/math.ts", line: 10, col: 5 });
		expect(fwd1.next.index).toBe(1);
	});

	it("preserves distinct non-placeholder line jumps within the same file", () => {
		let state = pushNavigation(EMPTY_NAV_HISTORY, ws("src/app.ts", 10, 1), ws("src/app.ts", 80, 4));
		state = pushNavigation(state, ws("src/app.ts", 80, 4), ws("src/math.ts", 2, 1));
		expect(state.entries.map((e) => `${e.name}:${e.line}`)).toEqual(["app.ts:10", "app.ts:80", "math.ts:2"]);
	});
});
