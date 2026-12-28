export interface OpenWikiScreenshotResult {
	relativePath: string;
}

export interface OpenWikiHostBridge {
	/** Resolve a workspace-relative image path (relative to the current Markdown file) to a loadable URL. */
	resolveImageUrl: (relativePath: string) => string;
	/** Open a workspace-relative file link directly inside Lite IDE. */
	openRelativeFile: (relativePath: string) => void;
	/** Save a PNG screenshot next to the active Markdown document (deduping identical sibling bytes). */
	saveScreenshot?: (
		data: Uint8Array,
		options: { basename?: string; suggestedName: string },
	) => Promise<OpenWikiScreenshotResult | null>;
}

let activePortal: HTMLElement | null = null;
let activeToast: HTMLElement | null = null;
let activeHost: OpenWikiHostBridge | null = null;

export function setOpenWikiContext(ctx: {
	portal: HTMLElement | null;
	toast: HTMLElement | null;
	host: OpenWikiHostBridge | null;
}): void {
	activePortal = ctx.portal;
	activeToast = ctx.toast;
	activeHost = ctx.host;
}

export function getOpenWikiPortal(): HTMLElement {
	return activePortal ?? document.body;
}

export function getOpenWikiToast(): HTMLElement | null {
	return activeToast;
}

export function getOpenWikiHost(): OpenWikiHostBridge | null {
	return activeHost;
}
