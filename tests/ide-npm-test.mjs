/** Exercise an independent npm installation or an isolated production container image. */
import assert from "node:assert/strict";
import { access, constants, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import WebSocket from "ws";
import { PROTOCOL_VERSION } from "../dist/server/protocol-version.js";
import { testEnv } from "./lib/test-env.mjs";
import { startIsolatedHarness } from "./lib/isolated-server.mjs";

assert(process.argv[2], "Pass the installation prefix or --container");
const container = process.argv[2] === "--container";
const root = await realpath(container ? "/app" : resolve(process.argv[2], "node_modules/@youweichen/lite-ide"));
if (container) {
	assert.equal(process.cwd(), root);
	assert.notEqual(process.getuid(), 0);
	assert.equal(process.env.LITE_IDE_DATA_DIR, "/data/lite-ide");
	assert.equal(process.env.LITE_IDE_CWD, "/workspace");
	for (const path of ["/data/lite-ide", "/workspace"]) await access(path, constants.W_OK);
	await assert.rejects(access(join(root, "node_modules", "electron")), { code: "ENOENT" });
} else {
	assert(!root.startsWith(process.cwd() + sep), "Expected an independent installation");
}

const pkg = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
assert.equal(pkg.name, "@youweichen/lite-ide");
assert.equal(pkg.version, JSON.parse(await readFile("package.json", "utf8")).version);

const temp = await realpath(await mkdtemp(join(tmpdir(), "lite-ide-npm-")));
const cwd = join(temp, "workspace");
const data = join(temp, "data");
let server;
let ws;
try {
	await mkdir(cwd, { recursive: true });
	await mkdir(data, { recursive: true });
	await writeFile(join(cwd, "hello.ts"), "export const answer = 42;\n", "utf8");

	const env = testEnv({ LITE_IDE_CWD: cwd, LITE_IDE_DATA_DIR: data, LITE_IDE_PKG_ROOT: root });
	const args = container ? [join(root, "dist/server/index.js")] : [join(root, "bin/lite-ide.mjs"), "--no-browser"];
	server = await startIsolatedHarness({ env, args });
	const url = "http://127.0.0.1:" + server.port;

	const health = await (await fetch(url + "/api/health")).json();
	assert.equal(health.ok, true);
	assert.equal(health.version, pkg.version);

	const html = await fetch(url);
	assert.match(html.headers.get("cache-control"), /no-store/);
	const body = await html.text();
	assert.match(body, /<title>Lite IDE<\/title>/);
	const bundle = body.match(/src="([^"]+\.js)"/)?.[1];
	assert(bundle && (await fetch(new URL(bundle, url))).ok);

	// Verify WS v98 handshake and workspace file reading
	ws = new WebSocket(`ws://127.0.0.1:${server.port}/ws`, { origin: url });
	await new Promise((res, rej) => { ws.once("open", res); ws.once("error", rej); });
	const waitFor = (pred) => new Promise((res, rej) => {
		const timer = setTimeout(() => rej(new Error("WS wait timed out")), 10000);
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

	const readP = waitFor(m => m.type === "file_content" && m.path === "hello.ts");
	ws.send(JSON.stringify({ type: "read_file", path: "hello.ts", requestId: "r1" }));
	const fileMsg = await readP;
	assert.match(fileMsg.text ?? fileMsg.content ?? "", /answer = 42/);

	console.log("PASS", container ? "container" : "npm CLI", pkg.version, process.version, "bundled Web + WS v98 file read");
} finally {
	ws?.close();
	try { await server?.stop(); }
	finally { await rm(temp, { recursive: true, force: true, maxRetries: 8 }); }
}
