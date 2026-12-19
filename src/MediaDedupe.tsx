import { useEffect, useMemo, useState } from "react";
import { convertFileSrc } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import {
  ArrowLeft,
  FolderOpen,
  FolderSearch,
  Images,
  Loader2,
  RefreshCw,
  TriangleAlert,
  Video,
} from "lucide-react";

import { api, errorMessage } from "./lib/api";
import type { DuplicateGroup, MediaFile, MediaScanProgress, MediaScanResult } from "./lib/types";
import { formatBytes, friendlyPath } from "./lib/format";

type Filter = "all" | "image" | "video";

const BROWSER_IMAGE_EXT = new Set([
  "jpg",
  "jpeg",
  "jfif",
  "png",
  "gif",
  "bmp",
  "webp",
  "ico",
]);

function Thumb({ file, kind }: { file: MediaFile; kind: "image" | "video" }) {
  const [failed, setFailed] = useState(false);
  const src = convertFileSrc(file.path);

  if (failed || (kind === "image" && !BROWSER_IMAGE_EXT.has(file.ext))) {
    return <span className="dup-thumb dup-thumb-fallback">{file.ext || "?"}</span>;
  }

  if (kind === "video") {
    return (
      <video
        className="dup-thumb"
        src={`${src}#t=0.1`}
        preload="metadata"
        muted
        playsInline
        onError={() => setFailed(true)}
      />
    );
  }

  return (
    <img
      className="dup-thumb"
      src={src}
      alt=""
      loading="lazy"
      onError={() => setFailed(true)}
    />
  );
}

function GroupCard({ group, index }: { group: DuplicateGroup; index: number }) {
  return (
    <article className="dup-group">
      <header className="dup-group-head">
        <div className="dup-group-title">
          <span className="dup-index">#{index + 1}</span>
          <span className={`dup-kind dup-kind-${group.kind}`}>
            {group.kind === "image" ? <Images size={12} /> : <Video size={12} />}
            {group.kind === "image" ? "图片" : "视频"}
          </span>
          <span className="dup-meta">
            {group.files.length} 个文件 · 单个 {formatBytes(group.size)} · 可释放{" "}
            {formatBytes(group.wasted)}
          </span>
        </div>
        <code className="dup-hash">{group.hash.slice(0, 12)}</code>
      </header>

      <ul className="dup-files">
        {group.files.map((file) => (
          <li className="dup-file" key={file.path}>
            <Thumb file={file} kind={group.kind} />
            <div className="dup-file-info">
              <span className="dup-file-name" title={file.name}>
                {file.name}
              </span>
              <span className="dup-file-dir" title={file.path}>
                {friendlyPath(file.dir)}
              </span>
            </div>
            <button
              type="button"
              className="dup-reveal"
              title="在 Finder 中显示"
              onClick={() => void api.revealInFinder(file.path).catch(() => undefined)}
            >
              <FolderSearch size={14} />
            </button>
          </li>
        ))}
      </ul>
    </article>
  );
}

interface MediaDedupeProps {
  onExit: () => void;
}

export function MediaDedupe({ onExit }: MediaDedupeProps) {
  const [root, setRoot] = useState<string | null>(null);
  const [result, setResult] = useState<MediaScanResult | null>(null);
  const [scanning, setScanning] = useState(false);
  const [progress, setProgress] = useState<MediaScanProgress | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState<Filter>("all");

  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | undefined;
    listen<MediaScanProgress>("media://scan-progress", (event) => {
      if (!disposed) setProgress(event.payload);
    }).then((fn) => {
      if (disposed) fn();
      else unlisten = fn;
    });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  const scan = async (dir: string) => {
    setScanning(true);
    setError(null);
    setProgress(null);
    setResult(null);
    setRoot(dir);
    try {
      const payload = await api.scanDuplicateMedia(dir);
      setResult(payload);
      setRoot(payload.root);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setScanning(false);
      setProgress(null);
    }
  };

  const pickFolder = async () => {
    try {
      const picked = await openDialog({
        directory: true,
        multiple: false,
        title: "选择要扫描的文件夹",
      });
      if (typeof picked === "string") await scan(picked);
    } catch (err) {
      setError(errorMessage(err));
    }
  };

  const imageGroups = useMemo(
    () => result?.groups.filter((group) => group.kind === "image").length ?? 0,
    [result],
  );
  const videoGroups = useMemo(
    () => result?.groups.filter((group) => group.kind === "video").length ?? 0,
    [result],
  );

  const visibleGroups = useMemo(() => {
    if (!result) return [];
    return filter === "all"
      ? result.groups
      : result.groups.filter((group) => group.kind === filter);
  }, [result, filter]);

  const duplicateFiles = result?.groups.reduce((sum, group) => sum + group.files.length, 0) ?? 0;
  const percent =
    progress && progress.total > 0 ? Math.round((progress.done / progress.total) * 100) : 0;

  return (
    <>
      <header className="titlebar" data-tauri-drag-region>
        <div className="titlebar-left">
          <button
            type="button"
            className="titlebar-back"
            onClick={onExit}
            disabled={scanning}
            title={scanning ? "扫描进行中，请稍候" : "返回工具选择"}
          >
            <ArrowLeft size={16} />
          </button>
          <div className="brand" data-tauri-drag-region>
            <div className="brand-mark brand-mark-media">
              <Images size={18} />
            </div>
            <div className="brand-text" data-tauri-drag-region>
              <h1>重复图片视频筛选</h1>
              <p>递归查找内容完全相同的图片与视频</p>
            </div>
          </div>
        </div>
        <div className="titlebar-right">
          {scanning ? (
            <span className="status-pill warn">
              <Loader2 size={13} className="spin" />
              正在扫描…
            </span>
          ) : result ? (
            <span className="status-pill ok">
              已完成 · {(result.durationMs / 1000).toFixed(1)}s
            </span>
          ) : null}
        </div>
      </header>

      <main className="media-workspace">
        <aside className="panel media-side">
          <div className="panel-head">
            <div>
              <div className="panel-title">扫描文件夹</div>
              <div className="panel-hint">包含所有子文件夹</div>
            </div>
            <span className="panel-icon">
              <FolderOpen size={15} />
            </span>
          </div>

          <div className="media-side-body">
            <p className={root ? "media-path" : "media-path is-empty"}>
              {root ? friendlyPath(root) : "尚未选择文件夹"}
            </p>

            <div className="media-actions">
              <button
                type="button"
                className="primary-button small"
                onClick={() => void pickFolder()}
                disabled={scanning}
              >
                <FolderOpen size={15} />
                {root ? "更换文件夹" : "选择文件夹"}
              </button>
              <button
                type="button"
                className="secondary-button"
                onClick={() => root && void scan(root)}
                disabled={scanning || !root}
              >
                <RefreshCw size={14} className={scanning ? "spin" : undefined} />
                重新扫描
              </button>
            </div>

            <div className="media-stats">
              <div className="media-stat">
                <span>图片 / 视频文件</span>
                <strong>{result ? result.mediaFiles : "—"}</strong>
              </div>
              <div className="media-stat">
                <span>重复组</span>
                <strong>{result ? result.groups.length : "—"}</strong>
              </div>
              <div className="media-stat">
                <span>重复文件总数</span>
                <strong>{result ? duplicateFiles : "—"}</strong>
              </div>
              <div className="media-stat highlight">
                <span>可释放空间</span>
                <strong>{result ? formatBytes(result.totalWasted) : "—"}</strong>
              </div>
            </div>

            <div className="segmented tiny media-filter">
              <button
                type="button"
                className={filter === "all" ? "is-active" : undefined}
                onClick={() => setFilter("all")}
              >
                全部
                <span className="seg-count">{result ? result.groups.length : 0}</span>
              </button>
              <button
                type="button"
                className={filter === "image" ? "is-active" : undefined}
                onClick={() => setFilter("image")}
              >
                图片
                <span className="seg-count">{imageGroups}</span>
              </button>
              <button
                type="button"
                className={filter === "video" ? "is-active" : undefined}
                onClick={() => setFilter("video")}
              >
                视频
                <span className="seg-count">{videoGroups}</span>
              </button>
            </div>

            <p className="media-note">
              判定标准：只比内容，不看文件名 —— 文件大小相同且 blake3 内容哈希完全一致才会归为一组。
              隐藏文件与隐藏目录会被跳过。
            </p>
          </div>
        </aside>

        <section className="panel media-results">
          <div className="panel-head">
            <div>
              <div className="panel-title">
                {result ? `发现 ${result.groups.length} 组重复` : "重复文件列表"}
              </div>
              <div className="panel-hint">
                {result
                  ? filter !== "all"
                    ? `当前筛选显示 ${visibleGroups.length} 组 · 按可释放空间排序`
                    : "按可释放空间从大到小排序"
                  : "选择文件夹后开始扫描"}
              </div>
            </div>
          </div>

          {scanning && (
            <div className="media-state">
              <Loader2 size={22} className="spin" />
              <h3>正在扫描…</h3>
              <p>
                {progress && progress.total > 0
                  ? `已比对 ${progress.done} / ${progress.total} 个同尺寸候选文件`
                  : "正在遍历文件夹并建立索引"}
              </p>
              <div className="media-progress">
                <div
                  className="media-progress-bar"
                  style={{ width: `${progress ? Math.max(3, percent) : 8}%` }}
                />
              </div>
            </div>
          )}

          {!scanning && error && (
            <div className="media-state">
              <TriangleAlert size={22} className="media-state-error" />
              <h3>扫描失败</h3>
              <p>{error}</p>
              <button type="button" className="secondary-button" onClick={() => void pickFolder()}>
                重新选择文件夹
              </button>
            </div>
          )}

          {!scanning && !error && !result && (
            <div className="media-state">
              <span className="media-state-icon">
                <Images size={26} />
              </span>
              <h3>还没有开始扫描</h3>
              <p>
                选择一个文件夹后，会递归扫描所有层级的图片与视频，并把内容完全相同的文件分组列出。
              </p>
              <button type="button" className="primary-button small" onClick={() => void pickFolder()}>
                <FolderOpen size={15} />
                选择文件夹
              </button>
            </div>
          )}

          {!scanning && !error && result && result.groups.length === 0 && (
            <div className="media-state">
              <span className="media-state-icon ok">✓</span>
              <h3>没有发现重复文件</h3>
              <p>
                共扫描 {result.mediaFiles} 个图片 / 视频，其中 {result.candidateFiles}{" "}
                个存在同尺寸候选，但内容都不相同。
              </p>
            </div>
          )}

          {!scanning && !error && result && result.groups.length > 0 && (
            <div className="media-scroll">
              {visibleGroups.length === 0 ? (
                <p className="media-state-text">当前筛选条件下没有重复组。</p>
              ) : (
                visibleGroups.map((group, index) => (
                  <GroupCard group={group} index={index} key={group.hash} />
                ))
              )}
            </div>
          )}
        </section>
      </main>
    </>
  );
}
