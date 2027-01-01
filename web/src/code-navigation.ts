export interface WorkspaceNavTarget {
	kind: "workspace";
	cwd: string;
	path: string;
	name: string;
	line: number;
	col: number;
}

export interface ExternalNavTarget {
	kind: "external";
	cwd: string;
	token: string;
	displayPath: string;
	name: string;
	line: number;
	col: number;
}

export type CodeNavTarget = WorkspaceNavTarget | ExternalNavTarget;

export interface CodeNavHistoryState {
	entries: CodeNavTarget[];
	index: number;
}

const MAX_NAV_HISTORY = 80;

export const EMPTY_NAV_HISTORY: CodeNavHistoryState = { entries: [], index: -1 };

function sameFile(a: CodeNavTarget, b: CodeNavTarget): boolean {
	if (a.kind !== b.kind || a.cwd !== b.cwd) return false;
	return a.kind === "workspace"
		? b.kind === "workspace" && a.path === b.path
		: b.kind === "external" && a.token === b.token;
}

function sameTarget(a: CodeNavTarget, b: CodeNavTarget): boolean {
	return a.line === b.line && sameFile(a, b);
}

/** Record an origin -> destination jump in the navigation stack. */
export function pushNavigation(
	state: CodeNavHistoryState,
	origin: CodeNavTarget | null,
	destination: CodeNavTarget,
	options?: { replaceSameFileOrigin?: boolean },
): CodeNavHistoryState {
	let entries = state.index >= 0 ? state.entries.slice(0, state.index + 1) : [];
	if (origin) {
		const tail = entries[entries.length - 1];
		if (tail && sameFile(tail, origin) && (options?.replaceSameFileOrigin || (tail.line === 1 && tail.col === 1))) {
			// Replace the current file entry in place so switching files doesn't leave duplicate stops.
			entries[entries.length - 1] = origin;
		} else if (!tail || !sameTarget(tail, origin)) {
			entries.push(origin);
		}
	}
	const tail = entries[entries.length - 1];
	if (!tail || !sameTarget(tail, destination)) {
		entries.push(destination);
	}
	if (entries.length > MAX_NAV_HISTORY) {
		entries = entries.slice(entries.length - MAX_NAV_HISTORY);
	}
	return { entries, index: entries.length - 1 };
}

export function stepNavigation(
	state: CodeNavHistoryState,
	delta: -1 | 1,
): { next: CodeNavHistoryState; target: CodeNavTarget | null } {
	const nextIndex = state.index + delta;
	if (nextIndex < 0 || nextIndex >= state.entries.length) {
		return { next: state, target: null };
	}
	return {
		next: { entries: state.entries, index: nextIndex },
		target: state.entries[nextIndex],
	};
}
