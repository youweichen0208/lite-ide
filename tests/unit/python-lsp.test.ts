import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { LanguageManager } from "../../server/language/manager.js";

describe("Python LSP (bundled Pyright)", () => {
	const root = mkdtempSync(join(tmpdir(), "pi-py-lsp-"));
	const mgr = new LanguageManager({ dataDir: join(root, "data") });

	writeFileSync(
		join(root, "helper.py"),
		[
			"def two_sum(nums: list[int], target: int) -> tuple[int, int]:",
			"    \"\"\"Return indices of two numbers adding up to target.\"\"\"",
			"    seen: dict[int, int] = {}",
			"    for idx, val in enumerate(nums):",
			"        if target - val in seen:",
			"            return (seen[target - val], idx)",
			"        seen[val] = idx",
			"    return (-1, -1)",
			"",
		].join("\n"),
	);
	writeFileSync(
		join(root, "solution.py"),
		[
			"from helper import two_sum",
			"",
			"def solve() -> tuple[int, int]:",
			"    return two_sum([2, 7, 11, 15], 9)",
			"",
			"if __name__ == '__main__':",
			"    print(solve())",
			"",
		].join("\n"),
	);

	afterAll(async () => {
		await mgr.dispose();
		rmSync(root, { recursive: true, force: true, maxRetries: 10 });
	});

	it("provides hover, cross-file go-to-definition, references, and document symbols for .py files", async () => {
		const hover = await mgr.hover({
			clientId: "py-test",
			cwd: root,
			path: "solution.py",
			line: 4,
			col: 14,
		});
		expect(hover.ok, JSON.stringify(hover)).toBe(true);
		if (hover.ok) {
			expect(hover.hover?.markdown).toContain("two_sum");
			expect(hover.status?.language).toBe("python");
			expect(hover.status?.state).toBe("ready");
		}

		const def = await mgr.definition({
			clientId: "py-test",
			cwd: root,
			path: "solution.py",
			line: 4,
			col: 14,
		});
		expect(def.ok, JSON.stringify(def)).toBe(true);
		if (def.ok) {
			expect(def.locations.some((loc) => loc.kind === "workspace" && loc.path === "helper.py" && loc.line === 1)).toBe(true);
		}

		const refs = await mgr.references({
			clientId: "py-test",
			cwd: root,
			path: "helper.py",
			line: 1,
			col: 6,
		});
		expect(refs.ok, JSON.stringify(refs)).toBe(true);
		if (refs.ok) {
			expect(refs.locations.some((loc) => loc.kind === "workspace" && loc.path === "solution.py")).toBe(true);
		}

		const syms = await mgr.documentSymbols({
			clientId: "py-test",
			cwd: root,
			path: "solution.py",
		});
		expect(syms.ok, JSON.stringify(syms)).toBe(true);
		if (syms.ok) {
			expect(syms.symbols.some((s) => s.name === "solve")).toBe(true);
		}
	}, 30_000);
});
