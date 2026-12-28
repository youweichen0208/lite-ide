import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useState, type ReactNode } from "react";
import type { ChangedFile, ReviewTurn } from "./changes";

export type ChangesScope = "turn" | "branch" | "work" | "history";
interface ChangesState { open: boolean; list: boolean; scope: ChangesScope; selected: string; base: string; turnId?: string }
interface ChangesContextValue extends ChangesState {
	turns: ReviewTurn[];
	turn?: ReviewTurn;
	files: ChangedFile[];
	focusRequest: number;
	set: (patch: Partial<ChangesState>) => void;
	show: (files: ChangedFile[], path?: string) => void;
}
const Context = createContext<ChangesContextValue | null>(null);
export const useChanges = () => useContext(Context);
const empty: ChangedFile[] = [];

export function ChangesProvider({
	workspaceKey,
	active,
	onOpenChange,
	children,
}: {
	workspaceKey: string;
	active: boolean;
	onOpenChange: (open: boolean) => void;
	children: ReactNode;
}) {
	const key = `lite-ide:changes:${workspaceKey}`;
	const load = (): ChangesState => {
		try {
			const saved = JSON.parse(sessionStorage.getItem(key) ?? "null");
			if (saved) return { open: saved.open === true, list: saved.list !== false, scope: ["branch", "work", "history"].includes(saved.scope) ? saved.scope : "work", selected: "", base: "" };
		} catch { /* ignore */ }
		return { open: false, list: true, scope: "work", selected: "", base: "" };
	};
	const [owner, setOwner] = useState(key);
	const [state, setState] = useState<ChangesState>(load);
	const [focusRequest, setFocusRequest] = useState(0);
	if (owner !== key) { setOwner(key); setState(load()); setFocusRequest(0); }

	useEffect(() => {
		const { open, list, scope } = state;
		try { sessionStorage.setItem(key, JSON.stringify({ open, list, scope })); } catch { /* ignore */ }
	}, [key, state]);

	useLayoutEffect(() => { onOpenChange(active && state.open); return () => onOpenChange(false); }, [active, state.open, onOpenChange, workspaceKey]);

	useEffect(() => {
		const keydown = (event: KeyboardEvent) => {
			if (!active || !(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== "d") return;
			event.preventDefault();
			setState((previous) => ({ ...previous, open: !previous.open }));
		};
		window.addEventListener("keydown", keydown);
		return () => window.removeEventListener("keydown", keydown);
	}, [active]);

	const set = useCallback((patch: Partial<ChangesState>) => {
		setState((previous) => ({ ...previous, ...patch }));
		if ("turnId" in patch) setFocusRequest((n) => n + 1);
	}, []);

	const show = useCallback((_target: ChangedFile[], path?: string) => {
		set({ open: true, list: true, scope: "work", selected: path ?? "" });
	}, [set]);

	const value = useMemo<ChangesContextValue>(
		() => ({ ...state, open: state.open && active, turns: [], files: empty, focusRequest, set, show }),
		[state, active, focusRequest, set, show],
	);
	return <Context.Provider value={value}>{children}</Context.Provider>;
}
