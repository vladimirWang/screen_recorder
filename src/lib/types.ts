export type SourceKind = "display" | "window";

export interface Source {
  id: number;
  kind: SourceKind;
  name: string;
  app?: string;
  bundleId?: string;
  width: number;
  height: number;
  pointWidth: number;
  pointHeight: number;
  scale: number;
  main?: boolean;
  thumbnail?: string;
  icon?: string;
}

export interface SourcesPayload {
  event: string;
  displays: Source[];
  windows: Source[];
  timestamp: string;
}

export type Quality = "low" | "medium" | "high";
export type VideoCodec = "h264" | "hevc";

export interface Settings {
  quality: Quality;
  codec: VideoCodec;
  fps: number;
  maxHeight: number;
  audio: boolean;
  cursor: boolean;
  countdown: number;
  outputDir: string;
}

export type RecorderStateName =
  | "idle"
  | "starting"
  | "recording"
  | "paused"
  | "stopping"
  | "finished"
  | "error";

export interface RecordingStatus {
  state: RecorderStateName;
  durationMs: number;
  frames: number;
  bytes: number;
  estimatedBytes: number;
  width: number | null;
  height: number | null;
  fps: number | null;
  audio: boolean | null;
  path: string | null;
  error: string | null;
  startedAt: string | null;
  shortcutStop: string;
  shortcutPause: string;
}

export interface RecordingResult {
  path: string;
  durationMs: number;
  bytes: number;
  width: number | null;
  height: number | null;
  fps: number | null;
  audio: boolean;
  createdAt: string;
}

export interface PermissionState {
  screen: boolean;
  platform: string;
}

export interface StartRequest {
  sourceKind: SourceKind;
  sourceId: number;
  outputDir: string;
  fps: number;
  maxHeight: number;
  quality: Quality;
  codec: VideoCodec;
  audio: boolean;
  cursor: boolean;
}

export interface TranscodeStatus {
  state: "running" | "done" | "error";
  percent: number;
  inputPath: string;
  outputPath: string;
  bytes: number;
  error: string | null;
}

export type MediaKind = "image" | "video";

export interface MediaFile {
  path: string;
  name: string;
  dir: string;
  size: number;
  ext: string;
}

export interface DuplicateGroup {
  hash: string;
  size: number;
  kind: MediaKind;
  wasted: number;
  files: MediaFile[];
}

export interface MediaScanResult {
  root: string;
  mediaFiles: number;
  candidateFiles: number;
  groups: DuplicateGroup[];
  totalWasted: number;
  durationMs: number;
}

export interface MediaScanProgress {
  phase: string;
  done: number;
  total: number;
}

export interface RecordingFile {
  path: string;
  name: string;
  size: number;
  modifiedMs: number;
  failed: boolean;
  failureReason: string | null;
}

export interface RunningApp {
  bundleId: string;
  name: string;
  path: string;
  running: boolean;
}

export interface InputLockConfig {
  targetBundleId: string | null;
  targetName: string | null;
  maxSeconds: number;
  hideDock: boolean;
  blockKeyboard: boolean;
  singleFingerOnly: boolean;
}

export interface InputLockStatus {
  active: boolean;
  enabled: boolean;
  targetBundleId: string | null;
  targetName: string | null;
  targetRunning: boolean;
  maxSeconds: number;
  reason: string;
  needsAccessibility: boolean;
  tapCreated: boolean;
  hideDock: boolean;
  blockKeyboard: boolean;
  singleFingerOnly: boolean;
}
