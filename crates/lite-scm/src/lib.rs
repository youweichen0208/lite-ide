use gix::bstr::ByteSlice;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap};
use std::fs::{self, File};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::Mutex;
use std::time::{Duration, Instant};

const STATUS_CACHE_TTL: Duration = Duration::from_millis(1500);
const MAX_GIT_OUTPUT_BYTES: usize = 16 * 1024 * 1024;
const MAX_UNTRACKED_PREVIEW_BYTES: usize = 512 * 1024;
const MAX_DIFF_UNTRACKED_FILES: usize = 500;

#[derive(Debug, thiserror::Error)]
pub enum ScmError {
	#[error("git command failed: {0}")]
	GitFailed(String),
	#[error("git output exceeded 16 MiB limit")]
	OutputTooLarge,
	#[error("invalid argument: {0}")]
	InvalidInput(String),
	#[error("io error: {0}")]
	Io(#[from] std::io::Error),
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ScmFileEntry {
	pub path: String,
	pub x: String,
	pub y: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ScmBranchEntry {
	pub name: String,
	pub current: bool,
	#[serde(skip_serializing_if = "Option::is_none")]
	pub remote: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScmCommitEntry {
	pub hash: String,
	pub short_hash: String,
	pub author: String,
	pub date: String,
	pub subject: String,
	pub decorations: String,
	pub graph: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScmBlameLine {
	pub line: usize,
	pub hash: String,
	pub short_hash: String,
	pub author: String,
	pub author_time: i64,
	pub summary: String,
	pub uncommitted: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScmStatusData {
	pub not_repo: bool,
	pub branch: String,
	pub detached: bool,
	pub upstream: Option<String>,
	pub ahead: usize,
	pub behind: usize,
	pub upstream_gone: bool,
	pub files: Vec<ScmFileEntry>,
	pub branches: Vec<ScmBranchEntry>,
	pub stats: BTreeMap<String, [usize; 2]>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScmDiffResult {
	pub text: String,
	#[serde(skip_serializing_if = "Option::is_none")]
	pub base: Option<String>,
	#[serde(skip_serializing_if = "Option::is_none")]
	pub omitted_untracked: Option<usize>,
	#[serde(skip_serializing_if = "Option::is_none")]
	pub reduced_context: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScmBlameResult {
	pub not_repo: bool,
	pub tracked: bool,
	pub lines: Vec<ScmBlameLine>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScmHistoryResult {
	pub not_repo: bool,
	pub commits: Vec<ScmCommitEntry>,
}

struct CachedStatus {
	fetched_at: Instant,
	data: ScmStatusData,
}

/// SCM service backed by pure-Rust `gix` for zero-fork repo discovery, HEAD/branch inspection,
/// and status queries (with 1.5s coalescing cache matching `FilesService.scmQuery("status")`),
/// plus safe structured `git` invocations for unified diffs, blame, and rename-following history.
pub struct ScmService {
	status_cache: Mutex<HashMap<PathBuf, CachedStatus>>,
}

impl Default for ScmService {
	fn default() -> Self {
		Self::new()
	}
}

impl ScmService {
	pub fn new() -> Self {
		Self {
			status_cache: Mutex::new(HashMap::new()),
		}
	}

	pub fn invalidate_status(&self, cwd: &Path) {
		let key = fs::canonicalize(cwd).unwrap_or_else(|_| cwd.to_path_buf());
		if let Ok(mut cache) = self.status_cache.lock() {
			cache.remove(&key);
		}
	}

	/// Query repository status via pure-Rust `gix` (cached for 1.5s per canonical repo path).
	pub fn status(&self, cwd: &Path) -> Result<ScmStatusData, ScmError> {
		let key = fs::canonicalize(cwd).unwrap_or_else(|_| cwd.to_path_buf());
		if let Ok(cache) = self.status_cache.lock() {
			if let Some(entry) = cache.get(&key) {
				if entry.fetched_at.elapsed() < STATUS_CACHE_TTL {
					return Ok(entry.data.clone());
				}
			}
		}

		let data = query_status_gix(&key)?;
		if let Ok(mut cache) = self.status_cache.lock() {
			if cache.len() > 32 {
				cache.clear();
			}
			cache.insert(
				key,
				CachedStatus {
					fetched_at: Instant::now(),
					data: data.clone(),
				},
			);
		}
		Ok(data)
	}

	/// Fast current branch metadata via pure-Rust `gix` (no subprocess fork).
	pub fn current_branch(&self, cwd: &Path) -> (Option<String>, bool, bool) {
		let Ok(repo) = gix::discover(cwd) else {
			return (None, false, true);
		};
		match repo.head() {
			Ok(head) => {
				if let Some(name) = head.referent_name() {
					return (Some(name.shorten().to_str_lossy().into_owned()), false, false);
				}
				if let Some(id) = head.id() {
					let hex = id.to_hex_with_len(7).to_string();
					return (Some(hex), true, false);
				}
				(None, false, false)
			}
			Err(_) => (None, false, false),
		}
	}

	pub fn diff(&self, cwd: &Path, scope: &str, base: Option<&str>) -> Result<ScmDiffResult, ScmError> {
		scm_diff(cwd, scope, base)
	}

	pub fn file_blame(&self, cwd: &Path, rel_path: &str) -> Result<ScmBlameResult, ScmError> {
		scm_file_blame(cwd, rel_path)
	}

	pub fn file_history(
		&self,
		cwd: &Path,
		rel_path: &str,
		limit: usize,
	) -> Result<ScmHistoryResult, ScmError> {
		scm_file_history(cwd, rel_path, limit)
	}

	pub fn file_commit_diff(
		&self,
		cwd: &Path,
		hash: &str,
		rel_path: Option<&str>,
	) -> Result<String, ScmError> {
		scm_file_commit_diff(cwd, hash, rel_path)
	}
}

fn not_repo_status() -> ScmStatusData {
	ScmStatusData {
		not_repo: true,
		branch: String::new(),
		detached: false,
		upstream: None,
		ahead: 0,
		behind: 0,
		upstream_gone: false,
		files: Vec::new(),
		branches: Vec::new(),
		stats: BTreeMap::new(),
	}
}

fn query_status_gix(cwd: &Path) -> Result<ScmStatusData, ScmError> {
	let Ok(repo) = gix::discover(cwd) else {
		return Ok(not_repo_status());
	};

	let mut branch = "HEAD".to_string();
	let mut detached = false;
	let mut upstream: Option<String> = None;

	if let Ok(head) = repo.head() {
		if let Some(ref_name) = head.referent_name() {
			branch = ref_name.shorten().to_str_lossy().into_owned();
			if let Some(Ok(tracking)) = repo.branch_remote_tracking_ref_name(
				ref_name,
				gix::remote::Direction::Fetch,
			) {
				let tracking_short = tracking.shorten().to_str_lossy().into_owned();
				upstream = Some(tracking_short);
			}
		} else {
			detached = true;
			if let Some(id) = head.id() {
				branch = id.to_hex_with_len(7).to_string();
			}
		}
	}

	// Collect local & remote branches directly from gitoxide references
	let mut branches: Vec<ScmBranchEntry> = Vec::new();
	if let Ok(refs) = repo.references() {
		if let Ok(local_iter) = refs.local_branches() {
			for item in local_iter.flatten() {
				let name = item.name().shorten().to_str_lossy().into_owned();
				let current = !detached && name == branch;
				branches.push(ScmBranchEntry {
					name,
					current,
					remote: None,
				});
			}
		}
		if let Ok(remote_iter) = refs.remote_branches() {
			for item in remote_iter.flatten() {
				let full = item.name().shorten().to_str_lossy().into_owned();
				if full.ends_with("/HEAD") {
					continue;
				}
				let remote_name = full.split('/').next().map(|s| s.to_string());
				branches.push(ScmBranchEntry {
					name: full,
					current: false,
					remote: remote_name,
				});
			}
		}
	}
	branches.sort_by(|a, b| {
		b.current
			.cmp(&a.current)
			.then_with(|| a.remote.is_some().cmp(&b.remote.is_some()))
			.then_with(|| a.name.cmp(&b.name))
	});

	// Collect index-worktree + HEAD-index status purely in-process with gix!
	let mut file_map: BTreeMap<String, (char, char)> = BTreeMap::new();
	if let Ok(platform) = repo.status(gix::progress::Discard) {
		if let Ok(iter) = platform.into_iter(Vec::new()) {
			for item in iter.flatten() {
				match item {
					gix::status::Item::IndexWorktree(iw) => {
						let rel = iw.rela_path().to_str_lossy().into_owned();
						let y = match iw {
							gix::status::index_worktree::Item::DirectoryContents { entry, .. } => {
								match entry.status {
									gix::dir::entry::Status::Untracked => '?',
									_ => continue,
								}
							}
							gix::status::index_worktree::Item::Modification { status, .. } => {
								use gix::status::plumbing::index_as_worktree::EntryStatus;
								match status {
									EntryStatus::Conflict(_) => 'U',
									EntryStatus::Change(change) => {
										use gix::status::plumbing::index_as_worktree::Change;
										match change {
											Change::Removed => 'D',
											Change::Type { .. } => 'T',
											_ => 'M',
										}
									}
									EntryStatus::IntentToAdd => 'A',
									_ => continue,
								}
							}
							gix::status::index_worktree::Item::Rewrite { .. } => 'R',
						};
						let entry = file_map.entry(rel).or_insert((' ', ' '));
						if y == '?' {
							*entry = ('?', '?');
						} else {
							entry.1 = y;
						}
					}
					gix::status::Item::TreeIndex(change) => {
						use gix::diff::index::ChangeRef;
						let (rel, x) = match change {
							ChangeRef::Addition { location, .. } => {
								(location.to_str_lossy().into_owned(), 'A')
							}
							ChangeRef::Deletion { location, .. } => {
								(location.to_str_lossy().into_owned(), 'D')
							}
							ChangeRef::Modification { location, .. } => {
								(location.to_str_lossy().into_owned(), 'M')
							}
							ChangeRef::Rewrite { location, .. } => {
								(location.to_str_lossy().into_owned(), 'R')
							}
						};
						let entry = file_map.entry(rel).or_insert((' ', ' '));
						entry.0 = x;
					}
				}
			}
		}
	}

	let files: Vec<ScmFileEntry> = file_map
		.into_iter()
		.map(|(path, (x, y))| ScmFileEntry {
			path,
			x: x.to_string(),
			y: y.to_string(),
		})
		.collect();

	// Compute ahead/behind cheaply if upstream exists
	let mut ahead = 0usize;
	let mut behind = 0usize;
	let mut upstream_gone = false;
	if let Some(ref up) = upstream {
		let up_ref = format!("refs/remotes/{up}");
		match (repo.head_id(), repo.find_reference(&up_ref)) {
			(Ok(head_id), Ok(mut remote_ref)) => {
				if let Ok(remote_obj) = remote_ref.peel_to_kind(gix::object::Kind::Commit) {
					let remote_id = remote_obj.id();
					if head_id != remote_id {
						if let Ok(out) = run_git(
							cwd,
							&[
								"rev-list",
								"--left-right",
								"--count",
								&format!("{head_id}...{remote_id}"),
							],
						) {
							let mut parts = out.split_whitespace();
							ahead = parts.next().and_then(|s| s.parse().ok()).unwrap_or(0);
							behind = parts.next().and_then(|s| s.parse().ok()).unwrap_or(0);
						}
					}
				}
			}
			(_, Err(_)) => {
				upstream_gone = true;
			}
			_ => {}
		}
	}

	Ok(ScmStatusData {
		not_repo: false,
		branch,
		detached,
		upstream,
		ahead,
		behind,
		upstream_gone,
		files,
		branches,
		stats: BTreeMap::new(),
	})
}

fn run_git(cwd: &Path, args: &[&str]) -> Result<String, ScmError> {
	let mut cmd = Command::new("git");
	cmd.arg("-c")
		.arg("core.quotepath=false")
		.args(args)
		.current_dir(cwd)
		.env("GIT_OPTIONAL_LOCKS", "0")
		.stdin(Stdio::null())
		.stdout(Stdio::piped())
		.stderr(Stdio::piped());

	let output = cmd.output().map_err(|e| {
		if e.kind() == std::io::ErrorKind::NotFound {
			ScmError::GitFailed("git executable not found in PATH".to_string())
		} else {
			ScmError::Io(e)
		}
	})?;

	if output.stdout.len() + output.stderr.len() > MAX_GIT_OUTPUT_BYTES {
		return Err(ScmError::OutputTooLarge);
	}
	if !output.status.success() {
		let msg = String::from_utf8_lossy(&output.stderr)
			.lines()
			.next()
			.unwrap_or("git command failed")
			.trim()
			.to_string();
		return Err(ScmError::GitFailed(msg));
	}
	Ok(String::from_utf8_lossy(&output.stdout).into_owned())
}

fn is_valid_commit_hash(hash: &str) -> bool {
	(4..=64).contains(&hash.len()) && hash.bytes().all(|b| b.is_ascii_hexdigit())
}

fn untracked_patch(root: &Path, rel_path: &str) -> String {
	let a = serde_json::to_string(&format!("a/{rel_path}")).unwrap_or_else(|_| format!("\"a/{rel_path}\""));
	let b = serde_json::to_string(&format!("b/{rel_path}")).unwrap_or_else(|_| format!("\"b/{rel_path}\""));
	let header = format!("diff --git {a} {b}\nnew file mode 100644\n--- /dev/null\n+++ {b}\n");
	let binary = format!("{header}Binary files /dev/null and {b} differ\n");

	let Ok(resolved) = lite_core::resolve_workspace_path(root, rel_path) else {
		return binary;
	};
	let Ok(meta) = fs::symlink_metadata(&resolved.abs) else {
		return binary;
	};
	if !meta.is_file() {
		return binary;
	}
	let size = meta.len() as usize;
	let to_read = size.min(MAX_UNTRACKED_PREVIEW_BYTES);
	let mut buf = Vec::with_capacity(to_read);
	let Ok(file) = File::open(&resolved.abs) else {
		return binary;
	};
	if file.take(to_read as u64).read_to_end(&mut buf).is_err() {
		return binary;
	}
	if buf.contains(&0) {
		return binary;
	}
	let Ok(text_content) = std::str::from_utf8(&buf) else {
		return binary;
	};
	let mut out = header;
	if !buf.is_empty() {
		let trimmed = text_content.strip_suffix('\n').unwrap_or(text_content);
		let lines: Vec<&str> = trimmed.split('\n').collect();
		out.push_str(&format!("@@ -0,0 +1,{} @@\n", lines.len()));
		for line in lines {
			out.push('+');
			out.push_str(line);
			out.push('\n');
		}
	}
	if buf.len() < size {
		out.push_str("\\ Preview truncated\n");
	}
	out
}

pub fn scm_diff(cwd: &Path, scope: &str, base: Option<&str>) -> Result<ScmDiffResult, ScmError> {
	let resolve_commit = |rev: &str| -> Result<String, ScmError> {
		let spec = format!("{rev}^{{commit}}");
		Ok(run_git(cwd, &["rev-parse", "--verify", "--end-of-options", &spec])?
			.trim()
			.to_string())
	};

	let run_diff_range = |range: &[&str]| -> Result<(String, bool), ScmError> {
		let mut full_args = vec![
			"diff",
			"--no-color",
			"--no-ext-diff",
			"--no-textconv",
			"--find-renames",
			"--relative",
			"--unified=100000",
		];
		full_args.extend_from_slice(range);
		full_args.extend_from_slice(&["--", "."]);
		match run_git(cwd, &full_args) {
			Ok(text) => Ok((text, false)),
			Err(ScmError::OutputTooLarge) => {
				let mut short_args = vec![
					"diff",
					"--no-color",
					"--no-ext-diff",
					"--no-textconv",
					"--find-renames",
					"--relative",
					"--unified=3",
				];
				short_args.extend_from_slice(range);
				short_args.extend_from_slice(&["--", "."]);
				Ok((run_git(cwd, &short_args)?, true))
			}
			Err(e) => Err(e),
		}
	};

	match scope {
		"branch" => {
			let base_ref = if let Some(b) = base.filter(|s| !s.is_empty()) {
				b.to_string()
			} else if let Ok(sym) = run_git(cwd, &["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]) {
				sym.trim().to_string()
			} else {
				let mut found = None;
				for cand in ["main", "master", "develop", "HEAD"] {
					if resolve_commit(cand).is_ok() {
						found = Some(cand.to_string());
						break;
					}
				}
				found.ok_or_else(|| ScmError::InvalidInput("cannot resolve base branch".into()))?
			};
			if base_ref.len() > 1024 || base_ref.contains('\0') {
				return Err(ScmError::InvalidInput("invalid base branch".into()));
			}
			let base_hash = resolve_commit(&base_ref)?;
			let head_hash = resolve_commit("HEAD")?;
			let range = format!("{base_hash}...{head_hash}");
			let (text, reduced) = run_diff_range(&[&range])?;
			Ok(ScmDiffResult {
				text,
				base: Some(base_ref),
				omitted_untracked: None,
				reduced_context: if reduced { Some(true) } else { None },
			})
		}
		"work" => {
			let head = resolve_commit("HEAD").unwrap_or_else(|_| {
				// Empty tree hash fallback for unborn HEAD
				"4b825dc642cb6eb9a060e54bf8d69288fbee4904".to_string()
			});
			let (base_diff, reduced) = run_diff_range(&[&head])?;
			let mut combined = base_diff;
			let untracked_raw = run_git(
				cwd,
				&["ls-files", "--others", "--exclude-standard", "-z", "--", "."],
			)
			.unwrap_or_default();
			let paths: Vec<&str> = untracked_raw.split('\0').filter(|s| !s.is_empty()).collect();
			let root = fs::canonicalize(cwd).unwrap_or_else(|_| cwd.to_path_buf());
			let shown = paths.len().min(MAX_DIFF_UNTRACKED_FILES);
			for path in &paths[..shown] {
				let patch = untracked_patch(&root, path);
				if combined.len() + patch.len() > MAX_GIT_OUTPUT_BYTES {
					return Err(ScmError::OutputTooLarge);
				}
				combined.push_str(&patch);
			}
			let omitted = if paths.len() > shown {
				Some(paths.len() - shown)
			} else {
				None
			};
			Ok(ScmDiffResult {
				text: combined,
				base: None,
				omitted_untracked: omitted,
				reduced_context: if reduced { Some(true) } else { None },
			})
		}
		_ => Err(ScmError::InvalidInput(format!("invalid diff scope: {scope}"))),
	}
}

pub fn parse_blame_porcelain(raw: &str) -> Vec<ScmBlameLine> {
	let mut out = Vec::new();
	let mut meta_by_hash: HashMap<String, (String, i64, String)> = HashMap::new();
	let lines: Vec<&str> = raw.lines().collect();
	let mut i = 0;

	while i < lines.len() {
		let header = lines[i];
		let parts: Vec<&str> = header.split_whitespace().collect();
		if parts.len() < 3 || !is_valid_commit_hash(parts[0]) {
			i += 1;
			continue;
		}
		let hash = parts[0].to_string();
		let final_line: usize = parts[2].parse().unwrap_or(0);
		i += 1;

		let cached = meta_by_hash.get(&hash).cloned();
		let mut author = cached.as_ref().map(|c| c.0.clone()).unwrap_or_default();
		let mut author_time = cached.as_ref().map(|c| c.1).unwrap_or(0);
		let mut summary = cached.as_ref().map(|c| c.2.clone()).unwrap_or_default();

		while i < lines.len() {
			let row = lines[i];
			i += 1;
			if row.starts_with('\t') {
				break;
			}
			if let Some(v) = row.strip_prefix("author ") {
				author = v.to_string();
			} else if let Some(v) = row.strip_prefix("author-time ") {
				author_time = v.parse().unwrap_or(0);
			} else if let Some(v) = row.strip_prefix("summary ") {
				summary = v.to_string();
			}
		}

		if cached.is_none() {
			meta_by_hash.insert(hash.clone(), (author.clone(), author_time, summary.clone()));
		}
		let uncommitted = hash.bytes().all(|b| b == b'0');
		out.push(ScmBlameLine {
			line: final_line,
			short_hash: if uncommitted {
				"0000000".to_string()
			} else {
				hash[..hash.len().min(7)].to_string()
			},
			hash,
			author: if uncommitted {
				"Not Committed Yet".to_string()
			} else if author.is_empty() {
				"Unknown".to_string()
			} else {
				author
			},
			author_time,
			summary: if uncommitted {
				"Uncommitted changes".to_string()
			} else {
				summary
			},
			uncommitted,
		});
	}
	out
}

pub fn scm_file_blame(cwd: &Path, rel_path: &str) -> Result<ScmBlameResult, ScmError> {
	if gix::discover(cwd).is_err() {
		return Ok(ScmBlameResult {
			not_repo: true,
			tracked: false,
			lines: Vec::new(),
		});
	}
	match run_git(cwd, &["blame", "--line-porcelain", "--", rel_path]) {
		Ok(raw) => Ok(ScmBlameResult {
			not_repo: false,
			tracked: true,
			lines: parse_blame_porcelain(&raw),
		}),
		Err(ScmError::GitFailed(msg))
			if msg.contains("no such path")
				|| msg.contains("not in the working tree")
				|| msg.contains("does not have any commits") =>
		{
			Ok(ScmBlameResult {
				not_repo: false,
				tracked: false,
				lines: Vec::new(),
			})
		}
		Err(e) => Err(e),
	}
}

pub fn scm_file_history(
	cwd: &Path,
	rel_path: &str,
	limit: usize,
) -> Result<ScmHistoryResult, ScmError> {
	if gix::discover(cwd).is_err() {
		return Ok(ScmHistoryResult {
			not_repo: true,
			commits: Vec::new(),
		});
	}
	let cap = limit.clamp(1, 200);
	let n_arg = format!("-n{cap}");
	match run_git(
		cwd,
		&[
			"log",
			"--follow",
			&n_arg,
			"--pretty=format:%H%x09%h%x09%an%x09%ai%x09%s%x09%D",
			"--",
			rel_path,
		],
	) {
		Ok(raw) => {
			let mut commits = Vec::new();
			for row in raw.lines() {
				if row.is_empty() {
					continue;
				}
				let parts: Vec<&str> = row.split('\t').collect();
				if parts.len() < 5 {
					continue;
				}
				commits.push(ScmCommitEntry {
					hash: parts[0].to_string(),
					short_hash: parts[1].to_string(),
					author: parts[2].to_string(),
					date: parts[3].to_string(),
					subject: parts[4].to_string(),
					decorations: parts.get(5).copied().unwrap_or("").to_string(),
					graph: String::new(),
				});
			}
			Ok(ScmHistoryResult {
				not_repo: false,
				commits,
			})
		}
		Err(ScmError::GitFailed(msg))
			if msg.contains("does not have any commits") || msg.contains("unknown revision") =>
		{
			Ok(ScmHistoryResult {
				not_repo: false,
				commits: Vec::new(),
			})
		}
		Err(e) => Err(e),
	}
}

pub fn scm_file_commit_diff(
	cwd: &Path,
	hash: &str,
	rel_path: Option<&str>,
) -> Result<String, ScmError> {
	if !is_valid_commit_hash(hash) {
		return Err(ScmError::InvalidInput("invalid commit hash".into()));
	}
	let mut args = vec![
		"show",
		"--no-color",
		"--no-ext-diff",
		"--find-renames",
		"--format=",
		"--patch",
		hash,
	];
	if let Some(p) = rel_path {
		args.push("--");
		args.push(p);
	}
	run_git(cwd, &args)
}

#[cfg(test)]
mod tests {
	use super::*;
	use std::env;

	fn git_cmd(dir: &Path, args: &[&str]) {
		let out = Command::new("git")
			.args(args)
			.current_dir(dir)
			.env("GIT_AUTHOR_NAME", "Tester")
			.env("GIT_AUTHOR_EMAIL", "tester@example.com")
			.env("GIT_COMMITTER_NAME", "Tester")
			.env("GIT_COMMITTER_EMAIL", "tester@example.com")
			.output()
			.unwrap();
		assert!(
			out.status.success(),
			"git {:?} failed: {}",
			args,
			String::from_utf8_lossy(&out.stderr)
		);
	}

	#[test]
	fn gix_status_diff_blame_history_and_non_repo() {
		let non_repo = env::temp_dir().join(format!("lite-scm-nonrepo-{}", std::process::id()));
		let _ = fs::remove_dir_all(&non_repo);
		fs::create_dir_all(&non_repo).unwrap();
		let svc = ScmService::new();
		let nr = svc.status(&non_repo).unwrap();
		assert!(nr.not_repo);
		let _ = fs::remove_dir_all(&non_repo);

		let repo_dir = env::temp_dir().join(format!("lite-scm-repo-{}", std::process::id()));
		let _ = fs::remove_dir_all(&repo_dir);
		fs::create_dir_all(&repo_dir).unwrap();

		git_cmd(&repo_dir, &["init", "-b", "main"]);
		fs::write(repo_dir.join("hello.txt"), "line1\nline2\n").unwrap();
		git_cmd(&repo_dir, &["add", "hello.txt"]);
		git_cmd(&repo_dir, &["commit", "-m", "initial commit"]);

		// Modify tracked file + add untracked file
		fs::write(repo_dir.join("hello.txt"), "line1\nline2-edited\n").unwrap();
		fs::write(repo_dir.join("new.txt"), "fresh\n").unwrap();

		let status = svc.status(&repo_dir).unwrap();
		assert!(!status.not_repo);
		assert_eq!(status.branch, "main");
		assert!(!status.detached);
		assert!(status.files.iter().any(|f| f.path == "hello.txt" && f.y == "M"));
		assert!(status.files.iter().any(|f| f.path == "new.txt" && f.x == "?" && f.y == "?"));
		assert!(status.branches.iter().any(|b| b.name == "main" && b.current));

		// Diff includes both tracked modification and untracked file patch
		let diff = svc.diff(&repo_dir, "work", None).unwrap();
		assert!(diff.text.contains("line2-edited"));
		assert!(diff.text.contains("new file mode 100644"));
		assert!(diff.text.contains("+fresh"));

		// Blame & file history
		let blame = svc.file_blame(&repo_dir, "hello.txt").unwrap();
		assert!(blame.tracked);
		assert_eq!(blame.lines.len(), 2);
		assert_eq!(blame.lines[0].author, "Tester");
		assert!(blame.lines[1].uncommitted);

		let hist = svc.file_history(&repo_dir, "hello.txt", 10).unwrap();
		assert_eq!(hist.commits.len(), 1);
		assert_eq!(hist.commits[0].subject, "initial commit");

		let patch = svc
			.file_commit_diff(&repo_dir, &hist.commits[0].hash, Some("hello.txt"))
			.unwrap();
		assert!(patch.contains("+line1"));

		let _ = fs::remove_dir_all(&repo_dir);
	}
}
