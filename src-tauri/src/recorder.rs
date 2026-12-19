use std::collections::HashMap;
use std::io::Write;
use std::path::PathBuf;
use std::sync::Mutex;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, PhysicalPosition, WebviewUrl, WebviewWindowBuilder};

use tauri_plugin_shell::process::{CommandChild, CommandEvent};
use tauri_plugin_shell::ShellExt;

pub const OVERLAY_SIZE: (f64, f64) = (372.0, 68.0);
pub const STOP_SHORTCUT: &str = "CmdOrCtrl+Shift+R";
pub const PAUSE_SHORTCUT: &str = "CmdOrCtrl+Shift+P";

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RecordingStatus {
    pub state: String,
    pub duration_ms: u64,
    pub frames: u64,
    pub bytes: u64,
    pub estimated_bytes: u64,
    pub width: Option<u32>,
    pub height: Option<u32>,
    pub fps: Option<u32>,
    pub audio: Option<bool>,
    pub path: Option<String>,
    pub error: Option<String>,
    pub started_at: Option<String>,
    pub shortcut_stop: String,
    pub shortcut_pause: String,
}

impl Default for RecordingStatus {
    fn default() -> Self {
        Self {
            state: "idle".into(),
            duration_ms: 0,
            frames: 0,
            bytes: 0,
            estimated_bytes: 0,
            width: None,
            height: None,
            fps: None,
            audio: None,
            path: None,
            error: None,
            started_at: None,
            shortcut_stop: STOP_SHORTCUT.into(),
            shortcut_pause: PAUSE_SHORTCUT.into(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecordingResult {
    pub path: String,
    pub duration_ms: u64,
    pub bytes: u64,
    pub width: Option<u32>,
    pub height: Option<u32>,
    pub fps: Option<u32>,
    pub audio: bool,
    pub created_at: String,
}

#[derive(Default)]
pub struct Inner {
    pub child: Option<CommandChild>,
    pub status: RecordingStatus,
    pub last: Option<RecordingResult>,
    pub shortcuts_active: bool,
}

#[derive(Default)]
pub struct RecorderState(pub Mutex<Inner>);

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StartRequest {
    pub source_kind: String,
    pub source_id: u32,
    pub output_dir: String,
    pub fps: u32,
    pub max_height: u32,
    pub quality: String,
    #[serde(default)]
    pub codec: Option<String>,
    pub audio: bool,
    pub cursor: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PermissionState {
    pub screen: bool,
    pub platform: String,
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

async fn run_helper(app: &AppHandle, args: Vec<String>) -> Result<String, String> {
    let output = app
        .shell()
        .sidecar("sc_recorder")
        .map_err(|error| format!("找不到屏幕捕获引擎：{error}"))?
        .args(args)
        .output()
        .await
        .map_err(|error| format!("屏幕捕获引擎启动失败：{error}"))?;

    let stdout = String::from_utf8_lossy(&output.stdout).to_string();
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        let message = stdout
            .lines()
            .rev()
            .find_map(|line| serde_json::from_str::<serde_json::Value>(line).ok())
            .and_then(|value| value["message"].as_str().map(str::to_string))
            .or_else(|| {
                stderr
                    .lines()
                    .last()
                    .map(str::to_string)
                    .filter(|line| !line.trim().is_empty())
            })
            .unwrap_or_else(|| "未知错误".into());
        return Err(message);
    }
    Ok(stdout)
}

fn emit_status(app: &AppHandle) {
    let status = {
        let state = app.state::<RecorderState>();
        let inner = state.0.lock().unwrap();
        inner.status.clone()
    };
    let _ = app.emit("recorder://status", status);
}

fn ensure_overlay(app: &AppHandle) -> tauri::Result<tauri::WebviewWindow> {
    if let Some(window) = app.get_webview_window("overlay") {
        return Ok(window);
    }
    let window = WebviewWindowBuilder::new(app, "overlay", WebviewUrl::App("overlay.html".into()))
        .title("Lumen Recorder Controls")
        .inner_size(OVERLAY_SIZE.0, OVERLAY_SIZE.1)
        .decorations(false)
        .transparent(true)
        .shadow(false)
        .always_on_top(true)
        .skip_taskbar(true)
        .resizable(false)
        .maximizable(false)
        .minimizable(false)
        .focused(false)
        .visible(false)
        .build()?;

    let _ = window.set_visible_on_all_workspaces(true);

    if let Ok(Some(monitor)) = window.current_monitor().or_else(|_| app.primary_monitor()) {
        let scale = monitor.scale_factor();
        let size = monitor.size();
        let width_physical = OVERLAY_SIZE.0 * scale;
        let x = (size.width as f64 - width_physical) / 2.0;
        let y = 26.0 * scale;
        let _ = window.set_position(PhysicalPosition::new(x as i32, y as i32));
    }
    Ok(window)
}

fn show_recording_ui(app: &AppHandle) {
    // 录制期间主窗口保持可见：隐藏后 App 会进入「没有任何窗口」的状态，
    // 从 Dock / 访达唤醒时无法回到界面（也就无法去开输入锁定）。
    // 录制本身不会拍到本程序窗口（start_recording 里已按 bundle 排除）。
    if let Ok(overlay) = ensure_overlay(app) {
        let _ = overlay.show();
    }
}

fn restore_main_ui(app: &AppHandle) {
    if let Some(overlay) = app.get_webview_window("overlay") {
        let _ = overlay.hide();
    }
    if let Some(main) = app.get_webview_window("main") {
        let _ = main.show();
        let _ = main.set_focus();
    }
}

fn register_shortcuts(app: &AppHandle) {
    use tauri_plugin_global_shortcut::{Code, GlobalShortcutExt, Modifiers, Shortcut};
    let handler = app.global_shortcut();
    let _ = handler.unregister_all();
    let stop = Shortcut::new(Some(Modifiers::SUPER | Modifiers::SHIFT), Code::KeyR);
    let pause = Shortcut::new(Some(Modifiers::SUPER | Modifiers::SHIFT), Code::KeyP);
    let _ = handler.register(stop);
    let _ = handler.register(pause);
    let state = app.state::<RecorderState>();
    state.0.lock().unwrap().shortcuts_active = true;
}

fn unregister_shortcuts(app: &AppHandle) {
    use tauri_plugin_global_shortcut::GlobalShortcutExt;
    let _ = app.global_shortcut().unregister_all();
    let state = app.state::<RecorderState>();
    state.0.lock().unwrap().shortcuts_active = false;
}

fn as_u64(value: &serde_json::Value) -> u64 {
    value.as_u64().unwrap_or(0)
}

fn as_opt_u32(value: &serde_json::Value) -> Option<u32> {
    value.as_u64().map(|number| number as u32)
}

fn handle_line(app: &AppHandle, line: &str, output_path: &str) {
    let Ok(value) = serde_json::from_str::<serde_json::Value>(line) else {
        return;
    };
    let event = value["event"].as_str().unwrap_or_default();
    let state = app.state::<RecorderState>();
    let mut inner = state.0.lock().unwrap();

    match event {
        "ready" => {
            inner.status.state = "recording".into();
            inner.status.width = as_opt_u32(&value["width"]);
            inner.status.height = as_opt_u32(&value["height"]);
            inner.status.fps = as_opt_u32(&value["fps"]);
            inner.status.audio = value["audio"].as_bool();
            inner.status.started_at = value["startedAt"].as_str().map(str::to_string);
            inner.status.error = None;
        }
        "tick" => {
            inner.status.duration_ms = as_u64(&value["durationMs"]);
            inner.status.frames = as_u64(&value["frames"]);
            inner.status.bytes = as_u64(&value["bytes"]);
            inner.status.estimated_bytes = as_u64(&value["estimatedBytes"]);
            inner.status.state = if value["paused"].as_bool().unwrap_or(false) {
                "paused".into()
            } else {
                "recording".into()
            };
        }
        "paused" => inner.status.state = "paused".into(),
        "resumed" => inner.status.state = "recording".into(),
        "stopped" => {
            let path = value["path"]
                .as_str()
                .map(str::to_string)
                .unwrap_or_else(|| output_path.to_string());
            let duration_ms = as_u64(&value["durationMs"]);
            let bytes = as_u64(&value["bytes"]);
            inner.status.state = "finished".into();
            inner.status.path = Some(path.clone());
            inner.status.duration_ms = duration_ms;
            inner.status.bytes = bytes;
            inner.status.estimated_bytes = bytes;
            inner.status.error = None;
            inner.child = None;
            inner.last = Some(RecordingResult {
                path: path.clone(),
                duration_ms,
                bytes,
                width: inner.status.width,
                height: inner.status.height,
                fps: inner.status.fps,
                audio: inner.status.audio.unwrap_or(true),
                created_at: chrono::Local::now().to_rfc3339(),
            });
            drop(inner);
            append_history(
                app,
                &RecordingHistoryEntry {
                    path,
                    status: "ok".into(),
                    finished_ms: now_ms(),
                    duration_ms,
                    bytes,
                    error: None,
                },
            );
            unregister_shortcuts(app);
            restore_main_ui(app);
            emit_status(app);
            return;
        }
        "error" => {
            inner.status.state = "error".into();
            inner.status.error = value["message"].as_str().map(str::to_string);
            let path = inner.status.path.clone();
            let message = inner.status.error.clone();
            let duration_ms = inner.status.duration_ms;
            let bytes = inner.status.bytes;
            inner.child = None;
            drop(inner);
            if let Some(path) = path {
                append_history(
                    app,
                    &RecordingHistoryEntry {
                        path,
                        status: "failed".into(),
                        finished_ms: now_ms(),
                        duration_ms,
                        bytes,
                        error: message,
                    },
                );
            }
            unregister_shortcuts(app);
            restore_main_ui(app);
            emit_status(app);
            return;
        }
        _ => return,
    }

    drop(inner);
    emit_status(app);
}

fn handle_terminated(app: &AppHandle, code: Option<i32>) {
    let state = app.state::<RecorderState>();
    let mut inner = state.0.lock().unwrap();
    if inner.child.is_none() {
        return;
    }
    inner.child = None;
    let state_name = inner.status.state.clone();
    if matches!(state_name.as_str(), "finished" | "error" | "idle") {
        drop(inner);
        return;
    }
    inner.status.state = "error".into();
    inner.status.error = Some(format!(
        "录制引擎意外退出（退出码 {}），已保存的文件可能不完整。",
        code.map(|value| value.to_string())
            .unwrap_or_else(|| "unknown".into())
    ));
    let path = inner.status.path.clone();
    let message = inner.status.error.clone();
    let duration_ms = inner.status.duration_ms;
    let bytes = inner.status.bytes;
    drop(inner);
    if let Some(path) = path {
        append_history(
            app,
            &RecordingHistoryEntry {
                path,
                status: "failed".into(),
                finished_ms: now_ms(),
                duration_ms,
                bytes,
                error: message,
            },
        );
    }
    unregister_shortcuts(app);
    restore_main_ui(app);
    emit_status(app);
}

fn spawn_listener(
    app: AppHandle,
    mut receiver: tauri::async_runtime::Receiver<CommandEvent>,
    output_path: String,
) {
    tauri::async_runtime::spawn(async move {
        while let Some(event) = receiver.recv().await {
            match event {
                CommandEvent::Stdout(bytes) => {
                    let text = String::from_utf8_lossy(&bytes);
                    for line in text.lines() {
                        if !line.trim().is_empty() {
                            handle_line(&app, line, &output_path);
                        }
                    }
                }
                CommandEvent::Stderr(bytes) => {
                    eprintln!(
                        "[sc_recorder] {}",
                        String::from_utf8_lossy(&bytes).trim_end()
                    );
                }
                CommandEvent::Terminated(payload) => {
                    handle_terminated(&app, payload.code);
                }
                _ => {}
            }
        }
    });
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

#[tauri::command]
pub async fn check_permissions(app: AppHandle) -> Result<PermissionState, String> {
    let stdout = tokio::time::timeout(
        Duration::from_secs(6),
        run_helper(&app, vec!["check".into()]),
    )
    .await
    .map_err(|_| "检查屏幕录制权限超时，请稍后重试".to_string())??;
    let value = stdout
        .lines()
        .filter_map(|line| serde_json::from_str::<serde_json::Value>(line).ok())
        .find(|value| value["event"] == "permissions")
        .ok_or_else(|| "无法读取屏幕录制权限".to_string())?;
    Ok(PermissionState {
        screen: value["screen"].as_bool().unwrap_or(false),
        platform: value["platform"].as_str().unwrap_or("macos").to_string(),
    })
}

#[tauri::command]
pub async fn list_sources(app: AppHandle) -> Result<serde_json::Value, String> {
    let cache_dir = match std::env::var("LUMEN_CACHE_DIR") {
        Ok(dir) if !dir.trim().is_empty() => PathBuf::from(dir),
        _ => app
            .path()
            .app_cache_dir()
            .map_err(|error| format!("无法访问缓存目录：{error}"))?,
    };
    let thumbs = cache_dir.join("thumbnails");
    let _ = std::fs::remove_dir_all(&thumbs);
    std::fs::create_dir_all(&thumbs).map_err(|error| format!("无法创建缩略图目录：{error}"))?;
    // Thumbnails are rendered through the asset protocol.
    let _ = app.asset_protocol_scope().allow_directory(&cache_dir, true);

    let stdout = tokio::time::timeout(
        Duration::from_secs(30),
        run_helper(
            &app,
            vec![
                "list".into(),
                "--thumbs".into(),
                thumbs.to_string_lossy().into_owned(),
            ],
        ),
    )
    .await
    .map_err(|_| {
        "获取录制源超时。若系统正在询问屏幕录制权限，请先在弹窗或系统设置中允许，然后点击刷新。"
            .to_string()
    })??;

    stdout
        .lines()
        .filter_map(|line| serde_json::from_str::<serde_json::Value>(line).ok())
        .find(|value| value["event"] == "sources")
        .ok_or_else(|| "无法解析可录制内容".to_string())
}

#[tauri::command]
pub async fn start_recording(app: AppHandle, request: StartRequest) -> Result<String, String> {
    {
        let state = app.state::<RecorderState>();
        let inner = state.0.lock().unwrap();
        if inner.child.is_some() {
            return Err("已有录制任务正在进行".into());
        }
    }

    let dir = PathBuf::from(request.output_dir.trim());
    if dir.as_os_str().is_empty() {
        return Err("请选择保存位置".into());
    }
    std::fs::create_dir_all(&dir).map_err(|error| format!("无法创建保存目录：{error}"))?;
    let file_name = format!(
        "Lumen Recorder {}.mp4",
        chrono::Local::now().format("%Y-%m-%d %H.%M.%S")
    );
    let output_path = dir.join(file_name);
    let output_string = output_path.to_string_lossy().into_owned();

    let _ = app.asset_protocol_scope().allow_directory(&dir, false);

    let quality = match request.quality.as_str() {
        "high" | "low" => request.quality.clone(),
        _ => "medium".into(),
    };
    let codec = match request.codec.as_deref() {
        Some("hevc") => "hevc",
        _ => "h264",
    };
    let mut args: Vec<String> = vec![
        "record".into(),
        "--out".into(),
        output_string.clone(),
        "--fps".into(),
        request.fps.clamp(10, 60).to_string(),
        "--quality".into(),
        quality,
        "--codec".into(),
        codec.into(),
        "--audio".into(),
        if request.audio { "1" } else { "0" }.into(),
        "--cursor".into(),
        if request.cursor { "1" } else { "0" }.into(),
        "--exclude-bundle".into(),
        app.config().identifier.clone(),
        "--exclude-pid".into(),
        std::process::id().to_string(),
    ];
    if request.source_kind == "window" {
        args.push("--window".into());
        args.push(request.source_id.to_string());
    } else {
        args.push("--display".into());
        args.push(request.source_id.to_string());
    }
    if request.max_height > 0 {
        args.push("--max-height".into());
        args.push(request.max_height.to_string());
    }

    show_recording_ui(&app);
    {
        let state = app.state::<RecorderState>();
        let mut inner = state.0.lock().unwrap();
        inner.status = RecordingStatus {
            state: "starting".into(),
            path: Some(output_string.clone()),
            ..Default::default()
        };
        inner.last = None;
    }
    emit_status(&app);

    // Let the main window finish its hide animation before capture starts.
    tokio::time::sleep(std::time::Duration::from_millis(320)).await;

    let spawned = app
        .shell()
        .sidecar("sc_recorder")
        .map_err(|error| format!("找不到屏幕捕获引擎：{error}"))?
        .args(args)
        .spawn();

    let (receiver, child) = match spawned {
        Ok(pair) => pair,
        Err(error) => {
            let state = app.state::<RecorderState>();
            {
                let mut inner = state.0.lock().unwrap();
                inner.status.state = "error".into();
                inner.status.error = Some(format!("录制引擎启动失败：{error}"));
            }
            restore_main_ui(&app);
            emit_status(&app);
            return Err(format!("录制引擎启动失败：{error}"));
        }
    };

    {
        let state = app.state::<RecorderState>();
        let mut inner = state.0.lock().unwrap();
        inner.child = Some(child);
    }
    register_shortcuts(&app);
    spawn_listener(app.clone(), receiver, output_string.clone());

    Ok(output_string)
}

#[tauri::command]
pub fn stop_recording(app: AppHandle) -> Result<(), String> {
    {
        let state = app.state::<RecorderState>();
        let mut inner = state.0.lock().unwrap();
        let Some(child) = inner.child.as_mut() else {
            return Err("当前没有进行中的录制".into());
        };
        child
            .write(b"stop\n")
            .map_err(|error| format!("无法停止录制：{error}"))?;
        if inner.status.state != "finished" {
            inner.status.state = "stopping".into();
        }
    }
    emit_status(&app);
    Ok(())
}

#[tauri::command]
pub fn pause_recording(app: AppHandle) -> Result<(), String> {
    let state = app.state::<RecorderState>();
    let mut inner = state.0.lock().unwrap();
    let Some(child) = inner.child.as_mut() else {
        return Err("当前没有进行中的录制".into());
    };
    child
        .write(b"pause\n")
        .map_err(|error| format!("无法暂停：{error}"))?;
    inner.status.state = "paused".into();
    drop(inner);
    emit_status(&app);
    Ok(())
}

#[tauri::command]
pub fn resume_recording(app: AppHandle) -> Result<(), String> {
    let state = app.state::<RecorderState>();
    let mut inner = state.0.lock().unwrap();
    let Some(child) = inner.child.as_mut() else {
        return Err("当前没有进行中的录制".into());
    };
    child
        .write(b"resume\n")
        .map_err(|error| format!("无法继续：{error}"))?;
    inner.status.state = "recording".into();
    drop(inner);
    emit_status(&app);
    Ok(())
}

#[tauri::command]
pub fn get_recording_state(app: AppHandle) -> serde_json::Value {
    let state = app.state::<RecorderState>();
    let inner = state.0.lock().unwrap();
    serde_json::json!({
        "status": inner.status.clone(),
        "last": inner.last.clone(),
    })
}

#[tauri::command]
pub fn get_default_output_dir(app: AppHandle) -> Result<String, String> {
    if let Ok(dir) = std::env::var("LUMEN_OUTPUT_DIR") {
        if !dir.trim().is_empty() {
            std::fs::create_dir_all(&dir).map_err(|error| format!("无法创建输出目录：{error}"))?;
            return Ok(dir);
        }
    }
    let base = app
        .path()
        .video_dir()
        .or_else(|_| app.path().home_dir())
        .map_err(|error| format!("无法定位视频目录：{error}"))?;
    let dir = base.join("Lumen Recorder");
    std::fs::create_dir_all(&dir).map_err(|error| format!("无法创建输出目录：{error}"))?;
    Ok(dir.to_string_lossy().into_owned())
}

/// 已处理（已录制完成）的文件条目。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RecordingFile {
    pub path: String,
    pub name: String,
    pub size: u64,
    pub modified_ms: u64,
    /// 录制流程明确失败过（引擎报错或异常退出）。
    pub failed: bool,
    pub failure_reason: Option<String>,
}

/// 一次录制的最终结果，落盘后供列表页筛选。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RecordingHistoryEntry {
    path: String,
    /// "ok" 或 "failed"
    status: String,
    finished_ms: u64,
    #[serde(default)]
    duration_ms: u64,
    #[serde(default)]
    bytes: u64,
    #[serde(default)]
    error: Option<String>,
}

fn history_path(app: &AppHandle) -> Option<PathBuf> {
    let dir = app.path().app_data_dir().ok()?;
    std::fs::create_dir_all(&dir).ok()?;
    Some(dir.join("recording-history.jsonl"))
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_millis() as u64)
        .unwrap_or(0)
}

fn append_history(app: &AppHandle, entry: &RecordingHistoryEntry) {
    let Some(path) = history_path(app) else {
        return;
    };
    let Ok(line) = serde_json::to_string(entry) else {
        return;
    };
    if let Ok(mut file) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)
    {
        let _ = writeln!(file, "{line}");
    }
}

fn load_history(app: &AppHandle) -> HashMap<String, RecordingHistoryEntry> {
    let mut map = HashMap::new();
    let Some(path) = history_path(app) else {
        return map;
    };
    let Ok(content) = std::fs::read_to_string(path) else {
        return map;
    };
    for line in content.lines() {
        if let Ok(entry) = serde_json::from_str::<RecordingHistoryEntry>(line) {
            // 后写入的结果覆盖先前的（同一路径重录时以最新一次为准）。
            map.insert(entry.path.clone(), entry);
        }
    }
    map
}

/// 列出保存位置下已生成的录制文件，按修改时间倒序。
#[tauri::command]
pub fn list_recordings(app: AppHandle, dir: String) -> Result<Vec<RecordingFile>, String> {
    let dir = PathBuf::from(dir.trim());
    if dir.as_os_str().is_empty() {
        return Ok(Vec::new());
    }
    let entries = match std::fs::read_dir(&dir) {
        Ok(entries) => entries,
        // 目录尚未创建时视为没有文件
        Err(_) => return Ok(Vec::new()),
    };
    let _ = app.asset_protocol_scope().allow_directory(&dir, false);
    let history = load_history(&app);

    let mut files: Vec<RecordingFile> = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        let name = entry.file_name().to_string_lossy().into_owned();
        if !name.starts_with("Lumen Recorder ") {
            continue;
        }
        let extension = path
            .extension()
            .map(|ext| ext.to_string_lossy().to_lowercase())
            .unwrap_or_default();
        if !matches!(extension.as_str(), "mp4" | "mov" | "m4v") {
            continue;
        }
        let meta = match entry.metadata() {
            Ok(meta) => meta,
            Err(_) => continue,
        };
        let modified_ms = meta
            .modified()
            .ok()
            .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|duration| duration.as_millis() as u64)
            .unwrap_or(0);
        let path_string = path.to_string_lossy().into_owned();
        let record = history.get(&path_string);
        files.push(RecordingFile {
            path: path_string,
            name,
            size: meta.len(),
            modified_ms,
            failed: record.map(|item| item.status == "failed").unwrap_or(false),
            failure_reason: record.and_then(|item| item.error.clone()),
        });
    }
    files.sort_by(|a, b| b.modified_ms.cmp(&a.modified_ms));
    Ok(files)
}

/// 为录制文件生成静态缩略图（Quick Look），带磁盘缓存。
///
/// 列表页不能用 `<video src="asset://…">` 加载录制文件：WebKit 会为视频并发发起
/// Range 请求并经常中途取消，Tauri 在 tokio 线程异步回包时 WKURLSchemeTask 可能已
/// 停止，`didReceiveResponse` 抛出的 NSException 穿过不可 unwind 的 Rust 边界会直接
/// abort 整个进程。改成一次性的小图片请求可以避开这个竞态。
/// 缩略图缓存的键：路径 + 大小 + 修改时间，内容寻址，录制文件变化即失效。
fn thumbnail_key(path: &std::path::Path) -> Option<String> {
    let metadata = std::fs::metadata(path).ok()?;
    if !metadata.is_file() {
        return None;
    }
    let modified_ms = metadata
        .modified()
        .ok()
        .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|duration| duration.as_millis())
        .unwrap_or_default();
    Some(
        blake3::hash(format!("{}:{}:{}", path.display(), metadata.len(), modified_ms).as_bytes())
            .to_hex()
            .to_string(),
    )
}

fn thumbnail_cache_dir(app: &AppHandle) -> Option<PathBuf> {
    app.path().cache_dir().ok().map(|dir| dir.join("thumbnails"))
}

#[tauri::command]
pub async fn recording_thumbnail(app: AppHandle, path: String) -> Result<Option<String>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let path = PathBuf::from(path);
        let key = thumbnail_key(&path)?;

        let cache_dir = thumbnail_cache_dir(&app)?;
        std::fs::create_dir_all(&cache_dir).ok()?;
        let thumb = cache_dir.join(format!("{key}.png"));
        if !thumb.is_file() {
            let output = std::process::Command::new("qlmanage")
                .arg("-t")
                .arg("-s")
                .arg("512")
                .arg("-o")
                .arg(&cache_dir)
                .arg(&path)
                .output()
                .ok()?;
            if !output.status.success() {
                return None;
            }
            // qlmanage 的输出名是「原文件名.png」，改成内容寻址的缓存名。
            let produced = cache_dir.join(format!("{}.png", path.file_name()?.to_string_lossy()));
            if !produced.is_file() {
                return None;
            }
            std::fs::rename(&produced, &thumb).ok()?;
            // 极端情况下重命名失败时，别把 qlmanage 的中间产物留在缓存目录里。
            let _ = std::fs::remove_file(&produced);
        }
        let _ = app.asset_protocol_scope().allow_directory(&cache_dir, true);
        Some(thumb.to_string_lossy().into_owned())
    })
    .await
    .map_err(|error| format!("生成缩略图失败：{error}"))
}

#[tauri::command]
pub fn open_screen_recording_settings() -> Result<(), String> {
    std::process::Command::new("open")
        .arg("x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture")
        .status()
        .map_err(|error| format!("无法打开系统设置：{error}"))?;
    Ok(())
}

#[tauri::command]
pub fn reveal_in_finder(path: String) -> Result<(), String> {
    std::process::Command::new("open")
        .arg("-R")
        .arg(&path)
        .status()
        .map_err(|error| format!("无法在 Finder 中显示：{error}"))?;
    Ok(())
}

#[tauri::command]
pub fn open_recording(path: String) -> Result<(), String> {
    std::process::Command::new("open")
        .arg(&path)
        .status()
        .map_err(|error| format!("无法打开文件：{error}"))?;
    Ok(())
}

#[tauri::command]
pub fn delete_recording(app: AppHandle, path: String) -> Result<(), String> {
    // 先算好缩略图缓存名（依赖文件大小与修改时间），删除文件后就再也算不出来了。
    let cached_thumb = thumbnail_key(std::path::Path::new(&path))
        .and_then(|key| thumbnail_cache_dir(&app).map(|dir| dir.join(format!("{key}.png"))));
    std::fs::remove_file(&path).map_err(|error| format!("无法删除文件：{error}"))?;
    if let Some(thumb) = cached_thumb {
        let _ = std::fs::remove_file(thumb);
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Global shortcut entry points
// ---------------------------------------------------------------------------

pub fn stop_from_shortcut(app: &AppHandle) {
    let should_stop = {
        let state = app.state::<RecorderState>();
        let mut inner = state.0.lock().unwrap();
        let active = inner.child.is_some()
            && !matches!(inner.status.state.as_str(), "idle" | "finished" | "error");
        if active {
            if let Some(child) = inner.child.as_mut() {
                let _ = child.write(b"stop\n");
            }
            inner.status.state = "stopping".into();
        }
        active
    };
    if should_stop {
        emit_status(app);
    }
}

pub fn toggle_pause_from_shortcut(app: &AppHandle) {
    let mut changed = false;
    {
        let state = app.state::<RecorderState>();
        let mut inner = state.0.lock().unwrap();
        let paused = inner.status.state == "paused";
        let active =
            inner.child.is_some() && matches!(inner.status.state.as_str(), "recording" | "paused");
        if active {
            if let Some(child) = inner.child.as_mut() {
                let _ = child.write(if paused { b"resume\n" } else { b"pause\n" });
                inner.status.state = if paused {
                    "recording".into()
                } else {
                    "paused".into()
                };
                changed = true;
            }
        }
    }
    if changed {
        emit_status(app);
    }
}
