import { ExternalLink, LockKeyhole, MonitorCheck, RefreshCw, ShieldAlert } from "lucide-react";

interface PermissionGateProps {
  busy: boolean;
  error: string | null;
  onRequest: () => void;
  onOpenSettings: () => void;
}

export function PermissionGate({ busy, error, onRequest, onOpenSettings }: PermissionGateProps) {
  return (
    <div className="permission-gate">
      <div className="permission-card">
        <div className="permission-icon">
          <ShieldAlert size={30} />
        </div>
        <h1>需要屏幕录制权限</h1>
        <p className="permission-lead">
          Lumen 使用 macOS 原生的 ScreenCaptureKit 直接录制屏幕，
          不会上传任何画面。授权一次即可开始录制。
        </p>

        <ol className="permission-steps">
          <li>
            <span className="step-index">1</span>
            点击下方「请求屏幕录制权限」，在系统弹窗中允许。
          </li>
          <li>
            <span className="step-index">2</span>
            若未出现弹窗，请在「系统设置 → 隐私与安全性 → 屏幕录制」中打开
            Lumen Recorder。
          </li>
          <li>
            <span className="step-index">3</span>
            返回本窗口点击「重新检查」，即可选择录制内容。
          </li>
        </ol>

        {error && (
          <div className="permission-error">
            <span>{error}</span>
          </div>
        )}

        <div className="permission-actions">
          <button type="button" className="primary-button" onClick={onRequest} disabled={busy}>
            {busy ? <RefreshCw size={16} className="spin" /> : <MonitorCheck size={16} />}
            {busy ? "正在检查权限…" : "请求屏幕录制权限"}
          </button>
          <button type="button" className="secondary-button" onClick={onOpenSettings}>
            <ExternalLink size={15} />
            打开系统设置
          </button>
        </div>

        <div className="permission-foot">
          <LockKeyhole size={13} />
          全部处理都在本机完成，录制文件只保存在你选择的文件夹。
        </div>
      </div>
    </div>
  );
}
