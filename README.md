# Lumen Recorder

一个使用 **Tauri 2 + React 19 + Swift（ScreenCaptureKit）** 构建的 macOS 原生屏幕录制桌面应用。

界面参考了现代录屏工具的交互：打开即可看到屏幕/窗口的实时缩略图，选好画质与声音后一键开始录制；录制期间主窗口自动隐藏，屏幕顶部悬浮一条极简控制条，可随时暂停、继续或停止。录制完成后直接在应用内预览并保存。

## 界面预览

| 选择录制内容 | 录制中的悬浮控制条 |
| --- | --- |
| ![setup](docs/screenshots/setup.jpg) | ![overlay](docs/screenshots/overlay.png) |

![result](docs/screenshots/result.jpg)

## 功能

- **屏幕 / 窗口录制**：列出所有显示器与可见应用窗口，并生成实时缩略图。
- **原生画质**：基于 Apple ScreenCaptureKit 采集，AVAssetWriter 硬件编码 H.264 MP4，可选 30 / 60 fps、原始 / 1080p / 720p 分辨率、轻量 / 标准 / 高清三档码率。
- **系统声音**：录制电脑正在播放的声音（AAC 48 kHz 立体声），可在设置中关闭。
- **鼠标指针**：可选择是否把光标录进画面。
- **暂停 / 继续**：暂停期间时间轴会被裁掉，成片没有卡顿空档。
- **悬浮控制条**：录制时主窗口隐藏，顶部显示计时与控制按钮；控制条不会出现在录制画面里。
- **全局快捷键**：`⌘⇧R` 停止，`⌘⇧P` 暂停 / 继续。
- **即时预览**：完成后应用内直接播放成片，可一键在 Finder 中显示、用默认播放器打开或删除。
- **倒计时**：0 / 1 / 3 秒可选，录制前留出准备时间。

## 系统要求

- macOS 14.0+（ScreenCaptureKit 截图 API 与系统声音采集）
- Xcode Command Line Tools（用于编译 Swift 采集引擎）：`xcode-select --install`
- Node.js 20+ / npm
- Rust stable（`cargo`、`rustc`）

## 快速开始

```bash
npm install
npm run tauri dev
```

> 仓库内的 `.cargo/config.toml` 把 crates.io 指向清华镜像，用于本机默认源不可用的环境；
> 如果你的网络可以直接访问 crates.io，可以删除该文件。

首次运行会编译 Swift 采集引擎（由 `src-tauri/build.rs` 自动调用 `xcrun swiftc`）。

首次启动时 macOS 会请求「屏幕录制」权限：

1. 允许 Lumen Recorder 录制屏幕。
2. 如果授权后仍提示未授权，请完全退出应用再重新打开（TCC 权限在进程启动时缓存）。
3. 也可以在「系统设置 → 隐私与安全性 → 屏幕录制」中手动开启。

构建可分发应用：

```bash
npm run tauri build
# 产物：src-tauri/target/release/bundle/macos/Lumen Recorder.app

# 需要 DMG 安装包时（某些沙盒/CI 环境不允许 hdiutil 创建镜像）：
npm run tauri build -- --bundles dmg
```

构建产物使用 ad-hoc 签名。若要分发给其他 Mac，建议使用 Apple Developer ID 完成签名与公证；
本地若被 Gatekeeper 拦截，可右键「打开」或执行
`xattr -dr com.apple.quarantine "Lumen Recorder.app"`。

## 使用

1. 在左侧选择「显示器」或「应用窗口」，点击缩略图选中录制目标。
2. 在右侧调整画质、帧率、分辨率、系统声音、鼠标指针、倒计时和保存位置。
3. 点击「开始录制」。倒计时结束后主窗口自动隐藏，顶部出现控制条。
4. 使用控制条或全局快捷键暂停 / 停止；停止后应用自动回到前台并打开预览页。

默认保存位置为 `~/Movies/Lumen Recorder/`。

## 架构

```
┌──────────────────────────────┐
│  React 19 + TypeScript UI    │  主窗口（选择源 / 设置 / 结果预览）
│  悬浮控制条 overlay.html      │  独立透明置顶窗口
└──────────────┬───────────────┘
               │ Tauri IPC / events
┌──────────────▼───────────────┐
│  Rust (src-tauri/recorder.rs)│  会话状态、sidecar 进程、窗口与快捷键、事件广播
└──────────────┬───────────────┘
               │ stdin/stdout JSON lines
┌──────────────▼───────────────┐
│  Swift helper (ScreenCaptureKit) │
│  SCStream → AVAssetWriter → MP4  │
└──────────────────────────────┘
```

- `src-tauri/helper/sc_recorder.swift`：原生采集引擎。`list` 枚举显示器/窗口并生成缩略图（`SCScreenshotManager`），`record` 用 `SCStream` 采集 BGRA 视频帧与 48 kHz 系统音频，交给 `AVAssetWriter` 实时编码为 H.264/AAC MP4；`check` 检查屏幕录制权限。
- `src-tauri/build.rs`：`tauri dev/build` 时自动用 `xcrun swiftc` 把 helper 编译成带目标三元组后缀的 sidecar 二进制，无需手动构建。
- `src-tauri/src/recorder.rs`：管理 sidecar 会话，解析 helper 的 JSON 行事件并转发成 `recorder://status` 事件；负责隐藏主窗口、显示悬浮控制条、注册全局快捷键、在结束时恢复窗口并关闭应用内预览所需的 asset 权限。
- 主窗口在开始录制后由 Rust 隐藏；采集层通过进程 PID / Bundle ID 排除 Lumen 自己的窗口，所以悬浮控制条不会出现在成片里。
- 暂停通过移动采样时间戳实现：恢复后所有 PTS 减去暂停期间的媒体时长，成片时间轴连续。

## 目录结构

```
├── index.html              主窗口入口
├── overlay.html            悬浮控制条入口
├── src/                    React 前端
│   ├── App.tsx             主流程（选源 → 倒计时 → 录制 → 结果）
│   ├── Overlay.tsx         控制条
│   ├── components/         源选择、设置、倒计时、权限、结果页
│   ├── lib/                类型、IPC 封装、格式化
│   └── styles.css          设计系统与全部样式
├── docs/screenshots/         README 界面截图
└── src-tauri/
    ├── src/recorder.rs     sidecar 与录制会话
    ├── helper/sc_recorder.swift
    ├── build.rs            Swift sidecar 自动编译
    ├── tauri.conf.json
    └── capabilities/default.json
```

## 常见问题

**提示「找不到屏幕捕获引擎」**：确认已安装 Xcode Command Line Tools，然后 `cargo clean -p lumen-recorder` 重新构建，构建日志中会显示 Swift 编译错误。

**录制出来没有声音**：系统声音依赖 ScreenCaptureKit 的音频采集。首次录制时 macOS 可能单独请求「音频录制」权限，请在系统设置中允许后重试。

**窗口录制失败**：窗口在录制前被关闭或最小化会导致采集失败，重新选择窗口即可。

**磁盘空间**：Swift 与 Rust 构建缓存较大，开发时可定期清理 `src-tauri/target`。

## 开发调试

- `LUMEN_SMOKE_TEST=1 npm run tauri dev`：启动后自动录制 5 秒并打印结果、退出，用于在没有点击操作的环境里回归完整链路（仅 debug 构建）。
- `LUMEN_CACHE_DIR` / `LUMEN_OUTPUT_DIR`：覆盖缩略图缓存目录与默认保存目录，便于在沙盒或 CI 环境测试。
- 采集引擎可以单独运行调试：

```bash
# 列出可录制内容 + 缩略图
# Apple Silicon 为 arm64 后缀，Intel 为 x86_64
src-tauri/binaries/sc_recorder-aarch64-apple-darwin list --thumbs /tmp/lumen-thumbs

# 录制 5 秒（需要保持 stdin 打开；--duration 也可自动停止）
sleep 8 | src-tauri/binaries/sc_recorder-aarch64-apple-darwin record \
  --out /tmp/demo.mp4 --display 1 --fps 30 --duration 5
```

## 已知限制

- 仅支持 macOS（Windows / Linux 需要替换采集层）。
- 暂不支持麦克风混音，仅录制系统声音。
- 暂不支持在画面上自选矩形区域录制；可选择应用窗口替代。
- 输出固定为 MP4（H.264 + AAC）。
- H.264 编码在单边超过 4096 px 时会自动等比缩放，以兼容硬件编码器。
- 窗口尺寸在录制过程中变化时，输出画幅固定为开始时的尺寸。
