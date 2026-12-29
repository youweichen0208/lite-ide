import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { TerminalManager } from "../../server/terminals.js";

const { spawn, userInfo } = vi.hoisted(() => ({ spawn: vi.fn(), userInfo: vi.fn() }));
vi.mock("node-pty", () => ({ spawn }));
vi.mock("node:os", async importOriginal => ({
	...await importOriginal<typeof import("node:os")>(),
	userInfo,
}));
vi.mock("../../server/patch-node-pty.js", () => ({}));

function shell() {
	const pty = {
		write: vi.fn(), kill: vi.fn(),
		onData: (fn: (data: string) => void) => { pty.data = fn; },
		onExit: (fn: (exit: { exitCode: number }) => void) => { pty.exit = fn; },
		data: (_data: string) => {}, exit: (_exit: { exitCode: number }) => {},
	};
	spawn.mockReturnValueOnce(pty);
	return pty;
}

const cwd = process.cwd();
let manager: TerminalManager;

beforeEach(async () => {
	vi.stubEnv("SHELL", "");
	userInfo.mockReturnValue({ shell: "/bin/zsh" });
	shell();
	const { TerminalManager } = await import("../../server/terminals.js");
	manager = new TerminalManager(vi.fn(), cwd);
});

afterEach(() => {
	manager?.killAll();
	vi.unstubAllEnvs();
	vi.clearAllMocks();
});

it("uses the macOS account login shell when SHELL is absent", () => {
	manager.create("term", cwd, 80, 24, cwd);
	expect(userInfo).toHaveBeenCalled();
	expect(spawn).toHaveBeenCalledWith("/bin/zsh", ["-i", "+o", "prompt_sp"], expect.objectContaining({ cwd }));
});
