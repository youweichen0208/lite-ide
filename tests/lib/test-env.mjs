import { join } from "node:path";
import { tmpdir } from "node:os";
/**
 * test-env — 测试自起 server 的环境基线。
 *
 * 从 Lite IDE / Electron 宿主里跑测试时，宿主自己的 LITE_IDE_*（及旧 PI_*）
 * 可能泄进被测 server：LITE_IDE_PKG_ROOT 让它伺服宿主自己的 web/dist，
 * LITE_IDE_WORKSPACES_FILE 指向开发者真实的工作区。本模块统一剥离宿主变量。
 *
 * 不变量：scrubHostEnv() 调用过之后，进程 env 里剩下的 LITE_IDE_* 全部是测试
 * 自己设的，testEnv() 不再剥它们。因此改过 process.env.LITE_IDE_* 的测试
 * 必须先 scrub（scripts/check-test-env.mjs 强制）。
 *
 * ELECTRON_RUN_AS_NODE 必须保留：宿主里 process.execPath 是 Electron，
 * 剥掉它会以 GUI 方式启动。
 */

let scrubbed = false;

function isolateExternalSources(env) {
	const root = join(tmpdir(), `lite-ide-test-isolated-${process.pid}`);
	env.LITE_IDE_OFFLINE = "1";
	for (const key of ["XDG_CONFIG_HOME", "XDG_DATA_HOME"]) env[key] = join(root, key);
}

function isolateCredentials(env) {
	for (const key of Object.keys(env)) {
		if (/_API_KEY$/.test(key) || /^(ANTHROPIC_|OPENAI_|AZURE_OPENAI_|AWS_|GOOGLE_CLOUD_|GCLOUD_)/.test(key) || ["HF_TOKEN", "COPILOT_GITHUB_TOKEN", "GOOGLE_APPLICATION_CREDENTIALS"].includes(key)) delete env[key];
	}
	env.AWS_EC2_METADATA_DISABLED = "true";
}

function stripWorkbenchEnv(env) {
	for (const key of Object.keys(env)) {
		if (key.startsWith("LITE_IDE_") || key.startsWith("PI_")) delete env[key];
	}
}

/** 就地剥掉本进程 env 里的全部宿主 LITE_IDE_* / PI_*；此后命名空间归测试所有。 */
export function scrubHostEnv() {
	stripWorkbenchEnv(process.env);
	isolateExternalSources(process.env);
	isolateCredentials(process.env);
	scrubbed = true;
}

/** env 快照：未 scrub 时先剥宿主变量；PKG_ROOT 钉到仓库根；overrides 最后套。 */
export function testEnv(overrides = {}) {
	const env = { ...process.env };
	if (!scrubbed) {
		stripWorkbenchEnv(env);
		isolateExternalSources(env);
		isolateCredentials(env);
	}
	env.LITE_IDE_PKG_ROOT = process.cwd();
	return { ...env, ...overrides };
}
