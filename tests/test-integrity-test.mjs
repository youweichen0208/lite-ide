import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { checkTestIntegrity } from "../scripts/check-test-integrity.mjs";

function fixture(t, entries) {
	const root = mkdtempSync(join(tmpdir(), "lite-ide-integrity-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	for (const [file, body] of Object.entries({
		"tests/run-smoke.mjs": 'const ALL = ["example-test"]',
		"tests/example-test.mjs": "",
		"package.json": '{"scripts":{"test":"node tests/example-test.mjs"}}',
		".github/workflows/job.yml": "jobs: {}",
		...entries,
	})) {
		mkdirSync(dirname(join(root, file)), { recursive: true });
		writeFileSync(join(root, file), body);
	}
	return checkTestIntegrity(root).errors.join("\n");
}

test("resolves server output to its source before build, even with stale dist files", t => {
	const result = fixture(t, {
		"server/ok.ts": "export const ok = true",
		"dist/server/removed.js": "",
		"tests/lib/helper.mjs": 'import "../../dist/server/ok.js"; await import("../../dist/server/removed.js");',
		"tests/unit/example.test.ts": 'export * from "./missing.js";',
	});
	assert.match(result, /helper\.mjs.*removed\.js/);
	assert.match(result, /example\.test\.ts.*missing\.js/);
	assert.doesNotMatch(result, /ok\.js/);
});

test("reports missing npm, smoke and CI entries and rejects live smoke defaults", t => {
	const result = fixture(t, {
		"tests/run-smoke.mjs": 'const ALL = ["missing-smoke", "live-smoke-test"]',
		"tests/live-smoke-test.mjs": "",
		"package.json": '{"scripts":{"test:foo":"node --import tsx tests/no-package.mjs"}}',
		".github/workflows/job.yml": "jobs:\n  ci:\n    steps:\n      - run: node tests/gone.mjs\n      - run: npm run test:missing",
	});
	for (const name of ["missing-smoke", "live-smoke-test", "no-package", "gone.mjs", "test:missing"]) {
		assert(result.includes(name), result);
	}
});

test("headless tests let Playwright choose its shell if there is no Chrome override", t => {
	assert.equal(fixture(t, {
		"tests/example-test.mjs": 'await chromium.launch({ executablePath: CHROME_PATH });',
	}), "");
	for (const op of ["||", "??"]) {
		const result = fixture(t, {
			"tests/example-test.mjs": `await chromium.launch({ executablePath: CHROME_PATH ${op} chromium.executablePath() });`,
		});
		assert.match(result, /headless shell/);
	}
});

test("terminal messages must use workspaceId instead of conversationId", t => {
	const result = fixture(t, {
		"tests/example-test.mjs": 'send({ type: "terminal_create", conversationId: "c1" });',
	});
	assert.match(result, /must use workspaceId/);
});

test("current repository passes checkTestIntegrity with zero errors", () => {
	const { errors, smoke } = checkTestIntegrity(process.cwd());
	assert.deepEqual(errors, []);
	assert(smoke > 0);
});
