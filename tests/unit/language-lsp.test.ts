import { EventEmitter } from "node:events";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { describe, expect, it } from "vitest";
import { buildSafeLanguageEnv } from "../../server/language/engines/typescript.js";
import { ExternalTokenStore } from "../../server/language/external-tokens.js";
import { LspConnection, LspRequestAbortedError } from "../../server/language/lsp-connection.js";
import { absPathToUri, languageForPath, uriToAbsPath } from "../../server/language/manager.js";

function fakeChild() {
	const proc = new EventEmitter() as unknown as ChildProcessWithoutNullStreams;
	const stdin = new PassThrough();
	const stdout = new PassThrough();
	const stderr = new PassThrough();
	Object.assign(proc, { stdin, stdout, stderr, pid: 999999 });
	return { proc, stdin, stdout, stderr };
}

function frame(obj: unknown): Buffer {
	const body = Buffer.from(JSON.stringify(obj), "utf8");
	return Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, "ascii"), body]);
}

describe("language-lsp unit", () => {
	it("maps TypeScript/JavaScript extensions and ignores unsupported files", () => {
		expect(languageForPath("src/index.ts")).toBe("typescript");
		expect(languageForPath("web/App.tsx")).toBe("typescript");
		expect(languageForPath("bin/cli.mjs")).toBe("typescript");
		expect(languageForPath("README.md")).toBeNull();
		expect(languageForPath("styles.css")).toBeNull();
	});

	it("round-trips file URIs cleanly", () => {
		const sample = join(tmpdir(), "pi-lsp-uri-test", "a b.ts");
		const uri = absPathToUri(sample);
		expect(uri.startsWith("file://")).toBe(true);
		expect(uriToAbsPath(uri)).toBe(sample);
	});

	it("strips secrets while preserving ELECTRON_RUN_AS_NODE=1", () => {
		const prevToken = process.env.LITE_IDE_TOKEN;
		const prevKey = process.env.OPENAI_API_KEY;
		process.env.LITE_IDE_TOKEN = "super-secret-token";
		process.env.OPENAI_API_KEY = "sk-secret";
		try {
			const env = buildSafeLanguageEnv();
			expect(env.ELECTRON_RUN_AS_NODE).toBe("1");
			expect(env.LITE_IDE_TOKEN).toBeUndefined();
			expect(env.OPENAI_API_KEY).toBeUndefined();
			expect(env.PATH).toBe(process.env.PATH);
		} finally {
			if (prevToken === undefined) delete process.env.LITE_IDE_TOKEN; else process.env.LITE_IDE_TOKEN = prevToken;
			if (prevKey === undefined) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY = prevKey;
		}
	});

	it("enforces ExternalTokenStore allowlist, sensitive path denylist, and (clientId, cwd) isolation", async () => {
		const base = mkdtempSync(join(tmpdir(), "pi-ext-tokens-"));
		const dataDir = join(base, "data");
		const wsA = join(base, "wsA");
		const wsB = join(base, "wsB");
		const externalDir = join(base, "external");
		mkdirSync(dataDir, { recursive: true });
		mkdirSync(wsA, { recursive: true });
		mkdirSync(wsB, { recursive: true });
		mkdirSync(externalDir, { recursive: true });
		try {
			const dtsFile = join(externalDir, "lib.es2023.d.ts");
			const secretInData = join(dataDir, "leak.ts");
			const envFile = join(externalDir, ".env.ts");
			const jsonSecret = join(externalDir, "auth.json");
			writeFileSync(dtsFile, "interface Array<T> { length: number; }\n");
			writeFileSync(secretInData, "export const secret = 1;\n");
			writeFileSync(envFile, "SECRET=1\n");
			writeFileSync(jsonSecret, "{\"token\":\"x\"}\n");

			const store = new ExternalTokenStore(dataDir);
			expect(store.issue("client-a", wsA, secretInData)).toBeNull();
			expect(store.issue("client-a", wsA, envFile)).toBeNull();
			expect(store.issue("client-a", wsA, jsonSecret)).toBeNull();

			const issued = store.issue("client-a", wsA, dtsFile);
			expect(issued).not.toBeNull();
			expect(issued!.name).toBe("lib.es2023.d.ts");

			// Valid owner reads successfully.
			const doc = await store.read("client-a", wsA, issued!.token);
			expect(doc?.ok).toBe(true);
			expect(doc?.text).toContain("interface Array");

			// Cross-client or cross-workspace reuse is denied.
			expect(await store.read("client-b", wsA, issued!.token)).toBeNull();
			expect(await store.read("client-a", wsB, issued!.token)).toBeNull();

			// Evicting client revokes token.
			store.evictClient("client-a");
			expect(await store.read("client-a", wsA, issued!.token)).toBeNull();
		} finally {
			rmSync(base, { recursive: true, force: true });
		}
	});

	it("frames multi-byte UTF-8 LSP messages, acks server requests, and sends $/cancelRequest on abort", async () => {
		const { proc, stdin, stdout } = fakeChild();
		const written: string[] = [];
		stdin.on("data", (chunk: Buffer) => written.push(chunk.toString("utf8")));
		const conn = new LspConnection(proc, () => {});

		// 1. Multi-byte UTF-8 split across chunks
		const reqPromise = conn.request<{ label: string }>("textDocument/hover", { x: 1 });
		const responseFrame = frame({ jsonrpc: "2.0", id: 1, result: { label: "中文类型说明 🚀" } });
		stdout.write(responseFrame.subarray(0, 12));
		stdout.write(responseFrame.subarray(12));
		expect(await reqPromise).toEqual({ label: "中文类型说明 🚀" });

		// 2. Server-to-client request gets automatic ack
		stdout.write(frame({ jsonrpc: "2.0", id: 99, method: "workspace/configuration", params: { items: [{}] } }));
		await new Promise(r => setTimeout(r, 20));
		expect(written.join("")).toContain("\"id\":99");

		// 3. Abort sends $/cancelRequest
		const controller = new AbortController();
		const slow = conn.request("textDocument/references", {}, { signal: controller.signal });
		controller.abort();
		await expect(slow).rejects.toBeInstanceOf(LspRequestAbortedError);
		expect(written.join("")).toContain("$/cancelRequest");
	});
});
