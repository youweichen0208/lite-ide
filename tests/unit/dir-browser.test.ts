import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { browseDirs } from "../../server/dir-browser.js";
import type { ServerMessage } from "../../server/protocol.js";

describe("browseDirs", () => {
	const roots: string[] = [];
	afterEach(() => {
		while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true });
	});

	it("lists regular and symlinked directories while skipping files, dotfolders, and broken symlinks", async () => {
		const base = mkdtempSync(join(tmpdir(), "lite-dir-browser-"));
		roots.push(base);
		const parent = join(base, "parent");
		const realDir = join(parent, "alpha");
		const targetDir = join(base, "linked-target");
		const dotDir = join(parent, ".hidden");
		mkdirSync(realDir, { recursive: true });
		mkdirSync(targetDir, { recursive: true });
		mkdirSync(dotDir, { recursive: true });
		writeFileSync(join(parent, "readme.txt"), "hi");
		symlinkSync(targetDir, join(parent, "beta-link"), process.platform === "win32" ? "junction" : "dir");
		if (process.platform !== "win32") {
			symlinkSync(join(base, "does-not-exist"), join(parent, "broken-link"), "dir");
		}

		const messages: ServerMessage[] = [];
		await browseDirs(parent, (msg) => messages.push(msg));
		expect(messages).toHaveLength(1);
		const res = messages[0];
		expect(res.type).toBe("dir_browse");
		if (res.type === "dir_browse") {
			expect(res.dirs).toEqual(["alpha", "beta-link"]);
		}
	});
});
