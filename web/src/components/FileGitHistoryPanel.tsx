import { memo, useEffect, useMemo, useState } from "react";
import { FiCheck, FiClock, FiCopy, FiFileText, FiGitCommit, FiLayers, FiRefreshCw, FiX } from "react-icons/fi";
import type { ScmCommitEntry } from "../types";
import { fetchGitCommitDiff, fetchGitFileHistory, formatCompactGitDate } from "../git-file-client";
import { useI18n } from "../i18n";

export interface FileGitHistoryPanelProps {
	cwd: string;
	path: string;
	fileName: string;
	initialHash?: string | null;
	refreshKey?: number;
	onClose: () => void;
}

function parseCommitEpoch(dateStr: string): number {
	const ms = Date.parse(dateStr);
	return Number.isFinite(ms) ? Math.floor(ms / 1000) : 0;
}

function parseDecorations(raw: string): string[] {
	if (!raw.trim()) return [];
	return raw.split(",").map((part) => part.trim()).filter(Boolean).slice(0, 3);
}

/** IntelliJ IDEA-style file Git History panel: commit list on left, colored diff on right. */
export const FileGitHistoryPanel = memo(function FileGitHistoryPanel({
	cwd,
	path,
	fileName,
	initialHash,
	refreshKey = 0,
	onClose,
}: FileGitHistoryPanelProps) {
	const { t, locale: lang } = useI18n();
	const [commits, setCommits] = useState<ScmCommitEntry[]>([]);
	const [notRepo, setNotRepo] = useState(false);
	const [loading, setLoading] = useState(true);
	const [error, setError] = useState("");
	const [selectedHash, setSelectedHash] = useState<string | null>(initialHash ?? null);
	const [diffScope, setDiffScope] = useState<"file" | "full">("file");
	const [patch, setPatch] = useState("");
	const [patchLoading, setPatchLoading] = useState(false);
	const [patchError, setPatchError] = useState("");
	const [copied, setCopied] = useState(false);
	const [reloadSeq, setReloadSeq] = useState(0);

	// Sync externally clicked blame commit hash
	useEffect(() => {
		if (initialHash) setSelectedHash(initialHash);
	}, [initialHash]);

	// Fetch commit history for this file
	useEffect(() => {
		const ac = new AbortController();
		setLoading(true);
		setError("");
		fetchGitFileHistory(cwd, path, 50, ac.signal)
			.then((res) => {
				if (ac.signal.aborted) return;
				setNotRepo(res.notRepo);
				setCommits(res.commits);
				setSelectedHash((prev) => {
					if (prev && res.commits.some((c) => c.hash === prev || c.hash.startsWith(prev))) {
						return res.commits.find((c) => c.hash === prev || c.hash.startsWith(prev))?.hash ?? prev;
					}
					return res.commits[0]?.hash ?? null;
				});
			})
			.catch((err) => {
				if (!ac.signal.aborted) setError(err instanceof Error ? err.message : String(err));
			})
			.finally(() => {
				if (!ac.signal.aborted) setLoading(false);
			});
		return () => ac.abort();
	}, [cwd, path, refreshKey, reloadSeq]);

	// Fetch patch for the selected commit
	useEffect(() => {
		if (!selectedHash) {
			setPatch("");
			setPatchError("");
			return;
		}
		const ac = new AbortController();
		setPatchLoading(true);
		setPatchError("");
		fetchGitCommitDiff(cwd, selectedHash, diffScope === "file" ? path : undefined, ac.signal)
			.then((res) => {
				if (!ac.signal.aborted) setPatch(res.patch);
			})
			.catch((err) => {
				if (!ac.signal.aborted) setPatchError(err instanceof Error ? err.message : String(err));
			})
			.finally(() => {
				if (!ac.signal.aborted) setPatchLoading(false);
			});
		return () => ac.abort();
	}, [cwd, path, selectedHash, diffScope]);

	const activeCommit = useMemo(
		() => commits.find((c) => c.hash === selectedHash) ?? null,
		[commits, selectedHash],
	);

	const handleCopyHash = () => {
		if (!selectedHash) return;
		void navigator.clipboard?.writeText(selectedHash).then(() => {
			setCopied(true);
			window.setTimeout(() => setCopied(false), 1400);
		}).catch(() => {});
	};

	const patchLines = useMemo(() => (patch ? patch.split("\n") : []), [patch]);

	return (
		<section className="git-history-dock" aria-label={t("gitHistoryTitle")}>
			<header className="git-history-head">
				<span className="git-history-title">
					<FiClock aria-hidden="true" />
					<span>{t("gitHistoryTitle")}</span>
					<span className="git-history-file">{fileName}</span>
					{commits.length > 0 && <span className="git-history-count">{commits.length}</span>}
				</span>
				<div className="git-history-controls">
					{selectedHash && (
						<>
							<div className="git-history-scope" role="group" aria-label={t("gitHistoryScope")}>
								<button
									type="button"
									className={diffScope === "file" ? "active" : ""}
									aria-pressed={diffScope === "file"}
									onClick={() => setDiffScope("file")}
								>
									<FiFileText aria-hidden="true" />
									<span>{t("gitHistoryThisFile")}</span>
								</button>
								<button
									type="button"
									className={diffScope === "full" ? "active" : ""}
									aria-pressed={diffScope === "full"}
									onClick={() => setDiffScope("full")}
								>
									<FiLayers aria-hidden="true" />
									<span>{t("gitHistoryFullCommit")}</span>
								</button>
							</div>
							<button
								type="button"
								className="git-history-icon-btn"
								title={t("gitHistoryCopyHash")}
								aria-label={t("gitHistoryCopyHash")}
								onClick={handleCopyHash}
							>
								{copied ? <FiCheck aria-hidden="true" /> : <FiCopy aria-hidden="true" />}
							</button>
						</>
					)}
					<button
						type="button"
						className="git-history-icon-btn"
						title={t("refresh")}
						aria-label={t("refresh")}
						onClick={() => setReloadSeq((n) => n + 1)}
					>
						<FiRefreshCw aria-hidden="true" />
					</button>
					<button
						type="button"
						className="git-history-icon-btn"
						title={t("close")}
						aria-label={t("close")}
						onClick={onClose}
					>
						<FiX aria-hidden="true" />
					</button>
				</div>
			</header>

			<div className="git-history-body">
				{loading ? (
					<div className="git-history-empty">{t("loading")}</div>
				) : error ? (
					<div className="git-history-empty error">{error}</div>
				) : notRepo ? (
					<div className="git-history-empty">{t("gitHistoryNotRepo")}</div>
				) : commits.length === 0 ? (
					<div className="git-history-empty">{t("gitHistoryEmpty")}</div>
				) : (
					<div className="git-history-split">
						<div className="git-history-list" role="listbox" aria-label={t("gitHistoryTitle")}>
							{commits.map((commit) => {
								const selected = commit.hash === selectedHash;
								const refs = parseDecorations(commit.decorations);
								const relDate = formatCompactGitDate(parseCommitEpoch(commit.date), lang);
								return (
									<button
										key={commit.hash}
										type="button"
										role="option"
										aria-selected={selected}
										className={`git-history-row${selected ? " selected" : ""}`}
										onClick={() => setSelectedHash(commit.hash)}
									>
										<span className="git-history-row-top">
											<span className="git-history-hash">
												<FiGitCommit aria-hidden="true" />
												{commit.shortHash}
											</span>
											{refs.map((ref) => (
												<span key={ref} className="git-history-ref">{ref}</span>
											))}
											<span className="git-history-subject" title={commit.subject}>{commit.subject}</span>
										</span>
										<span className="git-history-row-meta">
											<span>{commit.author}</span>
											<span>·</span>
											<time title={commit.date}>{relDate || commit.date.slice(0, 10)}</time>
										</span>
									</button>
								);
							})}
						</div>
						<div className="git-history-diff" role="region" aria-label={activeCommit ? activeCommit.shortHash : t("gitHistoryTitle")}>
							{activeCommit && (
								<div className="git-history-commit-bar">
									<span className="git-history-hash">{activeCommit.shortHash}</span>
									<span className="git-history-commit-subject" title={activeCommit.subject}>{activeCommit.subject}</span>
									<span className="git-history-commit-author">{activeCommit.author}</span>
									<time className="git-history-commit-date" title={activeCommit.date}>
										{activeCommit.date.slice(0, 16).replace("T", " ")}
									</time>
								</div>
							)}
							{patchLoading ? (
								<div className="git-history-empty">{t("loading")}</div>
							) : patchError ? (
								<div className="git-history-empty error">{patchError}</div>
							) : patchLines.length > 0 ? (
								<pre className="git-history-patch">
									{patchLines.map((line, idx) => {
										let cls = "";
										if (line.startsWith("+") && !line.startsWith("+++")) cls = "add";
										else if (line.startsWith("-") && !line.startsWith("---")) cls = "del";
										else if (line.startsWith("@@")) cls = "hunk";
										else if (line.startsWith("diff --git") || line.startsWith("index ") || line.startsWith("--- ") || line.startsWith("+++ ")) cls = "meta";
										return <span key={idx} className={cls}>{line}{"\n"}</span>;
									})}
								</pre>
							) : (
								<div className="git-history-empty">{t("gitHistoryNoDiff")}</div>
							)}
						</div>
					</div>
				)}
			</div>
		</section>
	);
});
