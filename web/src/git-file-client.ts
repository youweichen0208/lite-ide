import { withToken } from "./auth-token";
import { getClientId } from "./use-workbench";
import type { ScmCommitEntry } from "./types";

export interface GitBlameLine {
	line: number;
	hash: string;
	shortHash: string;
	author: string;
	authorTime: number;
	summary: string;
	uncommitted: boolean;
}

export interface GitBlameResponse {
	notRepo: boolean;
	tracked: boolean;
	lines: GitBlameLine[];
}

export interface GitFileHistoryResponse {
	notRepo: boolean;
	commits: ScmCommitEntry[];
}

export async function fetchGitFileBlame(cwd: string, path: string, signal?: AbortSignal): Promise<GitBlameResponse> {
	const url = withToken(
		`/api/git/blame?clientId=${encodeURIComponent(getClientId())}&cwd=${encodeURIComponent(cwd)}&path=${encodeURIComponent(path)}`,
	);
	const res = await fetch(url, { signal, cache: "no-store" });
	const body = await res.json().catch(() => ({}));
	if (!res.ok) throw new Error(typeof body.error === "string" ? body.error : `HTTP ${res.status}`);
	return body as GitBlameResponse;
}

export async function fetchGitFileHistory(cwd: string, path: string, limit = 50, signal?: AbortSignal): Promise<GitFileHistoryResponse> {
	const url = withToken(
		`/api/git/file-history?clientId=${encodeURIComponent(getClientId())}&cwd=${encodeURIComponent(cwd)}&path=${encodeURIComponent(path)}&limit=${limit}`,
	);
	const res = await fetch(url, { signal, cache: "no-store" });
	const body = await res.json().catch(() => ({}));
	if (!res.ok) throw new Error(typeof body.error === "string" ? body.error : `HTTP ${res.status}`);
	return body as GitFileHistoryResponse;
}

export async function fetchGitCommitDiff(cwd: string, hash: string, path?: string, signal?: AbortSignal): Promise<{ hash: string; patch: string }> {
	const q = new URLSearchParams({
		clientId: getClientId(),
		cwd,
		hash,
	});
	if (path) q.set("path", path);
	const res = await fetch(withToken(`/api/git/commit-diff?${q.toString()}`), { signal, cache: "no-store" });
	const body = await res.json().catch(() => ({}));
	if (!res.ok) throw new Error(typeof body.error === "string" ? body.error : `HTTP ${res.status}`);
	return body as { hash: string; patch: string };
}

/** Compact IDEA-style date label for blame gutter & commit rows. */
export function formatCompactGitDate(epochSec: number, lang: "zh" | "en"): string {
	if (!epochSec) return "";
	const nowSec = Math.floor(Date.now() / 1000);
	const diff = Math.max(0, nowSec - epochSec);
	if (diff < 60) return lang === "zh" ? "刚刚" : "just now";
	if (diff < 3600) {
		const m = Math.floor(diff / 60);
		return lang === "zh" ? `${m}分钟前` : `${m}m ago`;
	}
	if (diff < 86400) {
		const h = Math.floor(diff / 3600);
		return lang === "zh" ? `${h}小时前` : `${h}h ago`;
	}
	if (diff < 86400 * 14) {
		const d = Math.floor(diff / 86400);
		return lang === "zh" ? `${d}天前` : `${d}d ago`;
	}
	const dt = new Date(epochSec * 1000);
	const y = dt.getFullYear();
	const m = String(dt.getMonth() + 1).padStart(2, "0");
	const day = String(dt.getDate()).padStart(2, "0");
	return `${y}-${m}-${day}`;
}

/** Age bucket (0 = uncommitted, 1 = <7d, 2 = <30d, 3 = <180d, 4 = older) for IDEA heat strip. */
export function blameAgeBucket(entry: GitBlameLine): 0 | 1 | 2 | 3 | 4 {
	if (entry.uncommitted) return 0;
	const ageDays = Math.max(0, (Date.now() / 1000 - entry.authorTime) / 86400);
	if (ageDays <= 7) return 1;
	if (ageDays <= 30) return 2;
	if (ageDays <= 180) return 3;
	return 4;
}

export function shortAuthorName(author: string): string {
	const trimmed = author.trim();
	if (!trimmed) return "";
	const first = trimmed.split(/\s+/)[0];
	return first.length > 10 ? `${first.slice(0, 9)}…` : first;
}
