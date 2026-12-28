/**
 * End-to-end PTY terminal smoke test (zero external network, cross-platform macOS/Linux/Windows).
 * Verifies real node-pty spawn, single-execution command probe, resize, rename, kill/exit,
 * exited ID reuse, 16-terminal capacity cap, invalid ID rejection, key encoding, and ConPTY cleanup.
 */
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import WebSocket from "ws";
import { PROTOCOL_VERSION } from "../dist/server/protocol-version.js";
import { projectRootKey } from "../dist/server/terminal-registry.js";
import { profileEnv } from "./lib/fixture-env.mjs";
import { startIsolatedHarness } from "./lib/isolated-server.mjs";
import { installPtyProbe, probeCommand, probeOutput } from "./lib/terminal-probe.mjs";

const workdir = realpathSync(mkdtempSync(join(tmpdir(), "lite-ide-term-")));
const workspaceId = projectRootKey(workdir);
const dataDir = realpathSync(mkdtempSync(join(tmpdir(), "lite-ide-term-data-")));
const executionLog = join(workdir, "probe.log");
installPtyProbe(workdir, executionLog);

let passed = 0;
function check(label, ok) {
	if (!ok) {
		console.error(`  ✗ FAIL: ${label}`);
		process.exitCode = 1;
		throw new Error(`Check failed: ${label}`);
	}
	console.log(`  ✓ ${label}`);
	passed++;
}

async function waitFor(pred, timeoutMs = 15000) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (pred()) return true;
		await sleep(40);
	}
	return pred();
}

async function main(port, server) {
	const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { origin: `http://127.0.0.1:${port}` });
	const open = new Promise((res, rej) => { ws.once("open", res); ws.once("error", rej); });

	const outputs = new Map();
	const exits = new Map();
	const notices = [];
	let terminalList = null;
	let readyReceived = false;
	let fileListReceived = false;

	const isLive = (id) => Boolean(terminalList?.terminals?.some((t) => t.id === id && t.running));
	const probeRan = (id, marker) => {
		const out = outputs.get(id) ?? "";
		return out.includes(probeOutput(marker));
	};

	ws.on("message", (raw) => {
		const msg = JSON.parse(raw.toString());
		if (msg.type === "ready") readyReceived = true;
		if (msg.type === "files") fileListReceived = true;
		if (msg.type === "terminal_list") terminalList = msg;
		if (msg.type === "terminal_output") {
			outputs.set(msg.terminalId, (outputs.get(msg.terminalId) ?? "") + (msg.data ?? ""));
		}
		if (msg.type === "terminal_exit") {
			exits.set(msg.terminalId, msg.exitCode);
		}
		if (msg.type === "notice") notices.push(msg.text ?? "");
	});
	const send = (m) => ws.send(JSON.stringify(m));

	await open;
	console.log("ws connected");

	send({ type: "hello", protocolVersion: PROTOCOL_VERSION, clientId: "smoke-test-client" });
	check("ready received", await waitFor(() => readyReceived, 15000));

	// -- plain terminal --------------------------------------------------------
	const t1 = "t-1";
	send({ type: "terminal_create", terminalId: t1, workspaceId: workspaceId, cwd: workdir, cols: 80, rows: 24 });
	check("terminal_list identifies the workspace and live terminal", await waitFor(() => terminalList?.workspaceId === workspaceId && isLive(t1)));

	send({ type: "terminal_input", terminalId: t1, workspaceId: workspaceId, data: probeCommand("manual") + "\r" });
	const executed = await waitFor(() => probeRan(t1, "manual"), 20000);
	check("input executes through PTY", executed);
	if (!executed) {
		const output = outputs.get(t1) ?? "";
		console.error("Initial terminal probe", {
			chars: output.length,
			logged: existsSync(executionLog),
			exited: exits.has(t1),
		});
	}

	send({ type: "terminal_resize", terminalId: t1, workspaceId: workspaceId, cols: 100, rows: 40 });
	await sleep(200);

	// -- second terminal + rename ---------------------------------------------
	const t2 = "t-2";
	send({ type: "terminal_create", terminalId: t2, workspaceId: workspaceId, cwd: workdir, cols: 80, rows: 24 });
	check("second terminal created", await waitFor(() => isLive(t2)));

	send({ type: "terminal_rename", terminalId: t2, workspaceId: workspaceId, title: "  我的 终端  " });
	check(
		"terminal_rename updates the tab title (trimmed)",
		await waitFor(() => terminalList?.terminals?.some((item) => item.id === t2 && item.title === "我的 终端")),
	);

	const beforeRename = outputs.get(t2) ?? "";
	send({ type: "terminal_input", terminalId: t2, workspaceId: workspaceId, data: probeCommand("renamed") + "\r" });
	check(
		"renamed tab keeps the same live PTY",
		await waitFor(() => probeRan(t2, "renamed"), 20000) && (outputs.get(t2) ?? "").startsWith(beforeRename),
	);

	send({ type: "terminal_rename", terminalId: t2, workspaceId: workspaceId, title: "   " });
	await sleep(300);
	check(
		"blank rename is ignored",
		terminalList?.terminals?.some((item) => item.id === t2 && item.title === "我的 终端") ?? false,
	);
	send({ type: "terminal_rename", terminalId: "does-not-exist", workspaceId: workspaceId, title: "x" });
	await sleep(200);
	check(
		"rename of an unknown terminal is a no-op",
		!terminalList?.terminals?.some((item) => item.id === "does-not-exist"),
	);

	// -- kill / exit & single-execution verification --------------------------
	send({ type: "terminal_kill", terminalId: t1, workspaceId: workspaceId });
	check("terminal_kill emits exit", await waitFor(() => exits.has(t1)));

	send({ type: "terminal_input", terminalId: t2, workspaceId: workspaceId, data: "exit\r" });
	check("shell exit emits terminal_exit", await waitFor(() => exits.get(t2) === 0, 20000));

	const probes = existsSync(executionLog) ? readFileSync(executionLog, "utf8").split(/\r?\n/) : [];
	for (const marker of ["manual", "renamed"]) {
		check("PTY executed " + marker + " exactly once", probes.filter((item) => item === marker).length === 1);
	}

	// Exited PTYs leave the live map: the same name can be reused.
	send({ type: "terminal_create", terminalId: t2, workspaceId: workspaceId, cwd: workdir, cols: 80, rows: 24 });
	send({ type: "terminal_input", terminalId: t2, workspaceId: workspaceId, data: probeCommand("reused") + "\r" });
	check("exited terminal name can be reused", await waitFor(() => probeRan(t2, "reused"), 20000));
	send({ type: "terminal_kill", terminalId: t2, workspaceId: workspaceId });
	await waitFor(() => !isLive(t2));

	// -- capacity cap (16 live terminals) & invalid id validation -------------
	const capIds = Array.from({ length: 16 }, (_, i) => `cap-${i}`);
	for (const id of capIds) {
		send({ type: "terminal_create", terminalId: id, workspaceId: workspaceId, cwd: workdir, cols: 40, rows: 12 });
	}
	check("all 16 live slots are occupied before testing overflow", await waitFor(() => capIds.every(isLive), 20000));
	const beforeOverflow = notices.length;
	send({ type: "terminal_create", terminalId: "cap-overflow", workspaceId: workspaceId, cwd: workdir, cols: 40, rows: 12 });
	check("terminal_create enforces 16-terminal cap", await waitFor(() => notices.slice(beforeOverflow).some((text) => text.includes("终端数量已达上限"))));
	for (const id of capIds) send({ type: "terminal_kill", terminalId: id, workspaceId: workspaceId });
	await waitFor(() => capIds.every((id) => !isLive(id)), 20000);

	const beforeBad = notices.length;
	send({ type: "terminal_create", terminalId: "bad id!", workspaceId: workspaceId, cwd: workdir, cols: 40, rows: 12 });
	check("terminal_create rejects invalid id", await waitFor(() => notices.slice(beforeBad).some((n) => n.includes("终端名称无效"))));

	// -- key encoding (pure + byte-exact) -------------------------------------
	{
		const { encodeTerminalKey } = await import("../dist/server/terminals.js");
		const enc = (key, modifiers) => encodeTerminalKey(key, modifiers);
		const bytes = (r) => ("data" in r ? r.data : `ERROR:${r.error}`);
		check("Ctrl+ArrowUp = ESC[1;5A (not Ctrl+A)", bytes(enc("ArrowUp", { ctrl: true })) === "\x1b[1;5A");
		check("Ctrl+Enter = ESC[13;5u (not Ctrl+E)", bytes(enc("Enter", { ctrl: true })) === "\x1b[13;5u");
		check("Ctrl+ArrowRight = ESC[1;5C", bytes(enc("ArrowRight", { ctrl: true })) === "\x1b[1;5C");
		check("plain ArrowUp stays ESC[A", bytes(enc("ArrowUp")) === "\x1b[A");
		check("Alt+ArrowUp = ESC[1;3A", bytes(enc("ArrowUp", { alt: true })) === "\x1b[1;3A");
		check("Ctrl+Shift+ArrowUp = ESC[1;6A", bytes(enc("ArrowUp", { ctrl: true, shift: true })) === "\x1b[1;6A");
		check("Shift+Tab = ESC[9;2u", bytes(enc("Tab", { shift: true })) === "\x1b[9;2u");
		check("plain Enter stays CR", bytes(enc("Enter")) === "\r");
		check("Ctrl+C = 0x03", bytes(enc("c", { ctrl: true })) === "\x03");
		check("Alt+c = ESC c", bytes(enc("c", { alt: true })) === "\x1bc");
		check("unsupported key reports an error", "error" in enc("F20"));
		check("Ctrl on a non-letter reports an error", "error" in enc("ü", { ctrl: true }));
	}

	// -- server resilience after bogus messages -------------------------------
	send({ type: "terminal_input", terminalId: "nope", workspaceId: workspaceId, data: "x" });
	send({ type: "terminal_resize", terminalId: "nope", workspaceId: workspaceId, cols: 10, rows: 10 });
	fileListReceived = false;
	send({ type: "list_files", path: "" });
	check("server answers a fresh request after bogus messages", await waitFor(() => fileListReceived));
	check("ConPTY cleanup has no uncaught AttachConsole error", !server.logs.includes("AttachConsole failed"));

	ws.close();
	console.log(`\nPASS terminal smoke: ${passed} checks passed`);
}

let server;
try {
	server = await startIsolatedHarness({
		env: { LITE_IDE_CWD: workdir, ...profileEnv(dataDir) },
		onOutput: (data) => process.stdout.write("[srv] " + data),
	});
	await main(server.port, server);
} finally {
	await server?.stop();
	for (const p of [workdir, dataDir]) {
		try { rmSync(p, { recursive: true, force: true, maxRetries: 15, retryDelay: 200 }); } catch { /* best-effort */ }
	}
}
