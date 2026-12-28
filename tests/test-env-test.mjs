import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { profileEnv } from "./lib/fixture-env.mjs";
import { testEnv } from "./lib/test-env.mjs";

test("isolated test fixtures set LITE_IDE_DATA_DIR, offline mode and HOME isolation", t => {
	const root = mkdtempSync(join(tmpdir(), "lite-ide-env-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const env = testEnv(profileEnv(root));
	assert.equal(env.LITE_IDE_OFFLINE, "1");
	assert.equal(env.AWS_EC2_METADATA_DISABLED, "true");
	assert.equal(env.LITE_IDE_DATA_DIR, root);
	assert.equal(env.HOME, env.USERPROFILE);
});

function check(source) {
	execFileSync(process.execPath, ["--input-type=module", "-e", `
		import assert from 'node:assert/strict';
		import { testEnv, scrubHostEnv } from ${JSON.stringify(new URL("./lib/test-env.mjs", import.meta.url).href)};
		${source}
	`], {
		env: {
			...testEnv(),
			LITE_IDE_TOKEN: "host-token",
			LITE_IDE_DATA_DIR: "/host/data",
			PI_WEB_TOKEN: "legacy-token",
			ANTHROPIC_API_KEY: "host-key",
			OPENAI_API_KEY: "host-key",
			GITHUB_TOKEN: "tooling-token",
			ELECTRON_RUN_AS_NODE: "1",
		},
		stdio: "pipe",
	});
}

test("child snapshots remove host workbench vars and credentials without mutating parent", () => {
	check(`
		const env = testEnv();
		for (const key of ['LITE_IDE_TOKEN', 'LITE_IDE_DATA_DIR', 'PI_WEB_TOKEN', 'ANTHROPIC_API_KEY', 'OPENAI_API_KEY']) {
			assert.equal(env[key], undefined, key);
		}
		assert.equal(env.LITE_IDE_PKG_ROOT, process.cwd());
		assert.equal(env.AWS_EC2_METADATA_DISABLED, "true");
		assert.equal(process.env.LITE_IDE_TOKEN, 'host-token');
		assert.equal(env.GITHUB_TOKEN, 'tooling-token');
		assert.equal(env.ELECTRON_RUN_AS_NODE, '1');
		assert.equal(testEnv({ LITE_IDE_TOKEN: 'fixture-token' }).LITE_IDE_TOKEN, 'fixture-token');
	`);
});

test("scrub clears host workbench vars once and preserves subsequent explicit fixture settings", () => {
	check(`
		scrubHostEnv();
		assert.equal(process.env.LITE_IDE_TOKEN, undefined);
		assert.equal(process.env.ANTHROPIC_API_KEY, undefined);
		process.env.LITE_IDE_TOKEN = 'fixture-token';
		const env = testEnv();
		assert.equal(env.LITE_IDE_TOKEN, 'fixture-token');
		assert.equal(env.GITHUB_TOKEN, 'tooling-token');
	`);
});
