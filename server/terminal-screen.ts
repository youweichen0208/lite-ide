import headless from "@xterm/headless";
import serialize from "@xterm/addon-serialize";
import type { ITerminalAddon, Terminal as HeadlessTerminal } from "@xterm/headless";
import type { SerializeAddon } from "@xterm/addon-serialize";

const { Terminal } = headless;
const { SerializeAddon: ScreenSerializer } = serialize;

export class TerminalScreen {
	private readonly terminal: HeadlessTerminal;
	private readonly serializer: SerializeAddon;

	constructor(cols: number, rows: number) {
		this.terminal = new Terminal({ cols, rows, scrollback: 0, allowProposedApi: true });
		this.serializer = new ScreenSerializer();
		this.terminal.loadAddon(this.serializer as unknown as ITerminalAddon);
	}

	write(data: string): void {
		this.terminal.write(data);
	}

	resize(cols: number, rows: number): void {
		this.terminal.resize(cols, rows);
	}

	async alternateSnapshot(): Promise<string | null> {
		return new Promise((resolve) => {
			this.terminal.write("", () => {
				if (this.terminal.buffer.active.type !== "alternate") {
					resolve(null);
					return;
				}
				const core = (this.terminal as unknown as {
					_core: { coreService: { isCursorHidden: boolean } };
				})._core;
				const cursor = core.coreService.isCursorHidden ? "\x1b[?25l" : "";
				resolve(this.serializer.serialize({ scrollback: 0 }) + cursor);
			});
		});
	}

	dispose(): void {
		this.serializer.dispose();
		this.terminal.dispose();
	}
}
