import { invoke } from "@tauri-apps/api/core";
import type {
  InputLockConfig,
  InputLockStatus,
  MediaScanResult,
  PermissionState,
  RecordingFile,
  RecordingResult,
  RecordingStatus,
  RunningApp,
  SourcesPayload,
  StartRequest,
} from "./types";

export interface RecordingSnapshot {
  status: RecordingStatus;
  last: RecordingResult | null;
}

export const api = {
  checkPermissions: () => invoke<PermissionState>("check_permissions"),
  listSources: () => invoke<SourcesPayload>("list_sources"),
  startRecording: (request: StartRequest) => invoke<string>("start_recording", { request }),
  stopRecording: () => invoke<void>("stop_recording"),
  pauseRecording: () => invoke<void>("pause_recording"),
  resumeRecording: () => invoke<void>("resume_recording"),
  getRecordingState: () => invoke<RecordingSnapshot>("get_recording_state"),
  defaultOutputDir: () => invoke<string>("get_default_output_dir"),
  listRecordings: (dir: string) => invoke<RecordingFile[]>("list_recordings", { dir }),
  recordingThumbnail: (path: string) =>
    invoke<string | null>("recording_thumbnail", { path }),
  openScreenRecordingSettings: () => invoke<void>("open_screen_recording_settings"),
  revealInFinder: (path: string) => invoke<void>("reveal_in_finder", { path }),
  openFile: (path: string) => invoke<void>("open_recording", { path }),
  deleteRecording: (path: string) => invoke<void>("delete_recording", { path }),
  startTranscode: (inputPath: string, quality: string) =>
    invoke<string>("start_transcode", { inputPath, quality }),
  cancelTranscode: () => invoke<void>("cancel_transcode"),
  scanDuplicateMedia: (dir: string) => invoke<MediaScanResult>("scan_duplicate_media", { dir }),
  listRunningApps: () => invoke<RunningApp[]>("list_running_apps"),
  getInputLockConfig: () => invoke<InputLockConfig>("get_input_lock_config"),
  setInputLockConfig: (
    targetBundleId: string | null,
    targetName: string | null,
    maxSeconds: number,
    hideDock: boolean,
    blockKeyboard: boolean,
    singleFingerOnly: boolean,
  ) =>
    invoke<InputLockConfig>("set_input_lock_config", {
      targetBundleId,
      targetName,
      maxSeconds,
      hideDock,
      blockKeyboard,
      singleFingerOnly,
    }),
  getInputLockStatus: () => invoke<InputLockStatus>("get_input_lock_status"),
  enableInputLock: (bundleId: string, maxSeconds: number) =>
    invoke<InputLockStatus>("enable_input_lock", { bundleId, maxSeconds }),
  disableInputLock: () => invoke<InputLockStatus>("disable_input_lock"),
  recheckInputLockAccessibility: () =>
    invoke<InputLockStatus>("recheck_input_lock_accessibility"),
  checkAccessibilityTrust: () => invoke<boolean>("check_accessibility_trust"),
  openAccessibilitySettings: () => invoke<void>("open_accessibility_settings"),
};

export function errorMessage(error: unknown): string {
  if (typeof error === "string") return error;
  if (error instanceof Error) return error.message;
  return String(error);
}
