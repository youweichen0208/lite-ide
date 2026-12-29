import { PROTOCOL_VERSION } from "../dist/server/protocol-version.js";
import { projectRootKey } from "../dist/server/terminal-registry.js";
// Exercise the shipped Lite IDE server with the shipped Electron runtime,
// without relying on the checkout's node_modules.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, rmSync, realpathSync } from "node:fs";
import WebSocket from "ws";
import { tmpdir } from "node:os";
import { join, resolve, relative, isAbsolute } from "node:path";
import { pathToFileURL } from "node:url";
import { createRequire } from "node:module";
import { testEnv } from "./lib/test-env.mjs";
import { startIsolatedHarness } from "./lib/isolated-server.mjs";

const [executable, appRoot] = process.argv.slice(2).map((p) => realpathSync(resolve(p)));
assert(executable && appRoot, "Usage: node tests/packaged-server-start-test.mjs <executable> <resources/app>");

for (const directory of [".claude", ".playwright-mcp", ".scratch", ".lite-ide", ".lite-ide-desktop", ".pi", ".pi-web", ".env", "tests"]) {
	assert(!existsSync(join(appRoot, directory)), `Desktop must not ship local development directory ${directory}`);
}

// Verify critical runtime dependencies resolve strictly inside the packaged app.
const packagedRequire = createRequire(join(appRoot, "package.json"));
for (const name of ["express", "ws", "unified", "remark-parse", "@vscode/ripgrep", "@lezer/python", "pyright", "typescript-lsp", "node-pty"]) {
	const resolved = packagedRequire.resolve(name);
	const inside = relative(appRoot, resolved);
	assert(!isAbsolute(inside) && inside !== ".." && !inside.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`), `${name} must resolve inside the packaged app: ${resolved}`);
}

const piAgentEntry = join(appRoot, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "index.js");
assert(existsSync(piAgentEntry), "Pi agent ESM entry must be shipped inside the app");
const piAgent = await import(pathToFileURL(piAgentEntry).href);
assert.equal(typeof piAgent.createAgentSession, "function");
console.log("PASS packaged Pi agent ESM runtime and transitive dependencies load");

const ptyFiles = ["windowsConoutConnection.js", "windowsPtyAgent.js", "conpty_console_list_agent.js"];
if (process.platform === "win32") {
	for (const name of ptyFiles) {
		const text = readFileSync(join(appRoot, "node_modules/node-pty/lib", name), "utf8");
		assert.match(text, /lite-ide:/, `ConPTY helper ${name} must be patched at build time`);
	}
}

const { rgPath } = packagedRequire("@vscode/ripgrep");
const rgRelative = relative(appRoot, rgPath);
assert(existsSync(rgPath) && !isAbsolute(rgRelative) && !rgRelative.startsWith(".."), "ripgrep binary must be shipped inside the app");
assert.match(execFileSync(rgPath, ["--version"], { encoding: "utf8", timeout: 10000 }), /ripgrep/);
console.log("PASS packaged ripgrep binary runs without a system installation");

const { agentRuntimeEnvironment, desktopServerExecutable } = await import(pathToFileURL(join(appRoot, "electron/agent-runtime-env.mjs")).href);
const serverExecutable = desktopServerExecutable(executable);
assert.equal(agentRuntimeEnvironment(appRoot, "", serverExecutable).LITE_IDE_NODE_RUNTIME, serverExecutable);
if (process.platform === "win32") {
	const subsystem = file => {
		const bytes = readFileSync(file);
		return bytes.readUInt16LE(bytes.readUInt32LE(0x3c) + 24 + 68);
	};
	assert.equal(subsystem(executable), 2, "The desktop launcher must remain a GUI application");
	assert.equal(subsystem(serverExecutable), 3, "The server host must inherit console handles for ConPTY");
}

// Start the packaged server using the packaged Electron executable in Node mode.
const temp = realpathSync(mkdtempSync(join(tmpdir(), "lite-ide-packaged-")));
const cwd = join(temp, "workspace");
const data = join(temp, "data");
mkdirSync(cwd, { recursive: true });
mkdirSync(data, { recursive: true });
writeFileSync(join(cwd, "tsconfig.json"), JSON.stringify({ compilerOptions: { target: "ES2022", module: "ESNext", strict: true } }));
writeFileSync(join(cwd, "index.ts"), "export function greet(name: string) { return `hi ${name}`; }\nexport const msg = greet('lite');\n");

let server;
let ws;
try {
	server = await startIsolatedHarness({
		executable: serverExecutable,
		args: [join(appRoot, "dist/server/index.js")],
		cwd: appRoot,
		env: {
			ELECTRON_RUN_AS_NODE: "1",
			LITE_IDE_CWD: cwd,
			LITE_IDE_DATA_DIR: data,
			LITE_IDE_PKG_ROOT: appRoot,
			NODE_PATH: "",
			NODE_OPTIONS: "",
		},
		timeoutMs: 30000,
	});
	const base = `http://127.0.0.1:${server.port}`;

	const health = await (await fetch(`${base}/api/health`)).json();
	assert.equal(health.ok, true);

	const html = await (await fetch(base)).text();
	assert.match(html, /<title>Lite IDE<\/title>/);

	// Verify the current core WS handshake + PTY terminal creation
	ws = new WebSocket(`ws://127.0.0.1:${server.port}/ws`, { origin: base });
	await new Promise((res, rej) => { ws.once("open", res); ws.once("error", rej); });
	const waitFor = (pred, timeout = 15000) => new Promise((res, rej) => {
		const timer = setTimeout(() => rej(new Error("WS wait timed out")), timeout);
		const onMsg = (raw) => {
			const msg = JSON.parse(String(raw));
			if (pred(msg)) { clearTimeout(timer); ws.off("message", onMsg); res(msg); }
		};
		ws.on("message", onMsg);
	});
	const readyP = waitFor(m => m.type === "ready");
	ws.send(JSON.stringify({ type: "hello", protocolVersion: PROTOCOL_VERSION }));
	const ready = await readyP;
	assert.equal(ready.protocolVersion, PROTOCOL_VERSION);

	const widgetResponse = await fetch(`${base}/api/widgets?clientId=${encodeURIComponent(ready.clientId)}`, { headers: { Origin: base } });
	const widgetData = await widgetResponse.json();
	assert.equal(widgetResponse.status, 200);
	assert.deepEqual(widgetData.widgets, []);
	console.log("PASS packaged Widget service and Pi agent runtime load");

	const termId = "term-pkg";
	const wsKey = projectRootKey(cwd);
	const termOutP = waitFor(m => m.type === "terminal_output" && m.terminalId === termId && /PACKAGED_PTY_OK/.test(m.data ?? ""), 20000);
	const termListP = waitFor(m => m.type === "terminal_list" && Array.isArray(m.terminals) && m.terminals.some(t => t.id === termId), 15000);
	ws.send(JSON.stringify({ type: "terminal_create", terminalId: termId, workspaceId: wsKey, cwd, cols: 80, rows: 24 }));
	await termListP;
	ws.send(JSON.stringify({ type: "terminal_input", workspaceId: wsKey, terminalId: termId, data: "echo PACKAGED_PTY_OK\r" }));
	await termOutP;
	console.log("PASS packaged PTY terminal echoes output");

	// Verify bundled TypeScript LSP (tsgo) definition query
	const defResp = await fetch(`${base}/api/language/definition`, {
		method: "POST",
		headers: { "Content-Type": "application/json", Origin: base },
		body: JSON.stringify({ clientId: ready.clientId, cwd, path: "index.ts", line: 2, col: 22, dirty: false }),
	});
	const defJson = await defResp.json();
	assert.equal(defResp.status, 200);
	assert(Array.isArray(defJson.locations) && defJson.locations.length >= 1, `Expected tsgo definition, got: ${JSON.stringify(defJson)}`);
	assert.equal(defJson.locations[0].line, 1);
	console.log("PASS packaged tsgo LSP resolves definitions");
} finally {
	ws?.close();
	try { await server?.stop(); }
	finally { try { rmSync(temp, { recursive: true, force: true, maxRetries: 15, retryDelay: 200 }); } catch { /* best-effort */ } }
}
