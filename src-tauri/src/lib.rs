mod accessibility;
mod input_lock;
mod media_scan;
mod recorder;
mod video_edit;

use input_lock::InputLockState;
use recorder::RecorderState;
use video_edit::TranscodeState;

fn shortcut_handler(
    app: &tauri::AppHandle,
    shortcut: &tauri_plugin_global_shortcut::Shortcut,
    event: tauri_plugin_global_shortcut::ShortcutEvent,
) {
    if event.state() != tauri_plugin_global_shortcut::ShortcutState::Pressed {
        return;
    }
    match shortcut.key {
        tauri_plugin_global_shortcut::Code::KeyR => recorder::stop_from_shortcut(app),
        tauri_plugin_global_shortcut::Code::KeyP => recorder::toggle_pause_from_shortcut(app),
        _ => {}
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    use tauri::Manager;
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(shortcut_handler)
                .build(),
        )
        .manage(RecorderState::default())
        .manage(TranscodeState::default())
        .setup(|app| {
            #[cfg(target_os = "macos")]
            {
                use tauri::ActivationPolicy;
                let _ = app.set_activation_policy(ActivationPolicy::Regular);
            }
            // Restore the persisted binding + max duration, but never restore
            // the enabled flag (reboot must never auto-lock).
            let config = input_lock::load_config(&app.handle());
            app.manage(InputLockState::new(config));
            #[cfg(debug_assertions)]
            maybe_run_smoke_test(app.handle().clone());
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            recorder::check_permissions,
            recorder::list_sources,
            recorder::start_recording,
            recorder::stop_recording,
            recorder::pause_recording,
            recorder::resume_recording,
            recorder::get_recording_state,
            recorder::get_default_output_dir,
            recorder::list_recordings,
            recorder::recording_thumbnail,
            recorder::open_screen_recording_settings,
            recorder::reveal_in_finder,
            recorder::open_recording,
            recorder::delete_recording,
            media_scan::scan_duplicate_media,
            video_edit::start_transcode,
            video_edit::cancel_transcode,
            input_lock::list_running_apps,
            input_lock::get_input_lock_config,
            input_lock::set_input_lock_config,
            input_lock::get_input_lock_status,
            input_lock::enable_input_lock,
            input_lock::disable_input_lock,
            input_lock::recheck_input_lock_accessibility,
            accessibility::check_accessibility_trust,
            input_lock::open_accessibility_settings,
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application");

    app.run(|app_handle, event| match event {
        // 录制时主窗口会被隐藏，只剩悬浮条；此时从 Dock / 访达再次唤起 App
        // 若没有响应，系统会一直显示弹跳图标且进不去界面。
        tauri::RunEvent::Reopen { .. } => {
            use tauri::Manager;
            if let Some(main) = app_handle.get_webview_window("main") {
                let _ = main.show();
                let _ = main.set_focus();
            }
        }
        tauri::RunEvent::Exit => {
            // Tear down the input-lock sidecar so the event tap is destroyed
            // and input is restored, even if the disable path didn't run.
            let state = app_handle.state::<InputLockState>();
            input_lock::shutdown(&state);
        }
        _ => {}
    });
}

/// Developer smoke test: `LUMEN_SMOKE_TEST=1 npm run tauri dev` records a short
/// clip through the real helper/event pipeline, prints the result and exits.
#[cfg(debug_assertions)]
fn maybe_run_smoke_test(app: tauri::AppHandle) {
    if std::env::var("LUMEN_SMOKE_TEST").ok().as_deref() != Some("1") {
        return;
    }
    use std::time::Duration;
    use tauri::Manager;

    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_secs(3)).await;

        let display_id = match recorder::list_sources(app.clone()).await {
            Ok(sources) => sources["displays"][0]["id"].as_u64().unwrap_or(1) as u32,
            Err(error) => {
                println!("SMOKE: list failed: {error}");
                1
            }
        };

        let dir = match std::env::var("LUMEN_OUTPUT_DIR") {
            Ok(dir) if !dir.trim().is_empty() => std::path::PathBuf::from(dir),
            _ => app
                .path()
                .video_dir()
                .unwrap_or_default()
                .join("Lumen Recorder"),
        };
        let request = recorder::StartRequest {
            source_kind: "display".into(),
            source_id: display_id,
            output_dir: dir.to_string_lossy().into_owned(),
            fps: 30,
            max_height: 1080,
            quality: "medium".into(),
            codec: None,
            audio: true,
            cursor: true,
        };
        match recorder::start_recording(app.clone(), request).await {
            Ok(path) => println!("SMOKE: started -> {path}"),
            Err(error) => println!("SMOKE: start failed: {error}"),
        }

        tokio::time::sleep(Duration::from_secs(5)).await;
        let _ = recorder::stop_recording(app.clone());
        tokio::time::sleep(Duration::from_secs(7)).await;

        let state = app.state::<RecorderState>();
        let inner = state.0.lock().unwrap();
        println!(
            "SMOKE: state={} path={:?} bytes={} duration={}ms error={:?}",
            inner.status.state,
            inner.status.path,
            inner.status.bytes,
            inner.status.duration_ms,
            inner.status.error
        );
        drop(inner);
        app.exit(0);
    });
}
