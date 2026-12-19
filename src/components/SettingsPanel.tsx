import {
  AudioLines,
  FileVideo,
  Folder,
  Gauge,
  Keyboard,
  MonitorPlay,
  MousePointer2,
  Settings2,
  Timer,
} from "lucide-react";
import type { Quality, Settings } from "../lib/types";
import { formatShortcut, friendlyPath } from "../lib/format";

interface SettingsPanelProps {
  settings: Settings;
  onChange: (settings: Settings) => void;
  outputDir: string;
  onPickDirectory: () => void;
  disabled?: boolean;
  shortcutStop: string;
  shortcutPause: string;
}

const QUALITY_OPTIONS: { value: Quality; label: string; hint: string }[] = [
  { value: "low", label: "轻量", hint: "体积更小" },
  { value: "medium", label: "标准", hint: "推荐" },
  { value: "high", label: "高清", hint: "细节丰富" },
];

function Toggle({
  checked,
  onChange,
  disabled,
}: {
  checked: boolean;
  onChange: (value: boolean) => void;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      className={`toggle${checked ? " is-on" : ""}`}
      onClick={() => onChange(!checked)}
      disabled={disabled}
    >
      <span className="toggle-knob" />
    </button>
  );
}

export function SettingsPanel({
  settings,
  onChange,
  outputDir,
  onPickDirectory,
  disabled,
  shortcutStop,
  shortcutPause,
}: SettingsPanelProps) {
  const update = (patch: Partial<Settings>) => onChange({ ...settings, ...patch });

  return (
    <section className="panel settings-panel">
      <div className="panel-head">
        <div>
          <h2 className="panel-title">录制设置</h2>
          <p className="panel-hint">画面、声音与倒计时</p>
        </div>
        <span className="panel-icon">
          <Settings2 size={16} />
        </span>
      </div>

      <div className="settings-scroll">
        <div className="setting-block">
          <div className="setting-label">
            <Gauge size={14} />
            画质
          </div>
          <div className="quality-grid">
            {QUALITY_OPTIONS.map((option) => (
              <button
                key={option.value}
                type="button"
                className={`quality-chip${settings.quality === option.value ? " is-active" : ""}`}
                onClick={() => update({ quality: option.value })}
                disabled={disabled}
              >
                <span className="quality-name">{option.label}</span>
                <span className="quality-hint">{option.hint}</span>
              </button>
            ))}
          </div>
        </div>

        <div className="setting-row">
          <div className="setting-row-main">
            <span className="row-icon">
              <FileVideo size={16} />
            </span>
            <div>
              <div className="row-title">编码格式</div>
              <div className="row-hint">H.265 体积更小，少数老设备不支持</div>
            </div>
          </div>
          <div className="segmented tiny">
            {[
              { value: "h264" as const, label: "H.264" },
              { value: "hevc" as const, label: "H.265" },
            ].map((option) => (
              <button
                key={option.value}
                type="button"
                className={settings.codec === option.value ? "is-active" : ""}
                onClick={() => update({ codec: option.value })}
                disabled={disabled}
              >
                {option.label}
              </button>
            ))}
          </div>
        </div>

        <div className="setting-row">
          <div className="setting-row-main">
            <span className="row-icon">
              <Gauge size={16} />
            </span>
            <div className="row-title">帧率</div>
          </div>
          <div className="segmented tiny">
            {[30, 60].map((fps) => (
              <button
                key={fps}
                type="button"
                className={settings.fps === fps ? "is-active" : ""}
                onClick={() => update({ fps })}
                disabled={disabled}
              >
                {fps}
              </button>
            ))}
          </div>
        </div>

        <div className="setting-row">
          <div className="setting-row-main">
            <span className="row-icon">
              <MonitorPlay size={16} />
            </span>
            <div className="row-title">输出分辨率</div>
          </div>
          <div className="segmented tiny">
            {[
              { value: 0, label: "原始" },
              { value: 1080, label: "1080p" },
              { value: 720, label: "720p" },
            ].map((option) => (
              <button
                key={option.value}
                type="button"
                className={settings.maxHeight === option.value ? "is-active" : ""}
                onClick={() => update({ maxHeight: option.value })}
                disabled={disabled}
              >
                {option.label}
              </button>
            ))}
          </div>
        </div>

        <div className="setting-divider" />

        <div className="setting-row">
          <div className="setting-row-main">
            <span className="row-icon">
              <AudioLines size={16} />
            </span>
            <div>
              <div className="row-title">系统声音</div>
              <div className="row-hint">录制电脑播放的声音</div>
            </div>
          </div>
          <Toggle
            checked={settings.audio}
            onChange={(audio) => update({ audio })}
            disabled={disabled}
          />
        </div>

        <div className="setting-row">
          <div className="setting-row-main">
            <span className="row-icon">
              <MousePointer2 size={16} />
            </span>
            <div>
              <div className="row-title">鼠标指针</div>
              <div className="row-hint">画面中显示鼠标位置</div>
            </div>
          </div>
          <Toggle
            checked={settings.cursor}
            onChange={(cursor) => update({ cursor })}
            disabled={disabled}
          />
        </div>

        <div className="setting-row">
          <div className="setting-row-main">
            <span className="row-icon">
              <Timer size={16} />
            </span>
            <div>
              <div className="row-title">开始倒计时</div>
              <div className="row-hint">留出准备时间</div>
            </div>
          </div>
          <div className="segmented tiny">
            {[
              { value: 0, label: "关" },
              { value: 1, label: "1s" },
              { value: 3, label: "3s" },
            ].map((option) => (
              <button
                key={option.value}
                type="button"
                className={settings.countdown === option.value ? "is-active" : ""}
                onClick={() => update({ countdown: option.value })}
                disabled={disabled}
              >
                {option.label}
              </button>
            ))}
          </div>
        </div>

        <div className="setting-divider" />

        <div className="setting-block compact-block">
          <div className="setting-label">
            <Folder size={14} />
            保存位置
          </div>
          <button type="button" className="folder-picker" onClick={onPickDirectory} disabled={disabled}>
            <span className="folder-path" title={outputDir}>
              {outputDir ? friendlyPath(outputDir) : "正在读取…"}
            </span>
            <span className="folder-action">更改</span>
          </button>
        </div>

        <div className="shortcut-hints">
          <div className="shortcut-title">
            <Keyboard size={13} />
            全局快捷键
          </div>
          <div className="shortcut-list">
            <span>
              <kbd>{formatShortcut(shortcutStop)}</kbd> 停止录制
            </span>
            <span>
              <kbd>{formatShortcut(shortcutPause)}</kbd> 暂停 / 继续
            </span>
          </div>
        </div>
      </div>
    </section>
  );
}
