// zsh PROMPT_SP writes a reverse-video marker, pads to the old right edge,
// then erases it with CR, space, CR. Only at column zero is the padding a
// no-op. Replaying it in a narrower grid would wrap before the erase.
const ZSH_EMPTY_LINE_PADDING = /((?:^|\r\n)\x1b\[1m\x1b\[7m[%#]\x1b\[27m\x1b\[1m\x1b\[0m) +(?=\r \r)/g;

// Historical terminal capability queries (OSC 4/10/11/12 color probe, DA1/DA2/DA3,
// DECRQM mode probe, Kitty keyboard query, DSR status/cursor probe, XTWINOPS, XTGETTCAP)
// must never be re-answered when replaying scrollback after a reconnect, or xterm replies
// leak straight into zsh stdin (`execute: ffff/ffff/ffff\[?1;2c...`).
const REPLAY_TERMINAL_QUERIES = /\x1b\](?:4;\d+|10|11|12);\?(?:\x07|\x1b\\)|\x1b\[(?:>|=)?0?c|\x1b\[\?\d+\$p|\x1b\[\?u|\x1b\[[56]n|\x1b\[(?:14|16|18)t|\x1bP\+q[^\x1b]*\x1b\\/g;

/** Only for complete snapshots. A live chunk can start mid-line. */
export function normalizeTerminalReplay(data: string): string {
	return data
		.replace(ZSH_EMPTY_LINE_PADDING, "$1")
		.replace(REPLAY_TERMINAL_QUERIES, "");
}
