/** Lightweight Markdown document title & frontmatter helpers (no Wiki backend dependency). */

export interface WikiTitleSource {
	kind: "yaml" | "heading" | "filename";
	value: string;
	original: string;
	locked?: boolean;
}

export function wikiLinkTarget(raw: string, _base?: string): string {
	const cleaned = raw.trim().replace(/^\[\[|\]\]$/g, "");
	return cleaned.split("|")[0]?.split("#")[0]?.trim() ?? "";
}

export function renderWikiLinks(body: string): string {
	let fenced = "";
	return body.split("\n").map(line => {
		const fence = /^\s*(`{3,}|~{3,})/.exec(line);
		if (fence) { if (!fenced) fenced = fence[1]; else if (fence[1][0] === fenced[0] && fence[1].length >= fenced.length) fenced = ""; return line; }
		if (fenced) return line;
		return line.split(/(`+[^`]*`+)/g).map(part => part.startsWith("`") ? part : part.replace(/\[\[([^\]]+)\]\]/g, (_m, target: string) => {
			const label = target.split("|")[1] || target.split("|")[0];
			return `[${label.replace(/[\[\]]/g, "")}](#wiki=${encodeURIComponent(target.split("|")[0])})`;
		})).join("");
	}).join("\n");
}

export function wikiMetadata(text: string, fallbackPath = ""): { title: string; tags: string[]; hasFrontmatter: boolean; body: string; readingBody: string; minutes: number } {
	const fm = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
	let title = "";
	const tags: string[] = [];
	const body = fm ? text.slice(fm[0].length) : text;
	if (fm) {
		const titleMatch = /^title:\s*(.+)$/m.exec(fm[1]);
		if (titleMatch) title = titleMatch[1].trim().replace(/^["']|["']$/g, "");
		const tagsMatch = /^tags:\s*\[([^\]]*)\]/m.exec(fm[1]);
		if (tagsMatch) {
			for (const item of tagsMatch[1].split(",")) {
				const tag = item.trim().replace(/^["']|["']$/g, "");
				if (tag) tags.push(tag);
			}
		}
	}
	let readingBody = body;
	if (!title) {
		const h1 = /^#\s+(.+)$/m.exec(body);
		if (h1) {
			title = h1[1].trim();
			readingBody = body.replace(/^#\s+.+(?:\r?\n|$)/m, "");
		}
	}
	if (!title) {
		const name = fallbackPath.split("/").at(-1) ?? fallbackPath;
		title = name.replace(/\.(md|markdown|mdx)$/i, "");
	}
	const cjk = (readingBody.match(/[\u4e00-\u9fff]/g) ?? []).length;
	const words = (readingBody.replace(/[\u4e00-\u9fff]/g, " ").match(/\S+/g) ?? []).length;
	const minutes = Math.max(1, Math.ceil((cjk / 350) + (words / 220)));
	return { title, tags, hasFrontmatter: !!fm, body, readingBody, minutes };
}

export function wikiTitleSources(text: string, filename = ""): WikiTitleSource[] {
	const sources: WikiTitleSource[] = [];
	const fm = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
	const body = fm ? text.slice(fm[0].length) : text;
	if (fm) {
		const match = /^title:\s*(.+)$/m.exec(fm[1]);
		if (match) sources.push({ kind: "yaml", value: match[1].trim().replace(/^["']|["']$/g, ""), original: text });
	}
	const h1 = /^#\s+(.+)$/m.exec(body);
	if (h1) sources.push({ kind: "heading", value: h1[1].trim(), original: text });
	if (!sources.length) {
		sources.push({ kind: "filename", value: filename.replace(/\.(md|markdown|mdx)$/i, ""), original: text });
	}
	return sources;
}

export function editWikiTitle(text: string, source: WikiTitleSource, nextTitle: string): string | null {
	const trimmed = nextTitle.trim();
	if (!trimmed) return null;
	if (source.kind === "yaml") {
		const fm = /^---\r?\n([\s\S]*?)\r?\n---(\r?\n|$)/.exec(text);
		if (!fm) return null;
		const replaced = fm[1].replace(/^title:\s*.+$/m, `title: ${JSON.stringify(trimmed)}`);
		return `---\n${replaced}\n---${fm[2]}${text.slice(fm[0].length)}`;
	}
	const fm = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
	const prefix = fm ? fm[0] : "";
	const body = fm ? text.slice(fm[0].length) : text;
	if (source.kind === "heading" && /^#\s+.+$/m.test(body)) {
		return prefix + body.replace(/^#\s+.+$/m, `# ${trimmed}`);
	}
	return `${prefix}# ${trimmed}\n\n${body}`;
}
