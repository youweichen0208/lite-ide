import { afterEach, describe, expect, it } from "vitest";
import {
	clearFileCache,
	getCachedFile,
	getFileCacheStats,
	publishFileMessage,
	setCachedFile,
	subscribeFileMessages,
	type FileContentMessage,
} from "../../web/src/file-content-cache.js";
import { FileDocument } from "../../web/src/file-document.js";
import type { ClientMessage } from "../../server/protocol.js";

function makeFileContent(overrides: Partial<FileContentMessage> = {}): FileContentMessage {
	return {
		type: "file_content",
		cwd: "/repo",
		path: "docs/adr/002-runtime.md",
		name: "002-runtime.md",
		text: "# Runtime\nhello\n",
		version: "v1",
		truncated: false,
		binary: false,
		kind: "text",
		lines: 2,
		size: 16,
		...overrides,
	};
}

describe("file-content-cache & FileDocument instant hydration", () => {
	afterEach(() => {
		clearFileCache();
	});

	it("stores, refreshes LRU order, evicts past cap, and clears by workspace", () => {
		for (let i = 0; i < 52; i++) {
			setCachedFile(makeFileContent({ path: `f${i}.ts`, name: `f${i}.ts`, text: `export const x = ${i};\n` }));
		}
		expect(getFileCacheStats().entries).toBe(48);
		expect(getCachedFile("/repo", "f0.ts")).toBeNull();
		expect(getCachedFile("/repo", "f51.ts")?.text).toContain("51");

		setCachedFile(makeFileContent({ cwd: "/other", path: "a.ts", name: "a.ts" }));
		clearFileCache("/repo");
		expect(getCachedFile("/repo", "f51.ts")).toBeNull();
		expect(getCachedFile("/other", "a.ts")).not.toBeNull();
	});

	it("hydrates FileDocument synchronously from cache without flashing loading and revalidates silently", () => {
		setCachedFile(makeFileContent({ text: "# Cached\n", version: "v1" }));
		const sent: ClientMessage[] = [];
		const doc = new FileDocument(
			{ cwd: "/repo", path: "docs/adr/002-runtime.md", name: "002-runtime.md" },
			(msg) => { sent.push(msg); return true; },
		);

		// Before connect: already hydrated synchronously, loading is false!
		expect(doc.getSnapshot().loading).toBe(false);
		expect(doc.getSnapshot().loaded?.text).toBe("# Cached\n");

		const disconnect = doc.connect();
		// Connect triggers silent background revalidation without flipping loading to true.
		expect(doc.getSnapshot().loading).toBe(false);
		expect(sent).toHaveLength(1);
		const req = sent[0] as Extract<ClientMessage, { type: "read_file" }>;
		expect(req.type).toBe("read_file");

		// If disk changed, background reply updates text smoothly.
		doc.receiveContent(makeFileContent({ requestId: req.requestId, text: "# Updated on disk\n", version: "v2" }));
		expect(doc.getSnapshot().draft).toBe("# Updated on disk\n");
		expect(getCachedFile("/repo", "docs/adr/002-runtime.md")?.version).toBe("v2");
		disconnect();
	});

	it("auto-retries read when connection transitions from disconnected to connected", () => {
		const sent: ClientMessage[] = [];
		const doc = new FileDocument(
			{ cwd: "/repo", path: "docs/adr/002-runtime.md", name: "002-runtime.md" },
			(msg) => { sent.push(msg); return true; },
		);
		doc.observe(false, true);
		const disconnect = doc.connect();
		expect(sent).toHaveLength(0);
		expect(doc.getSnapshot().loaded).toBeNull();

		// WS handshake completes -> automatically issues read_file!
		doc.observe(true, false);
		expect(sent).toHaveLength(1);
		expect(doc.getSnapshot().loading).toBe(true);
		const req = sent[0] as Extract<ClientMessage, { type: "read_file" }>;
		doc.receiveContent(makeFileContent({ requestId: req.requestId, text: "# Live\n", version: "v3" }));
		expect(doc.getSnapshot().loading).toBe(false);
		expect(doc.getSnapshot().loaded?.text).toBe("# Live\n");
		disconnect();
	});

	it("delivers concurrent file_content replies via pub/sub bus by requestId", () => {
		const sentA: ClientMessage[] = [];
		const sentB: ClientMessage[] = [];
		const docA = new FileDocument({ cwd: "/repo", path: "a.ts", name: "a.ts" }, (m) => { sentA.push(m); return true; });
		const docB = new FileDocument({ cwd: "/repo", path: "b.ts", name: "b.ts" }, (m) => { sentB.push(m); return true; });
		const unsubA = subscribeFileMessages((m) => m.type === "file_content" ? docA.receiveContent(m) : docA.receiveResult(m));
		const unsubB = subscribeFileMessages((m) => m.type === "file_content" ? docB.receiveContent(m) : docB.receiveResult(m));
		const stopA = docA.connect();
		const stopB = docB.connect();

		const reqA = sentA[0] as Extract<ClientMessage, { type: "read_file" }>;
		const reqB = sentB[0] as Extract<ClientMessage, { type: "read_file" }>;
		// Both arrive in the same tick without losing either to single-slot React batching.
		publishFileMessage(makeFileContent({ path: "a.ts", name: "a.ts", text: "A", version: "va", requestId: reqA.requestId }));
		publishFileMessage(makeFileContent({ path: "b.ts", name: "b.ts", text: "B", version: "vb", requestId: reqB.requestId }));

		expect(docA.getSnapshot().loaded?.text).toBe("A");
		expect(docB.getSnapshot().loaded?.text).toBe("B");
		stopA(); stopB(); unsubA(); unsubB();
	});
});
