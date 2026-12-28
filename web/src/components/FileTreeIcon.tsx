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
	if (lower === "dockerfile" || lower.startsWith("dockerfile.") || lower.startsWith("docker-compose")) return "docker";
	if (lower === "makefile" || lower === ".gitignore" || lower === ".npmrc" || lower === ".editorconfig" || lower.startsWith(".env")) return "config";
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
					<circle cx="8" cy="8" r="6" className="tree-lang-circle" stroke="currentColor" strokeWidth="1.3" />
					<path d="M5.6 11V5.2h2.7c1.1 0 1.8.55 1.8 1.55 0 .7-.4 1.25-1.05 1.45L10.3 11H8.9l-1.1-2.55H6.85V11H5.6Zm1.25-3.55h1.3c.48 0 .75-.24.75-.65s-.27-.63-.75-.63h-1.3v1.28Z" fill="currentColor" />
				</svg>
			);
		case "ts":
			return (
				<svg className={baseClass} viewBox="0 0 16 16" fill="none" aria-hidden="true">
					<rect x="2" y="2" width="12" height="12" rx="2.2" className="tree-lang-pill" stroke="currentColor" strokeWidth="1.15" />
					<path d="M4.2 6.2h3.5v1h-1.2V11H5.4V7.2H4.2v-1Zm4.4 3.55c.32.28.76.42 1.25.42.54 0 .84-.2.84-.52 0-.3-.22-.45-.86-.63-.95-.26-1.45-.63-1.45-1.36 0-.83.68-1.42 1.76-1.42.6 0 1.15.16 1.52.45l-.45.86c-.3-.2-.67-.33-1.05-.33-.45 0-.71.18-.71.44 0 .27.2.42.83.6.99.28 1.48.65 1.48 1.42 0 .9-.7 1.48-1.88 1.48-.7 0-1.32-.2-1.74-.54l.46-.87Z" fill="currentColor" />
				</svg>
			);
		case "tsx":
			return (
				<svg className={baseClass} viewBox="0 0 16 16" fill="none" aria-hidden="true">
					<ellipse cx="8" cy="8" rx="6" ry="2.4" stroke="currentColor" strokeWidth="1.1" />
					<ellipse cx="8" cy="8" rx="6" ry="2.4" transform="rotate(60 8 8)" stroke="currentColor" strokeWidth="1.1" />
					<ellipse cx="8" cy="8" rx="6" ry="2.4" transform="rotate(120 8 8)" stroke="currentColor" strokeWidth="1.1" />
					<circle cx="8" cy="8" r="1.25" fill="currentColor" />
				</svg>
			);
		case "js":
			return (
				<svg className={baseClass} viewBox="0 0 16 16" fill="none" aria-hidden="true">
					<rect x="2" y="2" width="12" height="12" rx="2.2" className="tree-lang-pill" stroke="currentColor" strokeWidth="1.15" />
					<path d="M6.4 6v3.55c0 .95-.52 1.48-1.42 1.48-.44 0-.82-.12-1.08-.34l.4-.84c.18.14.38.22.6.22.34 0 .5-.18.5-.56V6h1Zm1.85 3.72c.32.27.76.42 1.25.42.54 0 .84-.2.84-.51 0-.3-.22-.45-.86-.63-.95-.26-1.44-.63-1.44-1.36 0-.83.68-1.41 1.75-1.41.6 0 1.15.16 1.52.44l-.45.86c-.3-.2-.67-.33-1.05-.33-.45 0-.7.18-.7.44 0 .27.2.42.82.6 1 .28 1.49.65 1.49 1.42 0 .9-.7 1.48-1.88 1.48-.7 0-1.32-.2-1.74-.54l.45-.88Z" fill="currentColor" />
				</svg>
			);
		case "py":
			return (
				<svg className={baseClass} viewBox="0 0 16 16" fill="none" aria-hidden="true">
					<path d="M7.9 2.2c-1.8 0-2.5.75-2.5 2v1.3h2.6v.5H4.4c-1.15 0-2.1.8-2.1 2.25 0 1.45.85 2.25 2 2.25h1.1V9.3c0-1.2.95-2.1 2.2-2.1h2.4c.95 0 1.6-.65 1.6-1.6V4.2c0-1.25-.9-2-2.5-2H7.9Z" stroke="currentColor" strokeWidth="1.15" className="tree-lang-pill" />
					<path d="M8.1 13.8c1.8 0 2.5-.75 2.5-2v-1.3H8v-.5h3.6c1.15 0 2.1-.8 2.1-2.25 0-1.45-.85-2.25-2-2.25h-1.1v1.2c0 1.2-.95 2.1-2.2 2.1H6c-.95 0-1.6.65-1.6 1.6v1.4c0 1.25.9 2 2.5 2h1.2Z" stroke="currentColor" strokeWidth="1.15" />
					<circle cx="6.7" cy="3.8" r="0.65" fill="currentColor" />
					<circle cx="9.3" cy="12.2" r="0.65" fill="currentColor" />
				</svg>
			);
		case "java":
			return (
				<svg className={baseClass} viewBox="0 0 16 16" fill="none" aria-hidden="true">
					<path d="M4 6.5h6.5v3.2a2.8 2.8 0 0 1-2.8 2.8H6.8A2.8 2.8 0 0 1 4 9.7V6.5Z" stroke="currentColor" strokeWidth="1.2" className="tree-lang-pill" />
					<path d="M10.5 7.2h1.1a1.4 1.4 0 0 1 0 2.8h-1.1M3.2 13.8h8.6M6.4 4.5c0-.9.8-1.1.8-2M8.8 4.5c0-.9.8-1.1.8-2" stroke="currentColor" strokeWidth="1.15" strokeLinecap="round" />
				</svg>
			);
		case "go":
			return (
				<svg className={baseClass} viewBox="0 0 16 16" fill="none" aria-hidden="true">
					<circle cx="8" cy="8" r="6" className="tree-lang-circle" stroke="currentColor" strokeWidth="1.2" />
					<path d="M7.3 8h2v2.1c-.45.35-1.1.55-1.85.55-1.6 0-2.65-1.05-2.65-2.65S5.85 5.35 7.5 5.35c.82 0 1.45.28 1.9.75l-.72.75c-.3-.3-.68-.48-1.15-.48-.95 0-1.58.65-1.58 1.63s.62 1.63 1.55 1.63c.35 0 .65-.08.88-.22V8.9H7.3V8Z" fill="currentColor" />
				</svg>
			);
		case "json":
			return (
				<svg className={baseClass} viewBox="0 0 16 16" fill="none" aria-hidden="true">
					<path d="M5.8 3.2c-1 0-1.45.5-1.45 1.4v1.7c0 .7-.4 1.25-1.1 1.7.7.45 1.1 1 1.1 1.7v1.7c0 .9.45 1.4 1.45 1.4M10.2 3.2c1 0 1.45.5 1.45 1.4v1.7c0 .7.4 1.25 1.1 1.7-.7.45-1.1 1-1.1 1.7v1.7c0 .9-.45 1.4-1.45 1.4" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round" />
				</svg>
			);
		case "config":
			return (
				<svg className={baseClass} viewBox="0 0 16 16" fill="none" aria-hidden="true">
					<circle cx="8" cy="8" r="2.2" stroke="currentColor" strokeWidth="1.25" />
					<path d="M8 2.4v1.4M8 12.2v1.4M2.4 8h1.4M12.2 8h1.4M4.05 4.05l1 1M10.95 10.95l1 1M11.95 4.05l-1 1M5.05 10.95l-1 1" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" />
				</svg>
			);
		case "md":
			return (
				<svg className={baseClass} viewBox="0 0 16 16" fill="none" aria-hidden="true">
					<rect x="1.75" y="3.25" width="12.5" height="9.5" rx="1.8" className="tree-lang-pill" stroke="currentColor" strokeWidth="1.15" />
					<path d="M3.8 10.4V5.8h1.1l1.45 2.05L7.8 5.8h1.1v4.6H7.8V7.65L6.35 9.6 4.9 7.65v2.75H3.8Zm7.3-4.6v2.8h1.15L10.6 10.5 8.95 8.6h1.15V5.8h1Z" fill="currentColor" />
				</svg>
			);
		case "css":
			return (
				<svg className={baseClass} viewBox="0 0 16 16" fill="none" aria-hidden="true">
					<path d="M5.8 3 4.6 13M11.4 3l-1.2 10M3 6h10.2M2.6 10h10.2" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" />
				</svg>
			);
		case "html":
			return (
				<svg className={baseClass} viewBox="0 0 16 16" fill="none" aria-hidden="true">
					<path d="M5.5 4.5 2.3 8l3.2 3.5M10.5 4.5 13.7 8l-3.2 3.5M8.9 3.6 7.1 12.4" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
				</svg>
			);
		case "sh":
			return (
				<svg className={baseClass} viewBox="0 0 16 16" fill="none" aria-hidden="true">
					<rect x="2" y="2.75" width="12" height="10.5" rx="1.8" className="tree-lang-pill" stroke="currentColor" strokeWidth="1.15" />
					<path d="M4.6 6.2 7 8 4.6 9.8M8 10h3.2" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
				</svg>
			);
		case "sql":
			return (
				<svg className={baseClass} viewBox="0 0 16 16" fill="none" aria-hidden="true">
					<ellipse cx="8" cy="4.2" rx="4.75" ry="1.8" className="tree-lang-pill" stroke="currentColor" strokeWidth="1.2" />
					<path d="M3.25 4.2v7.6c0 1 2.13 1.8 4.75 1.8s4.75-.8 4.75-1.8V4.2M3.25 8c0 1 2.13 1.8 4.75 1.8s4.75-.8 4.75-1.8" stroke="currentColor" strokeWidth="1.2" />
				</svg>
			);
		case "media":
			return (
				<svg className={baseClass} viewBox="0 0 16 16" fill="none" aria-hidden="true">
					<rect x="2" y="2.75" width="12" height="10.5" rx="1.6" className="tree-lang-pill" stroke="currentColor" strokeWidth="1.15" />
					<circle cx="5.7" cy="6.1" r="1.05" fill="currentColor" />
					<path d="M2.6 11.6 6 8.4l2.4 2.2 2-1.8 3 2.8" stroke="currentColor" strokeWidth="1.15" strokeLinecap="round" strokeLinejoin="round" />
				</svg>
			);
		case "docker":
			return (
				<svg className={baseClass} viewBox="0 0 16 16" fill="none" aria-hidden="true">
					<path d="M2.5 8.6h9.6c.4-1.1.9-1.4 1.6-1.3-.1.9-.6 1.7-1.2 2.1-.6 1.9-2.2 3-4.7 3-2.9 0-5.1-1.3-5.3-3.8Z" className="tree-lang-pill" stroke="currentColor" strokeWidth="1.15" strokeLinejoin="round" />
					<path d="M4.6 6.7h1.6v1.5H4.6V6.7Zm2.2 0h1.6v1.5H6.8V6.7Zm2.2 0h1.6v1.5H9V6.7Zm-2.2-2h1.6v1.5H6.8V4.7Z" fill="currentColor" />
				</svg>
			);
		default:
			return (
				<svg className={baseClass} viewBox="0 0 16 16" fill="none" aria-hidden="true">
					<path d="M4 2.25h5.2L12.5 5.5v8.25c0 .55-.45 1-1 1H4c-.55 0-1-.45-1-1V3.25c0-.55.45-1 1-1Z" className="tree-lang-pill" stroke="currentColor" strokeWidth="1.2" strokeLinejoin="round" />
					<path d="M9.1 2.4V5.7h3.2" stroke="currentColor" strokeWidth="1.15" strokeLinejoin="round" />
				</svg>
			);
	}
});
