import { localPath } from "./assets";
import { getOpenWikiHost } from "./host";

export function openExternalLink(href: string | null): boolean {
	if (!href || href.length > 8192 || /[\u0000-\u001f\u007f]/.test(href)) return false;
	const path = localPath(href);
	const host = getOpenWikiHost();
	if (path && host) {
		host.openRelativeFile(path);
		return true;
	}
	try {
		const url = new URL(href);
		if ((url.protocol !== "http:" && url.protocol !== "https:") || url.href.length > 8192) return false;
		window.open(url.href, "_blank", "noopener,noreferrer");
		return true;
	} catch {
		return false;
	}
}
