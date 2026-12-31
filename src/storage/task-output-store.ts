import { createHash } from 'node:crypto';
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { join } from 'node:path';
import { isPortablePathSegment } from '../platform/paths.ts';
import { ApiError } from '../shared/errors.ts';

export interface TaskOutputRef {
  path: string;
  totalChars: number;
  totalBytes: number;
  digest: string;
}

export type TaskOutputFinalized =
  | {
      persisted: true;
      outputRef: TaskOutputRef;
      previewSummary: string;
    }
  | {
      persisted: false;
      inlineText: string;
      totalChars: number;
      totalBytes: number;
      digest: string;
    };

const DEFAULT_INLINE_LIMIT_CHARS = 64_000;
const PREVIEW_HEAD_CHARS = 4_000;
const PREVIEW_TAIL_CHARS = 4_000;

function safeSegment(value: string, label: string): string {
  if (!isPortablePathSegment(value)) {
    throw new ApiError(40001, `${label} 包含非法路径字符`);
  }
  return value;
}

function outputPaths(home: string, sessionId: string, taskId: string) {
  const safeSession = safeSegment(sessionId, '会话 ID');
  const safeTask = safeSegment(taskId, '任务 ID');
  const dir = join(home, 'task-outputs', safeSession);
  return {
    dir,
    txtPath: join(dir, `${safeTask}.txt`),
    metaPath: join(dir, `${safeTask}.meta.json`),
  };
}

/** 从末尾安全截取字符，避免切断 UTF-16 代理对（emoji）。 */
function safeSliceTail(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  let start = text.length - maxChars;
  const code = text.charCodeAt(start);
  if (code >= 0xdc00 && code <= 0xdfff && start + 1 < text.length) {
    start += 1;
  }
  return text.slice(start);
}

/** 从开头安全截取字符，避免切断 UTF-16 代理对（emoji）。 */
function safeSliceHead(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  let end = maxChars;
  const code = text.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) {
    end -= 1;
  }
  return text.slice(0, end);
}

/**
 * 第五轮 P1-3：创建不设总长度上限的任务正式输出写入器。
 * 小于内联阈值时保存在内存中；一旦超出则自动切换为顺序分块落盘，确保百万字以上正式结果不截断、不丢失、不撑爆事件载荷。
 */
export function createTaskOutputWriter(
  home: string,
  sessionId: string,
  taskId: string,
  options?: { inlineLimitChars?: number },
) {
  const inlineLimitChars = options?.inlineLimitChars ?? DEFAULT_INLINE_LIMIT_CHARS;
  const paths = outputPaths(home, sessionId, taskId);
  const hasher = createHash('sha256');
  const inlineChunks: string[] = [];
  let totalChars = 0;
  let totalBytes = 0;
  let headPreview = '';
  let tailPreview = '';
  let fd: number | null = null;
  let persisted = false;
  let closed = false;
  let writeError: unknown = null;

  const ensureFileOpen = () => {
    if (fd !== null) return;
    mkdirSync(paths.dir, { recursive: true, mode: 0o700 });
    fd = openSync(paths.txtPath, 'w', 0o600);
    persisted = true;
    for (const chunk of inlineChunks) {
      if (chunk.length > 0) {
        writeSync(fd, chunk, null, 'utf8');
      }
    }
    inlineChunks.length = 0;
  };

  const closeFd = () => {
    if (fd !== null) {
      try { closeSync(fd); } catch { /* 忽略重复关闭 */ }
      fd = null;
    }
  };

  const append = (delta: string) => {
    if (!delta || closed || writeError) return;
    hasher.update(delta, 'utf8');
    totalChars += delta.length;
    totalBytes += Buffer.byteLength(delta, 'utf8');
    if (headPreview.length < PREVIEW_HEAD_CHARS) {
      headPreview = safeSliceHead(headPreview + delta, PREVIEW_HEAD_CHARS);
    }
    tailPreview = safeSliceTail(tailPreview + delta, PREVIEW_TAIL_CHARS);
    try {
      if (!persisted && totalChars > inlineLimitChars) {
        inlineChunks.push(delta);
        ensureFileOpen();
        return;
      }
      if (persisted) {
        ensureFileOpen();
        writeSync(fd!, delta, null, 'utf8');
      } else {
        inlineChunks.push(delta);
      }
    } catch (error) {
      writeError = error;
      closeFd();
    }
  };

  const buildPreviewSummary = (): string => {
    const omitted = Math.max(0, totalChars - headPreview.length - tailPreview.length);
    if (omitted <= 0) return headPreview;
    return `${headPreview}\n…（正式输出共 ${totalChars} 字符，已完整落盘至 ${paths.txtPath}，中间省略 ${omitted} 字符）…\n${tailPreview}`;
  };

  const finalize = (): TaskOutputFinalized => {
    closed = true;
    closeFd();
    if (writeError) {
      const message = writeError instanceof Error ? writeError.message : String(writeError);
      throw new ApiError(50001, `任务正式输出落盘失败：${message}`);
    }
    const digest = hasher.digest('hex');
    if (persisted) {
      const outputRef: TaskOutputRef = {
        path: paths.txtPath,
        totalChars,
        totalBytes,
        digest,
      };
      writeFileSync(
        paths.metaPath,
        JSON.stringify({ ...outputRef, updatedAt: new Date().toISOString() }),
        { encoding: 'utf8', mode: 0o600, flush: true },
      );
      return {
        persisted: true,
        outputRef,
        previewSummary: buildPreviewSummary(),
      };
    }
    return {
      persisted: false,
      inlineText: inlineChunks.join(''),
      totalChars,
      totalBytes,
      digest,
    };
  };

  const partialSummary = (): string | null => {
    if (totalChars === 0) return null;
    if (!persisted) {
      const trimmed = inlineChunks.join('').trim();
      return trimmed || null;
    }
    return buildPreviewSummary().trim() || null;
  };

  const cleanup = () => {
    closed = true;
    closeFd();
    inlineChunks.length = 0;
    try { rmSync(paths.txtPath, { force: true }); } catch { /* 清理失败不覆盖主异常 */ }
    try { rmSync(paths.metaPath, { force: true }); } catch { /* 清理失败不覆盖主异常 */ }
  };

  return { append, finalize, partialSummary, cleanup, get totalChars() { return totalChars; } };
}

/** 读取已落盘任务正式输出的元信息（供重启后自动恢复 outputRef）。 */
export function readTaskOutputMeta(home: string, sessionId: string, taskId: string): TaskOutputRef | undefined {
  let paths;
  try {
    paths = outputPaths(home, sessionId, taskId);
  } catch {
    return undefined;
  }
  if (!existsSync(paths.metaPath)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(paths.metaPath, 'utf8')) as Partial<TaskOutputRef>;
    if (
      typeof parsed.path === 'string' &&
      typeof parsed.totalChars === 'number' &&
      typeof parsed.totalBytes === 'number' &&
      typeof parsed.digest === 'string' &&
      /^[a-f0-9]{64}$/u.test(parsed.digest)
    ) {
      return {
        path: paths.txtPath,
        totalChars: parsed.totalChars,
        totalBytes: parsed.totalBytes,
        digest: parsed.digest,
      };
    }
  } catch {
    return undefined;
  }
  return undefined;
}

/**
 * 读取任务完整正式输出并校验 SHA-256 摘要；文件损坏或缺失时显式报错，绝不静默返回残缺文本。
 * 若任务输出未落盘，直接返回内联摘要文本。
 */
export function readTaskOutput(
  home: string,
  sessionId: string,
  taskId: string,
  fallbackInline?: string | null,
): string {
  const meta = readTaskOutputMeta(home, sessionId, taskId);
  if (!meta) return fallbackInline ?? '';
  if (!existsSync(meta.path)) {
    throw new ApiError(50001, `任务正式输出文件已缺失：${meta.path}`);
  }
  const content = readFileSync(meta.path, 'utf8');
  const actualDigest = createHash('sha256').update(content, 'utf8').digest('hex');
  if (actualDigest !== meta.digest) {
    throw new ApiError(50001, `任务正式输出校验失败（内容摘要不匹配）：${meta.path}`);
  }
  return content;
}

/** 按字符偏移读取已落盘输出分片。 */
export function readTaskOutputSlice(
  home: string,
  sessionId: string,
  taskId: string,
  offset: number,
  length: number,
): string {
  const full = readTaskOutput(home, sessionId, taskId, '');
  const start = Math.max(0, Math.trunc(offset));
  const count = Math.max(0, Math.trunc(length));
  return full.slice(start, start + count);
}

/** 会话清理时回收该会话下全部已落盘的任务正式输出文件。 */
export function removeSessionTaskOutputs(home: string, sessionId: string) {
  try {
    const safeSession = safeSegment(sessionId, '会话 ID');
    rmSync(join(home, 'task-outputs', safeSession), { recursive: true, force: true });
  } catch {
    // 清理异常不影响主流程。
  }
}
