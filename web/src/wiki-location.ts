export interface WikiLocation {
	line?: number;
	page?: number;
	snippet?: string;
	query?: string;
	anchor?: string;
}

export function wikiAnchor(reference: string): WikiLocation | undefined {
	const fragment = reference.split("|")[0].split("#")[1];
	if (!fragment) return;
	if (/^page=[1-9]\d*$/i.test(fragment)) return { page: Number(fragment.slice(5)) };
	if (/^L[1-9]\d*$/i.test(fragment)) return { line: Number(fragment.slice(1)) };
	try { return { anchor: decodeURIComponent(fragment) }; } catch { return; }
}

const slug = (value: string) => value.trim().toLocaleLowerCase().replace(/[^\p{L}\p{N}_\s-]/gu, "").replace(/\s+/g, "-");

/** Match visible headings in reading order, including repeated Markdown fragments. */
export function findWikiHeading(root: HTMLElement, anchor: string): HTMLElement | undefined {
	const headings = root.querySelectorAll<HTMLElement>(".wiki-document-heading h1, .wiki-prose :is(h1,h2,h3,h4,h5,h6)");
	const ids = new Map<string, number>();
	const target = slug(anchor);
	for (const heading of headings) {
		if (heading.closest("[hidden]")) continue;
		const name = slug(heading.innerText);
		const occurrence = ids.get(name) ?? 0;
		ids.set(name, occurrence + 1);
		if ((occurrence ? name + "-" + occurrence : name) === target || heading.id === anchor) return heading;
	}
	return undefined;
}
