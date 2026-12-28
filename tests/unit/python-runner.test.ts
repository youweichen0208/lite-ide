import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { discoverPythonInterpreters } from "../../server/python-env.js";
import { PythonRunManager, type PythonRunEvent } from "../../server/python-runner.js";
import { parsePythonTracebackLine } from "../../web/src/python-traceback.js";

describe("PythonRunManager & interpreter discovery", () => {
	const root = mkdtempSync(join(tmpdir(), "pi-py-runner-"));
	const runner = new PythonRunManager();

	afterAll(() => {
		runner.dispose();
		rmSync(root, { recursive: true, force: true, maxRetries: 10 });
	});

	it("discovers at least one usable Python interpreter", async () => {
		const list = await discoverPythonInterpreters(root, true);
		expect(list.length).toBeGreaterThan(0);
		expect(list[0].version).toMatch(/^\d+\.\d+/);
	});

	it("streams UTF-8 stdout, batch stdin for coding problems, and exit code 0", async () => {
		writeFileSync(
			join(root, "solve.py"),
			[
				"import sys",
				"nums = list(map(int, sys.stdin.read().split()))",
				"print('结果:', sum(nums))",
			].join("\n"),
		);
		const events: PythonRunEvent[] = [];
		const { done } = await runner.startRun(
			{ clientId: "c1", cwd: root, path: "solve.py", stdin: "10 20 12\n", closeStdin: true },
			(ev) => events.push(ev),
		);
		await done;

		const stdout = events.filter((e) => e.type === "stdout").map((e) => e.text).join("");
		const exit = events.find((e) => e.type === "exit");
		expect(stdout).toContain("结果: 42");
		expect(exit && exit.type === "exit" ? exit.code : -1).toBe(0);
	});

	it("supports interactive stdin lines and stops runaway infinite loops cleanly", async () => {
		writeFileSync(
			join(root, "interactive.py"),
			[
				"name = input()",
				"print('hi', name)",
			].join("\n"),
		);
		const events: PythonRunEvent[] = [];
		const { runId, done } = await runner.startRun(
			{ clientId: "c1", cwd: root, path: "interactive.py", closeStdin: false },
			(ev) => events.push(ev),
		);
		expect(runner.writeStdin("c1", runId, "Alice\n", true)).toBe(true);
		await done;
		const stdout = events.filter((e) => e.type === "stdout").map((e) => e.text).join("");
		expect(stdout).toContain("hi Alice");

		writeFileSync(join(root, "loop.py"), "import time\nwhile True:\n    time.sleep(0.05)\n");
		const loopEvents: PythonRunEvent[] = [];
		const loopRun = await runner.startRun(
			{ clientId: "c1", cwd: root, path: "loop.py", closeStdin: true },
			(ev) => loopEvents.push(ev),
		);
		await new Promise((r) => setTimeout(r, 120));
		expect(runner.stopRun("c1", loopRun.runId)).toBe(true);
		await loopRun.done;
		const loopExit = loopEvents.find((e) => e.type === "exit");
		expect(loopExit && loopExit.type === "exit" ? loopExit.stopped : false).toBe(true);
	});

	it("rejects paths outside workspace and non-.py files, and parses Python traceback lines", async () => {
		writeFileSync(join(root, "note.txt"), "hello");
		await expect(
			runner.startRun({ clientId: "c1", cwd: root, path: "../escape.py" }, () => {}),
		).rejects.toThrow(/outside workspace/i);
		await expect(
			runner.startRun({ clientId: "c1", cwd: root, path: "note.txt" }, () => {}),
		).rejects.toThrow(/\.py/i);

		const hit = parsePythonTracebackLine(`  File "${join(root, "sub/broken.py")}", line 14, in solve`, root);
		expect(hit).toEqual({
			prefix: "  ",
			linkText: `File "${join(root, "sub/broken.py")}", line 14`,
			suffix: ", in solve",
			relPath: "sub/broken.py",
			line: 14,
		});
	});
});
