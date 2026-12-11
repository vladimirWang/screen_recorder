export function formatDuration(milliseconds: number, forceHours = false): string {
  const total = Math.max(0, Math.floor(milliseconds / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  const pad = (value: number) => value.toString().padStart(2, "0");
  if (hours > 0 || forceHours) {
    return `${pad(hours)}:${pad(minutes)}:${pad(seconds)}`;
  }
  return `${pad(minutes)}:${pad(seconds)}`;
}

export function formatBytes(bytes: number): string {
  if (!bytes || bytes < 0) return "—";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  const digits = value >= 100 || unit === 0 ? 0 : 1;
  return `${value.toFixed(digits)} ${units[unit]}`;
}

export function formatDimensions(width?: number | null, height?: number | null): string {
  if (!width || !height) return "—";
  return `${width} × ${height}`;
}

export function fileName(path: string): string {
  const parts = path.split(/[\\/]/);
  return parts[parts.length - 1] ?? path;
}

export function formatShortcut(label: string): string {
  return label
    .replace("CmdOrCtrl", "⌘")
    .replace("Shift", "⇧")
    .replace("Alt", "⌥")
    .replace("Key", "")
    .replace(/\+/g, "");
}

export function friendlyPath(path: string): string {
  if (!path) return "";
  const withoutHome = path.replace(/^\/Users\/[^/]+/, "~");
  return withoutHome;
}
