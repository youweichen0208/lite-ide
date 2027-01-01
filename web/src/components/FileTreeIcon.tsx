import { memo } from "react";
import { fileIconCategory } from "../file-icon";

const SOURCE_ROOT_DIRS = new Set([
	"src",
	"server",
	"web",
	"app",
	"lib",
	"packages",
	"cmd",
	"pkg",
	"internal",
	"components",
]);

const EXCLUDED_DIRS = new Set([
	"dist",
	"build",
	"out",
	"target",
	"release",
	"coverage",
	"node_modules",
	".openidea",
	".idea",
	".vscode",
	".scratch",
	".next",
	".nuxt",
	".cache",
	".turbo",
	".venv",
	"venv",
	"__pycache__",
]);

export type FolderSemantic = "root" | "source" | "github" | "excluded" | "default";

export function folderSemantic(name: string, isRoot = false): FolderSemantic {
	if (isRoot) return "root";
	const lower = name.toLowerCase();
	if (lower === ".github") return "github";
	if (EXCLUDED_DIRS.has(lower)) return "excluded";
	if (SOURCE_ROOT_DIRS.has(lower)) return "source";
	return "default";
}

export function isExcludedFolderName(name: string): boolean {
	return EXCLUDED_DIRS.has(name.toLowerCase());
}

type FileBadgeKind =
	| "rs"
	| "ts"
	| "tsx"
	| "js"
	| "py"
	| "java"
	| "go"
	| "json"
	| "config"
	| "git"
	| "license"
	| "md"
	| "css"
	| "html"
	| "sh"
	| "sql"
	| "media"
	| "docker"
	| "default";

function detectFileBadge(name: string): FileBadgeKind {
	const lower = name.toLowerCase();
	if (lower === "dockerfile" || lower === ".dockerignore" || lower.startsWith("dockerfile.") || lower.startsWith("docker-compose")) return "docker";
	if (lower === "license" || lower.startsWith("license.") || lower === "copying" || lower.startsWith("copying.")) return "license";
	if (lower === ".gitignore" || lower === ".gitattributes" || lower === ".gitmodules" || lower === ".gitkeep") return "git";
	if (
		lower === "makefile" ||
		lower === ".npmrc" ||
		lower === ".nvmrc" ||
		lower === ".npmignore" ||
		lower === ".editorconfig" ||
		lower.startsWith(".env") ||
		lower.startsWith(".eslint") ||
		lower.startsWith(".prettier")
	) return "config";
	const ext = lower.includes(".") ? lower.split(".").pop() ?? "" : "";
	switch (ext) {
		case "rs": return "rs";
		case "ts":
		case "mts":
		case "cts": return "ts";
		case "tsx":
		case "jsx": return "tsx";
		case "js":
		case "mjs":
		case "cjs": return "js";
		case "py":
		case "pyi": return "py";
		case "java":
		case "kt": return "java";
		case "go": return "go";
		case "json":
		case "jsonc": return "json";
		case "yml":
		case "yaml":
		case "toml":
		case "ini":
		case "lock":
		case "conf":
		case "cfg": return "config";
		case "md":
		case "mdx":
		case "markdown": return "md";
		case "css":
		case "scss":
		case "sass":
		case "less": return "css";
		case "html":
		case "htm":
		case "xml": return "html";
		case "sh":
		case "bash":
		case "zsh":
		case "fish":
		case "ps1": return "sh";
		case "sql":
		case "db":
		case "sqlite":
		case "sqlite3": return "sql";
		case "png":
		case "jpg":
		case "jpeg":
		case "gif":
		case "webp":
		case "svg":
		case "ico":
		case "avif": return "media";
		default: return "default";
	}
}

export const FolderTreeIcon = memo(function FolderTreeIcon({
	name,
	isRoot = false,
}: {
	name: string;
	isRoot?: boolean;
}) {
	const kind = folderSemantic(name, isRoot);
	return (
		<svg
			className={`tree-entry-icon tree-icon-folder tree-folder-${kind}`}
			viewBox="0 0 16 16"
			fill="none"
			aria-hidden="true"
		>
			<path
				className="tree-folder-body"
				d="M1.75 4.25c0-.69.56-1.25 1.25-1.25h3.15c.36 0 .7.16.94.43l.71.82h5.2c.69 0 1.25.56 1.25 1.25v6.25c0 .69-.56 1.25-1.25 1.25H3c-.69 0-1.25-.56-1.25-1.25V4.25Z"
				stroke="currentColor"
				strokeWidth="1.2"
				strokeLinejoin="round"
			/>
			{kind === "root" && (
				<g className="tree-folder-root-badge">
					<rect x="9.5" y="9" width="5.2" height="5.2" rx="1.1" className="tree-badge-plate" />
					<rect x="10.4" y="9.9" width="3.4" height="3.4" rx="0.6" stroke="currentColor" strokeWidth="1" fill="none" />
				</g>
			)}
			{kind === "github" && (
				<g className="tree-folder-gh-badge">
					<circle cx="12.1" cy="11.6" r="3" className="tree-badge-plate" />
					<path
						d="M12.1 9.5a2.1 2.1 0 0 0-.66 4.09c.1.02.14-.04.14-.1v-.36c-.58.13-.7-.28-.7-.28-.1-.24-.23-.3-.23-.3-.19-.13.01-.12.01-.12.21.01.32.22.32.22.19.32.49.23.61.17.02-.14.07-.23.13-.28-.46-.05-.95-.23-.95-1.03 0-.23.08-.42.22-.56-.02-.05-.1-.27.02-.56 0 0 .18-.06.58.22a2 2 0 0 1 1.06 0c.4-.28.58-.22.58-.22.12.29.04.51.02.56.14.14.22.33.22.56 0 .8-.49.98-.95 1.03.08.06.14.19.14.39v.58c0 .06.04.12.14.1a2.1 2.1 0 0 0-.66-4.09Z"
						fill="currentColor"
					/>
				</g>
			)}
		</svg>
	);
});

export const FileTreeIcon = memo(function FileTreeIcon({ name }: { name: string }) {
	const category = fileIconCategory(name);
	const badge = detectFileBadge(name);
	const baseClass = `tree-entry-icon tree-icon-${category} tree-lang-${badge}`;

	switch (badge) {
		case "rs":
			return (
				<svg className={baseClass} viewBox="0 0 16 16" fill="none" aria-hidden="true">
					<circle cx="8" cy="8" r="6.4" className="tree-badge-bg" />
					<path
						className="tree-badge-fg"
						d="M5.5 11.2V4.9h3c1.25 0 2 .62 2 1.72 0 .78-.44 1.38-1.15 1.6l1.4 2.98H9.2l-1.2-2.7H6.95v2.7H5.5Zm1.45-3.85h1.4c.54 0 .84-.26.84-.72s-.3-.7-.84-.7h-1.4v1.42Z"
					/>
				</svg>
			);
		case "ts":
			return (
				<svg className={baseClass} viewBox="0 0 16 16" fill="none" aria-hidden="true">
					<rect x="1.5" y="1.5" width="13" height="13" rx="2.4" className="tree-badge-bg" />
					<path
						className="tree-badge-fg"
						d="M3.65 6.85h4.15v1.18H6.4v4.37H5.05V8.03H3.65V6.85Zm4.82 4.18c.42.34.97.52 1.58.52.66 0 1.03-.24 1.03-.62 0-.36-.25-.53-1.02-.75-1.12-.32-1.72-.74-1.72-1.6 0-.98.8-1.68 2.08-1.68.72 0 1.35.19 1.8.54l-.53 1.02c-.36-.24-.78-.4-1.24-.4-.52 0-.84.21-.84.52 0 .32.24.5.98.71 1.18.34 1.76.78 1.76 1.68 0 1.06-.82 1.75-2.22 1.75-.84 0-1.56-.24-2.06-.64l.4-1.05Z"
					/>
				</svg>
			);
		case "tsx":
			return (
				<svg className={baseClass} viewBox="0 0 16 16" fill="none" aria-hidden="true">
					<ellipse cx="8" cy="8" rx="6.2" ry="2.45" className="tree-react-orbit" strokeWidth="1.2" />
					<ellipse cx="8" cy="8" rx="6.2" ry="2.45" transform="rotate(60 8 8)" className="tree-react-orbit" strokeWidth="1.2" />
					<ellipse cx="8" cy="8" rx="6.2" ry="2.45" transform="rotate(120 8 8)" className="tree-react-orbit" strokeWidth="1.2" />
					<circle cx="8" cy="8" r="1.45" className="tree-react-core" />
				</svg>
			);
		case "js":
			return (
				<svg className={baseClass} viewBox="0 0 16 16" fill="none" aria-hidden="true">
					<rect x="1.5" y="1.5" width="13" height="13" rx="2.4" className="tree-badge-bg" />
					<path
						className="tree-badge-fg"
						d="M7.15 6.75v4.05c0 1.12-.62 1.78-1.72 1.78-.54 0-1-.16-1.32-.44l.52-1.02c.22.18.46.28.72.28.38 0 .56-.22.56-.68V6.75h1.24Zm1.55 4.28c.42.34.97.52 1.58.52.66 0 1.03-.24 1.03-.62 0-.36-.25-.53-1.02-.75-1.12-.32-1.72-.74-1.72-1.6 0-.98.8-1.68 2.08-1.68.72 0 1.35.19 1.8.54l-.53 1.02c-.36-.24-.78-.4-1.24-.4-.52 0-.84.21-.84.52 0 .32.24.5.98.71 1.18.34 1.76.78 1.76 1.68 0 1.06-.82 1.75-2.22 1.75-.84 0-1.56-.24-2.06-.64l.4-1.05Z"
					/>
				</svg>
			);
		case "py":
			return (
				<svg className={baseClass} viewBox="0 0 16 16" fill="none" aria-hidden="true">
					<path
						className="tree-py-top"
						d="M7.95 1.6c-1.85 0-3.15.46-3.15 1.62v1.33h3.2v.6H3.75c-1.15 0-2.15.86-2.15 2.65 0 1.75.92 2.6 2.02 2.6h.68V9.1c0-1.18.92-1.55 2.05-1.55h3.05c1.05 0 1.8-.72 1.8-1.85V3.22c0-1.16-1.18-1.62-3.25-1.62Z"
					/>
					<path
						className="tree-py-bottom"
						d="M8.05 14.4c1.85 0 3.15-.46 3.15-1.62v-1.33H8v-.6h4.25c1.15 0 2.15-.86 2.15-2.65 0-1.75-.92-2.6-2.02-2.6h-.68v1.3c0 1.18-.92 1.55-2.05 1.55H6.6c-1.05 0-1.8.72-1.8 1.85v2.48c0 1.16 1.18 1.62 3.25 1.62Z"
					/>
					<circle cx="6.35" cy="3.25" r="0.68" className="tree-py-eye" />
					<circle cx="9.65" cy="12.75" r="0.68" className="tree-py-eye" />
				</svg>
			);
		case "java":
			return (
				<svg className={baseClass} viewBox="0 0 16 16" fill="none" aria-hidden="true">
					<path className="tree-java-cup" d="M3.5 6.4h7v3.4a3 3 0 0 1-3 3H6.5a3 3 0 0 1-3-3V6.4Z" />
					<path className="tree-java-accent" d="M10.5 7.2h1.2a1.45 1.45 0 0 1 0 2.9h-1.2M3 14.1h8.8" strokeWidth="1.25" strokeLinecap="round" />
					<path className="tree-java-steam" d="M6.2 4.6c0-1 .9-1.2.9-2.2M8.7 4.6c0-1 .9-1.2.9-2.2" strokeWidth="1.25" strokeLinecap="round" />
				</svg>
			);
		case "go":
			return (
				<svg className={baseClass} viewBox="0 0 16 16" fill="none" aria-hidden="true">
					<rect x="1.2" y="3.2" width="13.6" height="9.6" rx="4.4" className="tree-badge-bg" />
					<path
						className="tree-badge-fg"
						d="M5.75 7.8h2v2.1c-.45.36-1.08.56-1.82.56-1.56 0-2.58-1.02-2.58-2.52s1.04-2.52 2.66-2.52c.78 0 1.4.26 1.84.72l-.72.76c-.28-.28-.64-.46-1.08-.46-.88 0-1.46.62-1.46 1.5s.58 1.5 1.42 1.5c.32 0 .6-.08.82-.2v-.52h-1.08V7.8Zm5.15-2.38c1.45 0 2.48 1.02 2.48 2.52s-1.03 2.52-2.48 2.52-2.48-1.02-2.48-2.52 1.03-2.52 2.48-2.52Zm0 1.04c-.76 0-1.26.62-1.26 1.48s.5 1.48 1.26 1.48 1.26-.62 1.26-1.48-.5-1.48-1.26-1.48Z"
					/>
				</svg>
			);
		case "json":
			return (
				<svg className={baseClass} viewBox="0 0 16 16" fill="none" aria-hidden="true">
					<path
						className="tree-json-braces"
						d="M5.8 2.8c-1.05 0-1.55.55-1.55 1.5v1.8c0 .75-.42 1.35-1.15 1.9.73.55 1.15 1.15 1.15 1.9v1.8c0 .95.5 1.5 1.55 1.5M10.2 2.8c1.05 0 1.55.55 1.55 1.5v1.8c0 .75.42 1.35 1.15 1.9-.73.55-1.15 1.15-1.15 1.9v1.8c0 .95-.5 1.5-1.55 1.5"
						strokeWidth="1.65"
						strokeLinecap="round"
						strokeLinejoin="round"
					/>
				</svg>
			);
		case "config":
			return (
				<svg className={baseClass} viewBox="0 0 16 16" fill="none" aria-hidden="true">
					<path
						className="tree-config-gear"
						fillRule="evenodd"
						clipRule="evenodd"
						d="M6.8 1.8h2.4l.38 1.52c.38.12.74.28 1.07.48l1.38-.78 1.7 1.7-.78 1.38c.2.33.36.69.48 1.07L14.95 7.55v2.4l-1.52.38c-.12.38-.28.74-.48 1.07l.78 1.38-1.7 1.7-1.38-.78c-.33.2-.69.36-1.07.48l-.38 1.52H6.8l-.38-1.52c-.38-.12-.74-.28-1.07-.48l-1.38.78-1.7-1.7.78-1.38a4.7 4.7 0 0 1-.48-1.07L1.05 9.95v-2.4l1.52-.38c.12-.38.28-.74.48-1.07l-.78-1.38 1.7-1.7 1.38.78c.33-.2.69-.36 1.07-.48L6.8 1.8ZM8 10.75a2 2 0 1 0 0-4 2 2 0 0 0 0 4Z"
					/>
				</svg>
			);
		case "git":
			return (
				<svg className={baseClass} viewBox="0 0 16 16" fill="none" aria-hidden="true">
					<rect x="3.1" y="3.1" width="9.8" height="9.8" rx="1.8" transform="rotate(45 8 8)" className="tree-badge-bg" />
					<path className="tree-badge-fg-stroke" d="M6.3 5.2v5.4M6.3 6.2l3 2.5" strokeWidth="1.25" strokeLinecap="round" />
					<circle cx="6.3" cy="5.6" r="1.05" className="tree-badge-fg" />
					<circle cx="6.3" cy="10.7" r="1.05" className="tree-badge-fg" />
					<circle cx="9.6" cy="8.7" r="1.05" className="tree-badge-fg" />
				</svg>
			);
		case "license":
			return (
				<svg className={baseClass} viewBox="0 0 16 16" fill="none" aria-hidden="true">
					<circle cx="8" cy="6.4" r="4.6" className="tree-badge-bg" />
					<path className="tree-license-ribbon" d="M5.4 9.7v4.6L8 12.9l2.6 1.4V9.7" />
					<circle cx="8" cy="6.4" r="2.2" className="tree-badge-fg" />
				</svg>
			);
		case "md":
			return (
				<svg className={baseClass} viewBox="0 0 16 16" fill="none" aria-hidden="true">
					<rect x="1.5" y="2.8" width="13" height="10.4" rx="2" className="tree-badge-bg" />
					<path
						className="tree-badge-fg"
						d="M3.5 10.6V5.5h1.22l1.48 2.2 1.48-2.2H8.9v5.1H7.68V7.65L6.2 9.75 4.72 7.65v2.95H3.5Zm7.65-5.1v2.85h1.22L10.55 10.7 8.73 8.35h1.22V5.5h1.2Z"
					/>
				</svg>
			);
		case "css":
			return (
				<svg className={baseClass} viewBox="0 0 16 16" fill="none" aria-hidden="true">
					<path className="tree-badge-bg" d="M2.2 2h11.6l-1.05 10.6L8 14.2l-4.75-1.6L2.2 2Z" />
					<path className="tree-badge-fg" d="M4.8 4.9h6.4l-.2 1.45H7.2l.12 1.25h3.55l-.32 3.15L8 11.6l-2.55-.85-.16-1.7h1.35l.08.78 1.28.42 1.28-.42.14-1.18H5.2l-.4-3.75Z" />
				</svg>
			);
		case "html":
			return (
				<svg className={baseClass} viewBox="0 0 16 16" fill="none" aria-hidden="true">
					<path className="tree-badge-bg" d="M2.2 2h11.6l-1.05 10.6L8 14.2l-4.75-1.6L2.2 2Z" />
					<path className="tree-badge-fg" d="M4.75 4.8h6.5l-.16 1.4H6.3l.14 1.35h4.52l-.34 3.35L8 11.75l-2.62-.85-.18-1.9h1.4l.1.85 1.3.42 1.3-.42.14-1.05H5.15l-.4-4Z" />
				</svg>
			);
		case "sh":
			return (
				<svg className={baseClass} viewBox="0 0 16 16" fill="none" aria-hidden="true">
					<rect x="1.5" y="2.4" width="13" height="11.2" rx="2.2" className="tree-badge-bg" />
					<path className="tree-badge-fg-stroke" d="M4.4 6.1 7 8 4.4 9.9M8 10.1h3.4" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
				</svg>
			);
		case "sql":
			return (
				<svg className={baseClass} viewBox="0 0 16 16" fill="none" aria-hidden="true">
					<path className="tree-sql-body" d="M3 4.3v7.4c0 1.15 2.24 2.05 5 2.05s5-.9 5-2.05V4.3H3Z" />
					<ellipse cx="8" cy="4.3" rx="5" ry="2.05" className="tree-sql-top" />
					<path className="tree-sql-line" d="M3 7.8c0 1.1 2.24 2 5 2s5-.9 5-2M3 10.4c0 1.1 2.24 2 5 2s5-.9 5-2" strokeWidth="1.05" />
				</svg>
			);
		case "media":
			return (
				<svg className={baseClass} viewBox="0 0 16 16" fill="none" aria-hidden="true">
					<rect x="1.5" y="2.4" width="13" height="11.2" rx="2.2" className="tree-badge-bg" />
					<circle cx="5.4" cy="5.8" r="1.15" className="tree-badge-fg" />
					<path className="tree-badge-fg" d="M3 11.9 6.3 8.5l2.2 2.1 1.7-1.6 2.8 2.9H3Z" />
				</svg>
			);
		case "docker":
			return (
				<svg className={baseClass} viewBox="0 0 16 16" fill="none" aria-hidden="true">
					<path className="tree-docker-whale" d="M1.9 8.5h10.2c.48-1.15 1.05-1.5 1.9-1.35-.14 1.02-.68 1.9-1.36 2.38-.66 2.1-2.36 3.22-5.04 3.22-3.15 0-5.48-1.45-5.7-4.25Z" />
					<path className="tree-docker-box" d="M4.2 6.3h1.75v1.6H4.2V6.3Zm2.35 0h1.75v1.6H6.55V6.3Zm2.35 0h1.75v1.6H8.9V6.3Zm-2.35-2.1h1.75v1.6H6.55V4.2Zm2.35 0h1.75v1.6H8.9V4.2Z" />
				</svg>
			);
		default:
			return (
				<svg className={baseClass} viewBox="0 0 16 16" fill="none" aria-hidden="true">
					<path className="tree-default-body" d="M3.5 1.8h5.7L12.8 5.4v8.8c0 .55-.45 1-1 1H3.5c-.55 0-1-.45-1-1V2.8c0-.55.45-1 1-1Z" />
					<path className="tree-default-fold" d="M9.2 1.8v2.7c0 .5.4.9.9.9h2.7L9.2 1.8Z" />
					<path className="tree-default-lines" d="M5 8.1h5.6M5 10.6h4.2" strokeWidth="1.2" strokeLinecap="round" />
				</svg>
			);
	}
});
