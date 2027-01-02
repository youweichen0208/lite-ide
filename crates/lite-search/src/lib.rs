use grep_regex::RegexMatcherBuilder;
use grep_searcher::sinks::UTF8;
use grep_searcher::{BinaryDetection, SearcherBuilder};
use ignore::overrides::OverrideBuilder;
use ignore::{WalkBuilder, WalkState};
use lite_core::{ProjectMemberRoot, WorkspaceCodeMatch, WorkspaceFileMatch};
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const DEFAULT_MAX_CODE_RESULTS: usize = 500;
const DEFAULT_MAX_FILE_RESULTS: usize = 120;
const DEFAULT_TIMEOUT_MS: u64 = 12_000;
const MAX_LINE_CHARS: usize = 400;

const EXCLUDED_DIRS: &[&str] = &[
	".git",
	".svn",
	".hg",
	"node_modules",
	"dist",
	"target",
	".next",
	".nuxt",
	".cache",
	".venv",
	"venv",
	"__pycache__",
	"coverage",
	".lite-ide",
	".lite-ide-desktop",
];

#[derive(Debug, Clone)]
pub struct CodeSearchOptions {
	pub query: String,
	pub case_sensitive: bool,
	pub whole_word: bool,
	pub regex: bool,
	pub include: Vec<String>,
	pub max_results: usize,
	pub timeout_ms: u64,
}

impl Default for CodeSearchOptions {
	fn default() -> Self {
		Self {
			query: String::new(),
			case_sensitive: false,
			whole_word: false,
			regex: false,
			include: Vec::new(),
			max_results: DEFAULT_MAX_CODE_RESULTS,
			timeout_ms: DEFAULT_TIMEOUT_MS,
		}
	}
}

#[derive(Debug, Clone)]
pub struct CodeSearchResult {
	pub matches: Vec<WorkspaceCodeMatch>,
	pub truncated: bool,
	pub error: Option<String>,
}

#[derive(Debug, Clone)]
pub struct FileSearchResult {
	pub files: Vec<WorkspaceFileMatch>,
	pub truncated: bool,
}

fn build_overrides(root: &Path, include: &[String]) -> Result<ignore::overrides::Override, String> {
	let mut builder = OverrideBuilder::new(root);
	for dir in EXCLUDED_DIRS {
		let _ = builder.add(&format!("!{dir}/"));
		let _ = builder.add(&format!("!**/{dir}/"));
	}
	for raw in include {
		let pat = raw.trim();
		if pat.is_empty() {
			continue;
		}
		builder
			.add(pat)
			.map_err(|e| format!("invalid include glob '{pat}': {e}"))?;
	}
	builder
		.build()
		.map_err(|e| format!("failed to build search filters: {e}"))
}

fn clamp_utf8(s: &str, max_chars: usize) -> String {
	if s.chars().count() <= max_chars {
		return s.to_string();
	}
	s.chars().take(max_chars).collect()
}

fn byte_offset_to_char_offset(line: &str, byte_idx: usize) -> usize {
	let clamped = byte_idx.min(line.len());
	line[..clamped].chars().count()
}

fn find_line_ranges(
	matcher: &grep_regex::RegexMatcher,
	line: &str,
) -> Vec<[usize; 2]> {
	use grep_matcher::Matcher;
	let mut ranges = Vec::new();
	let bytes = line.as_bytes();
	let _ = matcher.find_iter(bytes, |m| {
		let start = byte_offset_to_char_offset(line, m.start());
		let end = byte_offset_to_char_offset(line, m.end());
		if start < MAX_LINE_CHARS {
			ranges.push([start, end.min(MAX_LINE_CHARS)]);
		}
		ranges.len() < 32
	});
	ranges
}

/// In-process parallel multi-project code search using `ignore` + `grep-searcher` + `grep-regex`
/// (zero `rg` subprocess spawns, respects `.gitignore` and excluded directories).
pub fn search_workspace_code(
	projects: &[ProjectMemberRoot],
	opts: &CodeSearchOptions,
) -> CodeSearchResult {
	let query = opts.query.trim();
	if query.is_empty() || projects.is_empty() {
		return CodeSearchResult {
			matches: Vec::new(),
			truncated: false,
			error: None,
		};
	}

	let matcher = match RegexMatcherBuilder::new()
		.case_insensitive(!opts.case_sensitive)
		.word(opts.whole_word)
		.fixed_strings(!opts.regex)
		.build(query)
	{
		Ok(m) => Arc::new(m),
		Err(err) => {
			return CodeSearchResult {
				matches: Vec::new(),
				truncated: false,
				error: Some(err.to_string()),
			};
		}
	};

	let max_results = if opts.max_results == 0 {
		DEFAULT_MAX_CODE_RESULTS
	} else {
		opts.max_results
	};
	let timeout_ms = if opts.timeout_ms == 0 {
		DEFAULT_TIMEOUT_MS
	} else {
		opts.timeout_ms
	};
	let deadline = Instant::now() + Duration::from_millis(timeout_ms);
	let threads = std::thread::available_parallelism()
		.map(|n| n.get().clamp(2, 8))
		.unwrap_or(4);

	let total_found = Arc::new(AtomicUsize::new(0));
	let truncated = Arc::new(AtomicBool::new(false));
	let collected: Arc<Mutex<Vec<(usize, WorkspaceCodeMatch)>>> =
		Arc::new(Mutex::new(Vec::with_capacity(max_results.min(256))));

	for (project_idx, project) in projects.iter().enumerate() {
		if total_found.load(Ordering::Relaxed) >= max_results || Instant::now() >= deadline {
			truncated.store(true, Ordering::Relaxed);
			break;
		}
		let root = Path::new(&project.cwd);
		if !root.is_dir() {
			continue;
		}

		let overrides = match build_overrides(root, &opts.include) {
			Ok(ov) => ov,
			Err(err) => {
				return CodeSearchResult {
					matches: Vec::new(),
					truncated: false,
					error: Some(err),
				};
			}
		};

		let walker = WalkBuilder::new(root)
			.hidden(false)
			.git_ignore(true)
			.git_global(true)
			.git_exclude(true)
			.overrides(overrides)
			.max_filesize(Some(2 * 1024 * 1024))
			.threads(threads)
			.build_parallel();

		walker.run(|| {
			let matcher = Arc::clone(&matcher);
			let total_found = Arc::clone(&total_found);
			let truncated = Arc::clone(&truncated);
			let collected = Arc::clone(&collected);
			let project_cwd = project.cwd.clone();
			let project_name = project.name.clone();
			let root_owned = root.to_path_buf();
			let mut searcher = SearcherBuilder::new()
				.binary_detection(BinaryDetection::quit(b'\x00'))
				.line_number(true)
				.build();

			Box::new(move |entry_res| {
				if total_found.load(Ordering::Relaxed) >= max_results || Instant::now() >= deadline
				{
					truncated.store(true, Ordering::Relaxed);
					return WalkState::Quit;
				}
				let Ok(entry) = entry_res else {
					return WalkState::Continue;
				};
				if !entry.file_type().map(|ft| ft.is_file()).unwrap_or(false) {
					return WalkState::Continue;
				}
				let path = entry.path();
				let rel = match path.strip_prefix(&root_owned) {
					Ok(r) => r
						.components()
						.map(|c| c.as_os_str().to_string_lossy().to_string())
						.collect::<Vec<_>>()
						.join("/"),
					Err(_) => return WalkState::Continue,
				};

				let mut local_matches: Vec<(usize, WorkspaceCodeMatch)> = Vec::new();
				let _ = searcher.search_path(
					&*matcher,
					path,
					UTF8(|lnum, line| {
						if total_found.load(Ordering::Relaxed) >= max_results {
							truncated.store(true, Ordering::Relaxed);
							return Ok(false);
						}
						let clean = line.trim_end_matches(['\r', '\n']);
						let ranges = find_line_ranges(&matcher, clean);
						let col = ranges.first().map(|r| r[0] + 1).unwrap_or(1);
						let prev = total_found.fetch_add(1, Ordering::Relaxed);
						if prev >= max_results {
							truncated.store(true, Ordering::Relaxed);
							return Ok(false);
						}
						local_matches.push((
							project_idx,
							WorkspaceCodeMatch {
								project_cwd: project_cwd.clone(),
								project_name: project_name.clone(),
								path: rel.clone(),
								line: lnum as usize,
								column: col,
								text: clamp_utf8(clean, MAX_LINE_CHARS),
								ranges,
							},
						));
						Ok(true)
					}),
				);

				if !local_matches.is_empty() {
					if let Ok(mut guard) = collected.lock() {
						guard.extend(local_matches);
					}
				}
				WalkState::Continue
			})
		});
	}

	let mut rows = match Arc::try_unwrap(collected) {
		Ok(mutex) => mutex.into_inner().unwrap_or_default(),
		Err(arc) => arc.lock().map(|g| g.clone()).unwrap_or_default(),
	};
	rows.sort_by(|(pa, a), (pb, b)| {
		pa.cmp(pb)
			.then_with(|| a.path.cmp(&b.path))
			.then_with(|| a.line.cmp(&b.line))
			.then_with(|| a.column.cmp(&b.column))
	});
	let mut is_truncated = truncated.load(Ordering::Relaxed);
	if rows.len() > max_results {
		rows.truncate(max_results);
		is_truncated = true;
	}

	CodeSearchResult {
		matches: rows.into_iter().map(|(_, m)| m).collect(),
		truncated: is_truncated,
		error: None,
	}
}

fn file_match_rank(name: &str, needle: &str) -> u8 {
	let base = name.to_lowercase();
	if base == needle {
		0
	} else if base.starts_with(needle) {
		1
	} else if base.contains(needle) {
		2
	} else {
		3
	}
}

/// In-process parallel filename search across all Workspace projects with IntelliJ-style ranking.
pub fn search_workspace_files(
	projects: &[ProjectMemberRoot],
	query: &str,
	max_results: usize,
	timeout_ms: u64,
) -> FileSearchResult {
	let needle = query.trim().to_lowercase();
	if needle.is_empty() || projects.is_empty() {
		return FileSearchResult {
			files: Vec::new(),
			truncated: false,
		};
	}

	let limit = if max_results == 0 {
		DEFAULT_MAX_FILE_RESULTS
	} else {
		max_results
	};
	let deadline = Instant::now() + Duration::from_millis(if timeout_ms == 0 { 4000 } else { timeout_ms });
	let threads = std::thread::available_parallelism()
		.map(|n| n.get().clamp(2, 8))
		.unwrap_or(4);

	let collected: Arc<Mutex<Vec<WorkspaceFileMatch>>> = Arc::new(Mutex::new(Vec::new()));
	let truncated = Arc::new(AtomicBool::new(false));
	let match_path = needle.contains('/');

	for project in projects {
		if Instant::now() >= deadline {
			truncated.store(true, Ordering::Relaxed);
			break;
		}
		let root = Path::new(&project.cwd);
		if !root.is_dir() {
			continue;
		}
		let Ok(overrides) = build_overrides(root, &[]) else {
			continue;
		};

		let walker = WalkBuilder::new(root)
			.hidden(false)
			.git_ignore(true)
			.git_global(true)
			.git_exclude(true)
			.overrides(overrides)
			.threads(threads)
			.build_parallel();

		walker.run(|| {
			let collected = Arc::clone(&collected);
			let truncated = Arc::clone(&truncated);
			let needle = needle.clone();
			let project_cwd = project.cwd.clone();
			let project_name = project.name.clone();
			let root_owned = root.to_path_buf();

			Box::new(move |entry_res| {
				if Instant::now() >= deadline {
					truncated.store(true, Ordering::Relaxed);
					return WalkState::Quit;
				}
				let Ok(entry) = entry_res else {
					return WalkState::Continue;
				};
				if !entry.file_type().map(|ft| ft.is_file()).unwrap_or(false) {
					return WalkState::Continue;
				}
				let path = entry.path();
				let rel = match path.strip_prefix(&root_owned) {
					Ok(r) => r
						.components()
						.map(|c| c.as_os_str().to_string_lossy().to_string())
						.collect::<Vec<_>>()
						.join("/"),
					Err(_) => return WalkState::Continue,
				};
				let name = rel.rsplit('/').next().unwrap_or(&rel).to_string();
				let haystack = if match_path {
					rel.to_lowercase()
				} else {
					name.to_lowercase()
				};
				if haystack.contains(&needle) {
					if let Ok(mut guard) = collected.lock() {
						if guard.len() >= limit * 4 {
							truncated.store(true, Ordering::Relaxed);
							return WalkState::Quit;
						}
						guard.push(WorkspaceFileMatch {
							project_cwd: project_cwd.clone(),
							project_name: project_name.clone(),
							path: rel,
							name,
							entry_type: "file".to_string(),
						});
					}
				}
				WalkState::Continue
			})
		});
	}

	let mut files = match Arc::try_unwrap(collected) {
		Ok(mutex) => mutex.into_inner().unwrap_or_default(),
		Err(arc) => arc.lock().map(|g| g.clone()).unwrap_or_default(),
	};
	files.sort_by(|a, b| {
		file_match_rank(&a.name, &needle)
			.cmp(&file_match_rank(&b.name, &needle))
			.then_with(|| a.path.matches('/').count().cmp(&b.path.matches('/').count()))
			.then_with(|| a.name.cmp(&b.name))
			.then_with(|| a.path.cmp(&b.path))
	});

	let mut is_truncated = truncated.load(Ordering::Relaxed);
	if files.len() > limit {
		files.truncate(limit);
		is_truncated = true;
	}

	FileSearchResult {
		files,
		truncated: is_truncated,
	}
}

#[cfg(test)]
mod tests {
	use super::*;
	use std::env;
	use std::fs;

	#[test]
	fn code_and_file_search_with_filters_and_ranking() {
		let dir = env::temp_dir().join(format!("lite-search-test-{}", std::process::id()));
		let _ = fs::remove_dir_all(&dir);
		fs::create_dir_all(dir.join("src")).unwrap();
		fs::create_dir_all(dir.join("node_modules/pkg")).unwrap();

		fs::write(
			dir.join("src/protocol.ts"),
			"export const PROTOCOL_VERSION = 99;\nexport const protocol_version = 1;\n",
		)
		.unwrap();
		fs::write(
			dir.join("src/other.md"),
			"Reference to PROTOCOL_VERSION_EXTRA\n",
		)
		.unwrap();
		fs::write(
			dir.join("node_modules/pkg/ignored.ts"),
			"export const PROTOCOL_VERSION = 99;\n",
		)
		.unwrap();

		let projects = vec![ProjectMemberRoot {
			cwd: dir.display().to_string(),
			name: "demo".to_string(),
		}];

		// Case-sensitive + whole-word excludes lowercase & _EXTRA & node_modules
		let res = search_workspace_code(
			&projects,
			&CodeSearchOptions {
				query: "PROTOCOL_VERSION".to_string(),
				case_sensitive: true,
				whole_word: true,
				regex: false,
				include: vec!["*.ts".to_string()],
				max_results: 50,
				timeout_ms: 5000,
			},
		);
		assert!(res.error.is_none());
		assert_eq!(res.matches.len(), 1);
		assert_eq!(res.matches[0].path, "src/protocol.ts");
		assert_eq!(res.matches[0].line, 1);
		assert_eq!(res.matches[0].ranges, vec![[13, 29]]);

		// Invalid regex returns error without panicking
		let bad = search_workspace_code(
			&projects,
			&CodeSearchOptions {
				query: "[unclosed".to_string(),
				regex: true,
				..Default::default()
			},
		);
		assert!(bad.error.is_some());

		// File search ranks protocol.ts and skips node_modules
		let files = search_workspace_files(&projects, "protocol", 20, 4000);
		assert_eq!(files.files.len(), 1);
		assert_eq!(files.files[0].path, "src/protocol.ts");

		let _ = fs::remove_dir_all(&dir);
	}
}
