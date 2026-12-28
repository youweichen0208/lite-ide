import { getOpenWikiHost } from "./host.js";

export function localPath(href: string) {
	if (!href || href.startsWith("/") || /[?#]|%2f|%5c/i.test(href)) return null;
	try {
		const path = decodeURIComponent(href);
		if (
			/[\\:%?#\u0000-\u001f\u007f]/.test(path) ||
			path.split("/").some((s) => !s || s.trim() !== s || (s.startsWith(".") && s !== "." && s !== ".."))
		) {
			return null;
		}
		return path;
	} catch {
		return null;
	}
}

export async function readImage(
	src: string,
	_retry: (data: string) => void,
	_signal: AbortSignal,
	_interactive: boolean,
	_onDenied: () => void,
): Promise<string | null> {
	if (/^https?:\/\//i.test(src)) {
		try {
			const url = new URL(src);
			if (url.protocol !== "https:" && url.protocol !== "http:") return null;
			return url.href;
		} catch {
			return null;
		}
	}
	const path = localPath(src);
	if (!path || !/\.(?:png|gif|jpe?g|webp|svg)$/i.test(path)) return null;
	const host = getOpenWikiHost();
	if (!host) return null;
	return host.resolveImageUrl(path);
}
