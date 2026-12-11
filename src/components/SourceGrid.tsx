import { useMemo, useState } from "react";
import { AppWindow, Check, Monitor, RefreshCw, Sparkles } from "lucide-react";
import { convertFileSrc } from "@tauri-apps/api/core";
import type { Source, SourceKind } from "../lib/types";
import { formatDimensions } from "../lib/format";

interface SourceGridProps {
  displays: Source[];
  windows: Source[];
  tab: SourceKind;
  onTabChange: (tab: SourceKind) => void;
  selected: Source | null;
  onSelect: (source: Source) => void;
  loading: boolean;
  onRefresh: () => void;
}

function SourceCard({
  source,
  selected,
  onSelect,
}: {
  source: Source;
  selected: boolean;
  onSelect: () => void;
}) {
  const [imageFailed, setImageFailed] = useState(false);
  const thumbnail = source.thumbnail && !imageFailed ? convertFileSrc(source.thumbnail) : null;
  const icon = source.icon ? convertFileSrc(source.icon) : null;

  return (
    <button
      type="button"
      className={`source-card${selected ? " is-selected" : ""}`}
      onClick={onSelect}
      title={source.name || source.app}
    >
      <div className="source-thumb">
        {thumbnail ? (
          <img src={thumbnail} alt="" draggable={false} onError={() => setImageFailed(true)} />
        ) : (
          <div className="source-thumb-fallback">
            {source.kind === "display" ? <Monitor size={26} /> : <AppWindow size={26} />}
            <span>{formatDimensions(source.width, source.height)}</span>
          </div>
        )}
        {source.kind === "display" && source.main && <span className="source-badge">主显示器</span>}
        {selected && (
          <span className="source-check">
            <Check size={14} strokeWidth={3} />
          </span>
        )}
      </div>
      <div className="source-meta">
        <div className="source-title-row">
          {icon && <img className="source-app-icon" src={icon} alt="" draggable={false} />}
          <span className="source-title">{source.kind === "window" ? source.app : source.name}</span>
        </div>
        <div className="source-subtitle">
          {source.kind === "window" && source.name ? (
            <span className="source-window-title">{source.name}</span>
          ) : (
            <span>{formatDimensions(source.width, source.height)}</span>
          )}
          <span className="source-resolution">
            {formatDimensions(source.width, source.height)} · {Math.round(source.scale)}x
          </span>
        </div>
      </div>
    </button>
  );
}

function SkeletonCard() {
  return (
    <div className="source-card skeleton-card">
      <div className="source-thumb skeleton" />
      <div className="source-meta">
        <div className="skeleton skeleton-line" style={{ width: "58%" }} />
        <div className="skeleton skeleton-line" style={{ width: "36%" }} />
      </div>
    </div>
  );
}

export function SourceGrid({
  displays,
  windows,
  tab,
  onTabChange,
  selected,
  onSelect,
  loading,
  onRefresh,
}: SourceGridProps) {
  const items = useMemo(() => (tab === "display" ? displays : windows), [tab, displays, windows]);

  return (
    <section className="panel source-panel">
      <div className="panel-head">
        <div>
          <h2 className="panel-title">选择录制内容</h2>
          <p className="panel-hint">
            {tab === "display" ? "录制整个屏幕画面" : "只录制某个应用的窗口"}
          </p>
        </div>
        <button type="button" className="ghost-button" onClick={onRefresh} disabled={loading}>
          <RefreshCw size={14} className={loading ? "spin" : undefined} />
          刷新
        </button>
      </div>

      <div className="segmented source-tabs">
        <button
          type="button"
          className={tab === "display" ? "is-active" : ""}
          onClick={() => onTabChange("display")}
        >
          <Monitor size={15} />
          显示器
          <span className="seg-count">{displays.length}</span>
        </button>
        <button
          type="button"
          className={tab === "window" ? "is-active" : ""}
          onClick={() => onTabChange("window")}
        >
          <AppWindow size={15} />
          应用窗口
          <span className="seg-count">{windows.length}</span>
        </button>
      </div>

      <div className="source-scroll">
        {loading && items.length === 0 ? (
          <div className={`source-grid ${tab === "window" ? "three" : "two"}`}>
            {Array.from({ length: tab === "window" ? 6 : 2 }).map((_, index) => (
              <SkeletonCard key={index} />
            ))}
          </div>
        ) : items.length === 0 ? (
          <div className="empty-state">
            <Sparkles size={22} />
            <p>{tab === "display" ? "没有找到可录制的显示器" : "没有找到可录制的窗口"}</p>
            <span>打开一个应用窗口后点击刷新</span>
          </div>
        ) : (
          <div
            className={`source-grid ${tab === "window" ? "three" : "two"}${
              tab === "display" && items.length === 1 ? " single" : ""
            }`}
          >
            {items.map((source) => (
              <SourceCard
                key={`${source.kind}-${source.id}`}
                source={source}
                selected={selected?.kind === source.kind && selected?.id === source.id}
                onSelect={() => onSelect(source)}
              />
            ))}
          </div>
        )}
      </div>
    </section>
  );
}
