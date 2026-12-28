/** Stage 3 integration test: TypeScript Engine B LSP over /api/language/*,
 *  repo reference counts (killPidTree / workspacePath), overlay isolation,
 *  external read-only token security, and clean process teardown. */
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { WebSocket } from "ws";
import { PROTOCOL_VERSION } from "../dist/server/protocol-version.js";
import { startIsolatedHarness } from "./lib/isolated-server.mjs";

const REPO_ROOT = resolve(".");
const base = mkdtempSync(join(tmpdir(), "pi-lang-ts-"));
const scratchProj = join(base, "mini-ts");
mkdirSync(join(scratchProj, "src"), { recursive: true });
writeFileSync(join(scratchProj, "tsconfig.json"), JSON.stringify({
	compilerOptions: { target: "ES2022", module: "NodeNext", moduleResolution: "NodeNext", strict: true, noEmit: true },
	include: ["src/**/*.ts"],
}));
writeFileSync(join(scratchProj, "src/math.ts"), "export function calcTotal(a: number, b: number): number {\n\treturn a + b;\n}\n");
writeFileSync(join(scratchProj, "src/main.ts"), "import { calcTotal } from './math.js';\nexport const answer = calcTotal(1, 2);\n");

function attachClient(port, clientId) {
	return new Promise((resolveFn, rejectFn) => {
		const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
		const timer = setTimeout(() => rejectFn(new Error(`WS attach timeout for ${clientId}`)), 15_000);
		ws.on("open", () => {
			ws.send(JSON.stringify({ type: "hello", clientId, protocolVersion: PROTOCOL_VERSION }));
		});
		ws.on("message", (raw) => {
			const msg = JSON.parse(String(raw));
			if (msg.type === "snapshot") {
				clearTimeout(timer);
				resolveFn({ ws, cwd: msg.state.cwd });
			}
		});
		ws.on("error", (err) => { clearTimeout(timer); rejectFn(err); });
	});
}

async function postJson(port, route, body, contentType = "application/json") {
	const res = await fetch(`http://127.0.0.1:${port}${route}`, {
		method: "POST",
		headers: {
			"Content-Type": contentType,
			Origin: `http://127.0.0.1:${port}`,
		},
		body: typeof body === "string" ? body : JSON.stringify(body),
	});
	const text = await res.text();
	let json = null;
	try { json = JSON.parse(text); } catch { /* non-json */ }
	return { status: res.status, json, text };
}

function findLineCol(absPath, needle) {
	const lines = readFileSync(absPath, "utf8").split(/\r?\n/);
	for (let i = 0; i < lines.length; i++) {
		const col = lines[i].indexOf(needle);
		if (col >= 0) return { line: i + 1, col: col + 1 };
	}
	throw new Error(`Needle not found: ${needle} in ${absPath}`);
}

let repoServer, miniServer;
const sockets = [];
try {
	// 1. Real repository verification: killPidTree & workspacePath cross-file references + external .d.ts token
	repoServer = await startIsolatedHarness({
		env: { LITE_IDE_CWD: REPO_ROOT, LITE_IDE_DATA_DIR: join(base, "data-repo") },
	});
	const clientA = await attachClient(repoServer.port, "client-repo-a");
	const clientB = await attachClient(repoServer.port, "client-repo-b");
	sockets.push(clientA.ws, clientB.ws);

	// Security negatives
	assert.equal((await postJson(repoServer.port, "/api/language/status", { clientId: "forged-client", cwd: REPO_ROOT })).status, 403);
	assert.equal((await postJson(repoServer.port, "/api/language/status", { clientId: "client-repo-a", cwd: "/tmp/wrong-cwd" })).status, 409);
	assert.equal((await postJson(repoServer.port, "/api/language/status", JSON.stringify({ clientId: "client-repo-a", cwd: REPO_ROOT }), "text/plain")).status, 403);
	const badPath = await postJson(repoServer.port, "/api/language/definition", {
		clientId: "client-repo-a", cwd: REPO_ROOT, path: "../outside.ts", line: 1, col: 1,
	});
	assert.equal(badPath.json.ok, false);

	// killPidTree definition & references
	const killPos = findLineCol(join(REPO_ROOT, "server/process-utils.ts"), "killPidTree");
	const killRefs = await postJson(repoServer.port, "/api/language/references", {
		clientId: "client-repo-a", cwd: REPO_ROOT, path: "server/process-utils.ts", ...killPos,
	});
	assert.equal(killRefs.status, 200);
	assert.equal(killRefs.json.ok, true, JSON.stringify(killRefs.json));
	const killFiles = new Set(killRefs.json.locations.map(l => l.path));
	assert(killRefs.json.locations.length >= 5, `Expected >=5 killPidTree refs, got ${killRefs.json.locations.length}`);
	assert(killFiles.size >= 3, `Expected >=3 files for killPidTree, got ${killFiles.size}: ${[...killFiles].join(", ")}`);

	// workspacePath references
	const wpPos = findLineCol(join(REPO_ROOT, "server/files-service.ts"), "export function workspacePath");
	const wpRefs = await postJson(repoServer.port, "/api/language/references", {
		clientId: "client-repo-a", cwd: REPO_ROOT, path: "server/files-service.ts",
		line: wpPos.line, col: wpPos.col + "export function ".length,
	});
	assert.equal(wpRefs.json.ok, true, JSON.stringify(wpRefs.json));
	const wpFiles = new Set(wpRefs.json.locations.map(l => l.path));
	assert(wpRefs.json.locations.length >= 8, `Expected >=8 workspacePath refs, got ${wpRefs.json.locations.length}`);
	assert(wpFiles.size >= 3, `Expected >=3 files for workspacePath, got ${wpFiles.size}`);

	// Hover + Document Symbols + Workspace Symbols
	const hoverRes = await postJson(repoServer.port, "/api/language/hover", {
		clientId: "client-repo-a", cwd: REPO_ROOT, path: "server/process-utils.ts", ...killPos,
	});
	assert.equal(hoverRes.json.ok, true);
	assert(hoverRes.json.hover?.markdown.includes("killPidTree"), JSON.stringify(hoverRes.json));

	const symsRes = await postJson(repoServer.port, "/api/language/symbols", {
		clientId: "client-repo-a", cwd: REPO_ROOT, path: "server/language/manager.ts",
	});
	assert.equal(symsRes.json.ok, true);
	assert(symsRes.json.symbols.some(s => s.name === "LanguageManager"), "documentSymbols finds LanguageManager");

	const wsSymsRes = await postJson(repoServer.port, "/api/language/workspace-symbols", {
		clientId: "client-repo-a", cwd: REPO_ROOT, query: "LanguageManager", activePath: "server/language/manager.ts",
	});
	assert.equal(wsSymsRes.json.ok, true);
	assert(wsSymsRes.json.symbols.some(s => s.name === "LanguageManager"), "workspaceSymbols finds LanguageManager");

	// External .d.ts definition + cross-client token isolation
	const nodeImportPos = findLineCol(join(REPO_ROOT, "server/files-service.ts"), "readFileSync");
	const extDef = await postJson(repoServer.port, "/api/language/definition", {
		clientId: "client-repo-a", cwd: REPO_ROOT, path: "server/files-service.ts", ...nodeImportPos,
	});
	assert.equal(extDef.json.ok, true);
	const extLoc = extDef.json.locations.find(l => l.kind === "external");
	assert(extLoc, `Expected external .d.ts definition, got ${JSON.stringify(extDef.json.locations)}`);
	const docOk = await postJson(repoServer.port, "/api/language/document", {
		clientId: "client-repo-a", cwd: REPO_ROOT, token: extLoc.token,
	});
	assert.equal(docOk.status, 200);
	assert.equal(docOk.json.ok, true);
	assert.equal(docOk.json.readOnly, true);
	assert(docOk.json.text.includes("readFileSync"));
	const docCrossClient = await postJson(repoServer.port, "/api/language/document", {
		clientId: "client-repo-b", cwd: REPO_ROOT, token: extLoc.token,
	});
	assert.equal(docCrossClient.status, 404, "Cross-client external token reuse must be rejected");

	// Active LSP status probe & diagnostics inspection
	const statusProbe = await postJson(repoServer.port, "/api/language/status", {
		clientId: "client-repo-a", cwd: REPO_ROOT, path: "server/process-utils.ts", probe: true,
	});
	assert.equal(statusProbe.status, 200);
	assert.equal(statusProbe.json.ok, true, JSON.stringify(statusProbe.json));
	assert.equal(statusProbe.json.status.state, "ready");
	assert(statusProbe.json.status.engine?.includes("TypeScript 7.1.2"), JSON.stringify(statusProbe.json.status));
	assert(typeof statusProbe.json.status.pid === "number" && statusProbe.json.status.pid > 0, JSON.stringify(statusProbe.json.status));
	assert.equal(statusProbe.json.status.configFile, "tsconfig.json");
	assert(statusProbe.json.diagnostics.activeServers >= 1, JSON.stringify(statusProbe.json.diagnostics));
	assert(typeof statusProbe.json.diagnostics.latencyMs === "number" && statusProbe.json.diagnostics.latencyMs >= 0, JSON.stringify(statusProbe.json.diagnostics));

	console.log(`PASS repo TS LSP: killPidTree=${killRefs.json.locations.length}/${killFiles.size} files, workspacePath=${wpRefs.json.locations.length}/${wpFiles.size} files, hover, symbols, external .d.ts token isolation, probe=${statusProbe.json.diagnostics.latencyMs}ms`);

	// 2. Overlay isolation (dirty buffer visible to owner, invisible to other client, restored on close)
	miniServer = await startIsolatedHarness({
		env: { LITE_IDE_CWD: scratchProj, LITE_IDE_DATA_DIR: join(base, "data-mini") },
	});
	const miniA = await attachClient(miniServer.port, "mini-a");
	const miniB = await attachClient(miniServer.port, "mini-b");
	sockets.push(miniA.ws, miniB.ws);

	const dirtyText = "export function calcTotal(a: number, b: number): string {\n\treturn String(a + b);\n}\n";
	// First request with dirty=true and hash only -> server asks for text (needText: true)
	const needTextRes = await postJson(miniServer.port, "/api/language/hover", {
		clientId: "mini-a", cwd: scratchProj, path: "src/math.ts", line: 1, col: 18,
		overlay: { path: "src/math.ts", dirty: true, hash: "fake-hash-1" },
	});
	assert.equal(needTextRes.json.ok, false);
	assert.equal(needTextRes.json.needText, true);

	// Resend with full dirty text -> hover sees return type `string`
	const dirtyHover = await postJson(miniServer.port, "/api/language/hover", {
		clientId: "mini-a", cwd: scratchProj, path: "src/math.ts", line: 1, col: 18,
		overlay: { path: "src/math.ts", dirty: true, hash: "fake-hash-1", text: dirtyText },
	});
	assert.equal(dirtyHover.json.ok, true);
	assert(dirtyHover.json.hover?.markdown.includes("string"), `Dirty overlay hover should return string, got: ${dirtyHover.json.hover?.markdown}`);

	// Client B queries same symbol without overlay -> MUST see disk return type `number`, NOT Client A's dirty draft!
	const clientBHover = await postJson(miniServer.port, "/api/language/hover", {
		clientId: "mini-b", cwd: scratchProj, path: "src/math.ts", line: 1, col: 18,
		overlay: { path: "src/math.ts", dirty: false },
	});
	assert.equal(clientBHover.json.ok, true);
	assert(clientBHover.json.hover?.markdown.includes("number"), `Client B must see disk 'number', got: ${clientBHover.json.hover?.markdown}`);

	// Notify close for Client A -> Client A also sees disk `number`
	await postJson(miniServer.port, "/api/language/notify-close", {
		clientId: "mini-a", cwd: scratchProj, path: "src/math.ts",
	});
	const cleanHover = await postJson(miniServer.port, "/api/language/hover", {
		clientId: "mini-a", cwd: scratchProj, path: "src/math.ts", line: 1, col: 18,
	});
	assert(cleanHover.json.hover?.markdown.includes("number"));

	console.log("PASS mini TS LSP: two-phase overlay, cross-client draft isolation, notify-close restoration, security boundaries");
} finally {
	for (const ws of sockets) { try { ws.close(); } catch { /* ignore */ } }
	await repoServer?.stop();
	await miniServer?.stop();
	try { rmSync(base, { recursive: true, force: true, maxRetries: 15, retryDelay: 200 }); } catch { /* Windows temp dir cleanup best-effort */ }
}
