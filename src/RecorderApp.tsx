import { useCallback, useEffect, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { convertFileSrc } from "@tauri-apps/api/core";
import { confirm, open as openDialog } from "@tauri-apps/plugin-dialog";
import {
  AppWindow,
  ArrowLeft,
  CheckCircle2,
  Loader2,
  Monitor,
  Square,
  TriangleAlert,
  X,
} from "lucide-react";

import { api, errorMessage } from "./lib/api";
import type {
  PermissionState,
  RecordingResult,
  RecordingStatus,
  Settings,
  Source,
  SourcesPayload,
} from "./lib/types";
import { formatDimensions, formatDuration } from "./lib/format";
import { SourceGrid } from "./components/SourceGrid";
import { SettingsPanel } from "./components/SettingsPanel";
import { ResultView } from "./components/ResultView";
import { PermissionGate } from "./components/PermissionGate";
import { Countdown } from "./components/Countdown";
import { RecordingList } from "./components/RecordingList";
import { InputLockPanel } from "./components/InputLockPanel";

const STORAGE_KEY = "lumen.settings.v1";

const DEFAULT_SETTINGS: Settings = {
  quality: "medium",
  codec: "h264",
  fps: 30,
  maxHeight: 0,
  audio: true,
  cursor: true,
  countdown: 3,
  outputDir: "",
};

function loadSettings(): Settings {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return { ...DEFAULT_SETTINGS };
    return { ...DEFAULT_SETTINGS, ...(JSON.parse(raw) as Partial<Settings>) };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

function saveSettings(settings: Settings) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
  } catch {
    // ignore quota errors
  }
}

type View = "setup" | "countdown" | "result";
type Mode = "record" | "files" | "lock";

interface RecorderAppProps {
  onExit: () => void;
  initialMode?: Mode;
}

export function RecorderApp({ onExit, initialMode }: RecorderAppProps) {
  const [permission, setPermission] = useState<PermissionState | null>(null);
  const [permissionBusy, setPermissionBusy] = useState(false);
  const [permissionError, setPermissionError] = useState<string | null>(null);
  const [sources, setSources] = useState<SourcesPayload | null>(null);
  const [loadingSources, setLoadingSources] = useState(false);
  const [tab, setTab] = useState<"display" | "window">("display");
  const [selected, setSelected] = useState<Source | null>(null);
  const [settings, setSettings] = useState<Settings>(() => loadSettings());
  const [status, setStatus] = useState<RecordingStatus | null>(null);
  const [result, setResult] = useState<RecordingResult | null>(null);
  const [view, setView] = useState<View>("setup");
  const [mode, setMode] = useState<Mode>(initialMode ?? "record");
  const [countdown, setCountdown] = useState(0);
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const errorTimer = useRef<number | null>(null);

  const showError = useCallback((message: string) => {
    setError(message);
    if (errorTimer.current) window.clearTimeout(errorTimer.current);
    errorTimer.current = window.setTimeout(() => setError(null), 9000);
  }, []);

  const loadSources = useCallback(async () => {
    setLoadingSources(true);
    try {
      const payload = await api.listSources();
      setSources(payload);
      setSelected((current) => {
        if (!current) return payload.displays[0] ?? null;
        const pool = current.kind === "display" ? payload.displays : payload.windows;
        return pool.find((item) => item.id === current.id) ?? payload.displays[0] ?? null;
      });
      return payload;
    } catch (err) {
      throw new Error(errorMessage(err));
    } finally {
      setLoadingSources(false);
    }
  }, []);

  const refreshSources = useCallback(async () => {
    try {
      await loadSources();
    } catch (err) {
      showError(errorMessage(err));
    }
  }, [loadSources, showError]);

  // Boot: resolve the default output directory and screen recording permission.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      const stored = loadSettings();
      try {
        const dir = await api.defaultOutputDir();
        if (!cancelled) {
          setSettings((current) => {
            const outputDir = current.outputDir || stored.outputDir || dir;
            return { ...current, outputDir };
          });
        }
      } catch (err) {
        showError(errorMessage(err));
      }
      try {
        const permissions = await api.checkPermissions();
        if (!cancelled) setPermission(permissions);
        if (permissions.screen) {
          await loadSources();
        }
      } catch (err) {
        if (!cancelled) {
          setPermission({ screen: false, platform: "macos" });
          setPermissionError(errorMessage(err));
        }
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Recording events from the native helper.
  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | undefined;

    listen<RecordingStatus>("recorder://status", (event) => {
      const next = event.payload;
      setStatus(next);
      if (next.state === "finished" && next.path) {
        setResult({
          path: next.path,
          durationMs: next.durationMs,
          bytes: next.bytes,
          width: next.width,
          height: next.height,
          fps: next.fps,
          audio: next.audio ?? true,
          createdAt: new Date().toISOString(),
        });
        setView("result");
        setMode("record");
      }
      if (next.state === "error" && next.error) {
        showError(next.error);
        setView("setup");
      }
    }).then((fn) => {
      if (disposed) fn();
      else unlisten = fn;
    });

    api
      .getRecordingState()
      .then((snapshot) => {
        if (disposed) return;
        setStatus(snapshot.status);
        // 录制期间可能离开本页（例如去开输入锁定），回来时补齐已结束的结果。
        if (snapshot.status.state === "finished" && snapshot.last) {
          setResult(snapshot.last);
          setView("result");
        }
      })
      .catch(() => undefined);

    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [showError]);

  useEffect(() => {
    saveSettings(settings);
  }, [settings]);

  const beginRecording = useCallback(async () => {
    if (!selected) {
      setView("setup");
      return;
    }
    setStarting(true);
    setError(null);
    try {
      await api.startRecording({
        sourceKind: selected.kind,
        sourceId: selected.id,
        outputDir: settings.outputDir,
        fps: settings.fps,
        maxHeight: settings.maxHeight,
        quality: settings.quality,
        codec: settings.codec,
        audio: settings.audio,
        cursor: settings.cursor,
      });
      setView("setup");
    } catch (err) {
      showError(errorMessage(err));
      setView("setup");
    } finally {
      setStarting(false);
    }
  }, [selected, settings, showError]);

  // Countdown ticking, then hand off to the native recorder.
  useEffect(() => {
    if (view !== "countdown") return;
    if (countdown <= 0) {
      void beginRecording();
      return;
    }
    const timer = window.setTimeout(() => setCountdown((value) => value - 1), 900);
    return () => window.clearTimeout(timer);
  }, [view, countdown, beginRecording]);

  useEffect(() => {
    if (view !== "countdown") return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setView("setup");
        setCountdown(0);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [view]);

  const startCountdown = () => {
    if (!selected) return;
    setCountdown(settings.countdown);
    setView("countdown");
  };

  const pickDirectory = async () => {
    try {
      const picked = await openDialog({
        directory: true,
        multiple: false,
        title: "选择录制保存位置",
        defaultPath: settings.outputDir || undefined,
      });
      if (typeof picked === "string") {
        setSettings((current) => ({ ...current, outputDir: picked }));
      }
    } catch (err) {
      showError(errorMessage(err));
    }
  };

  const requestPermission = async () => {
    setPermissionBusy(true);
    setPermissionError(null);
    try {
      const payload = await api.listSources();
      setSources(payload);
      setSelected(payload.displays[0] ?? null);
      setPermission({ screen: true, platform: "macos" });
    } catch (err) {
      const message = errorMessage(err);
      setPermissionError(
        /permission|权限|denied/i.test(message)
          ? "尚未获得屏幕录制权限。请在系统设置中允许后再试；授权后建议完全退出并重开 Lumen Recorder。"
          : message,
      );
      try {
        setPermission(await api.checkPermissions());
      } catch {
        setPermission({ screen: false, platform: "macos" });
      }
    } finally {
      setPermissionBusy(false);
    }
  };

  const isRecordingActive =
    status !== null &&
    ["starting", "recording", "paused", "stopping"].includes(status.state);
  const isPaused = status?.state === "paused";

  const restart = async () => {
    setResult(null);
    setView("setup");
    try {
      await loadSources();
    } catch (err) {
      showError(errorMessage(err));
    }
  };

  const deleteResult = async () => {
    if (!result) return;
    const name = result.path.split("/").pop() ?? result.path;
    const confirmed = await confirm(`确定删除「${name}」？文件会直接从磁盘移除，无法恢复。`, {
      title: "删除录制文件",
      kind: "warning",
      okLabel: "删除",
      cancelLabel: "取消",
    });
    if (!confirmed) return;
    try {
      await api.deleteRecording(result.path);
      setResult(null);
      setView("setup");
    } catch (err) {
      showError(errorMessage(err));
    }
  };

  const selectedSummary = selected
    ? `${selected.kind === "window" ? selected.app : selected.name} · ${formatDimensions(
        selected.width,
        selected.height,
      )}`
    : "请选择要录制的屏幕或窗口";

  return (
    <>
      <header className="titlebar" data-tauri-drag-region>
        <div className="titlebar-left">
          <button
            type="button"
            className="titlebar-back"
            onClick={onExit}
            title={
              isRecordingActive
                ? "返回工具选择（录制会在后台继续，可在此开启输入锁定）"
                : "返回工具选择"
            }
          >
            <ArrowLeft size={16} />
          </button>
          <div className="brand" data-tauri-drag-region>
            <div className="brand-mark">
              <span className="brand-dot" />
            </div>
            <div className="brand-text" data-tauri-drag-region>
              <h1>屏幕录制</h1>
              <p>macOS 原生屏幕录制</p>
            </div>
          </div>
        </div>

        <div className="titlebar-right">
          {mode !== "lock" && (
            <div className="segmented tiny mode-switch">
              <button
                type="button"
                className={mode === "record" ? "is-active" : undefined}
                onClick={() => setMode("record")}
              >
                录制
              </button>
              <button
                type="button"
                className={mode === "files" ? "is-active" : undefined}
                onClick={() => setMode("files")}
              >
                已处理文件
              </button>
            </div>
          )}
          {isRecordingActive && (
            <div className={`recording-chip${isPaused ? " is-paused" : ""}`}>
              <span className="recording-dot" />
              <span className="recording-time">
                {formatDuration(status?.durationMs ?? 0)}
              </span>
              <button
                type="button"
                className="chip-stop"
                title="停止录制"
                onClick={() => void api.stopRecording().catch((err) => showError(errorMessage(err)))}
              >
                <Square size={11} fill="currentColor" />
              </button>
            </div>
          )}
          <span className={`status-pill${permission?.screen ? " ok" : " warn"}`}>
            <CheckCircle2 size={13} />
            {permission?.screen ? "屏幕录制已授权" : "等待权限"}
          </span>
        </div>
      </header>

      {permission === null ? (
        <div className="boot-screen">
          <Loader2 size={22} className="spin" />
          <span>正在准备录制引擎…</span>
        </div>
      ) : mode === "files" ? (
        <RecordingList dir={settings.outputDir} onError={showError} />
      ) : mode === "lock" ? (
        <InputLockPanel onError={showError} />
      ) : !permission.screen ? (
        <PermissionGate
          busy={permissionBusy}
          error={permissionError}
          onRequest={() => void requestPermission()}
          onOpenSettings={() => void api.openScreenRecordingSettings()}
        />
      ) : view === "result" && result ? (
        <ResultView
          result={result}
          onReveal={() =>
            void api.revealInFinder(result.path).catch((err) => showError(errorMessage(err)))
          }
          onOpen={() => void api.openFile(result.path).catch((err) => showError(errorMessage(err)))}
          onDelete={deleteResult}
          onRestart={() => void restart()}
        />
      ) : (
        <>
          <main className="workspace">
            <SourceGrid
              displays={sources?.displays ?? []}
              windows={sources?.windows ?? []}
              tab={tab}
              onTabChange={setTab}
              selected={selected}
              onSelect={setSelected}
              loading={loadingSources}
              onRefresh={() => void refreshSources()}
            />
            <SettingsPanel
              settings={settings}
              onChange={setSettings}
              outputDir={settings.outputDir}
              onPickDirectory={() => void pickDirectory()}
              disabled={starting}
              shortcutStop={status?.shortcutStop ?? "CmdOrCtrl+Shift+R"}
              shortcutPause={status?.shortcutPause ?? "CmdOrCtrl+Shift+P"}
            />
          </main>

          <footer className="action-bar">
            <div className="action-summary">
              <span className={`summary-icon${selected ? " ready" : ""}`}>
                {selected?.icon ? (
                  <img src={convertFileSrc(selected.icon)} alt="" />
                ) : selected?.kind === "window" ? (
                  <AppWindow size={16} />
                ) : (
                  <Monitor size={16} />
                )}
              </span>
              <div className="summary-text">
                <span className="summary-label">将录制</span>
                <span className="summary-value">{selectedSummary}</span>
              </div>
            </div>

            <button
              type="button"
              className="record-button"
              onClick={startCountdown}
              disabled={!selected || starting || isRecordingActive}
            >
              <span className="record-button-dot" />
              {starting ? "正在启动…" : "开始录制"}
            </button>
          </footer>
        </>
      )}

      {view === "countdown" && (
        <Countdown
          value={countdown}
          source={selected}
          onCancel={() => {
            setView("setup");
            setCountdown(0);
          }}
        />
      )}

      {error && (
        <div className="toast" role="alert">
          <TriangleAlert size={16} />
          <span>{error}</span>
          <button type="button" onClick={() => setError(null)} title="关闭">
            <X size={14} />
          </button>
        </div>
      )}
    </>
  );
}
