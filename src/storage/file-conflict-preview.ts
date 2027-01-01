import { createHash } from 'node:crypto';
import { formatPatch, structuredPatch } from 'diff';
import type {
  FileConflictConfirmation, FileConflictPreview, FileConflictSide,
} from '../shared/contract.ts';
import type { FileState } from './file-state.ts';

const previewChars = 12_000;
const diffInputBytes = 512 * 1024;
const diffChars = 16_000;

function sha256(state: FileState) {
  return state ? createHash('sha256').update(state.bytes).digest('hex') : '';
}

function binary(state: FileState) {
  return Boolean(state && (state.bytes.includes(0) || state.bytes.length > diffInputBytes));
}

function side(state: FileState): FileConflictSide {
  if (!state) return { state: 'missing', size: 0, binary: false, sha256: '', mode: null };
  const isBinary = binary(state);
  if (isBinary) {
    return { state: 'file', size: state.bytes.length, binary: true, sha256: sha256(state), mode: state.mode };
  }
  const text = state.bytes.toString('utf8');
  return {
    state: 'file',
    size: state.bytes.length,
    binary: false,
    sha256: sha256(state),
    mode: state.mode,
    textPreview: text.slice(0, previewChars),
    truncated: text.length > previewChars,
  };
}

/** 用户确认只绑定这一份预览。任何文件被加入、移除或双方内容/权限变化，旧确认都不再匹配。 */
export function fileConflictConfirmation(files: readonly FileConflictPreview[]): FileConflictConfirmation {
  return {
    files: files.map(file => ({
      filePath: file.filePath,
      currentSha256: file.current.sha256,
      currentMode: file.current.mode,
      incomingSha256: file.incoming.sha256,
      incomingMode: file.incoming.mode,
    })),
  };
}

export function fileConflictConfirmationMatches(
  confirmation: FileConflictConfirmation | undefined,
  files: readonly FileConflictPreview[],
) {
  if (!confirmation || confirmation.files.length !== files.length) return false;
  const expected = fileConflictConfirmation(files).files
    .map(file => JSON.stringify(file)).sort();
  const actual = confirmation.files.map(file => JSON.stringify(file)).sort();
  return expected.every((file, index) => file === actual[index]);
}

/** 整轮回滚同时包含普通快照与 Git 检查点时，各来源核对自己负责的那部分指纹。 */
export function fileConflictConfirmationCovers(
  confirmation: FileConflictConfirmation | undefined,
  files: readonly FileConflictPreview[],
) {
  if (!confirmation || !files.length) return false;
  const confirmed = new Map(confirmation.files.map(file => [file.filePath, JSON.stringify(file)]));
  return fileConflictConfirmation(files).files.every(file =>
    confirmed.get(file.filePath) === JSON.stringify(file));
}

/**
 * 生成写入前冲突预览。界面用它比较“目标当前内容”和“本次将写入内容”，
 * 而不是只显示一条通用冲突提示。预览限制大小并保留内容指纹，二进制或大文件不伪装成文本差异。
 */
export function conflictPreview(filePath: string, current: FileState, incoming: FileState): FileConflictPreview {
  const currentSide = side(current);
  const incomingSide = side(incoming);
  const label = filePath.replaceAll('\\', '/').replace(/[\r\n\t]/gu, ' ');
  const comparable = !currentSide.binary && !incomingSide.binary;
  const patch = comparable
    ? structuredPatch(
      current ? 'a/' + label : '/dev/null',
      incoming ? 'b/' + label : '/dev/null',
      current?.bytes.toString('utf8') ?? '',
      incoming?.bytes.toString('utf8') ?? '',
      undefined,
      undefined,
      { timeout: 500 },
    )
    : undefined;
  const lines = patch?.hunks.flatMap(hunk => hunk.lines) ?? [];
  const full = patch ? formatPatch(patch) : '';
  return {
    filePath,
    current: currentSide,
    incoming: incomingSide,
    additions: lines.filter(line => line.startsWith('+')).length,
    deletions: lines.filter(line => line.startsWith('-')).length,
    diffText: full.slice(0, diffChars),
    diffTruncated: full.length > diffChars,
    reason: !comparable
      ? '文件为二进制或较大，无法生成完整逐行差异；已显示两侧内容的首段或指纹。'
      : patch ? undefined : '当前内容与将写入内容没有可显示的文本差异。',
  };
}
