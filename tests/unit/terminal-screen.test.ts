import headless from "@xterm/headless";
import type { Terminal as HeadlessTerminal } from "@xterm/headless";
import { describe, expect, it } from "vitest";
import { TerminalScreen } from "../../server/terminal-screen.js";

const { Terminal } = headless;

function lines(terminal: HeadlessTerminal): string[] {
	return Array.from({ length: terminal.buffer.active.length }, (_, index) =>
		terminal.buffer.active.getLine(index)?.translateToString(true) ?? "");
}

async function restore(snapshot: string, cols: number, rows: number): Promise<HeadlessTerminal> {
	const terminal = new Terminal({ cols, rows, scrollback: 0, allowProposedApi: true });
	await new Promise<void>((resolve) => terminal.write(snapshot, resolve));
	return terminal;
}

describe("TerminalScreen", () => {
	it("uses raw replay for the normal buffer", async () => {
		const screen = new TerminalScreen(40, 12);
		try {
			screen.write("plain shell output");
			expect(await screen.alternateSnapshot()).toBeNull();
		} finally {
			screen.dispose();
		}
	});

	it("restores the current alternate screen after output exceeds the raw replay window", async () => {
		const screen = new TerminalScreen(48, 24);
		let restored: HeadlessTerminal | undefined;
		try {
			screen.write("\x1b[?1049h\x1b[H\x1b[2J/init: generate AGENTS.md");
			for (let index = 0; index < 2500; index++) screen.write("\x1b[10;1H" + "x".repeat(100));
			screen.write("\x1b[20;1HThought for 3s, edited 2 files\x1b[22;7H> \x1b[?25l");
			const snapshot = await screen.alternateSnapshot();
			expect(snapshot).not.toBeNull();
			expect(snapshot).toContain("\x1b[?25l");
			expect(snapshot!.length).toBeLessThan(10_000);
			restored = await restore(snapshot!, 48, 24);
			const restoredLines = lines(restored);
			expect(restoredLines[0]).toBe("/init: generate AGENTS.md");
			expect(restoredLines[19]).toBe("Thought for 3s, edited 2 files");
			expect(restored.buffer.active.type).toBe("alternate");
			expect(restored.buffer.active.cursorX).toBe(8);
			expect(restored.buffer.active.cursorY).toBe(21);
		} finally {
			restored?.dispose();
			screen.dispose();
		}
	});

	it("serializes the resized viewport and queued output", async () => {
		const screen = new TerminalScreen(80, 24);
		let restored: HeadlessTerminal | undefined;
		try {
			screen.write("\x1b[?1049h\x1b[H\x1b[2Jbefore resize");
			screen.resize(44, 40);
			screen.write("\x1b[30;1Hafter resize\x1b[32;3H");
			const snapshot = await screen.alternateSnapshot();
			restored = await restore(snapshot!, 44, 40);
			expect(restored.cols).toBe(44);
			expect(restored.rows).toBe(40);
			expect(lines(restored)[0]).toBe("before resize");
			expect(lines(restored)[29]).toBe("after resize");
			expect(restored.buffer.active.cursorX).toBe(2);
			expect(restored.buffer.active.cursorY).toBe(31);
		} finally {
			restored?.dispose();
			screen.dispose();
		}
	});
});
