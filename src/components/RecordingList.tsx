import { useCallback, useEffect, useState } from "react";
import { convertFileSrc } from "@tauri-apps/api/core";
import { Film, FolderSearch, Loader2, Play, RefreshCw, Trash2, Video } from "lucide-react";

import { api, errorMessage } from "../lib/api";
import type { RecordingFile } from "../lib/types";
import { formatBytes, friendlyPath } from "../lib/format";

interface RecordingListProps {
  dir: string;
  onError: (message: string) => void;
}

function formatDate(milliseconds: number): string {
  if (!milliseconds) return "—";
  const date = new Date(milliseconds);
  const pad = (value: number) => value.toString().padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(
    date.getHours(),
  )}:${pad(date.getMinutes())}`;
}

function RecordingThumb({ path }: { path: string }) {
  const [thumb, setThumb] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let active = true;
    setThumb(null);
    setFailed(false);
    api
      .recordingThumbnail(path)
      .then((generated) => {
        if (!active) return;
        if (generated) setThumb(generated);
        else setFailed(true);
      })
      .catch(() => {
        if (active) setFailed(true);
      });
    return () => {
      active = false;
    };
  }, [path]);

  if (failed || !thumb) {
    return (
      <span className="rec-thumb rec-thumb-fallback">
        <Film size={16} />
      </span>
    );
  }
  return (
    <img
      className="rec-thumb"
      src={convertFileSrc(thumb)}
      alt=""
      loading="lazy"
      onError={() => setFailed(true)}
    />
  );
}

export function RecordingList({ dir, onError }: RecordingListProps) {
  const [files, setFiles] = useState<RecordingFile[] | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<string | null>(null);

  const load = useCallback(async () => {
    setRefreshing(true);
    try {
      setFiles(await api.listRecordings(dir));
    } catch (error) {
      onError(errorMessage(error));
      setFiles([]);
    } finally {
      setRefreshing(false);
    }
  }, [dir, onError]);

  useEffect(() => {
    void load();
  }, [load]);

  const remove = async (file: RecordingFile) => {
    if (confirming !== file.path) {
      setConfirming(file.path);
      window.setTimeout(() => {
        setConfirming((current) => (current === file.path ? null : current));
      }, 3500);
      return;
    }
    setDeleting(file.path);
    try {
      await api.deleteRecording(file.path);
      setFiles((current) => current?.filter((item) => item.path !== file.path) ?? null);
    } catch (error) {
      onError(errorMessage(error));
    } finally {
      setDeleting(null);
      setConfirming(null);
    }
  };

  const totalBytes = files?.reduce((sum, file) => sum + file.size, 0) ?? 0;

  return (
    <div className="files-view">
      <div className="files-head">
        <div>
          <div className="panel-title">已处理文件</div>
          <div className="panel-hint">
            {files ? `${files.length} 个录制 · 共 ${formatBytes(totalBytes)}` : "正在读取…"} ·{" "}
            {friendlyPath(dir)}
          </div>
        </div>
        <button
          type="button"
          className="ghost-button"
          onClick={() => void load()}
          disabled={refreshing}
        >
          <RefreshCw size={14} className={refreshing ? "spin" : undefined} />
          刷新
        </button>
      </div>

      {files === null ? (
        <div className="files-state">
          <Loader2 size={20} className="spin" />
          <span>正在读取录制列表…</span>
        </div>
      ) : files.length === 0 ? (
        <div className="files-state">
          <span className="files-state-icon">
            <Video size={22} />
          </span>
          <h3>还没有已处理的文件</h3>
          <p>完成一次录制后，保存位置下的录制文件会出现在这里。</p>
        </div>
      ) : (
        <ul className="files-list">
          {files.map((file) => (
            <li className="rec-file" key={file.path}>
              <RecordingThumb path={file.path} />
              <div className="rec-info">
                <span className="rec-name" title={file.name}>
                  {file.name}
                </span>
                <span className="rec-meta">
                  {formatBytes(file.size)} · {formatDate(file.modifiedMs)}
                </span>
              </div>
              <div className="rec-actions">
                <button
                  type="button"
                  className="rec-action"
                  title="用默认播放器打开"
                  onClick={() =>
                    void api.openFile(file.path).catch((error) => onError(errorMessage(error)))
                  }
                >
                  <Play size={14} />
                </button>
                <button
                  type="button"
                  className="rec-action"
                  title="在 Finder 中显示"
                  onClick={() =>
                    void api
                      .revealInFinder(file.path)
                      .catch((error) => onError(errorMessage(error)))
                  }
                >
                  <FolderSearch size={14} />
                </button>
                <button
                  type="button"
                  className={`rec-action danger${confirming === file.path ? " is-confirming" : ""}`}
                  title={confirming === file.path ? "再次点击确认删除" : "删除"}
                  onClick={() => void remove(file)}
                  disabled={deleting === file.path}
                >
                  <Trash2 size={14} />
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
