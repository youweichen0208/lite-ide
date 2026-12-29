import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { parse } from "yaml";
import { testEnv } from "./lib/test-env.mjs";

const read = file => readFileSync(file, "utf8");
const manifest = JSON.parse(read("package.json"));
const builder = parse(read("electron-builder.yml"));
const workflow = parse(read(".github/workflows/release-desktop.yml"));

test("npm and desktop lockfile versions and packaging stay aligned", () => {
	const lock = JSON.parse(read("package-lock.json"));
	assert.equal(lock.version, manifest.version);
	assert.equal(lock.packages[""].version, manifest.version);
	assert.equal(builder.asar, false);
	assert.equal(builder.appId, "com.youweichen.lite-ide");
	assert.equal(builder.publish.repo, "lite-ide");
	assert(!builder.files.includes("**/*"), "Only include application assets in the installer");
});

test("the CLI and service templates use LITE_IDE_* env vars and ~/.lite-ide", t => {
	const home = mkdtempSync(join(tmpdir(), "lite ide service "));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	const data = join(home, "workbench");
	const env = testEnv({ HOME: home, USERPROFILE: home, LITE_IDE_DATA_DIR: data });
	const command = (...args) => execFileSync(process.execPath, [resolve("bin/lite-ide.mjs"), ...args], {
		cwd: home, encoding: "utf8", env, timeout: 15000,
	});
	const help = command("--help");
	assert.match(help, /--data-dir[^\n]+~\/\.lite-ide/);
	const output = command("server", "install", "--print");
	assert(output.includes("LITE_IDE_DATA_DIR") && output.includes("LITE_IDE_CWD"));
	assert(output.includes(data));
	for (const path of ["lite-ide-task.xml", "com.youweichen.lite-ide.plist", "lite-ide.service"]) {
		const template = read("deploy/" + path);
		assert.match(template, /@youweichen\/lite-ide/, path);
		assert.match(template, /LITE_IDE_DATA_DIR/, path);
		if (path.endsWith(".xml")) {
			assert.match(template, /^<\?xml [^>]*encoding="UTF-8"/);
			for (const [, text] of template.matchAll(/<!--([\s\S]*?)-->/g)) assert(!text.includes("--"), "Invalid XML comment");
		}
	}
});

test("Compose persists /data/lite-ide and exposes only loopback", () => {
	const compose = parse(read("docker-compose.yml")).services["lite-ide"];
	assert.deepEqual(compose.ports, ["127.0.0.1:8787:8787"]);
	assert(compose.volumes.includes("lite-ide-data:/data"));
	assert.equal(compose.environment.LITE_IDE_ALLOW_HOSTS, "localhost,127.0.0.1");
	assert.equal(compose.environment.LITE_IDE_DATA_DIR, "/data/lite-ide");
	const image = read("Dockerfile");
	assert(image.includes("LITE_IDE_DATA_DIR=" + compose.environment.LITE_IDE_DATA_DIR));
	assert.match(image, /USER node\s+CMD/);
	assert(read(".dockerignore").includes(".lite-ide-desktop/"));
});

test("a manual build cannot update release assets and every platform runs packaged verification", () => {
	const jobs = workflow.jobs;
	const publish = jobs["publish-release"];
	assert.deepEqual(new Set(publish.needs), new Set(["build-mac", "build-win", "build-linux"]));
	assert.match(publish.if, /github\.event_name == 'push'/);
	for (const [name, job] of Object.entries(jobs)) {
		for (const step of job.steps) {
			if (/gh release (create|upload|edit)\b/.test(step.run)) {
				assert.match(step.if ?? job.if ?? "", /github\.event_name == 'push' && startsWith\(github\.ref, 'refs\/tags\/v'\)/, name);
			}
		}
		if (!name.startsWith("build-")) continue;
		const commands = job.steps.map(step => step.run).join("\n");
		assert(commands.includes("packaged-server-start-test.mjs"), name);
	}
});

test("Widget agent runtime is a production dependency covered by packaged smoke", () => {
	assert.equal(manifest.dependencies["@earendil-works/pi-coding-agent"], "1.12.0");
	const smoke = read("tests/packaged-server-start-test.mjs");
	assert(smoke.includes("pi-coding-agent"));
	assert(smoke.includes("createAgentSession"));
	assert(smoke.includes("/api/widgets?clientId="));
});

test("Windows runs the desktop server under a console-capable Electron host", async () => {
	const { desktopServerExecutable } = await import("../electron/agent-runtime-env.mjs");
	const exe = join("Lite IDE 测试", "lite-ide.exe");
	assert.equal(desktopServerExecutable(exe, "win32"), join("Lite IDE 测试", "lite-ide-console.exe"));
	for (const platform of ["linux", "darwin"]) assert.equal(desktopServerExecutable(exe, platform), exe);
	assert.match(read("build/afterPack.cjs"), /\/SUBSYSTEM:CONSOLE/i);
	assert.match(read("electron/main.mjs"), /execPath: serverExecutable/);
});

test("a restart handoff job builds the web entry point before starting the replacement", () => {
	const jobs = parse(read(".github/workflows/ci.yml")).jobs;
	const steps = jobs["node-workbench"].steps.map(step => step.run?.trim());
	const restart = steps.indexOf("node tests/restart-handoff-test.mjs");
	assert(restart > 0 && steps.slice(0, restart).includes("npm run build"), "restart requires the packaged Web UI");
});

test("a failed native browser test stops a Windows matrix step before the next command", () => {
	const job = parse(read(".github/workflows/ci.yml")).jobs["desktop-rendering"];
	assert(job.strategy.matrix.os.some(os => os.startsWith("windows")));
	for (const step of job.steps) {
		if (!step.if && step.run?.trim().includes("\n")) {
			assert.equal(step.shell ?? job.defaults?.run?.shell, "bash", step.name);
			assert(!step["continue-on-error"], step.name);
		}
	}
});

test("Windows release verification cannot skip the terminal or restart handoff", () => {
	const windows = workflow.jobs["build-win"];
	assert(!windows["continue-on-error"]);
	for (const name of ["terminal-smoke", "restart-handoff"]) {
		const step = windows.steps.find(s => s.run?.trim() === "node tests/" + name + "-test.mjs");
		assert(step && !step["continue-on-error"], `missing strict ${name} check`);
	}
});
