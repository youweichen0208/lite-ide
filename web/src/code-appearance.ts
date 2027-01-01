export type CodeTheme = "workspace" | "light" | "dark" | "system";

const KEY = "lite-ide:code-theme";
export const CODE_THEME_EVENT = "lite-ide:code-theme";
let sessionTheme: CodeTheme | undefined;

export const CODE_ZOOM_MIN = 50;
export const CODE_ZOOM_MAX = 200;
export const CODE_ZOOM_STEP = 10;
const ZOOM_KEY = "lite-ide:code-zoom";
export const CODE_ZOOM_EVENT = "lite-ide:code-zoom";
let sessionZoom: number | undefined;

function clampCodeZoom(value: number): number {
	if (!Number.isFinite(value)) return 100;
	return Math.min(CODE_ZOOM_MAX, Math.max(CODE_ZOOM_MIN, Math.round(value)));
}

export function getCodeTheme(): CodeTheme {
	if (sessionTheme) return sessionTheme;
	try {
		const value = localStorage.getItem(KEY);
		return value === "light" || value === "dark" || value === "system" ? value : "workspace";
	} catch {
		return "workspace";
	}
}

export function setCodeTheme(value: CodeTheme): void {
	try {
		if (value === "workspace") localStorage.removeItem(KEY);
		else localStorage.setItem(KEY, value);
		sessionTheme = undefined;
	} catch {
		// Keep the choice across file switches when storage is disabled.
		sessionTheme = value;
	}
	window.dispatchEvent(new Event(CODE_THEME_EVENT));
}

export function getCodeZoom(): number {
	if (sessionZoom !== undefined) return sessionZoom;
	try {
		const raw = localStorage.getItem(ZOOM_KEY);
		if (!raw) return 100;
		const parsed = Number(raw);
		return Number.isFinite(parsed) ? clampCodeZoom(parsed) : 100;
	} catch {
		return 100;
	}
}

export function setCodeZoom(value: number): number {
	const next = clampCodeZoom(value);
	try {
		if (next === 100) localStorage.removeItem(ZOOM_KEY);
		else localStorage.setItem(ZOOM_KEY, String(next));
		sessionZoom = undefined;
	} catch {
		sessionZoom = next;
	}
	window.dispatchEvent(new Event(CODE_ZOOM_EVENT));
	return next;
}
