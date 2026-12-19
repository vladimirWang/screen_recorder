import { useEffect, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { Lock, LockOpen, Pause, Play, Square } from "lucide-react";
import { api, errorMessage } from "./lib/api";
import type { InputLockConfig, InputLockStatus, RecordingStatus } from "./lib/types";
import { formatDuration } from "./lib/format";

export function Overlay() {
  const [status, setStatus] = useState<RecordingStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [lockStatus, setLockStatus] = useState<InputLockStatus | null>(null);
  const [lockConfig, setLockConfig] = useState<InputLockConfig | null>(null);
  const [lockBusy, setLockBusy] = useState(false);

  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | undefined;
    let unlistenLock: (() => void) | undefined;

    listen<RecordingStatus>("recorder://status", (event) => {
      setStatus(event.payload);
      setBusy(false);
    }).then((fn) => {
      if (disposed) fn();
      else unlisten = fn;
    });

    listen<InputLockStatus>("input-lock://status", (event) => {
      setLockStatus(event.payload);
      setLockBusy(false);
    }).then((fn) => {
      if (disposed) fn();
      else unlistenLock = fn;
    });

    api
      .getRecordingState()
      .then((snapshot) => {
        if (!disposed) setStatus(snapshot.status);
      })
      .catch(() => undefined);

    api
      .getInputLockConfig()
      .then((config) => {
        if (!disposed) setLockConfig(config);
      })
      .catch(() => undefined);

    api
      .getInputLockStatus()
      .then((next) => {
        if (!disposed) setLockStatus(next);
      })
      .catch(() => undefined);

    return () => {
      disposed = true;
      unlisten?.();
      unlistenLock?.();
    };
  }, []);

  const state = status?.state ?? "starting";
  const paused = state === "paused";
  const stopping = state === "stopping";
  const ready = state === "recording" || paused;
  const duration = status?.durationMs ?? 0;

  const togglePause = async () => {
    if (!ready || busy) return;
    setBusy(true);
    try {
      if (paused) await api.resumeRecording();
      else await api.pauseRecording();
    } catch (err) {
      setError(errorMessage(err));
      setBusy(false);
    }
  };

  const stop = async () => {
    if (busy || stopping) return;
    setBusy(true);
    try {
      await api.stopRecording();
    } catch (err) {
      setError(errorMessage(err));
      setBusy(false);
    }
  };

  const lockActive = lockStatus?.active === true;

  const toggleLock = async () => {
    if (lockBusy) return;
    setLockBusy(true);
    setError(null);
    try {
      if (lockActive) {
        setLockStatus(await api.disableInputLock());
      } else if (lockConfig?.targetBundleId) {
        setLockStatus(
          await api.enableInputLock(lockConfig.targetBundleId, lockConfig.maxSeconds),
        );
      } else {
        setError("请先在「输入锁定」中绑定目标应用");
      }
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setLockBusy(false);
    }
  };

  return (
    <div className="overlay-shell">
      <div className={`overlay-pill${paused ? " is-paused" : ""}`} data-tauri-drag-region>
        <div className="overlay-status" data-tauri-drag-region>
          <span className={`overlay-dot${paused ? " paused" : ""}`} />
          <div className="overlay-text" data-tauri-drag-region>
            <span className="overlay-timer">{formatDuration(duration)}</span>
            <span className="overlay-label">
              {error
                ? error
                : state === "starting"
                  ? "正在准备…"
                  : stopping
                    ? "正在保存…"
                    : paused
                      ? "已暂停"
                      : "屏幕录制中"}
            </span>
          </div>
        </div>

        <div className="overlay-actions">
          <button
            type="button"
            className="overlay-button"
            onClick={() => void togglePause()}
            disabled={!ready || busy || stopping}
            title={paused ? "继续录制" : "暂停录制"}
          >
            {paused ? <Play size={15} fill="currentColor" /> : <Pause size={15} fill="currentColor" />}
          </button>
          <button
            type="button"
            className={`overlay-button lock${lockActive ? " is-active" : ""}`}
            onClick={() => void toggleLock()}
            disabled={lockBusy}
            title={
              lockActive
                ? "解除输入锁定"
                : lockConfig?.targetBundleId
                  ? `锁定输入（${lockConfig.targetName ?? lockConfig.targetBundleId}）`
                  : "请先在输入锁定中绑定目标应用"
            }
          >
            {lockActive ? <Lock size={14} /> : <LockOpen size={14} />}
          </button>
          <button
            type="button"
            className="overlay-button stop"
            onClick={() => void stop()}
            disabled={busy || stopping}
            title="停止录制"
          >
            <Square size={13} fill="currentColor" />
          </button>
        </div>
      </div>
    </div>
  );
}
