import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { formatJsonDocument, formatPlainCodeWhitespace, formatPythonFallback } from "../../server/language/format.js";
import { LanguageManager } from "../../server/language/manager.js";
import { EMPTY_NAV_HISTORY, pushNavigation, stepNavigation, type CodeNavTarget } from "../../web/src/code-navigation.js";
import { DoubleShiftDetector } from "../../web/src/double-shift.js";

describe("DoubleShiftDetector", () => {
	it("triggers on a clean bare double-Shift tap within the window", () => {
		const det = new DoubleShiftDetector();
		expect(det.keydown({ key: "Shift", ctrlKey: false, metaKey: false, altKey: false, now: 100 })).toBe(false);
		expect(det.keyup({ key: "Shift", ctrlKey: false, metaKey: false, altKey: false, now: 180 })).toBe(false);
		expect(det.keydown({ key: "Shift", ctrlKey: false, metaKey: false, altKey: false, now: 300 })).toBe(false);
		expect(det.keyup({ key: "Shift", ctrlKey: false, metaKey: false, altKey: false, now: 380 })).toBe(true);
		// Third tap does not immediately double-fire without a fresh pair
		expect(det.keydown({ key: "Shift", ctrlKey: false, metaKey: false, altKey: false, now: 450 })).toBe(false);
		expect(det.keyup({ key: "Shift", ctrlKey: false, metaKey: false, altKey: false, now: 500 })).toBe(false);
	});

	it("rejects chords, holds, slow taps, repeats, IME composing, and cancel()", () => {
		const det = new DoubleShiftDetector();

		// Shift+A chord
		det.keydown({ key: "Shift", ctrlKey: false, metaKey: false, altKey: false, now: 100 });
		det.keydown({ key: "A", ctrlKey: false, metaKey: false, altKey: false, now: 140 });
		expect(det.keyup({ key: "Shift", ctrlKey: false, metaKey: false, altKey: false, now: 180 })).toBe(false);
		det.keydown({ key: "Shift", ctrlKey: false, metaKey: false, altKey: false, now: 260 });
		expect(det.keyup({ key: "Shift", ctrlKey: false, metaKey: false, altKey: false, now: 320 })).toBe(false);

		// Shift+F12 chord
		det.cancel();
		det.keydown({ key: "Shift", ctrlKey: false, metaKey: false, altKey: false, now: 1000 });
		det.keyup({ key: "Shift", ctrlKey: false, metaKey: false, altKey: false, now: 1080 });
		det.keydown({ key: "Shift", ctrlKey: false, metaKey: false, altKey: false, now: 1180 });
		det.keydown({ key: "F12", ctrlKey: false, metaKey: false, altKey: false, now: 1200 });
		expect(det.keyup({ key: "Shift", ctrlKey: false, metaKey: false, altKey: false, now: 1240 })).toBe(false);

		// Long Shift hold (> 350ms)
		det.cancel();
		det.keydown({ key: "Shift", ctrlKey: false, metaKey: false, altKey: false, now: 2000 });
		expect(det.keyup({ key: "Shift", ctrlKey: false, metaKey: false, altKey: false, now: 2500 })).toBe(false);
		det.keydown({ key: "Shift", ctrlKey: false, metaKey: false, altKey: false, now: 2600 });
		expect(det.keyup({ key: "Shift", ctrlKey: false, metaKey: false, altKey: false, now: 2680 })).toBe(false);

		// Slow gap (> 420ms)
		det.cancel();
		det.keydown({ key: "Shift", ctrlKey: false, metaKey: false, altKey: false, now: 3000 });
		det.keyup({ key: "Shift", ctrlKey: false, metaKey: false, altKey: false, now: 3080 });
		det.keydown({ key: "Shift", ctrlKey: false, metaKey: false, altKey: false, now: 3600 });
		expect(det.keyup({ key: "Shift", ctrlKey: false, metaKey: false, altKey: false, now: 3680 })).toBe(false);

		// Interrupted by pointer click (cancel)
		det.cancel();
		det.keydown({ key: "Shift", ctrlKey: false, metaKey: false, altKey: false, now: 4000 });
		det.keyup({ key: "Shift", ctrlKey: false, metaKey: false, altKey: false, now: 4050 });
		det.cancel();
		det.keydown({ key: "Shift", ctrlKey: false, metaKey: false, altKey: false, now: 4150 });
		expect(det.keyup({ key: "Shift", ctrlKey: false, metaKey: false, altKey: false, now: 4210 })).toBe(false);

		// IME composing
		det.keydown({ key: "Shift", ctrlKey: false, metaKey: false, altKey: false, isComposing: true, now: 5000 });
		expect(det.keyup({ key: "Shift", ctrlKey: false, metaKey: false, altKey: false, isComposing: true, now: 5050 })).toBe(false);
	});
});

describe("cross-file navigation with replaceSameFileOrigin", () => {
	it("updates the current file cursor line in place without leaving duplicate stops", () => {
		const f1: CodeNavTarget = { kind: "workspace", cwd: "/proj-a", path: "a.ts", name: "a.ts", line: 1, col: 1 };
		const f2Open: CodeNavTarget = { kind: "workspace", cwd: "/proj-a", path: "b.ts", name: "b.ts", line: 30, col: 1 };
		const f2Cursor: CodeNavTarget = { kind: "workspace", cwd: "/proj-a", path: "b.ts", name: "b.ts", line: 45, col: 7 };
		const f3Other: CodeNavTarget = { kind: "workspace", cwd: "/proj-b", path: "c.ts", name: "c.ts", line: 10, col: 1 };

		let state = pushNavigation(EMPTY_NAV_HISTORY, f1, f2Open, { replaceSameFileOrigin: true });
		state = pushNavigation(state, f2Cursor, f3Other, { replaceSameFileOrigin: true });
		expect(state.entries).toHaveLength(3);

		const back1 = stepNavigation(state, -1);
		expect(back1.target).toEqual(f2Cursor);
		const back2 = stepNavigation(back1.next, -1);
		expect(back2.target).toEqual(f1);
		const fwd1 = stepNavigation(back2.next, 1);
		expect(fwd1.target).toEqual(f2Cursor);
		const fwd2 = stepNavigation(fwd1.next, 1);
		expect(fwd2.target).toEqual(f3Other);
	});
});

describe("document formatters", () => {
	const tempDirs: string[] = [];
	const managers: LanguageManager[] = [];

	afterAll(async () => {
		for (const mgr of managers) await mgr.dispose();
		for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
	});

	it("formats JSON/JSONC preserving comments and leaves malformed JSON untouched", () => {
		const jsonc = '// comment\n{"a":1,"b":[1,2]}\n';
		const res = formatJsonDocument(jsonc, "config.jsonc");
		expect(res.formatted).toBe(true);
		expect(res.text).toContain("// comment");
		expect(res.text).toContain('"a": 1');
		expect(res.text.endsWith("\n")).toBe(true);

		const broken = '{"a": 1,';
		const brokenRes = formatJsonDocument(broken, "broken.json");
		expect(brokenRes.formatted).toBe(false);
		expect(brokenRes.text).toBe(broken);
	});

	it("formats Python fallback without stripping spaces inside triple-quoted strings", () => {
		const src = [
			'x = 1   ',
			'doc = """keep trailing  ',
			'line two\t',
			'"""',
			'y = 2\t',
		].join("\n");
		const res = formatPythonFallback(src);
		expect(res.formatted).toBe(true);
		expect(res.text).toBe([
			'x = 1',
			'doc = """keep trailing  ',
			'line two\t',
			'"""',
			'y = 2',
			"",
		].join("\n"));
	});

	it("preserves Markdown two-space line breaks", () => {
		const md = "line one  \nline two\n";
		const res = formatPlainCodeWhitespace(md, "README.md");
		expect(res.formatted).toBe(false);
		expect(res.text).toBe(md);
	});

	it("formats TypeScript via bundled tsgo respecting indentation and leaves zero lingering overlays", async () => {
		const dir = mkdtempSync(join(tmpdir(), "lite-ide-fmt-"));
		tempDirs.push(dir);
		mkdirSync(join(dir, "src"), { recursive: true });
		writeFileSync(join(dir, "tsconfig.json"), JSON.stringify({ compilerOptions: { target: "ES2022", module: "NodeNext" }, include: ["src"] }));
		const samplePath = join(dir, "src", "sample.ts");
		writeFileSync(samplePath, "export function existing(): number {\n\treturn 1;\n}\n");

		const mgr = new LanguageManager({ dataDir: join(dir, ".data") });
		managers.push(mgr);

		const tabSrc = "export function sum(a:number,b:number){\n\tif(a>0){return a+b;}\n\treturn 0;\n}\n";
		const tabRes = await mgr.formatDocument({ clientId: "fmt-test", cwd: dir, path: "src/sample.ts", text: tabSrc });
		expect(tabRes.ok).toBe(true);
		if (!tabRes.ok) return;
		expect(tabRes.formatted).toBe(true);
		expect(tabRes.text).toContain("export function sum(a: number, b: number) {");
		expect(tabRes.text).toContain("\tif (a > 0) { return a + b; }");

		const spaceSrc = "export function mul(a:number,b:number){\n  if(a>0){\n    return a*b;\n  }\n  return 0;\n}\n";
		const spaceRes = await mgr.formatDocument({ clientId: "fmt-test", cwd: dir, path: "src/sample.ts", text: spaceSrc });
		expect(spaceRes.ok).toBe(true);
		if (!spaceRes.ok) return;
		expect(spaceRes.formatted).toBe(true);
		expect(spaceRes.text).toContain("  if (a > 0) {");
		expect(spaceRes.text).toContain("    return a * b;");

		const diag = mgr.getDiagnostics(dir);
		const tsServer = diag.servers.find((s) => s.language === "typescript");
		expect(tsServer?.overlayCount ?? 0).toBe(0);
	}, 25_000);
});
