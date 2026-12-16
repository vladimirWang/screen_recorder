import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { api, errorMessage } from "../lib/api";
import type { InputLockConfig, InputLockStatus, RunningApp } from "../lib/types";
import { Lock, RefreshCw, Shield, TriangleAlert, Unlock } from "lucide-react";

const DEFAULT_MAX_MINUTES = 30;
const EVENT_NAME = "input-lock://status";

type OptionKey = "hideDock" | "blockKeyboard" | "singleFingerOnly";

const LOCK_OPTIONS: { key: OptionKey; label: string; hint: string }[] = [
  { key: "hideDock", label: "隐藏 Dock", hint: "底部程序坞自动隐藏且点击无效" },
  { key: "blockKeyboard", label: "禁用键盘", hint: "所有按键失效（⌘Q 退出除外）" },
  {
    key: "singleFingerOnly",
    label: "仅允许触摸板单指",
    hint: "保留单指移动、点击与拖拽画圈，拦截滚动 / 捏合 / 右键",
  },
];

function statusText(status: InputLockStatus | null): string {
  if (!status) return "正在读取状态…";
  if (status.active) return "输入已锁定";
  switch (status.reason) {
    case "needs_accessibility":
      return "需要先授予辅助功能权限";
    case "target_not_running":
      return "目标应用未运行，未锁定";
    case "timeout":
      return "已到达最长禁用时间，输入已自动恢复";
    case "switch_off":
      return "开关已关闭";
    case "sidecar_terminated":
      return "锁定进程已退出，输入已恢复";
    default:
      return status.reason || "未启用";
  }
}

export function InputLockPanel({ onError }: { onError: (message: string) => void }) {
  const [config, setConfig] = useState<InputLockConfig>({
    targetBundleId: null,
    targetName: null,
    maxSeconds: DEFAULT_MAX_MINUTES * 60,
    hideDock: true,
    blockKeyboard: true,
    singleFingerOnly: true,
  });
  const [status, setStatus] = useState<InputLockStatus | null>(null);
  const [apps, setApps] = useState<RunningApp[]>([]);
  const [maxMinutes, setMaxMinutes] = useState<number>(DEFAULT_MAX_MINUTES);
  const [loadingApps, setLoadingApps] = useState(false);
  const [busy, setBusy] = useState(false);
  const [query, setQuery] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const composingRef = useRef(false);
  const recheckingRef = useRef(false);
  // null = not yet checked; true/false = whether the MAIN app process is
  // trusted for accessibility (authoritative — System Settings authorizes the
  // main executable, not the sidecar).
  const [mainTrusted, setMainTrusted] = useState<boolean | null>(null);

  const checkMainTrust = useCallback(async () => {
    try {
      setMainTrusted(await api.checkAccessibilityTrust());
    } catch (err) {
      onError(errorMessage(err));
    }
  }, [onError]);

  useEffect(() => {
    let unlisten: UnlistenFn | undefined;
    (async () => {
      try {
        const [cfg, st] = await Promise.all([
          api.getInputLockConfig(),
          api.getInputLockStatus(),
        ]);
        setConfig(cfg);
        setStatus(st);
        setMaxMinutes(Math.max(1, Math.round(cfg.maxSeconds / 60)) || DEFAULT_MAX_MINUTES);
        void checkMainTrust();
      } catch (err) {
        onError(errorMessage(err));
      }
      unlisten = await listen<InputLockStatus>(EVENT_NAME, (event) => {
        setStatus(event.payload);
      });
    })();
    return () => {
      unlisten?.();
    };
  }, [onError, checkMainTrust]);

  const refreshApps = useCallback(async () => {
    setLoadingApps(true);
    try {
      setApps(await api.listRunningApps());
    } catch (err) {
      onError(errorMessage(err));
    } finally {
      setLoadingApps(false);
    }
  }, [onError]);

  useEffect(() => {
    void refreshApps();
  }, [refreshApps]);

  // Debounce the search query so filtering doesn't run on every keystroke.
  // While an IME is composing (Chinese/Japanese input) we hold off, then
  // commit immediately on compositionend (handled in the input handlers).
  useEffect(() => {
    if (composingRef.current) return;
    const timer = window.setTimeout(() => setDebouncedQuery(query), 250);
    return () => window.clearTimeout(timer);
  }, [query]);

  const filteredApps = useMemo(() => {
    const q = debouncedQuery.trim().toLowerCase();
    const list = q
      ? apps.filter(
          (app) =>
            app.name.toLowerCase().includes(q) ||
            app.bundleId.toLowerCase().includes(q),
        )
      : apps;
    return [...list].sort((a, b) => {
      if (a.running !== b.running) return a.running ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
  }, [apps, debouncedQuery]);

  // Cap rendered rows to keep the list responsive; the user narrows by typing.
  const visibleApps = filteredApps.slice(0, 80);

  const persistConfig = useCallback(
    async (next: InputLockConfig) => {
      try {
        const saved = await api.setInputLockConfig(
          next.targetBundleId,
          next.targetName,
          next.maxSeconds,
          next.hideDock,
          next.blockKeyboard,
          next.singleFingerOnly,
        );
        setConfig(saved);
      } catch (err) {
        onError(errorMessage(err));
      }
    },
    [onError],
  );

  const toggleOption = useCallback(
    (key: OptionKey) => {
      const next = { ...config, [key]: !config[key] };
      setConfig(next);
      void persistConfig(next);
    },
    [config, persistConfig],
  );

  const pickTarget = useCallback(
    (bundleId: string) => {
      const app = apps.find((item) => item.bundleId === bundleId);
      if (!app) return;
      const next = { ...config, targetBundleId: app.bundleId, targetName: app.name };
      setConfig(next);
      void persistConfig(next);
    },
    [apps, config, persistConfig],
  );

  const onMaxMinutesChange = useCallback(
    (value: number) => {
      const clamped = Math.min(720, Math.max(1, value || 1));
      setMaxMinutes(clamped);
      const next = { ...config, maxSeconds: clamped * 60 };
      setConfig(next);
      void persistConfig(next);
    },
    [config, persistConfig],
  );

  const toggle = useCallback(async () => {
    setBusy(true);
    try {
      if (status?.active) {
        await api.disableInputLock();
      } else {
        if (!config.targetBundleId) {
          onError("请先选择要控制的目标应用");
          return;
        }
        const secs = Math.max(60, maxMinutes * 60);
        await api.setInputLockConfig(
          config.targetBundleId,
          config.targetName,
          secs,
          config.hideDock,
          config.blockKeyboard,
          config.singleFingerOnly,
        );
        await api.enableInputLock(config.targetBundleId, secs);
      }
    } catch (err) {
      onError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }, [status, config, maxMinutes, onError]);

  const recheckAccessibility = useCallback(async () => {
    if (recheckingRef.current) return;
    recheckingRef.current = true;
    try {
      const [st] = await Promise.all([
        api.recheckInputLockAccessibility(),
        checkMainTrust(),
      ]);
      setStatus(st);
    } catch (err) {
      onError(errorMessage(err));
    } finally {
      recheckingRef.current = false;
    }
  }, [onError, checkMainTrust]);

  // Auto re-check accessibility when the window regains focus — the user has
  // likely just toggled the permission in System Settings and switched back.
  // A running sidecar process does not get live trust updates from macOS, so
  // we restart it to re-evaluate AXIsProcessTrusted().
  useEffect(() => {
    let unlisten: (() => void) | undefined;
    (async () => {
      unlisten = await getCurrentWindow().onFocusChanged(({ payload }) => {
        if (!payload) return;
        if ((status?.needsAccessibility || mainTrusted === false) && !status?.active) {
          void recheckAccessibility();
        }
      });
    })();
    return () => unlisten?.();
  }, [status?.needsAccessibility, status?.active, mainTrusted, recheckAccessibility]);

  const canToggle = useMemo(
    () =>
      !busy &&
      Boolean(config.targetBundleId) &&
      !status?.needsAccessibility &&
      mainTrusted !== false,
    [busy, config.targetBundleId, status, mainTrusted],
  );

  const statusClass = status?.active
    ? "active"
    : status?.needsAccessibility || mainTrusted === false
      ? "warn"
      : "idle";

  // Distinguish the two failure layers so the user gets actionable guidance:
  //   - mainTrusted === false : System Settings hasn't actually authorized the
  //     current binary (stale cdhash from a rebuild) → remove & re-add + restart.
  //   - mainTrusted true but sidecar needsAccessibility : the child process did
  //     not inherit trust → restart the app.
  const accessWarn = status?.needsAccessibility || mainTrusted === false;
  let accessMessage =
    "需要先在「系统设置 → 隐私与安全性 → 辅助功能」中允许 Lumen Recorder。";
  if (mainTrusted === false) {
    accessMessage =
      "主程序未获得辅助功能授权：系统设置里的开关可能仍绑定在旧版本上（每次重新构建签名都会变化）。请在辅助功能列表中移除 Lumen Recorder（选中后点 −），重新打开开关，然后彻底退出（⌘Q）并重新打开 App。";
  } else if (status?.needsAccessibility) {
    accessMessage =
      "主程序已获授权，但锁定子进程未继承到权限。请彻底退出（⌘Q）并重新打开 App；若重启后仍不行，点「重新检测」。";
  }

  return (
    <div className="lock-view">
      <div className="input-lock-panel panel">
        <div className="il-header">
          <span className="il-icon">
            <Shield size={20} />
          </span>
          <div className="il-title">
            <h2>输入锁定</h2>
            <p>孩子上网课时防止乱动键盘与触摸板</p>
          </div>
        </div>

        <div className={`il-status ${statusClass}`}>
          {status?.active ? (
            <Lock size={14} />
          ) : status?.needsAccessibility ? (
            <TriangleAlert size={14} />
          ) : (
            <Unlock size={14} />
          )}
          <span>{statusText(status)}</span>
          {status?.targetName && (
            <span className="il-status-target">目标：{status.targetName}</span>
          )}
        </div>

        <div className="il-field">
          <label htmlFor="il-search">目标应用</label>
          <div className="il-search-row">
            <input
              id="il-search"
              type="text"
              className="il-search-input"
              placeholder="搜索应用名称，例如 51云教室"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onCompositionStart={() => {
                composingRef.current = true;
              }}
              onCompositionEnd={(e) => {
                composingRef.current = false;
                const value = e.currentTarget.value;
                setQuery(value);
                setDebouncedQuery(value);
              }}
              disabled={busy}
            />
            <button
              type="button"
              className="il-refresh"
              onClick={() => void refreshApps()}
              disabled={loadingApps}
              title="刷新应用列表"
            >
              <RefreshCw size={14} className={loadingApps ? "spin" : undefined} />
            </button>
          </div>

          {config.targetBundleId && (
            <p className="il-selected">
              已选择：{config.targetName ?? config.targetBundleId}
            </p>
          )}

          <div className="il-app-list">
            {visibleApps.length === 0 ? (
              <p className="il-empty">
                {loadingApps ? "正在加载应用列表…" : "未找到匹配应用，试试刷新列表"}
              </p>
            ) : (
              visibleApps.map((app) => (
                <button
                  key={app.bundleId}
                  type="button"
                  className={`il-app-item${
                    app.bundleId === config.targetBundleId ? " selected" : ""
                  }`}
                  onClick={() => pickTarget(app.bundleId)}
                >
                  <span className="il-app-name">{app.name}</span>
                  <span className="il-app-meta">
                    {app.running ? "运行中" : app.bundleId}
                  </span>
                </button>
              ))
            )}
            {filteredApps.length > visibleApps.length && (
              <p className="il-more">
                还有 {filteredApps.length - visibleApps.length} 个，请输入更精确的关键词
              </p>
            )}
          </div>

          <p className="il-hint">
            可搜索已安装但未运行的应用；目标运行中且开关开启时，按下方选择的范围锁定。
          </p>
        </div>

        <div className="il-field">
          <label htmlFor="il-max">最长禁用时间（分钟）</label>
          <input
            id="il-max"
            type="number"
            min={1}
            max={720}
            value={maxMinutes}
            onChange={(e) => onMaxMinutesChange(Number(e.target.value))}
            disabled={busy}
          />
          <p className="il-hint">到达设定时长后自动恢复输入，最长 720 分钟。</p>
        </div>

        <div className="il-field">
          <label>锁定范围</label>
          <div className="il-options">
            {LOCK_OPTIONS.map((option) => (
              <label key={option.key} className="il-option">
                <input
                  type="checkbox"
                  checked={config[option.key]}
                  disabled={busy || Boolean(status?.active)}
                  onChange={() => toggleOption(option.key)}
                />
                <span className="il-option-text">
                  <span className="il-option-label">{option.label}</span>
                  <span className="il-option-hint">{option.hint}</span>
                </span>
              </label>
            ))}
          </div>
          <p className="il-hint">
            {status?.active
              ? "锁定中无法修改，解除锁定后可重新选择。"
              : "可任意组合；至少选择一项，否则锁定没有实际效果。"}
          </p>
        </div>

        {accessWarn && (
          <div className="il-access">
            <TriangleAlert size={14} />
            <span>{accessMessage}</span>
            <p className="il-access-debug">
              主程序授权：
              {mainTrusted === null ? "检测中" : mainTrusted ? "已授权" : "未授权"}
              {" · "}
              锁定进程 tap：{status?.tapCreated ? "已创建" : "未创建"}
            </p>
            <button
              type="button"
              className="il-btn"
              onClick={() =>
                void api.openAccessibilitySettings().catch((err) => onError(errorMessage(err)))
              }
            >
              打开设置
            </button>
            <button
              type="button"
              className="il-btn"
              onClick={() => void recheckAccessibility()}
              disabled={recheckingRef.current}
            >
              重新检测
            </button>
          </div>
        )}

        <button
          type="button"
          className={`il-toggle${status?.active ? " on" : ""}`}
          disabled={!canToggle}
          onClick={() => void toggle()}
        >
          {status?.active ? <Unlock size={16} /> : <Lock size={16} />}
          {busy ? "处理中…" : status?.active ? "解除锁定" : "启用输入锁定"}
        </button>

        <p className="il-note">
          {status?.active
            ? `当前已生效：${[
                status.hideDock ? "Dock 隐藏" : null,
                status.blockKeyboard ? "键盘禁用" : null,
                status.singleFingerOnly ? "触摸板仅单指" : null,
              ]
                .filter(Boolean)
                .join(" · ") || "未选择任何限制项"}。随时按 ⌘Q 退出软件即可立即恢复输入。关机或重启后锁定失效。`
            : "锁定期间按上方勾选项生效。随时按 ⌘Q 退出软件即可立即恢复输入。关机或重启后锁定失效。"}
        </p>
      </div>
    </div>
  );
}
