#!/usr/bin/env node
/**
 * check-test-env.mjs — 自起 server 的测试不得泄漏宿主环境。
 *
 * 从 Lite IDE / Electron 宿主里跑测试时，宿主自己的 LITE_IDE_* 会泄进被测
 * server。tests/lib/test-env.mjs 是唯一的环境基线。
 *
 * 四条规则，作用于引用了服务端入口或拉起 Electron 的 tests/*.mjs：
 *   1. 不得展开 ...process.env（改用 ...testEnv() 或 testEnv({...})）；
 *   2. 不得直传 env: process.env；
 *   3. 给 process.env.LITE_IDE_* 赋值前必须先 scrubHostEnv()；
 *   4. 启动服务端必须通过 startIsolatedHarness 获取独立端口并校验子进程 PID。
 */
import { readFileSync, readdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const SPAWN = /dist\/server\/index\.js|server\/index\.ts|dist["']\s*,\s*["']server|\belectron\s*\.\s*launch\s*\(|\bstartIsolatedHarness\s*\(/;
const DIRECT = /\b(?:spawn|fork)\s*\([^;]{0,180}?(?:dist\/server\/index\.js|["']dist["']\s*,\s*["']server["']\s*,\s*["']index\.js["'])/;
const files = readdirSync(join(root, "tests")).filter(name => name.endsWith(".mjs"));

let failed = false;
for (const name of files) {
	const source = readFileSync(join(root, "tests", name), "utf8");
	if (!SPAWN.test(source)) continue;
	const spreads = [...source.matchAll(/\.\.\.process\.env/g)].length;
	const direct = /env:\s*process\.env\s*[,}]/.test(source);
	const mutates = /process\.env\.(?:LITE_IDE|PI)_[A-Z_]+\s*=/.test(source);
	const unscrubbed = mutates && !source.includes("scrubHostEnv");
	const successor = name === "restart-handoff-test.mjs" && source.includes("startIsolatedHarness(")
		&& source.includes("PORT: String(first.port)") && source.includes('LITE_IDE_RESTART_CHILD: "1"');
	const unisolated = DIRECT.test(source) && !successor;
	if (spreads || direct || unscrubbed || unisolated) {
		const why = [
			unisolated && "请用 tests/lib/isolated-server.mjs 启动服务",
			spreads && `${spreads} 处 ...process.env`,
			direct && "env: process.env 直传",
			unscrubbed && "改 process.env.LITE_IDE_* 前未 scrubHostEnv()",
		].filter(Boolean).join("；");
		console.error(`✗ tests/${name} 测试服务未隔离（${why}）——改用 tests/lib/test-env.mjs`);
		failed = true;
	}
}
if (failed) process.exit(1);
console.log(`✓ ${files.length} 个测试脚本检查完毕：自起 server 的脚本均未泄漏宿主环境`);
