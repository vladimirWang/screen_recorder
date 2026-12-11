import { useEffect, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { Pause, Play, Square } from "lucide-react";
import { api, errorMessage } from "./lib/api";
import type { RecordingStatus } from "./lib/types";
import { formatDuration } from "./lib/format";

export function Overlay() {
  const [status, setStatus] = useState<RecordingStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | undefined;

    listen<RecordingStatus>("recorder://status", (event) => {
      setStatus(event.payload);
      setBusy(false);
    }).then((fn) => {
      if (disposed) fn();
      else unlisten = fn;
    });

    api
      .getRecordingState()
      .then((snapshot) => {
        if (!disposed) setStatus(snapshot.status);
      })
      .catch(() => undefined);

    return () => {
      disposed = true;
      unlisten?.();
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
