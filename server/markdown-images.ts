import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { randomUUID } from "node:crypto";
import { workspacePath } from "./files-service.js";
import { sniffImageMime } from "./text-sniff.js";

export const MAX_MARKDOWN_IMAGE_BYTES = 5 * 1024 * 1024;
export const MAX_MARKDOWN_SCREENSHOT_BYTES = 2 * 1024 * 1024;

/** Store durable document assets next to the Markdown file, never in expiring chat uploads. */
export function saveMarkdownImage(cwd: string, path: string, data: string): string {
	const root = realpathSync(cwd);
	const document = workspacePath(root, path);
	if (!document || !/\.markdown$|\.md$/i.test(path)) throw new Error("Invalid Markdown path");
	const actual = realpathSync(document.abs);
	if (!workspacePath(root, actual) || !statSync(actual).isFile()) throw new Error("Path outside workspace");
	if (!data || data.length > Math.ceil(MAX_MARKDOWN_IMAGE_BYTES / 3) * 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) throw new Error("Invalid image data (maximum 5 MB)");
	const buffer = Buffer.from(data, "base64");
	if (buffer.length > MAX_MARKDOWN_IMAGE_BYTES) throw new Error("Image exceeds 5 MB");
	const mime = sniffImageMime(buffer, "");
	const extension = mime === "image/png" ? "png" : mime === "image/jpeg" ? "jpg" : mime === "image/webp" ? "webp" : mime === "image/gif" ? "gif" : null;
	if (!extension) throw new Error("Unsupported image format");
	const assets = join(dirname(actual), ".assets");
	// Refuse symlink escapes both before and after creating the assets directory.
	try { if (!workspacePath(root, realpathSync(assets))) throw new Error("Path outside workspace"); }
	catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
	mkdirSync(assets, { recursive: true });
	const destination = realpathSync(assets);
	if (!workspacePath(root, destination)) throw new Error("Path outside workspace");
	const name = `image-${randomUUID()}.${extension}`;
	writeFileSync(join(destination, name), buffer, { flag: "wx" });
	return relative(dirname(document.abs), join(destination, name)).split(sep).join("/");
}

/** Save or dedupe an OpenWiki PNG screenshot next to the Markdown document (returns "./<file>.png"). */
export function saveMarkdownScreenshot(
	cwd: string,
	docPath: string,
	dataBase64: string,
	options: { basename?: string; suggestedName?: string } = {},
): { relativePath: string; dirRel: string } {
	const root = realpathSync(cwd);
	const document = workspacePath(root, docPath);
	if (!document || !/\.markdown$|\.md$/i.test(docPath)) throw new Error("Invalid Markdown path");
	if (document.rel.split("/").some((seg) => seg.startsWith("."))) {
		throw new Error("Hidden directory notes keep embedded screenshots");
	}
	const actual = realpathSync(document.abs);
	if (!workspacePath(root, actual) || !statSync(actual).isFile()) throw new Error("Path outside workspace");
	if (
		!dataBase64 ||
		dataBase64.length > Math.ceil(MAX_MARKDOWN_SCREENSHOT_BYTES / 3) * 4 ||
		!/^[A-Za-z0-9+/]+={0,2}$/.test(dataBase64)
	) {
		throw new Error("Invalid PNG screenshot data (maximum 2 MB)");
	}
	const buffer = Buffer.from(dataBase64, "base64");
	if (buffer.length > MAX_MARKDOWN_SCREENSHOT_BYTES) throw new Error("Screenshot exceeds 2 MB");
	if (sniffImageMime(buffer, "") !== "image/png") throw new Error("Screenshot must be PNG");

	const dir = realpathSync(dirname(actual));
	if (!workspacePath(root, dir)) throw new Error("Path outside workspace");
	const dirRel = document.rel.includes("/") ? document.rel.slice(0, document.rel.lastIndexOf("/")) : "";

	// Reuse a byte-identical sibling PNG when selecting an existing sibling file.
	const base = options.basename?.trim();
	if (base && /^[A-Za-z0-9._-]+\.png$/i.test(base) && !base.startsWith(".")) {
		const candidate = join(dir, base);
		if (existsSync(candidate)) {
			const realCandidate = realpathSync(candidate);
			if (workspacePath(root, realCandidate) && statSync(realCandidate).isFile()) {
				const existing = readFileSync(realCandidate);
				if (existing.equals(buffer)) {
					return { relativePath: `./${base}`, dirRel };
				}
			}
		}
	}

	const now = new Date();
	const datePrefix = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
	const suggested = options.suggestedName?.match(/^(\d{4}-\d{2}-\d{2})-screenshot-(\d{2,6})\.png$/);
	const prefix = suggested ? suggested[1] : datePrefix;
	let seq = suggested ? Number(suggested[2]) : 1;
	for (let tries = 0; tries < 9999; tries++, seq++) {
		const name = `${prefix}-screenshot-${String(seq).padStart(2, "0")}.png`;
		const dest = join(dir, name);
		if (existsSync(dest)) continue;
		writeFileSync(dest, buffer, { flag: "wx" });
		return { relativePath: `./${name}`, dirRel };
	}
	throw new Error("Unable to allocate screenshot filename");
}
