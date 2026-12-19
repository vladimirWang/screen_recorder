import { useEffect, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import {
  ArrowLeft,
  CheckCircle2,
  FileVideo,
  FolderOpen,
  Loader2,
  Play,
  Sparkles,
  Video,
  X,
} from "lucide-react";

import { api, errorMessage } from "./lib/api";
import type { TranscodeStatus } from "./lib/types";
import { fileName, formatBytes, friendlyPath } from "./lib/format";

type Quality = "low" | "medium" | "high";

const QUALITY_OPTIONS: { value: Quality; label: string; hint: string }[] = [
  { value: "low", label: "更小", hint: "画质优先让位体积" },
  { value: "medium", label: "标准", hint: "推荐" },
  { value: "high", label: "更清晰", hint: "体积偏大" },
];

interface VideoEditorProps {
  onExit: () => void;
}

export function VideoEditor({ onExit }: VideoEditorProps) {
  const [inputPath, setInputPath] = useState<string | null>(null);
  const [quality, setQuality] = useState<Quality>("medium");
  const [status, setStatus] = useState<TranscodeStatus | null>(null);
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | undefined;

    listen<TranscodeStatus>("video-edit://status", (event) => {
      const next = event.payload;
      setStatus(next);
      setStarting(false);
      if (next.state === "error" && next.error) {
        setError(next.error);
      }
    }).then((fn) => {
      if (disposed) fn();
      else unlisten = fn;
    });

    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  const pickFile = async () => {
    try {
      const picked = await openDialog({
        multiple: false,
        directory: false,
        title: "选择要重新编码的视频",
        filters: [{ name: "视频", extensions: ["mp4", "mov", "m4v"] }],
      });
      if (typeof picked === "string") {
        setInputPath(picked);
        setStatus(null);
        setError(null);
      }
    } catch (err) {
      setError(errorMessage(err));
    }
  };

  const start = async () => {
    if (!inputPath) return;
    setStarting(true);
    setError(null);
    setStatus(null);
    try {
      await api.startTranscode(inputPath, quality);
    } catch (err) {
      setError(errorMessage(err));
      setStarting(false);
    }
  };

  const cancel = async () => {
    try {
      await api.cancelTranscode();
      setStarting(false);
      setStatus(null);
    } catch (err) {
      setError(errorMessage(err));
    }
  };

  const running = status?.state === "running" || starting;
  const done = status?.state === "done";

  return (
    <>
      <header className="titlebar" data-tauri-drag-region>
        <div className="titlebar-left">
          <button type="button" className="titlebar-back" onClick={onExit} title="返回工具选择">
            <ArrowLeft size={16} />
          </button>
          <div className="brand" data-tauri-drag-region>
            <div className="brand-mark brand-mark-edit">
              <Video size={18} />
            </div>
            <div className="brand-text" data-tauri-drag-region>
              <h1>视频编辑</h1>
              <p>用 H.265 重新编码，体积更小</p>
            </div>
          </div>
        </div>
        <div className="titlebar-right">
          <span className="status-pill ok">本机处理，不上传</span>
        </div>
      </header>

      <main className="editor">
        <section className="panel editor-panel">
          <div className="panel-head">
            <div>
              <h2 className="panel-title">选择视频</h2>
              <p className="panel-hint">输出到原文件所在目录，不会覆盖原文件</p>
            </div>
            <span className="panel-icon">
              <FileVideo size={16} />
            </span>
          </div>

          <button
            type="button"
            className="editor-file"
            onClick={() => void pickFile()}
            disabled={running}
          >
            <span className="editor-file-icon">
              <FileVideo size={20} />
            </span>
            <span className="editor-file-body">
              <span className="editor-file-name">
                {inputPath ? fileName(inputPath) : "选择本机视频文件"}
              </span>
              <span className="editor-file-path" title={inputPath ?? undefined}>
                {inputPath ? friendlyPath(inputPath) : "支持 mp4 / mov / m4v"}
              </span>
            </span>
            <span className="editor-file-action">{inputPath ? "更换" : "浏览"}</span>
          </button>

          <div className="setting-block">
            <div className="setting-label">
              <Sparkles size={14} />
              画质档位
            </div>
            <div className="quality-grid">
              {QUALITY_OPTIONS.map((option) => (
                <button
                  key={option.value}
                  type="button"
                  className={`quality-chip${quality === option.value ? " is-active" : ""}`}
                  onClick={() => setQuality(option.value)}
                  disabled={running}
                >
                  <span className="quality-name">{option.label}</span>
                  <span className="quality-hint">{option.hint}</span>
                </button>
              ))}
            </div>
          </div>

          {error && (
            <div className="editor-error">
              <X size={14} />
              <span>{error}</span>
            </div>
          )}

          {running && (
            <div className="editor-progress">
              <div className="editor-progress-head">
                <span>
                  <Loader2 size={14} className="spin" />
                  正在用 H.265 重新编码…
                </span>
                <span>{status?.percent ?? 0}%</span>
              </div>
              <div className="editor-progress-bar">
                <span style={{ width: `${Math.max(2, status?.percent ?? 0)}%` }} />
              </div>
              <button type="button" className="ghost-button" onClick={() => void cancel()}>
                取消转码
              </button>
            </div>
          )}

          {done && status && (
            <div className="editor-done">
              <div className="editor-done-head">
                <CheckCircle2 size={16} />
                转码完成
              </div>
              <div className="editor-done-meta">
                <span>{fileName(status.outputPath)}</span>
                <span>{formatBytes(status.bytes)}</span>
              </div>
              <div className="editor-done-actions">
                <button
                  type="button"
                  className="ghost-button"
                  onClick={() => void api.revealInFinder(status.outputPath)}
                >
                  <FolderOpen size={14} />
                  打开所在文件夹
                </button>
              </div>
            </div>
          )}

          <div className="editor-footer">
            <button
              type="button"
              className="primary-button"
              onClick={() => void start()}
              disabled={!inputPath || running}
            >
              <Play size={15} fill="currentColor" />
              开始重新编码
            </button>
          </div>
        </section>
      </main>
    </>
  );
}
