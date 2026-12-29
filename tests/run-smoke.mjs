#!/usr/bin/env node
/**
 * run-smoke.mjs — 离线协议与 IDE 核心冒烟测试聚合跑器（本地与 CI 共用）。
 *
 * 顺序执行一组自起 server 的 *-test.mjs 脚本（各自独立端口 + 临时 data-dir，
 * 结束时自行清理）。任何一个失败不中断后续，最后汇总并以非零码退出。
 *
 * 用法：node tests/run-smoke.mjs [name1 name2 …]   # 无参 = 全量
 */
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { acquireSmokeLock, parseSmokeArgs, runSmokeTest } from "./lib/smoke-runner.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const WIN32_KNOWN_ENV_FAIL = new Set(["terminal-smoke-test", "restart-handoff-test"]);

const ALL = [
	"test-env-test",
	"test-integrity-test",
	"smoke-runner-test",
	"isolated-server-test",
	"version-handshake-test",
	"security-headers-test",
	"ws-malformed-test",
	"token-env-leak-test",
	"desktop-server-auth-test",
	"app-updater-test",
	"project-workspaces-test",
	"shared-workspaces-test",
	"recursive-watch-test",
	"scm-features-test",
	"language-typescript-test",
	"widget-security-test",
	"ide-three-column-layout-test",
	"code-navigation-browser-test",
];

async function main() {
	const { targets, defaultSelection, timeoutMs } = parseSmokeArgs(process.argv.slice(2), ALL);
	const release = await acquireSmokeLock(dirname(here));
	const controller = new AbortController();
	let interruptedCode = 0;
	const interrupt = signal => { interruptedCode ||= signal === "SIGINT" ? 130 : 143; controller.abort(); };
	const onInt = () => interrupt("SIGINT"), onTerm = () => interrupt("SIGTERM");
	process.on("SIGINT", onInt); process.on("SIGTERM", onTerm);
	const results = [];
	try {
		for (const [index, name] of targets.entries()) {
			if (controller.signal.aborted) break;
			const label = `[${index + 1}/${targets.length}] ${name}`;
			if (process.platform === "win32" && WIN32_KNOWN_ENV_FAIL.has(name) && defaultSelection) {
				results.push({ name, status: "skipped", durationMs: 0 });
				console.log(`${label} skipped — Windows known environment issue`);
				continue;
			}
			console.log(`\n▶ ${label}`);
			const result = await runSmokeTest({ file: join(here, `${name}.mjs`), cwd: dirname(here), timeoutMs, signal: controller.signal, label });
			results.push({ name, ...result });
			console.log(`${label} ${result.status} · ${(result.durationMs / 1000).toFixed(1)}s`);
		}
		console.log("\n===== 冒烟汇总 =====");
		for (const result of results) console.log(`${result.status === "passed" ? "✓" : result.status === "skipped" ? "⏭" : "✗"} ${result.name} — ${result.status} · ${(result.durationMs / 1000).toFixed(1)}s`);
		const count = status => results.filter(result => result.status === status).length;
		console.log(`\n${count("passed")} passed, ${count("failed")} failed, ${count("timeout")} timed out, ${count("skipped")} skipped, ${count("interrupted")} interrupted; ${results.length}/${targets.length} processed`);
		return interruptedCode || (results.some(result => !["passed", "skipped"].includes(result.status)) ? 1 : 0);
	} finally {
		process.removeListener("SIGINT", onInt); process.removeListener("SIGTERM", onTerm);
		await release();
	}
}
try { process.exitCode = await main(); }
catch (error) { console.error(error.message); process.exitCode = 1; }
