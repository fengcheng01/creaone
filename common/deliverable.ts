// 仅把完整路径或常见文件名变为操作入口，保留普通代码、版本号和外链。
const fileExtension = /\.(?:exe|msi|dmg|pkg|deb|rpm|apk|ipa|zip|7z|tar|gz|tgz|bz2|xz|rar|jar|war|pdf|docx?|xlsx?|pptx?|rtf|csv|tsv|md|txt|log|jsonl?|ya?ml|toml|xml|ini|html?|css|[cm]?[jt]sx?|vue|py|java|go|rs|c|cpp|h|sh|sql|diff|patch|png|jpe?g|webp|gif|svg|ico|mp[34]|m4v|mov|ogv|wav|webm)$/iu;
const videoMimeByExtension = new Map([
  [".mp4", "video/mp4"],
  [".m4v", "video/mp4"],
  [".webm", "video/webm"],
  [".mov", "video/quicktime"],
  [".ogv", "video/ogg"]
]);

export function deliverableVideoMime(path: string): string | undefined {
  const name = path.split(/[\\/]/u).pop()?.toLowerCase() ?? "";
  const dot = name.lastIndexOf(".");
  return dot >= 0 ? videoMimeByExtension.get(name.slice(dot)) : undefined;
}

export interface DeliverableRevisionStat {
  size: number;
  mtimeMs: number;
  ctimeMs: number;
  birthtimeMs: number;
  dev: number;
  ino: number;
}

export function deliverableFileRevision(stat: DeliverableRevisionStat): string {
  const micros = (value: number) => Math.round(value * 1000).toString(36);
  return [
    stat.size.toString(36),
    micros(stat.mtimeMs),
    micros(stat.ctimeMs),
    micros(stat.birthtimeMs),
    stat.dev.toString(36),
    stat.ino.toString(36),
  ].join(".");
}

export function resumeVideoTime(saved: number, duration: number): number {
  if (!Number.isFinite(saved) || saved <= 0 || !Number.isFinite(duration) || duration <= 0) return 0;
  return Math.min(saved, Math.max(0, duration - 0.1));
}

export function deliverableContentUrl(
  baseUrl: string,
  token: string,
  sessionId: string,
  path: string,
  revision?: string
): string {
  const base = baseUrl.trim().replace(/\/+$/u, "");
  if (!base || !sessionId || !path) return "";
  const query = new URLSearchParams({ path });
  if (token) query.set("token", token);
  if (revision !== undefined) query.set("v", revision);
  return `${base}/sessions/${encodeURIComponent(sessionId)}/deliverable?${query.toString()}`;
}

export function deliverablePath(value: string, link = false): string | undefined {
  if (!value || value.length > 4096) return;
  let path = value.trim();
  if (link) {
    try { path = decodeURIComponent(path.split(/[?#]/u, 1)[0]); } catch { return; }
  }
  const local = path.replaceAll("\\", "/");
  if (local.startsWith("//") || local.split("/").includes("..") || /[<>"|?*\x00-\x1f:]/u.test(local.replace(/^[A-Za-z]:\//u, "")) ||
      /^(?:(?:git|npm|pnpm|node|python3?|cat|echo|cp|mv|rm|open|cd|ls|curl|bash|sh|java|tar|unzip)\s+|\$ |~\/)|\s--?\w|[=;`]/u.test(local)) return;
  if (!fileExtension.test(local) && !(local.includes("/") && /\/[^/]+\.[a-z][a-z0-9]{0,12}$/iu.test(local))) return;
  return path;
}
