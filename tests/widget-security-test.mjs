import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";
import { PROTOCOL_VERSION } from "../dist/server/protocol-version.js";
import { startIsolatedHarness } from "./lib/isolated-server.mjs";
import { profileEnv } from "./lib/fixture-env.mjs";

const root = mkdtempSync(join(tmpdir(), "lite-widget-security-"));
const cwd = join(root, "one");
const other = join(root, "two");
mkdirSync(cwd);
mkdirSync(other);
const token = randomUUID();
const clientId = randomUUID();
let server;
const sockets = new Set();

function openSocket(path) {
	return new Promise((resolve, reject) => {
		const ws = new WebSocket(`ws://127.0.0.1:${server.port}${path}?token=${encodeURIComponent(token)}`);
		sockets.add(ws);
		ws.once("open", () => resolve(ws));
		ws.once("error", reject);
	});
}

function request(ws, message) {
	const requestId = message.requestId;
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => { cleanup(); reject(new Error(`Timed out waiting for ${message.type}`)); }, 5000);
		const listener = raw => {
			const response = JSON.parse(String(raw));
			if (response.requestId !== requestId) return;
			cleanup();
			resolve(response);
		};
		const cleanup = () => { clearTimeout(timer); ws.off("message", listener); };
		ws.on("message", listener);
		ws.send(JSON.stringify(message));
	});
}

async function waitFor(ws, predicate) {
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => { cleanup(); reject(new Error("Timed out waiting for message")); }, 5000);
		const listener = raw => {
			const message = JSON.parse(String(raw));
			if (!predicate(message)) return;
			cleanup();
			resolve(message);
		};
		const cleanup = () => { clearTimeout(timer); ws.off("message", listener); };
		ws.on("message", listener);
	});
}

async function mainWorkspace() {
	const ws = await openSocket("/ws");
	ws.send(JSON.stringify({ type: "hello", clientId, protocolVersion: PROTOCOL_VERSION }));
	const ready = await waitFor(ws, message => message.type === "ready");
	assert.equal(ready.protocolVersion, PROTOCOL_VERSION);
	await waitFor(ws, message => message.type === "snapshot");
	return ws;
}

async function widgetWorkspace() {
	const ws = await openSocket("/ws/widgets");
	ws.send(JSON.stringify({ type: "hello", clientId, protocolVersion: 1 }));
	await waitFor(ws, message => message.type === "ready");
	return ws;
}

try {
	server = await startIsolatedHarness({ env: { LITE_IDE_CWD: cwd, LITE_IDE_TOKEN: token, ...profileEnv(join(root, "data")) } });
	const unauthenticated = await fetch(`http://127.0.0.1:${server.port}/api/widgets?clientId=${clientId}`);
	assert.equal(unauthenticated.status, 401);
	const foreign = new WebSocket(`ws://127.0.0.1:${server.port}/ws/widgets?token=${encodeURIComponent(token)}`, { origin: "https://evil.example" });
	await new Promise(resolve => { foreign.once("error", resolve); foreign.once("close", resolve); });

	const main = await mainWorkspace();
	const widgets = await widgetWorkspace();
	const requestId = randomUUID();
	const created = await request(widgets, { type: "create", requestId, name: "Secure", html: "<script>parent.localStorage</script>" });
	assert.equal(created.ok, true);
	const widgetId = created.widget.id;
	const source = await request(widgets, { type: "read", requestId: randomUUID(), widgetId });
	assert.equal(source.source.html, "<script>parent.localStorage</script>");
	assert(!JSON.stringify(source).includes(token));

	const malformed = await request(widgets, { type: "state_change", requestId: randomUUID(), widgetId, frameId: randomUUID(), ops: [{ op: "set", path: ["__proto__", "polluted"], value: true }] });
	assert.equal(malformed.ok, false);
	assert.match(malformed.error, /unsafe|invalid/i);
	const noFrame = await request(widgets, { type: "state_change", requestId: randomUUID(), widgetId, frameId: randomUUID(), ops: [{ op: "set", path: ["ok"], value: true }] });
	assert.equal(noFrame.ok, false);
	assert.match(noFrame.error, /not subscribed/i);
	const oversized = await request(widgets, { type: "create", requestId: randomUUID(), name: "Too large", html: "x".repeat(2 * 1024 * 1024 + 1) });
	assert.equal(oversized.ok, false);
	assert.match(oversized.error, /2 MiB/i);

	const closed = new Promise(resolve => widgets.once("close", code => resolve(code)));
	const cwdResult = await request(main, { type: "set_cwd", requestId: randomUUID(), path: other });
	assert.equal(cwdResult.ok, true);
	widgets.send(JSON.stringify({ type: "list", requestId: randomUUID() }));
	assert.equal(await closed, 4409);

	const second = await widgetWorkspace();
	const otherList = await request(second, { type: "list", requestId: randomUUID() });
	assert.deepEqual(otherList.widgets, []);
	const cross = await request(second, { type: "read", requestId: randomUUID(), widgetId });
	assert.equal(cross.ok, false);
	assert.match(cross.error, /not found/i);
	assert.equal((await fetch(`http://127.0.0.1:${server.port}/api/health`)).ok, true);
	console.log("PASS widget token/origin checks, malformed input containment and Workspace isolation");
} finally {
	for (const ws of sockets) ws.close();
	await server?.stop();
	rmSync(root, { recursive: true, force: true });
}
