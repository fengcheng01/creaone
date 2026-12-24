import type { MovePreview } from "../types/contract";
import { isCodeFilePath } from "../../../common/code-reference.ts";

export const categories = ["文档", "表格", "代码", "图片", "视频", "固件与二进制", "安装包与压缩包", "其他"] as const;
export function fileCategory(path: string): typeof categories[number] {
  if (/\.(pdf|docx?|pptx?|rtf|md|txt|log)$/iu.test(path)) return "文档";
  if (/\.(xlsx?|csv|tsv)$/iu.test(path)) return "表格";
  if (isCodeFilePath(path)) return "代码";
  if (/\.(png|jpe?g|webp|gif|svg|ico)$/iu.test(path)) return "图片";
  if (/\.(mp4|m4v|webm|mov|ogv|mkv|avi|wmv|flv)$/iu.test(path)) return "视频";
  if (/\.(bin|elf|hex|uf2|img|map|out|axf|srec|s19|mot|rom|fw|efi|wasm|o|a|so|dylib|dll|dat|db|sqlite3?)$/iu.test(path)) return "固件与二进制";
  if (/\.(exe|msi|dmg|pkg|deb|rpm|apk|ipa|zip|7z|tar|gz|tgz|bz2|xz|rar|jar|war)$/iu.test(path)) return "安装包与压缩包";
  return "其他";
}

/** 右侧文件面板展示的简短类型说明，避免只显示“其他”。 */
export function fileTypeLabel(path: string) {
  const extension = /\.([A-Za-z0-9]{1,12})$/u.exec(path)?.[1]?.toLowerCase();
  if (!extension) return fileCategory(path);
  if (extension === "bin") return "BIN 二进制文件";
  if (extension === "elf") return "ELF 固件";
  if (extension === "hex") return "HEX 固件";
  if (extension === "uf2") return "UF2 固件";
  if (extension === "img") return "IMG 镜像";
  if (extension === "map") return "MAP 映射文件";
  const category = fileCategory(path);
  return category === "其他" ? `${extension.toUpperCase()} 文件` : `${extension.toUpperCase()} · ${category}`;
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

export function normalizeFilePath(path: string) {
  return path.replaceAll("\\", "/").replace(/^(\.\/)+/u, "").replace(/\/+/gu, "/");
}

export function parentDirectory(path: string) {
  const normalized = normalizeFilePath(path);
  const separator = normalized.lastIndexOf("/");
  return separator > 0 ? normalized.slice(0, separator) : "";
}

export function directoryFilterKey(directory: string) {
  return directory ? "dir:" + directory : "root";
}

export interface CatalogDirectoryOption {
  key: string;
  path: string;
  count: number;
}

export function directoryOptions(paths: readonly string[]): CatalogDirectoryOption[] {
  const counts = new Map<string, number>();
  for (const path of paths) {
    const directory = parentDirectory(path);
    counts.set(directory, (counts.get(directory) ?? 0) + 1);
  }
  return [...counts].map(([path, count]) => ({
    key: directoryFilterKey(path),
    path,
    count,
  })).sort((left, right) => {
    if (!left.path) return 1;
    if (!right.path) return -1;
    return left.path.localeCompare(right.path);
  });
}

export interface DirectoryMoveGroup {
  sourceDirectory: string;
  destinationDirectory: string;
  moves: { path: string; destination: string; plan: string }[];
}

export interface DirectoryMovePreview {
  groups: DirectoryMoveGroup[];
  mappedCount: number;
  manualCount: number;
}

// 只为当前扫描页中目标唯一且无冲突的文件生成目录映射。用户仍需选择整组并确认关联。
export function directoryMovePreview(rows: MovePreview[]): DirectoryMovePreview {
  const unique = uniqueMoves(rows);
  const grouped = new Map<string, DirectoryMoveGroup>();
  for (const row of rows) {
    const destination = unique.get(row.path);
    if (!destination) continue;
    const choice = row.choices.find(item => item.destination === destination && item.plan);
    if (!choice?.plan) continue;
    const sourceDirectory = parentDirectory(row.path);
    const destinationDirectory = parentDirectory(choice.destination);
    const key = sourceDirectory + "\u0000" + destinationDirectory;
    const group = grouped.get(key) ?? {
      sourceDirectory,
      destinationDirectory,
      moves: [],
    };
    group.moves.push({ path: row.path, destination: choice.destination, plan: choice.plan });
    grouped.set(key, group);
  }
  const groups = [...grouped.values()]
    .filter(group => group.moves.length > 1)
    .sort((left, right) =>
      right.moves.length - left.moves.length ||
      left.sourceDirectory.localeCompare(right.sourceDirectory) ||
      left.destinationDirectory.localeCompare(right.destinationDirectory));
  const mappedCount = groups.reduce((sum, group) => sum + group.moves.length, 0);
  return {
    groups,
    mappedCount,
    manualCount: Math.max(0, rows.length - mappedCount),
  };
}
