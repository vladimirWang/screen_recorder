import { ArrowRight, Clapperboard, Images, Lock, Video } from "lucide-react";

interface HomeProps {
  onOpen: (
    tool: "recorder" | "media" | "editor",
    mode?: "record" | "files" | "lock",
  ) => void;
}

export function Home({ onOpen }: HomeProps) {
  return (
    <>
      <header className="titlebar" data-tauri-drag-region>
        <div className="brand" data-tauri-drag-region>
          <div className="brand-mark">
            <span className="brand-dot" />
          </div>
          <div className="brand-text" data-tauri-drag-region>
            <h1>Lumen Recorder</h1>
            <p>录制屏幕 · 整理图片视频</p>
          </div>
        </div>
        <div className="titlebar-right">
          <span className="status-pill ok">本机处理，不上传</span>
        </div>
      </header>

      <main className="home">
        <div className="home-head">
          <h2>要做什么？</h2>
          <p>选择下面一个工具开始。</p>
        </div>

        <div className="home-grid">
          <button type="button" className="tool-card" onClick={() => onOpen("recorder")}>
            <span className="tool-icon tool-icon-record">
              <Video size={24} />
            </span>
            <span className="tool-body">
              <span className="tool-title">屏幕录制</span>
              <span className="tool-desc">
                录制显示器或单个窗口，支持系统声音、暂停与即时预览。
              </span>
            </span>
            <span className="tool-cta">
              开始录制
              <ArrowRight size={14} />
            </span>
          </button>

          <button type="button" className="tool-card" onClick={() => onOpen("media")}>
            <span className="tool-icon tool-icon-media">
              <Images size={24} />
            </span>
            <span className="tool-body">
              <span className="tool-title">重复图片视频筛选</span>
              <span className="tool-desc">
                递归扫描整个文件夹，找出内容完全相同的图片与视频。
              </span>
            </span>
            <span className="tool-cta">
              查找重复
              <ArrowRight size={14} />
            </span>
          </button>

          <button type="button" className="tool-card" onClick={() => onOpen("editor")}>
            <span className="tool-icon tool-icon-edit">
              <Clapperboard size={24} />
            </span>
            <span className="tool-body">
              <span className="tool-title">视频编辑</span>
              <span className="tool-desc">
                选择本机视频，用 H.265 重新编码成 mp4，明显减小体积。
              </span>
            </span>
            <span className="tool-cta">
              开始压缩
              <ArrowRight size={14} />
            </span>
          </button>

          <button
            type="button"
            className="tool-card"
            onClick={() => onOpen("recorder", "lock")}
          >
            <span className="tool-icon tool-icon-lock">
              <Lock size={24} />
            </span>
            <span className="tool-body">
              <span className="tool-title">输入锁定</span>
              <span className="tool-desc">
                孩子上网课时禁用键盘与触摸板手势，仅保留单指移动、点击与拖拽。
              </span>
            </span>
            <span className="tool-cta">
              前往设置
              <ArrowRight size={14} />
            </span>
          </button>
        </div>
      </main>
    </>
  );
}
