// 仅把完整路径或常见文件名变为操作入口，保留普通代码、版本号和外链。
const fileExtension = /\.(?:exe|msi|dmg|pkg|deb|rpm|apk|ipa|zip|7z|tar|gz|tgz|bz2|xz|rar|jar|war|pdf|docx?|xlsx?|pptx?|rtf|csv|tsv|md|txt|log|jsonl?|ya?ml|toml|xml|ini|html?|css|[cm]?[jt]sx?|vue|py|java|go|rs|c|cpp|h|sh|sql|diff|patch|png|jpe?g|webp|gif|svg|ico|mp[34]|mov|wav|webm)$/iu;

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
