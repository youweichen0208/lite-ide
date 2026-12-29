import type { TerminalPathStyle } from "../../server/protocol.js";

const CONTROL_CHARACTERS = /[\x00-\x1f\x7f]/;

/** Insert literal paths into the current shell without executing them. */
export function formatTerminalPaths(paths: readonly string[], style: TerminalPathStyle): string | null {
	if (paths.length === 0) return "";
	if (paths.some(path => !path || CONTROL_CHARACTERS.test(path))) return null;
	if (style === "cmd") {
		if (paths.some(path => /[%!"]/.test(path))) return null;
		return paths.map(path => `"${path}"`).join(" ");
	}
	if (style === "powershell") return paths.map(path => `'${path.replaceAll("'", "''")}'`).join(" ");
	return paths.map(path => `'${path.replaceAll("'", "'\\''")}'`).join(" ");
}

/** Parse text/uri-list atomically: one invalid entry rejects the whole drop. */
export function parseTerminalUriList(text: string, platform: string): string[] | null {
	const paths: string[] = [];
	for (const line of text.split(/\r\n|\n/)) {
		if (!line || line.startsWith("#")) continue;
		let url: URL;
		try {
			url = new URL(line);
			if (url.protocol !== "file:") return null;
		} catch {
			return null;
		}
		let pathname: string;
		try {
			pathname = decodeURIComponent(url.pathname);
		} catch {
			return null;
		}
		const local = !url.hostname || url.hostname.toLowerCase() === "localhost";
		const host = local ? "" : url.hostname;
		if (/^win/i.test(platform)) {
			if (host) {
				paths.push(`\\\\${host}${pathname.replaceAll("/", "\\")}`);
			} else {
				const drivePath = pathname.replace(/^\/(?=[A-Za-z]:[\\/]|$)/, "");
				paths.push(drivePath.replaceAll("/", "\\"));
			}
		} else {
			paths.push(host ? `//${host}${pathname}` : pathname);
		}
	}
	return paths;
}
