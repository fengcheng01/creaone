const codeFileExtension = /\.(jsonl?|xml|ya?ml|toml|ini|html?|css|[cm]?[jt]sx?|vue|py|java|go|rs|c|cpp|h|sql|sh|diff|patch)$/iu;
const maxReferencePathLength = 1_024;
const maxReferenceLine = 1_000_000;
const maxReferenceSpan = 100_000;

export interface CodeLocation {
  startLine: number;
  endLine: number;
}

export interface CodeQuoteReference extends CodeLocation {
  path: string;
  raw: string;
}

export function isCodeFilePath(value: string) {
  return codeFileExtension.test(value);
}

/**
 * 解析对话中的 `相对路径:42`、`相对路径:42–67` 引用。
 * 只接受代码类相对文件路径和合法行号，拒绝绝对路径、URL、越界段与非法区间；
 * 真正的目录边界仍由主进程的会话文件授权再校验一次。
 */
export function parseCodeQuoteReference(value: string): CodeQuoteReference | null {
  const raw = value.trim();
  const match = /^(.*):(\d{1,9})(?:\s*[-–—]\s*(\d{1,9}))?$/u.exec(raw);
  if (!match) return null;
  const rawPath = match[1].replaceAll("\\", "/").replace(/^\.\/+/u, "");
  if (!rawPath || rawPath.length > maxReferencePathLength) return null;
  if (rawPath.startsWith("/") || rawPath.startsWith("~") || rawPath.includes("://") ||
      rawPath.includes(":") || /[\x00-\x1f<>"|?*]/u.test(rawPath)) return null;
  const segments = rawPath.split("/");
  if (segments.some(segment => !segment || segment === "." || segment === "..")) return null;
  const name = segments.at(-1) ?? "";
  if (!/^[^/]+\.[A-Za-z][A-Za-z0-9]{0,12}$/u.test(name) || !isCodeFilePath(name)) return null;
  const startLine = Number(match[2]);
  const endLine = Number(match[3] ?? match[2]);
  if (!Number.isSafeInteger(startLine) || !Number.isSafeInteger(endLine) ||
      startLine < 1 || endLine < startLine || endLine > maxReferenceLine ||
      endLine - startLine > maxReferenceSpan) return null;
  return {
    path: segments.join("/"),
    startLine,
    endLine,
    raw: `${segments.join("/")}:${startLine}${endLine > startLine ? `–${endLine}` : ""}`,
  };
}
