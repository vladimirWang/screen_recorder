use rayon::prelude::*;
use serde::Serialize;
use std::collections::HashMap;
use std::fs::File;
use std::io::BufReader;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Instant;
use tauri::{AppHandle, Emitter, Manager};
use walkdir::WalkDir;

const IMAGE_EXTS: &[&str] = &[
    "jpg", "jpeg", "jfif", "png", "gif", "bmp", "webp", "tif", "tiff", "heic", "heif", "avif", "ico",
];

const VIDEO_EXTS: &[&str] = &[
    "mp4", "mov", "m4v", "mkv", "avi", "webm", "wmv", "flv", "mpg", "mpeg", "ts", "m2ts", "3gp",
    "rmvb", "rm",
];

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct MediaFile {
    pub path: String,
    pub name: String,
    pub dir: String,
    pub size: u64,
    pub ext: String,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct DuplicateGroup {
    pub hash: String,
    pub size: u64,
    pub kind: String,
    pub wasted: u64,
    pub files: Vec<MediaFile>,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct MediaScanResult {
    pub root: String,
    pub media_files: usize,
    pub candidate_files: usize,
    pub groups: Vec<DuplicateGroup>,
    pub total_wasted: u64,
    pub duration_ms: u64,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct MediaScanProgress {
    phase: String,
    done: usize,
    total: usize,
}

struct Candidate {
    path: PathBuf,
    size: u64,
    kind: &'static str,
}

fn is_hidden(entry: &walkdir::DirEntry) -> bool {
    entry.depth() > 0
        && entry
            .file_name()
            .to_str()
            .map(|name| name.starts_with('.'))
            .unwrap_or(false)
}

fn hash_file(path: &Path) -> std::io::Result<String> {
    let file = File::open(path)?;
    let mut reader = BufReader::with_capacity(1 << 20, file);
    let mut hasher = blake3::Hasher::new();
    std::io::copy(&mut reader, &mut hasher)?;
    Ok(hasher.finalize().to_hex().to_string())
}

fn kind_of(ext: &str) -> Option<&'static str> {
    if IMAGE_EXTS.contains(&ext) {
        Some("image")
    } else if VIDEO_EXTS.contains(&ext) {
        Some("video")
    } else {
        None
    }
}

fn emit_progress(app: &Option<AppHandle>, phase: &str, done: usize, total: usize) {
    if let Some(app) = app {
        let _ = app.emit(
            "media://scan-progress",
            MediaScanProgress {
                phase: phase.to_string(),
                done,
                total,
            },
        );
    }
}

fn scan_dir(root: PathBuf, app: Option<AppHandle>) -> Result<MediaScanResult, String> {
    let started = Instant::now();

    if !root.is_dir() {
        return Err("所选路径不是一个文件夹".into());
    }

    // 1. 递归收集所有图片 / 视频（跳过隐藏文件与隐藏目录）
    let mut candidates: Vec<Candidate> = Vec::new();
    for entry in WalkDir::new(&root)
        .follow_links(false)
        .into_iter()
        .filter_entry(|entry| !is_hidden(entry))
    {
        let entry = match entry {
            Ok(entry) => entry,
            Err(_) => continue,
        };
        if !entry.file_type().is_file() {
            continue;
        }
        let ext = entry
            .path()
            .extension()
            .map(|ext| ext.to_string_lossy().to_lowercase())
            .unwrap_or_default();
        let kind = match kind_of(&ext) {
            Some(kind) => kind,
            None => continue,
        };
        let size = match entry.metadata() {
            Ok(meta) => meta.len(),
            Err(_) => continue,
        };
        if size == 0 {
            continue;
        }
        candidates.push(Candidate {
            path: entry.into_path(),
            size,
            kind,
        });
    }

    let media_files = candidates.len();

    // 2. 先按大小分组，只有大小相同的文件才需要计算内容哈希
    let mut by_size: HashMap<u64, Vec<usize>> = HashMap::new();
    for (index, file) in candidates.iter().enumerate() {
        by_size.entry(file.size).or_default().push(index);
    }
    let mut to_hash: Vec<usize> = by_size
        .values()
        .filter(|indices| indices.len() > 1)
        .flatten()
        .copied()
        .collect();
    to_hash.sort_unstable();

    let candidate_files = to_hash.len();

    if candidate_files == 0 {
        return Ok(MediaScanResult {
            root: root.to_string_lossy().to_string(),
            media_files,
            candidate_files: 0,
            groups: Vec::new(),
            total_wasted: 0,
            duration_ms: started.elapsed().as_millis() as u64,
        });
    }

    emit_progress(&app, "hashing", 0, candidate_files);

    // 3. 并行计算 blake3 内容哈希
    let counter = AtomicUsize::new(0);
    let hashed: Vec<(usize, Option<String>)> = to_hash
        .par_iter()
        .map(|&index| {
            let digest = hash_file(&candidates[index].path).ok();
            let finished = counter.fetch_add(1, Ordering::Relaxed) + 1;
            if finished % 20 == 0 || finished == candidate_files {
                emit_progress(&app, "hashing", finished, candidate_files);
            }
            (index, digest)
        })
        .collect();

    // 4. 大小 + 哈希都一致，才视为内容完全相同的文件
    let mut by_content: HashMap<(u64, String), Vec<usize>> = HashMap::new();
    for (index, digest) in hashed {
        if let Some(digest) = digest {
            by_content
                .entry((candidates[index].size, digest))
                .or_default()
                .push(index);
        }
    }

    let mut groups: Vec<DuplicateGroup> = by_content
        .into_iter()
        .filter(|(_, indices)| indices.len() > 1)
        .map(|((size, hash), mut indices)| {
            indices.sort_by(|a, b| candidates[*a].path.cmp(&candidates[*b].path));
            let kind = if indices.iter().any(|index| candidates[*index].kind == "video") {
                "video"
            } else {
                "image"
            };
            let files = indices
                .iter()
                .map(|&index| {
                    let candidate = &candidates[index];
                    MediaFile {
                        path: candidate.path.to_string_lossy().to_string(),
                        name: candidate
                            .path
                            .file_name()
                            .map(|name| name.to_string_lossy().to_string())
                            .unwrap_or_default(),
                        dir: candidate
                            .path
                            .parent()
                            .map(|dir| dir.to_string_lossy().to_string())
                            .unwrap_or_default(),
                        size,
                        ext: candidate
                            .path
                            .extension()
                            .map(|ext| ext.to_string_lossy().to_lowercase())
                            .unwrap_or_default(),
                    }
                })
                .collect::<Vec<_>>();
            DuplicateGroup {
                hash,
                size,
                kind: kind.to_string(),
                wasted: size * (files.len() as u64 - 1),
                files,
            }
        })
        .collect();

    groups.sort_by(|a, b| b.wasted.cmp(&a.wasted).then(b.size.cmp(&a.size)));

    let total_wasted = groups.iter().map(|group| group.wasted).sum();

    Ok(MediaScanResult {
        root: root.to_string_lossy().to_string(),
        media_files,
        candidate_files,
        groups,
        total_wasted,
        duration_ms: started.elapsed().as_millis() as u64,
    })
}

/// 扫描指定文件夹，找出内容完全相同的图片与视频。
#[tauri::command]
pub async fn scan_duplicate_media(app: AppHandle, dir: String) -> Result<MediaScanResult, String> {
    let root = PathBuf::from(dir);
    // 允许该目录下的文件通过 asset 协议用于缩略图预览
    app.asset_protocol_scope()
        .allow_directory(&root, true)
        .map_err(|error| format!("无法授权预览目录：{error}"))?;

    tauri::async_runtime::spawn_blocking(move || scan_dir(root, Some(app)))
        .await
        .map_err(|error| error.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn finds_identical_media_across_nested_levels() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();

        let same_bytes = b"identical-picture-bytes-0001";
        let other_bytes = b"identical-picture-bytes-0002"; // 等长但内容不同

        fs::create_dir_all(root.join("a/b/c/d")).unwrap();
        fs::create_dir_all(root.join("x")).unwrap();

        fs::write(root.join("a/one.png"), same_bytes).unwrap();
        fs::write(root.join("a/b/c/d/two.MP4"), same_bytes).unwrap();
        fs::write(root.join("x/three.jpg"), same_bytes).unwrap();
        fs::write(root.join("x/four.png"), other_bytes).unwrap();

        // 非媒体文件与隐藏文件不参与扫描
        fs::write(root.join("a/note.txt"), same_bytes).unwrap();
        fs::write(root.join("a/.hidden.png"), same_bytes).unwrap();

        let result = scan_dir(root.to_path_buf(), None).unwrap();

        assert_eq!(result.media_files, 4);
        assert_eq!(result.groups.len(), 1);
        let group = &result.groups[0];
        assert_eq!(group.files.len(), 3);
        assert_eq!(group.kind, "video");
        assert_eq!(group.wasted, same_bytes.len() as u64 * 2);
    }

    #[test]
    fn reports_no_groups_when_content_differs() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(dir.path().join("a.png"), b"aaaa").unwrap();
        fs::write(dir.path().join("b.png"), b"bbbb").unwrap();

        let result = scan_dir(dir.path().to_path_buf(), None).unwrap();
        assert_eq!(result.media_files, 2);
        assert_eq!(result.candidate_files, 2);
        assert!(result.groups.is_empty());
        assert_eq!(result.total_wasted, 0);
    }
}

#[cfg(test)]
mod naming_tests {
    use super::*;
    use std::fs;

    /// 结论只取决于内容：同名不同内容不分组；不同名同内容要分组。
    #[test]
    fn groups_by_content_not_by_file_name() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        fs::create_dir_all(root.join("a")).unwrap();
        fs::create_dir_all(root.join("b")).unwrap();

        // 名字相同、内容不同 —— 不能算重复
        fs::write(root.join("a/photo.jpg"), b"content-AAAA").unwrap();
        fs::write(root.join("b/photo.jpg"), b"content-BBBB").unwrap();

        // 名字与扩展名都不同、内容相同 —— 必须算重复
        fs::write(root.join("a/clip.mp4"), b"video-CCCC").unwrap();
        fs::write(root.join("b/copy of clip.mov"), b"video-CCCC").unwrap();

        let result = scan_dir(root.to_path_buf(), None).unwrap();

        assert_eq!(result.media_files, 4);
        assert_eq!(result.groups.len(), 1, "只有内容相同的两个视频应成组");
        let group = &result.groups[0];
        assert_eq!(group.files.len(), 2);
        assert_eq!(group.kind, "video");
        assert!(group.files.iter().any(|file| file.name == "clip.mp4"));
        assert!(group.files.iter().any(|file| file.name == "copy of clip.mov"));
        assert!(
            group.files.iter().all(|file| file.name != "photo.jpg"),
            "同名但内容不同不应出现在重复组里"
        );
    }
}
