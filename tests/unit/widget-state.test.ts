import { describe, expect, it } from "vitest";
import { applyWidgetStateOps, assertWidgetState, diffWidgetState } from "../../server/widgets/state.js";

describe("widget state", () => {
	it("applies independent changes without losing either frame's value", () => {
		const initial = { items: { a: { done: false } }, count: 0 };
		const fromA = applyWidgetStateOps(initial, [{ op: "set", path: ["items", "a", "done"], value: true }]);
		const fromB = applyWidgetStateOps(fromA, [{ op: "set", path: ["items", "b"], value: { done: false } }]);
		expect(fromB).toEqual({ items: { a: { done: true }, b: { done: false } }, count: 0 });
		expect(initial).toEqual({ items: { a: { done: false } }, count: 0 });
	});

	it("uses the last write for the same key and deletes atomically", () => {
		const next = applyWidgetStateOps({ a: 1, b: 2 }, [
			{ op: "set", path: ["a"], value: 2 },
			{ op: "set", path: ["a"], value: 3 },
			{ op: "delete", path: ["b"] },
		]);
		expect(next).toEqual({ a: 3 });
	});

	it("rejects the whole operation when a path is missing or unsafe", () => {
		const initial = { safe: { value: 1 } };
		expect(() => applyWidgetStateOps(initial, [
			{ op: "set", path: ["safe", "value"], value: 2 },
			{ op: "set", path: ["missing", "value"], value: 3 },
		])).toThrow(/path/i);
		expect(() => applyWidgetStateOps(initial, [{ op: "set", path: ["__proto__", "polluted"], value: true }])).toThrow(/unsafe/i);
		expect(initial).toEqual({ safe: { value: 1 } });
	});

	it("diffs recipe drafts into path operations and treats arrays as values", () => {
		const before = { items: { a: false }, list: [1, 2], remove: true };
		const after = { items: { a: true, b: false }, list: [2, 1] };
		const ops = diffWidgetState(before, after);
		expect(applyWidgetStateOps(before, ops)).toEqual(after);
	});

	it("requires a bounded JSON object at the root", () => {
		expect(() => assertWidgetState(null)).toThrow(/object/i);
		expect(() => assertWidgetState({ ok: true })).not.toThrow();
	});
});
