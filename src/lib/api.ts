import { invoke } from "@tauri-apps/api/core";
import type {
  MediaScanResult,
  PermissionState,
  RecordingFile,
  RecordingResult,
  RecordingStatus,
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
  scanDuplicateMedia: (dir: string) => invoke<MediaScanResult>("scan_duplicate_media", { dir }),
};

export function errorMessage(error: unknown): string {
  if (typeof error === "string") return error;
  if (error instanceof Error) return error.message;
  return String(error);
}
