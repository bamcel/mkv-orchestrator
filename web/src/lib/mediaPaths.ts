export function mediaPathKey(path: string): string {
  const windowsPath = /^[a-z]:[\\/]/i.test(path) || path.startsWith("\\\\") || /^\/\/[^/]/.test(path);
  if (!windowsPath) return path;

  return path
    .replace(/\\/g, "/")
    .replace(/^\/\/\?\/unc\//i, "//")
    .replace(/^\/\/\?\/(?=[a-z]:\/)/i, "")
    .toLowerCase();
}

export function sameMediaPath(left: string, right: string): boolean {
  return mediaPathKey(left) === mediaPathKey(right);
}

export function folderPathKey(path: string): string {
  const key = mediaPathKey(path);
  return key === "/" ? key : key.replace(/\/+$/, "");
}

export function mediaPathWithinSource(path: string, source: string): boolean {
  const file = folderPathKey(path);
  const root = folderPathKey(source);
  if (!root) return false;
  return file === root || file.startsWith(root.endsWith("/") ? root : root + "/");
}
