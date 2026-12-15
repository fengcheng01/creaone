import type { MovePreview } from "../types/contract";

export const categories = ["文档", "表格", "代码", "图片", "安装包与压缩包", "其他"] as const;
export function fileCategory(path: string): typeof categories[number] {
  if (/\.(pdf|docx?|pptx?|rtf|md|txt|log)$/iu.test(path)) return "文档";
  if (/\.(xlsx?|csv|tsv)$/iu.test(path)) return "表格";
  if (/\.(jsonl?|xml|ya?ml|toml|ini|html?|css|[cm]?[jt]sx?|vue|py|java|go|rs|c|cpp|h|sql|sh|diff|patch)$/iu.test(path)) return "代码";
  if (/\.(png|jpe?g|webp|gif|svg|ico)$/iu.test(path)) return "图片";
  if (/\.(exe|msi|dmg|pkg|deb|rpm|apk|ipa|zip|7z|tar|gz|tgz|bz2|xz|rar|jar|war)$/iu.test(path)) return "安装包与压缩包";
  return "其他";
}

export function fileSize(bytes: number) {
  const unit = Math.min(3, Math.floor(Math.log2(Math.max(1, bytes)) / 10));
  return `${(bytes / 1024 ** unit).toFixed(unit ? 1 : 0)} ${["B", "KiB", "MiB", "GiB"][unit]}`;
}

// 同一新位置可能匹配多个旧文件。仅一对一且没有冲突的候选可一次选中。
export function uniqueMoves(rows: MovePreview[]) {
  const counts = new Map<string, number>();
  for (const row of rows) for (const { destination } of row.choices) {
    counts.set(destination, (counts.get(destination) ?? 0) + 1);
  }
  const selected = new Map<string, string>();
  for (const { path, choices } of rows) {
    const target = choices[0];
    if (choices.length === 1 && target.plan && counts.get(target.destination) === 1) selected.set(path, target.destination);
  }
  return selected;
}
