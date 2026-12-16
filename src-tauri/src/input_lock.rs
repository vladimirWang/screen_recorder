use std::sync::{Arc, Mutex};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_shell::process::{CommandChild, CommandEvent};
use tauri_plugin_shell::ShellExt;

/// Event name the frontend listens to for live lock-status updates.
pub const STATUS_EVENT: &str = "input-lock://status";

#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct InputLockStatus {
    pub active: bool,
    pub enabled: bool,
    pub target_bundle_id: Option<String>,
    pub target_name: Option<String>,
    pub target_running: bool,
    pub max_seconds: u64,
    pub reason: String,
    pub needs_accessibility: bool,
    #[serde(default)]
    pub tap_created: bool,
    pub hide_dock: bool,
    pub block_keyboard: bool,
    pub single_finger_only: bool,
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct InputLockConfig {
    pub target_bundle_id: Option<String>,
    pub target_name: Option<String>,
    pub max_seconds: u64,
    #[serde(default = "default_true")]
    pub hide_dock: bool,
    #[serde(default = "default_true")]
    pub block_keyboard: bool,
    #[serde(default = "default_true")]
    pub single_finger_only: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunningApp {
    pub bundle_id: String,
    pub name: String,
    pub path: String,
    #[serde(default)]
    pub running: bool,
}

struct InputLockInner {
    child: Option<CommandChild>,
    status: InputLockStatus,
    config: InputLockConfig,
}

#[derive(Clone)]
pub struct InputLockState(Arc<Mutex<InputLockInner>>);

impl Default for InputLockState {
    fn default() -> Self {
        Self(Arc::new(Mutex::new(InputLockInner {
            child: None,
            status: InputLockStatus::default(),
            config: InputLockConfig::default(),
        })))
    }
}

impl InputLockState {
    pub fn new(config: InputLockConfig) -> Self {
        let mut status = InputLockStatus::default();
        status.target_bundle_id = config.target_bundle_id.clone();
        status.target_name = config.target_name.clone();
        status.max_seconds = config.max_seconds;
        status.hide_dock = config.hide_dock;
        status.block_keyboard = config.block_keyboard;
        status.single_finger_only = config.single_finger_only;
        status.reason = "switch_off".into();
        Self(Arc::new(Mutex::new(InputLockInner {
            child: None,
            status,
            config,
        })))
    }
}

// ---- sidecar JSON shapes ----

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SidecarEnvelope {
    event: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SidecarStatus {
    active: bool,
    enabled: bool,
    #[serde(default)]
    target_bundle_id: Option<String>,
    target_running: bool,
    max_seconds: u64,
    reason: String,
    needs_accessibility: bool,
    #[serde(default)]
    tap_created: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SidecarApps {
    items: Vec<RunningApp>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SidecarReady {
    needs_accessibility: bool,
}

fn config_path(app: &AppHandle) -> Result<std::path::PathBuf, String> {
    let dir = app
        .path()
        .app_config_dir()
        .map_err(|e| format!("failed to resolve app config dir: {e}"))?;
    std::fs::create_dir_all(&dir).map_err(|e| format!("create config dir: {e}"))?;
    Ok(dir.join("input_lock.json"))
}

pub fn load_config(app: &AppHandle) -> InputLockConfig {
    let Ok(path) = config_path(app) else {
        return InputLockConfig::default();
    };
    std::fs::read_to_string(&path)
        .ok()
        .and_then(|s| serde_json::from_str::<InputLockConfig>(&s).ok())
        .unwrap_or_default()
}

fn save_config(app: &AppHandle, config: &InputLockConfig) -> Result<(), String> {
    let path = config_path(app)?;
    let data = serde_json::to_string_pretty(config).map_err(|e| e.to_string())?;
    std::fs::write(&path, data).map_err(|e| format!("write config: {e}"))
}

/// Spawn the daemon sidecar and its stdout listener if not already running.
async fn ensure_daemon(app: &AppHandle, state: &InputLockState) -> Result<(), String> {
    {
        let inner = state.0.lock().unwrap();
        if inner.child.is_some() {
            return Ok(());
        }
    }

    let (mut rx, child) = app
        .shell()
        .sidecar("input_lock")
        .map_err(|e| format!("spawn input_lock sidecar: {e}"))?
        .spawn()
        .map_err(|e| format!("spawn input_lock sidecar: {e}"))?;

    {
        let mut inner = state.0.lock().unwrap();
        inner.child = Some(child);
    }

    let app = app.clone();
    let state = state.clone();
    tauri::async_runtime::spawn(async move {
        while let Some(event) = rx.recv().await {
            match event {
                CommandEvent::Stdout(bytes) => {
                    let text = String::from_utf8_lossy(&bytes);
                    for line in text.lines() {
                        handle_stdout(&app, &state, line);
                    }
                }
                CommandEvent::Terminated(_) => {
                    let mut inner = state.0.lock().unwrap();
                    inner.child = None;
                    if inner.status.active || inner.status.enabled {
                        inner.status.active = false;
                        inner.status.enabled = false;
                        inner.status.reason = "sidecar_exited".into();
                        let status = inner.status.clone();
                        drop(inner);
                        let _ = app.emit(STATUS_EVENT, status);
                    }
                }
                _ => {}
            }
        }
    });

    Ok(())
}

fn handle_stdout(app: &AppHandle, state: &InputLockState, line: &str) {
    let Ok(env) = serde_json::from_str::<SidecarEnvelope>(line) else {
        return;
    };
    match env.event.as_str() {
        "cmd_q" => {
            // Cmd-Q was pressed while locked: quit the whole app so input is
            // restored (the tap dies with the sidecar).
            app.exit(0);
        }
        "ready" => {
            // Emitted once at sidecar startup. Refresh the accessibility flag
            // from a freshly-spawned process (a running process does not get
            // live trust updates from macOS after the user grants permission).
            let Ok(r) = serde_json::from_str::<SidecarReady>(line) else {
                return;
            };
            let mut inner = state.0.lock().unwrap();
            inner.status.needs_accessibility = r.needs_accessibility;
            let status = inner.status.clone();
            drop(inner);
            let _ = app.emit(STATUS_EVENT, status);
        }
        "status" => {
            let Ok(ss) = serde_json::from_str::<SidecarStatus>(line) else {
                return;
            };
            let mut inner = state.0.lock().unwrap();
            inner.status.active = ss.active;
            inner.status.enabled = ss.enabled;
            inner.status.target_bundle_id = ss.target_bundle_id.clone();
            inner.status.target_name = inner.config.target_name.clone();
            inner.status.target_running = ss.target_running;
            inner.status.max_seconds = ss.max_seconds;
            inner.status.reason = ss.reason;
            inner.status.needs_accessibility = ss.needs_accessibility;
            inner.status.tap_created = ss.tap_created;
            let status = inner.status.clone();
            drop(inner);
            let _ = app.emit(STATUS_EVENT, status);
        }
        _ => {}
    }
}

/// Kill the running sidecar (if any) so a later spawn starts a fresh process
/// that re-evaluates `AXIsProcessTrusted()`.
fn kill_daemon(state: &InputLockState) {
    let mut inner = state.0.lock().unwrap();
    if let Some(child) = inner.child.take() {
        let _ = child.kill();
    }
}

fn send_command(state: &InputLockState, cmd: &str) -> Result<(), String> {
    let mut inner = state.0.lock().unwrap();
    let child = inner
        .child
        .as_mut()
        .ok_or_else(|| "input_lock sidecar is not running".to_string())?;
    let line = format!("{cmd}\n");
    child
        .write(line.as_bytes())
        .map_err(|e| format!("write to input_lock: {e}"))?;
    Ok(())
}

// ---- Tauri commands ----

#[tauri::command]
pub async fn list_running_apps(app: AppHandle) -> Result<Vec<RunningApp>, String> {
    let output = app
        .shell()
        .sidecar("input_lock")
        .map_err(|e| format!("sidecar: {e}"))?
        .args(["list-apps"])
        .output()
        .await
        .map_err(|e| format!("run list-apps: {e}"))?;
    let stdout = String::from_utf8_lossy(&output.stdout);
    for line in stdout.lines() {
        if let Ok(apps) = serde_json::from_str::<SidecarApps>(line) {
            return Ok(apps.items);
        }
    }
    Ok(Vec::new())
}

#[tauri::command]
pub fn get_input_lock_config(app: AppHandle) -> InputLockConfig {
    load_config(&app)
}

#[tauri::command]
pub fn set_input_lock_config(
    app: AppHandle,
    state: tauri::State<'_, InputLockState>,
    target_bundle_id: Option<String>,
    target_name: Option<String>,
    max_seconds: u64,
    hide_dock: bool,
    block_keyboard: bool,
    single_finger_only: bool,
) -> Result<InputLockConfig, String> {
    let config = InputLockConfig {
        target_bundle_id,
        target_name,
        max_seconds,
        hide_dock,
        block_keyboard,
        single_finger_only,
    };
    save_config(&app, &config)?;
    let mut inner = state.0.lock().unwrap();
    inner.config = config.clone();
    inner.status.target_bundle_id = config.target_bundle_id.clone();
    inner.status.target_name = config.target_name.clone();
    inner.status.max_seconds = config.max_seconds;
    inner.status.hide_dock = config.hide_dock;
    inner.status.block_keyboard = config.block_keyboard;
    inner.status.single_finger_only = config.single_finger_only;
    Ok(config)
}

#[tauri::command]
pub fn get_input_lock_status(state: tauri::State<'_, InputLockState>) -> InputLockStatus {
    state.0.lock().unwrap().status.clone()
}

#[tauri::command]
pub async fn enable_input_lock(
    app: AppHandle,
    state: tauri::State<'_, InputLockState>,
    bundle_id: String,
    max_seconds: u64,
) -> Result<InputLockStatus, String> {
    // If a sidecar is already running but previously reported missing
    // accessibility, macOS will not live-refresh trust for that process.
    // Restart it so `AXIsProcessTrusted()` is re-evaluated for a fresh process
    // after the user grants permission in System Settings.
    let stale = state.0.lock().unwrap().status.needs_accessibility;
    if stale {
        kill_daemon(&state);
    }
    ensure_daemon(&app, &state).await?;
    let (block_keyboard, single_finger_only, hide_dock) = {
        let inner = state.0.lock().unwrap();
        (
            inner.config.block_keyboard,
            inner.config.single_finger_only,
            inner.config.hide_dock,
        )
    };
    send_command(
        &state,
        &format!(
            "enable {bundle_id} {max_seconds} {} {} {}",
            u8::from(block_keyboard),
            u8::from(single_finger_only),
            u8::from(hide_dock)
        ),
    )?;
    // The daemon emits a status event asynchronously; return current snapshot.
    Ok(state.0.lock().unwrap().status.clone())
}

#[tauri::command]
pub async fn recheck_input_lock_accessibility(
    app: AppHandle,
    state: tauri::State<'_, InputLockState>,
) -> Result<InputLockStatus, String> {
    // Restart the sidecar so a new process re-checks accessibility trust.
    kill_daemon(&state);
    ensure_daemon(&app, &state).await?;
    // Ask for a full status snapshot; the sidecar also emits `ready` first.
    send_command(&state, "status")?;
    Ok(state.0.lock().unwrap().status.clone())
}

#[tauri::command]
pub async fn disable_input_lock(
    _app: AppHandle,
    state: tauri::State<'_, InputLockState>,
) -> Result<InputLockStatus, String> {
    // If the daemon never started, there is nothing to disable.
    let running = state.0.lock().unwrap().child.is_some();
    if running {
        send_command(&state, "disable")?;
    } else {
        let mut inner = state.0.lock().unwrap();
        inner.status.active = false;
        inner.status.enabled = false;
        inner.status.reason = "switch_off".into();
    }
    Ok(state.0.lock().unwrap().status.clone())
}

#[tauri::command]
pub fn open_accessibility_settings() -> Result<(), String> {
    std::process::Command::new("open")
        .arg("x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility")
        .spawn()
        .map_err(|e| format!("open accessibility settings: {e}"))?;
    Ok(())
}

/// Kill the sidecar on app exit so the event tap is torn down and input
/// is restored even if the normal disable path didn't run.
pub fn shutdown(state: &InputLockState) {
    let mut inner = state.0.lock().unwrap();
    if let Some(child) = inner.child.take() {
        let _ = child.kill();
    }
}
