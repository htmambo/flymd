use crate::search_session;

// 库内全文搜索：递归扫描 root 下的 md/markdown/txt 文件，返回每个文件的首个命中行
#[derive(serde::Serialize)]
pub(crate) struct FlymdSearchHit {
    path: String,
    line: usize, // 1-based
    snippet: String,
}

struct FlymdSearchHitRaw {
    idx: usize,
    hit: FlymdSearchHit,
}

// 把查询串拆成多个关键词：空格分隔（AND 语义），引号（支持 "" 和 “”）包裹为短语
fn parse_search_terms(query: &str) -> Vec<String> {
    fn is_quote(c: char) -> bool {
        c == '"' || c == '\u{201C}' || c == '\u{201D}'
    }
    let mut terms = Vec::<String>::new();
    let mut cur = String::new();
    let mut in_quote = false;
    for c in query.chars() {
        if is_quote(c) {
            // 引号只作定界，不进入关键词；连续引号/未闭合引号都安全
            in_quote = !in_quote;
            continue;
        }
        if !in_quote && c.is_whitespace() {
            if !cur.is_empty() {
                terms.push(std::mem::take(&mut cur));
            }
            continue;
        }
        cur.push(c);
    }
    if !cur.is_empty() {
        terms.push(cur);
    }
    // 去重 + 过滤纯空白短语（如 `" "`），避免冗余比较和空 snippet 命中
    let mut out = Vec::<String>::new();
    for t in terms {
        let t = t.to_lowercase();
        if t.trim().is_empty() {
            continue;
        }
        if !out.contains(&t) {
            out.push(t);
        }
    }
    out
}

/// 库内全文搜索的结果（含截断信息）。
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FlymdSearchResult {
    pub hits: Vec<FlymdSearchHit>,
    /// 候选数 / 字节预算触顶 → 结果不完整
    pub truncated: bool,
    pub scanned_candidates: usize,
}

/// 全文搜索的核心实现（纯逻辑，便于单测）。
///
/// 加固点：
///   - 目录遍历**不跟随符号链接**（原实现用 `path.is_dir()`，会跟着 symlink 走进库外）；
///   - 候选文件数上限 + 总字节预算：超出即置 truncated，避免把整盘读进内存；
///   - 逐行小写复用同一个 String 缓冲（原实现每行都 to_lowercase() 分配新 String）。
pub(crate) async fn search_files_content_core(
    root: String,
    query: String,
    max_hits: Option<usize>,
    skip_paths: Option<Vec<String>>,
    session: String,
    cancelled: std::sync::Arc<std::sync::atomic::AtomicBool>,
    remaining: Option<search_session::Remaining>,
) -> Result<FlymdSearchResult, String> {
    use std::collections::HashSet;
    use std::fs;
    use std::path::{Path, PathBuf};
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use std::sync::{Arc, Mutex};

    /// 候选文件数上限：防止超大目录树把内存吃光。
    const MAX_CANDIDATES: usize = 50_000;
    /// 总字节预算：所有被读取文件的累计字节上限。
    const MAX_TOTAL_BYTES: u64 = 256 * 1024 * 1024;

    let root_path = PathBuf::from(root.clone());
    if !root_path.is_dir() {
        return Err(format!("root 不是有效目录: {}", root));
    }
    // 多关键词：空格分隔为 AND；引号包裹为短语
    let terms = parse_search_terms(&query);
    if terms.is_empty() {
        return Ok(FlymdSearchResult {
            hits: Vec::new(),
            truncated: false,
            scanned_candidates: 0,
        });
    }
    let max_hits = max_hits.unwrap_or(80).max(1);
    let skip: HashSet<PathBuf> = skip_paths
        .unwrap_or_default()
        .into_iter()
        .map(PathBuf::from)
        .collect();

    let result = tauri::async_runtime::spawn_blocking(move || {
        // 1) 递归枚举候选文件（深度上限 10，与前端 listAllFiles 一致；不跟随符号链接）
        fn walk_dir(
            dir: &Path,
            depth: usize,
            acc: &mut Vec<PathBuf>,
            limit: usize,
            truncated: &mut bool,
            cancelled: &AtomicBool,
        ) {
            if depth > 10 {
                return;
            }
            let entries = match fs::read_dir(dir) {
                Ok(e) => e,
                Err(_) => return,
            };
            for entry in entries.flatten() {
                if cancelled.load(Ordering::Relaxed) {
                    return;
                }
                if acc.len() >= limit {
                    *truncated = true;
                    return;
                }
                let path = entry.path();
                // symlink_metadata 而非 metadata：目录符号链接**不递归**
                // （跟随符号链接会让搜索走出库外，甚至形成环）。
                let Ok(md) = fs::symlink_metadata(&path) else {
                    continue;
                };
                if md.file_type().is_symlink() {
                    continue;
                }
                if md.is_dir() {
                    walk_dir(&path, depth + 1, acc, limit, truncated, cancelled);
                } else if md.is_file() && crate::is_markdown_like_path(&path) {
                    acc.push(path);
                }
            }
        }
        let resumed = remaining.is_some();
        let mut remaining = remaining.unwrap_or_default();
        if !resumed {
            walk_dir(
                &root_path,
                0,
                &mut remaining.files,
                MAX_CANDIDATES,
                &mut remaining.truncated,
                &cancelled,
            );
        }
        let candidates = remaining.files;
        let candidates_limited = remaining.truncated;
        let root_canon = root_path.canonicalize().map_err(|err| err.to_string())?;
        let indexed: Vec<(usize, PathBuf)> = candidates.into_iter().enumerate().collect();
        let scanned_candidates = indexed.len();

        // 2) 多线程扫描：共享队列 + 命中上限短路
        let queue = Arc::new(Mutex::new(indexed));
        let hits = Arc::new(Mutex::new(Vec::<FlymdSearchHitRaw>::new()));
        let hit_count = Arc::new(AtomicUsize::new(0));
        let done = Arc::new(AtomicBool::new(false));
        let bytes_read = Arc::new(AtomicUsize::new(0));
        let budget_hit = Arc::new(AtomicBool::new(false));
        let workers = std::thread::available_parallelism()
            .map(|n| n.get())
            .unwrap_or(4)
            .clamp(2, 8);
        const MAX_FILE_BYTES: u64 = 4 * 1024 * 1024;

        std::thread::scope(|s| {
            for _ in 0..workers {
                let queue = Arc::clone(&queue);
                let hits = Arc::clone(&hits);
                let hit_count = Arc::clone(&hit_count);
                let done = Arc::clone(&done);
                let bytes_read = Arc::clone(&bytes_read);
                let budget_hit = Arc::clone(&budget_hit);
                let terms = terms.clone();
                let skip = &skip;
                let cancelled = &cancelled;
                let root_canon = &root_canon;
                s.spawn(move || loop {
                    if cancelled.load(Ordering::Relaxed) || done.load(Ordering::Relaxed) {
                        break;
                    }
                    // 字节预算用尽 → 停止扫描并标记截断
                    if budget_hit.load(Ordering::Relaxed) {
                        break;
                    }
                    let item = {
                        let mut q = queue.lock().unwrap_or_else(|e| e.into_inner());
                        q.pop()
                    };
                    let (idx, path) = match item {
                        Some(v) => v,
                        None => break,
                    };
                    if resumed && !path.canonicalize().is_ok_and(|p| p.starts_with(root_canon)) {
                        continue;
                    }
                    if skip.contains(&path) {
                        continue;
                    }
                    // 读文件；超大文件只读前 4MB，避免极端大 txt 卡死
                    let buf = match fs::metadata(&path) {
                        Ok(m) if m.len() > MAX_FILE_BYTES => {
                            use std::io::Read;
                            match fs::File::open(&path) {
                                Ok(f) => {
                                    let mut b = Vec::new();
                                    match f.take(MAX_FILE_BYTES).read_to_end(&mut b) {
                                        Ok(_) => b,
                                        Err(_) => continue,
                                    }
                                }
                                Err(_) => continue,
                            }
                        }
                        Ok(_) => match fs::read(&path) {
                            Ok(b) => b,
                            Err(_) => continue,
                        },
                        Err(_) => continue,
                    };
                    // 字节预算：累计读取量超限即停
                    let used = bytes_read.fetch_add(buf.len(), Ordering::Relaxed) as u64;
                    if used + buf.len() as u64 > MAX_TOTAL_BYTES {
                        budget_hit.store(true, Ordering::Relaxed);
                        queue
                            .lock()
                            .unwrap_or_else(|e| e.into_inner())
                            .push((idx, path));
                        break;
                    }
                    // 文件级 AND：所有关键词都在文件中出现才算命中；
                    // snippet 取第一个包含任一关键词的行
                    let text = String::from_utf8_lossy(&buf);
                    let mut seen = vec![false; terms.len()];
                    let mut seen_count = 0usize;
                    let mut snippet_line = 0usize;
                    let mut snippet = String::new();
                    // 逐行小写复用同一个缓冲：原实现每行 to_lowercase() 都分配一个新 String，
                    // 长文档下 GC 压力明显。语义保持一致（Unicode 小写）。
                    let mut lower_buf = String::new();
                    for (i, line) in text.lines().enumerate() {
                        if cancelled.load(Ordering::Relaxed) {
                            return;
                        }
                        lower_buf.clear();
                        // Unicode 小写（与 to_lowercase() 语义一致）：逐字符展平写入复用的缓冲，
                        // 避免每行都新分配一个 String。
                        lower_buf.extend(line.chars().flat_map(|c| c.to_lowercase()));
                        let mut line_matched = false;
                        for (ti, t) in terms.iter().enumerate() {
                            if lower_buf.contains(t.as_str()) {
                                line_matched = true;
                                if !seen[ti] {
                                    seen[ti] = true;
                                    seen_count += 1;
                                }
                            }
                        }
                        if line_matched && snippet_line == 0 {
                            snippet_line = i + 1;
                            snippet = line.trim().chars().take(180).collect();
                        }
                        if seen_count == terms.len() {
                            break;
                        }
                    }
                    if seen_count == terms.len() {
                        hits.lock()
                            .unwrap_or_else(|e| e.into_inner())
                            .push(FlymdSearchHitRaw {
                                idx,
                                hit: FlymdSearchHit {
                                    path: path.to_string_lossy().to_string(),
                                    line: snippet_line,
                                    snippet,
                                },
                            });
                        if hit_count.fetch_add(1, Ordering::Relaxed) + 1 >= max_hits {
                            done.store(true, Ordering::Relaxed);
                        }
                    }
                });
            }
        });

        let mut raw = std::mem::take(&mut *hits.lock().unwrap_or_else(|e| e.into_inner()));
        raw.sort_by_key(|r| r.idx); // 保持目录遍历顺序
        let mut files: Vec<_> = queue
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .drain(..)
            .map(|(_, p)| p)
            .collect();
        // 并发命中超过上限的文件也交给下一轮，避免分页漏项。
        if raw.len() > max_hits {
            files.extend(raw.drain(max_hits..).map(|r| PathBuf::from(r.hit.path)));
        }
        let budget_limited = candidates_limited || budget_hit.load(Ordering::Relaxed);
        let truncated = budget_limited || !files.is_empty();
        search_session::finish(
            &session,
            &cancelled,
            search_session::Remaining {
                files,
                truncated: candidates_limited,
            },
        );
        Ok::<FlymdSearchResult, String>(FlymdSearchResult {
            hits: raw.into_iter().map(|r| r.hit).collect(),
            truncated,
            scanned_candidates,
        })
    })
    .await
    .map_err(|e| format!("join error: {e}"))??;

    Ok(result)
}

#[test]
fn resume_includes_all_parallel_matches_once() {
    let session = super::gen_lock_token();
    let root = std::env::temp_dir().join(&session);
    std::fs::create_dir(&root).unwrap();
    for i in 0..12 {
        std::fs::write(root.join(format!("{i}.md")), "needle").unwrap();
    }
    let mut found = Vec::new();
    for (resume, limit) in [(false, 2), (true, 12)] {
        let (token, remaining) =
            search_session::start(&session, "request".into(), root.clone(), "needle", resume);
        assert_eq!(remaining.is_some(), resume);
        let page = tauri::async_runtime::block_on(search_files_content_core(
            root.to_string_lossy().into_owned(),
            "needle".into(),
            Some(limit),
            resume.then(|| found.clone()),
            session.clone(),
            token,
            remaining,
        ))
        .unwrap();
        assert_eq!(page.truncated, !resume);
        assert_eq!(page.hits.len(), if resume { 10 } else { 2 });
        found.extend(page.hits.into_iter().map(|hit| hit.path));
    }
    search_session::cancel(&session, None);
    std::fs::remove_dir_all(root).unwrap();
    found.sort();
    found.dedup();
    assert_eq!(found.len(), 12);
}
