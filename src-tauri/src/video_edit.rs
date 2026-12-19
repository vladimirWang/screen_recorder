use std::path::PathBuf;
use std::sync::Mutex;

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager};

use tauri_plugin_shell::process::{CommandChild, CommandEvent};
use tauri_plugin_shell::ShellExt;

#[derive(Default)]
pub struct TranscodeState(pub Mutex<Option<CommandChild>>);

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TranscodeStatus {
    /// running / done / error
    state: String,
    percent: u32,
    input_path: String,
    output_path: String,
    bytes: u64,
    error: Option<String>,
}

fn emit_status(app: &AppHandle, status: TranscodeStatus) {
    let _ = app.emit("video-edit://status", status);
}

fn running_status(input: &str, output: &str, percent: u32) -> TranscodeStatus {
    TranscodeStatus {
        state: "running".into(),
        percent,
        input_path: input.into(),
        output_path: output.into(),
        bytes: 0,
        error: None,
    }
}

/// 用 H.265 重新编码本机视频，输出到原文件同目录。
#[tauri::command]
pub async fn start_transcode(
    app: AppHandle,
    input_path: String,
    quality: Option<String>,
) -> Result<String, String> {
    {
        let state = app.state::<TranscodeState>();
        if state.0.lock().unwrap().is_some() {
            return Err("已有转码任务正在进行".into());
        }
    }

    let input = PathBuf::from(input_path.trim());
    if !input.is_file() {
        return Err("找不到要处理的视频文件".into());
    }
    let dir = input
        .parent()
        .map(|path| path.to_path_buf())
        .ok_or_else(|| "无法确定输出目录".to_string())?;
    let stem = input
        .file_stem()
        .map(|value| value.to_string_lossy().into_owned())
        .unwrap_or_else(|| "video".into());
    let output = dir.join(format!("{stem} (H.265).mp4"));
    let output_string = output.to_string_lossy().into_owned();

    let quality = match quality.as_deref() {
        Some("low") => "low",
        Some("high") => "high",
        _ => "medium",
    };

    emit_status(
        &app,
        running_status(&input_path, &output_string, 0),
    );

    let (mut receiver, child) = app
        .shell()
        .sidecar("sc_recorder")
        .map_err(|error| format!("找不到转码引擎：{error}"))?
        .args([
            "transcode",
            "--in",
            input_path.as_str(),
            "--out",
            output_string.as_str(),
            "--quality",
            quality,
        ])
        .spawn()
        .map_err(|error| format!("转码引擎启动失败：{error}"))?;

    {
        let state = app.state::<TranscodeState>();
        *state.0.lock().unwrap() = Some(child);
    }

    let app_handle = app.clone();
    let input_copy = input_path.clone();
    let output_copy = output_string.clone();
    tauri::async_runtime::spawn(async move {
        let mut finished = false;
        while let Some(event) = receiver.recv().await {
            match event {
                CommandEvent::Stdout(bytes) => {
                    let line = String::from_utf8_lossy(&bytes);
                    let Ok(value) = serde_json::from_str::<serde_json::Value>(line.trim()) else {
                        continue;
                    };
                    match value["event"].as_str() {
                        Some("progress") => {
                            let percent = value["percent"].as_u64().unwrap_or(0) as u32;
                            emit_status(
                                &app_handle,
                                running_status(&input_copy, &output_copy, percent),
                            );
                        }
                        Some("done") => {
                            finished = true;
                            let bytes = value["bytes"].as_u64().unwrap_or(0);
                            emit_status(
                                &app_handle,
                                TranscodeStatus {
                                    state: "done".into(),
                                    percent: 100,
                                    input_path: input_copy.clone(),
                                    output_path: value["path"]
                                        .as_str()
                                        .unwrap_or(&output_copy)
                                        .to_string(),
                                    bytes,
                                    error: None,
                                },
                            );
                        }
                        Some("error") => {
                            finished = true;
                            emit_status(
                                &app_handle,
                                TranscodeStatus {
                                    state: "error".into(),
                                    percent: 0,
                                    input_path: input_copy.clone(),
                                    output_path: output_copy.clone(),
                                    bytes: 0,
                                    error: value["message"]
                                        .as_str()
                                        .map(|message| message.to_string()),
                                },
                            );
                        }
                        _ => {}
                    }
                }
                CommandEvent::Terminated(payload) => {
                    if !finished {
                        emit_status(
                            &app_handle,
                            TranscodeStatus {
                                state: "error".into(),
                                percent: 0,
                                input_path: input_copy.clone(),
                                output_path: output_copy.clone(),
                                bytes: 0,
                                error: Some(format!(
                                    "转码引擎意外退出（退出码 {:?}）",
                                    payload.code
                                )),
                            },
                        );
                    }
                }
                _ => {}
            }
        }
        let state = app_handle.state::<TranscodeState>();
        state.0.lock().unwrap().take();
    });

    Ok(output_string)
}

#[tauri::command]
pub fn cancel_transcode(app: AppHandle) -> Result<(), String> {
    let state = app.state::<TranscodeState>();
    let child = state.0.lock().unwrap().take();
    if let Some(child) = child {
        let _ = child.kill();
    }
    Ok(())
}
