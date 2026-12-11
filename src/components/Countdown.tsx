import { Monitor, X } from "lucide-react";
import type { Source } from "../lib/types";
import { formatDimensions, formatShortcut } from "../lib/format";

interface CountdownProps {
  value: number;
  source: Source | null;
  onCancel: () => void;
}

export function Countdown({ value, source, onCancel }: CountdownProps) {
  return (
    <div className="countdown">
      <button type="button" className="countdown-cancel" onClick={onCancel}>
        <X size={16} />
        取消
      </button>

      <div className="countdown-content">
        <div className="countdown-label">即将开始录制</div>
        <div key={value} className="countdown-number">
          {value > 0 ? value : "GO"}
        </div>
        {source && (
          <div className="countdown-source">
            <Monitor size={14} />
            <span>{source.kind === "window" ? `${source.app} · ${source.name}` : source.name}</span>
            <span className="countdown-res">{formatDimensions(source.width, source.height)}</span>
          </div>
        )}
        <div className="countdown-tip">
          开始后窗口会自动隐藏 · <kbd>{formatShortcut("CmdOrCtrl+Shift+R")}</kbd> 随时停止
        </div>
      </div>
    </div>
  );
}
