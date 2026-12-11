import { useState } from "react";
import { convertFileSrc } from "@tauri-apps/api/core";
import {
  CheckCircle2,
  Clock,
  Film,
  FolderSearch,
  HardDrive,
  MonitorPlay,
  Play,
  RotateCcw,
  Trash2,
  Volume2,
  VolumeX,
} from "lucide-react";
import type { RecordingResult } from "../lib/types";
import {
  fileName,
  formatBytes,
  formatDimensions,
  formatDuration,
  friendlyPath,
} from "../lib/format";

interface ResultViewProps {
  result: RecordingResult;
  onReveal: () => void;
  onOpen: () => void;
  onDelete: () => Promise<void>;
  onRestart: () => void;
}

export function ResultView({ result, onReveal, onOpen, onDelete, onRestart }: ResultViewProps) {
  const [confirming, setConfirming] = useState(false);
  const [deleting, setDeleting] = useState(false);

  const handleDelete = async () => {
    if (!confirming) {
      setConfirming(true);
      window.setTimeout(() => setConfirming(false), 3500);
      return;
    }
    setDeleting(true);
    try {
      await onDelete();
    } finally {
      setDeleting(false);
      setConfirming(false);
    }
  };

  return (
    <div className="result-view">
      <div className="result-head">
        <div className="result-mark">
          <CheckCircle2 size={26} />
        </div>
        <div className="result-head-text">
          <h1>录制完成</h1>
          <p>
            {fileName(result.path)} · 已保存{" "}
            {result.bytes > 0 ? formatBytes(result.bytes) : "在所选目录"}
          </p>
        </div>
        <button type="button" className="secondary-button" onClick={onRestart}>
          <RotateCcw size={15} />
          再录一次
        </button>
      </div>

      <div className="result-body">
        <div className="panel player-panel">
          <video key={result.path} src={convertFileSrc(result.path)} controls playsInline />
        </div>

        <aside className="panel result-side">
          <div className="side-head">
            <Film size={16} />
            <h3>录制详情</h3>
          </div>

          <div className="detail-rows">
            <div className="detail-row">
              <span className="detail-icon">
                <Clock size={14} />
              </span>
              <span className="detail-label">时长</span>
              <span className="detail-value">{formatDuration(result.durationMs)}</span>
            </div>
            <div className="detail-row">
              <span className="detail-icon">
                <HardDrive size={14} />
              </span>
              <span className="detail-label">文件大小</span>
              <span className="detail-value">{formatBytes(result.bytes)}</span>
            </div>
            <div className="detail-row">
              <span className="detail-icon">
                <MonitorPlay size={14} />
              </span>
              <span className="detail-label">分辨率</span>
              <span className="detail-value">
                {formatDimensions(result.width, result.height)}
              </span>
            </div>
            <div className="detail-row">
              <span className="detail-icon">
                <Film size={14} />
              </span>
              <span className="detail-label">帧率</span>
              <span className="detail-value">{result.fps ? `${result.fps} fps` : "—"}</span>
            </div>
            <div className="detail-row">
              <span className="detail-icon">
                {result.audio ? <Volume2 size={14} /> : <VolumeX size={14} />}
              </span>
              <span className="detail-label">声音</span>
              <span className="detail-value">{result.audio ? "系统声音" : "无声"}</span>
            </div>
          </div>

          <div className="result-actions">
            <button type="button" className="primary-button small" onClick={onReveal}>
              <FolderSearch size={15} />
              在 Finder 中显示
            </button>
            <button type="button" className="secondary-button" onClick={onOpen}>
              <Play size={15} />
              用默认播放器打开
            </button>
            <button
              type="button"
              className={`text-button danger${confirming ? " is-confirming" : ""}`}
              onClick={handleDelete}
              disabled={deleting}
            >
              <Trash2 size={14} />
              {deleting ? "正在删除…" : confirming ? "再次点击确认删除" : "删除这段录制"}
            </button>
          </div>

          <p className="result-path" title={result.path}>
            {friendlyPath(result.path)}
          </p>
        </aside>
      </div>
    </div>
  );
}
