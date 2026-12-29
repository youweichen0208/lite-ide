import { describe, expect, it } from "vitest";
import { formatTerminalPaths, parseTerminalUriList } from "../../web/src/terminal-file-drop.js";

describe("formatTerminalPaths", () => {
	it("quotes paths for the selected shell and joins multiple paths with one space", () => {
		expect(formatTerminalPaths(["/tmp/a b's $HOME.md"], "posix")).toBe("'/tmp/a b'\\''s $HOME.md'");
		expect(formatTerminalPaths(["C:\\work\\a b's.md"], "powershell")).toBe("'C:\\work\\a b''s.md'");
		expect(formatTerminalPaths(["C:\\work\\a b.md"], "cmd")).toBe('"C:\\work\\a b.md"');
		expect(formatTerminalPaths(["/tmp/a b", "/tmp/c"], "posix")).toBe("'/tmp/a b' '/tmp/c'");
		expect(formatTerminalPaths([], "posix")).toBe("");
	});

	it.each(["posix", "powershell", "cmd"] as const)("rejects empty and control-character paths for %s", (style) => {
		expect(formatTerminalPaths([""], style)).toBeNull();
		expect(formatTerminalPaths(["/tmp/a\nb"], style)).toBeNull();
		expect(formatTerminalPaths(["/tmp/a\x00b"], style)).toBeNull();
		expect(formatTerminalPaths(["/tmp/a\x7fb"], style)).toBeNull();
	});

	it("rejects cmd expansion and quote characters", () => {
		expect(formatTerminalPaths(["C:\\work\\100%.md"], "cmd")).toBeNull();
		expect(formatTerminalPaths(["C:\\work\\bang!.md"], "cmd")).toBeNull();
		expect(formatTerminalPaths(['C:\\work\\a"b.md'], "cmd")).toBeNull();
	});
});

describe("parseTerminalUriList", () => {
	it("decodes POSIX file URLs and treats localhost as local", () => {
		expect(parseTerminalUriList("file:///tmp/a%20b%27s.md", "darwin")).toEqual(["/tmp/a b's.md"]);
		expect(parseTerminalUriList("file://localhost/tmp/a%20b.md", "linux")).toEqual(["/tmp/a b.md"]);
	});

	it("normalizes Windows drive paths for win32-compatible platforms", () => {
		expect(parseTerminalUriList("file:///C:/work/a%20b.md", "win32")).toEqual(["C:\\work\\a b.md"]);
		expect(parseTerminalUriList("file://localhost/C:/work/a.md", "Windows_NT")).toEqual(["C:\\work\\a.md"]);
	});

	it("preserves non-local hosts as UNC paths", () => {
		expect(parseTerminalUriList("file://server/share/a%20b.md", "win32")).toEqual(["\\\\server\\share\\a b.md"]);
		expect(parseTerminalUriList("file://server/share/a%20b.md", "linux")).toEqual(["//server/share/a b.md"]);
	});

	it("handles CRLF, blank lines, comments, and empty input", () => {
		expect(parseTerminalUriList("file:///tmp/a\r\n# comment\r\n\r\nfile:///tmp/b\n", "linux"))
			.toEqual(["/tmp/a", "/tmp/b"]);
		expect(parseTerminalUriList("", "linux")).toEqual([]);
		expect(parseTerminalUriList("# comment\r\n", "linux")).toEqual([]);
	});

	it("rejects the entire list for non-file or malformed URLs", () => {
		expect(parseTerminalUriList("file:///tmp/a\nhttps://example.com/b", "linux")).toBeNull();
		expect(parseTerminalUriList("file:///tmp/bad%ZZ", "linux")).toBeNull();
		expect(parseTerminalUriList("not a URL", "linux")).toBeNull();
	});
});
