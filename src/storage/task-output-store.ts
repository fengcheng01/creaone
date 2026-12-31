import { createHash } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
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

/** 单个落盘块的索引元数据（charOffset 与 charLength 均为 UTF-16 码元单位）。 */
export interface TaskOutputChunkMeta {
  charOffset: number;
  charLength: number;
  byteOffset: number;
  byteLength: number;
  digest: string;
}

/** 磁盘元数据文件内容，在兼容 TaskOutputRef 的基础上附带可选的分块索引。 */
export interface TaskOutputMeta extends TaskOutputRef {
  chunks?: TaskOutputChunkMeta[];
  updatedAt?: string;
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
const OUTPUT_CHUNK_TARGET_CHARS = 16_384;
const PREVIEW_HEAD_CHARS = 4_000;
const PREVIEW_TAIL_CHARS = 4_000;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/u;

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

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
    metaTmpPath: join(dir, `${safeTask}.meta.json.tmp`),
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
  if (isHighSurrogate(code)) {
    end -= 1;
  }
  return text.slice(0, end);
}

/** 循环写入全部字节，处理 writeSync 返回值小于缓冲区长度的短写情况。 */
export function writeAllSync(fd: number, buf: Buffer): void {
  let written = 0;
  while (written < buf.length) {
    const n = writeSync(fd, buf, written, buf.length - written);
    if (!Number.isInteger(n) || n <= 0) {
      throw new ApiError(50001, '任务正式输出写入未完成');
    }
    written += n;
  }
}

/** 循环读取指定字节区间，处理 readSync 短读情况。 */
function readExactSync(fd: number, length: number, position: number): Buffer {
  const buf = Buffer.allocUnsafe(length);
  let totalRead = 0;
  while (totalRead < length) {
    const n = readSync(fd, buf, totalRead, length - totalRead, position + totalRead);
    if (!Number.isInteger(n) || n <= 0) {
      throw new ApiError(50001, '任务正式输出文件读取不完整');
    }
    totalRead += n;
  }
  return buf;
}

/** 原子写入元数据文件：先写临时文件并 fsync，再 rename 覆盖正式路径。 */
function writeMetaAtomically(metaPath: string, metaTmpPath: string, payload: string): void {
  const buf = Buffer.from(payload, 'utf8');
  let fd: number | null = null;
  try {
    fd = openSync(metaTmpPath, 'w', 0o600);
    writeAllSync(fd, buf);
    fsyncSync(fd);
    closeSync(fd);
    fd = null;
    renameSync(metaTmpPath, metaPath);
  } catch (error) {
    if (fd !== null) {
      try { closeSync(fd); } catch { /* 忽略关闭失败 */ }
    }
    try { rmSync(metaTmpPath, { force: true }); } catch { /* 忽略临时文件清理失败 */ }
    throw error;
  }
}

function sha256Hex(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

function isValidChunkList(
  chunks: unknown,
  totalChars: number,
  totalBytes: number,
): chunks is TaskOutputChunkMeta[] {
  if (!Array.isArray(chunks) || chunks.length === 0) return totalChars === 0 && totalBytes === 0 && Array.isArray(chunks);
  let expectedChar = 0;
  let expectedByte = 0;
  for (const item of chunks) {
    if (!item || typeof item !== 'object') return false;
    const chunk = item as Partial<TaskOutputChunkMeta>;
    if (
      typeof chunk.charOffset !== 'number' || !Number.isSafeInteger(chunk.charOffset) ||
      typeof chunk.charLength !== 'number' || !Number.isSafeInteger(chunk.charLength) || chunk.charLength <= 0 ||
      typeof chunk.byteOffset !== 'number' || !Number.isSafeInteger(chunk.byteOffset) ||
      typeof chunk.byteLength !== 'number' || !Number.isSafeInteger(chunk.byteLength) || chunk.byteLength <= 0 ||
      typeof chunk.digest !== 'string' || !SHA256_HEX_RE.test(chunk.digest)
    ) {
      return false;
    }
    if (chunk.charOffset !== expectedChar || chunk.byteOffset !== expectedByte) return false;
    expectedChar += chunk.charLength;
    expectedByte += chunk.byteLength;
  }
  return expectedChar === totalChars && expectedByte === totalBytes;
}

/**
 * 创建不设总长度上限的任务正式输出写入器。
 * - 小于内联阈值时保存在内存中，超出后自动切换为按完整字符边界分块落盘；
 * - 暂存分片末尾尚未配对的 UTF-16 高代理项，合并后再统一 UTF-8 编码、计量、哈希与写盘，避免 emoji 被拆坏；
 * - 写入采用循环 writeAllSync 防止短写，finalize 时执行 fsync 并原子发布元数据。
 */
export function createTaskOutputWriter(
  home: string,
  sessionId: string,
  taskId: string,
  options?: { inlineLimitChars?: number; chunkTargetChars?: number },
) {
  const inlineLimitChars = options?.inlineLimitChars ?? DEFAULT_INLINE_LIMIT_CHARS;
  const chunkTargetChars = Math.max(1, Math.trunc(options?.chunkTargetChars ?? OUTPUT_CHUNK_TARGET_CHARS));
  const paths = outputPaths(home, sessionId, taskId);
  const hasher = createHash('sha256');
  const inlineChunks: string[] = [];
  const chunkIndex: TaskOutputChunkMeta[] = [];
  let pendingHighSurrogate = '';
  let pendingDiskText = '';
  let flushedChars = 0;
  let flushedBytes = 0;
  let totalChars = 0;
  let totalBytes = 0;
  let headPreview = '';
  let tailPreview = '';
  let fd: number | null = null;
  let persisted = false;
  let closed = false;
  let writeError: unknown = null;

  const closeFd = () => {
    if (fd !== null) {
      try { closeSync(fd); } catch { /* 忽略重复关闭 */ }
      fd = null;
    }
  };

  /** 将完整的非空 UTF-16 字符串（不含孤立高代理尾项）编码为一个磁盘块并写入索引。 */
  const flushDiskChunk = (text: string) => {
    if (!text) return;
    const buf = Buffer.from(text, 'utf8');
    writeAllSync(fd!, buf);
    chunkIndex.push({
      charOffset: flushedChars,
      charLength: text.length,
      byteOffset: flushedBytes,
      byteLength: buf.length,
      digest: sha256Hex(buf),
    });
    flushedChars += text.length;
    flushedBytes += buf.length;
  };

  /** 将待落盘缓冲按 chunkTargetChars 切分写出，切分点绝不切断代理对。 */
  const drainDiskBuffer = (forceAll: boolean) => {
    while (pendingDiskText.length >= chunkTargetChars) {
      let cut = chunkTargetChars;
      if (isHighSurrogate(pendingDiskText.charCodeAt(cut - 1))) {
        if (cut < pendingDiskText.length) {
          cut += 1;
        } else {
          break;
        }
      }
      const slice = pendingDiskText.slice(0, cut);
      pendingDiskText = pendingDiskText.slice(cut);
      flushDiskChunk(slice);
    }
    if (forceAll && pendingDiskText.length > 0) {
      const rest = pendingDiskText;
      pendingDiskText = '';
      flushDiskChunk(rest);
    }
  };

  const ensureFileOpen = () => {
    if (fd !== null) return;
    mkdirSync(paths.dir, { recursive: true, mode: 0o700 });
    fd = openSync(paths.txtPath, 'w', 0o600);
    persisted = true;
    for (const chunk of inlineChunks) {
      if (chunk.length > 0) pendingDiskText += chunk;
    }
    inlineChunks.length = 0;
    drainDiskBuffer(false);
  };

  const commitChunk = (text: string) => {
    if (!text) return;
    const buf = Buffer.from(text, 'utf8');
    hasher.update(buf);
    totalChars += text.length;
    totalBytes += buf.length;
    if (headPreview.length < PREVIEW_HEAD_CHARS) {
      headPreview = safeSliceHead(headPreview + text, PREVIEW_HEAD_CHARS);
    }
    tailPreview = safeSliceTail(tailPreview + text, PREVIEW_TAIL_CHARS);
    try {
      if (!persisted && totalChars > inlineLimitChars) {
        inlineChunks.push(text);
        ensureFileOpen();
        return;
      }
      if (persisted) {
        ensureFileOpen();
        pendingDiskText += text;
        drainDiskBuffer(false);
      } else {
        inlineChunks.push(text);
      }
    } catch (error) {
      writeError = error;
      closeFd();
    }
  };

  const append = (delta: string) => {
    if (!delta || closed || writeError) return;
    const merged = pendingHighSurrogate + delta;
    pendingHighSurrogate = '';
    if (!merged) return;
    if (isHighSurrogate(merged.charCodeAt(merged.length - 1))) {
      pendingHighSurrogate = merged.slice(-1);
      const prefix = merged.slice(0, -1);
      if (prefix) commitChunk(prefix);
      return;
    }
    commitChunk(merged);
  };

  const buildPreviewSummary = (): string => {
    const omitted = Math.max(0, totalChars - headPreview.length - tailPreview.length);
    if (omitted <= 0) return headPreview;
    return `${headPreview}\n…（正式输出共 ${totalChars} 字符，已完整落盘至 ${paths.txtPath}，中间省略 ${omitted} 字符）…\n${tailPreview}`;
  };

  const finalize = (): TaskOutputFinalized => {
    if (!closed && !writeError && pendingHighSurrogate) {
      const dangling = pendingHighSurrogate;
      pendingHighSurrogate = '';
      commitChunk(dangling);
    }
    closed = true;
    if (writeError) {
      closeFd();
      const message = writeError instanceof Error ? writeError.message : String(writeError);
      throw new ApiError(50001, `任务正式输出落盘失败：${message}`);
    }
    if (persisted) {
      try {
        drainDiskBuffer(true);
        if (flushedChars !== totalChars || flushedBytes !== totalBytes) {
          throw new ApiError(50001, '任务正式输出字节或字符计数不一致');
        }
        if (fd !== null) {
          fsyncSync(fd);
          closeSync(fd);
          fd = null;
        }
      } catch (error) {
        closeFd();
        const message = error instanceof Error ? error.message : String(error);
        throw new ApiError(50001, `任务正式输出落盘失败：${message}`);
      }
    } else {
      closeFd();
    }
    const digest = hasher.digest('hex');
    if (persisted) {
      const outputRef: TaskOutputRef = {
        path: paths.txtPath,
        totalChars,
        totalBytes,
        digest,
      };
      const meta: TaskOutputMeta = {
        ...outputRef,
        chunks: chunkIndex,
        updatedAt: new Date().toISOString(),
      };
      writeMetaAtomically(paths.metaPath, paths.metaTmpPath, JSON.stringify(meta));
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
    const liveChars = totalChars + pendingHighSurrogate.length;
    if (liveChars === 0) return null;
    if (!persisted) {
      const trimmed = (inlineChunks.join('') + pendingHighSurrogate).trim();
      return trimmed || null;
    }
    return buildPreviewSummary().trim() || null;
  };

  const cleanup = () => {
    closed = true;
    closeFd();
    pendingHighSurrogate = '';
    pendingDiskText = '';
    inlineChunks.length = 0;
    try { rmSync(paths.txtPath, { force: true }); } catch { /* 清理失败不覆盖主异常 */ }
    try { rmSync(paths.metaPath, { force: true }); } catch { /* 清理失败不覆盖主异常 */ }
    try { rmSync(paths.metaTmpPath, { force: true }); } catch { /* 清理失败不覆盖主异常 */ }
  };

  return {
    append,
    finalize,
    partialSummary,
    cleanup,
    get totalChars() { return totalChars + pendingHighSurrogate.length; },
  };
}

function parseMetaOrThrow(metaPath: string, txtPath: string): TaskOutputMeta {
  let raw: string;
  try {
    raw = readFileSync(metaPath, 'utf8');
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new ApiError(50001, `任务正式输出元数据无法读取：${metaPath}（${message}）`);
  }
  let parsed: Partial<TaskOutputMeta>;
  try {
    parsed = JSON.parse(raw) as Partial<TaskOutputMeta>;
  } catch {
    throw new ApiError(50001, `任务正式输出元数据已损坏（无效 JSON）：${metaPath}`);
  }
  if (
    typeof parsed.path !== 'string' ||
    typeof parsed.totalChars !== 'number' || !Number.isSafeInteger(parsed.totalChars) || parsed.totalChars < 0 ||
    typeof parsed.totalBytes !== 'number' || !Number.isSafeInteger(parsed.totalBytes) || parsed.totalBytes < 0 ||
    typeof parsed.digest !== 'string' || !SHA256_HEX_RE.test(parsed.digest)
  ) {
    throw new ApiError(50001, `任务正式输出元数据字段无效：${metaPath}`);
  }
  const meta: TaskOutputMeta = {
    path: txtPath,
    totalChars: parsed.totalChars,
    totalBytes: parsed.totalBytes,
    digest: parsed.digest,
  };
  if (parsed.chunks !== undefined) {
    if (!isValidChunkList(parsed.chunks, parsed.totalChars, parsed.totalBytes)) {
      throw new ApiError(50001, `任务正式输出分块索引无效：${metaPath}`);
    }
    meta.chunks = parsed.chunks;
  }
  if (typeof parsed.updatedAt === 'string') meta.updatedAt = parsed.updatedAt;
  return meta;
}

function assertMetaMatchesExpected(meta: TaskOutputMeta, expectedRef: TaskOutputRef | null | undefined, metaPath: string) {
  if (!expectedRef) return;
  if (
    meta.digest !== expectedRef.digest ||
    meta.totalChars !== expectedRef.totalChars ||
    meta.totalBytes !== expectedRef.totalBytes
  ) {
    throw new ApiError(50001, `任务正式输出元数据与持久引用不匹配：${metaPath}`);
  }
}

/** 解析并严格校验已落盘任务元数据；仅在不存在时返回 undefined，文件损坏时直接抛出异常。 */
function loadStrictMeta(
  home: string,
  sessionId: string,
  taskId: string,
  expectedRef?: TaskOutputRef | null,
): TaskOutputMeta | undefined {
  const paths = outputPaths(home, sessionId, taskId);
  const metaExists = existsSync(paths.metaPath);
  if (!metaExists) {
    if (expectedRef) {
      throw new ApiError(50001, `任务正式输出元数据已缺失：${paths.metaPath}`);
    }
    return undefined;
  }
  const meta = parseMetaOrThrow(paths.metaPath, paths.txtPath);
  assertMetaMatchesExpected(meta, expectedRef, paths.metaPath);
  return meta;
}

/** 读取已落盘任务正式输出的元信息（供兼容性探测使用，损坏或不存在时返回 undefined）。 */
export function readTaskOutputMeta(home: string, sessionId: string, taskId: string): TaskOutputRef | undefined {
  let paths;
  try {
    paths = outputPaths(home, sessionId, taskId);
  } catch {
    return undefined;
  }
  if (!existsSync(paths.metaPath)) return undefined;
  try {
    const meta = parseMetaOrThrow(paths.metaPath, paths.txtPath);
    return {
      path: meta.path,
      totalChars: meta.totalChars,
      totalBytes: meta.totalBytes,
      digest: meta.digest,
    };
  } catch {
    return undefined;
  }
}

/**
 * 读取任务完整正式输出并校验原始字节 SHA-256 摘要；
 * - 若持久记录已携带 expectedRef，则任何元数据缺失/损坏、正文缺失或校验失败均显式报错，绝不回退预览摘要；
 * - 仅当 expectedRef 为空且磁盘无元数据时才返回内联正文。
 */
export function readTaskOutput(
  home: string,
  sessionId: string,
  taskId: string,
  fallbackInline?: string | null,
  expectedRef?: TaskOutputRef | null,
): string {
  const meta = loadStrictMeta(home, sessionId, taskId, expectedRef);
  if (!meta) return fallbackInline ?? '';
  if (!existsSync(meta.path)) {
    throw new ApiError(50001, `任务正式输出文件已缺失：${meta.path}`);
  }
  const size = statSync(meta.path).size;
  if (size !== meta.totalBytes) {
    throw new ApiError(50001, `任务正式输出校验失败（文件长度不匹配，预期 ${meta.totalBytes} 字节，实际 ${size} 字节）：${meta.path}`);
  }
  const raw = readFileSync(meta.path);
  const actualDigest = sha256Hex(raw);
  if (actualDigest !== meta.digest) {
    throw new ApiError(50001, `任务正式输出校验失败（内容摘要不匹配）：${meta.path}`);
  }
  return raw.toString('utf8');
}

/** 二分查找包含指定字符偏移的首个块索引。 */
function findChunkIndex(chunks: readonly TaskOutputChunkMeta[], charOffset: number): number {
  let lo = 0;
  let hi = chunks.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const chunk = chunks[mid];
    if (charOffset < chunk.charOffset) {
      hi = mid - 1;
    } else if (charOffset >= chunk.charOffset + chunk.charLength) {
      lo = mid + 1;
    } else {
      return mid;
    }
  }
  return Math.max(0, Math.min(chunks.length - 1, lo));
}

/**
 * 按 UTF-16 码元偏移读取任务正式输出分片（与 JS string.slice 偏移语义完全一致）。
 * - 负数归零、小数向零取整；length 为 0 或 offset >= totalChars 时返回空串；
 * - 连续顺序分页拼接与完整正文逐码元一致（含中文、emoji 与跨块边界）；
 * - 内联任务直接切取 fallbackInline；已落盘且带分块索引的任务仅按需读取命中的少量块并校验块级 SHA-256，绝不加载全文。
 */
export function readTaskOutputSlice(
  home: string,
  sessionId: string,
  taskId: string,
  offset: number,
  length: number,
  fallbackInline?: string | null,
  expectedRef?: TaskOutputRef | null,
): string {
  const start = Math.max(0, Math.trunc(offset));
  const count = Math.max(0, Math.trunc(length));
  const meta = loadStrictMeta(home, sessionId, taskId, expectedRef);
  if (!meta) {
    const inline = fallbackInline ?? '';
    if (count === 0 || start >= inline.length) return '';
    return inline.slice(start, start + count);
  }
  if (!existsSync(meta.path)) {
    throw new ApiError(50001, `任务正式输出文件已缺失：${meta.path}`);
  }
  const size = statSync(meta.path).size;
  if (size !== meta.totalBytes) {
    throw new ApiError(50001, `任务正式输出校验失败（文件长度不匹配，预期 ${meta.totalBytes} 字节，实际 ${size} 字节）：${meta.path}`);
  }
  if (count === 0 || start >= meta.totalChars) return '';
  const end = Math.min(meta.totalChars, start + count);
  if (!meta.chunks || meta.chunks.length === 0) {
    // 兼容旧版无分块索引的落盘元数据：校验全文摘要后切片。
    const full = readTaskOutput(home, sessionId, taskId, fallbackInline, expectedRef);
    return full.slice(start, end);
  }
  const firstIdx = findChunkIndex(meta.chunks, start);
  const lastIdx = findChunkIndex(meta.chunks, end - 1);
  let fd: number | null = null;
  try {
    fd = openSync(meta.path, 'r');
    const parts: string[] = [];
    for (let i = firstIdx; i <= lastIdx; i++) {
      const chunk = meta.chunks[i];
      const buf = readExactSync(fd, chunk.byteLength, chunk.byteOffset);
      if (sha256Hex(buf) !== chunk.digest) {
        throw new ApiError(50001, `任务正式输出分块校验失败（内容摘要不匹配）：${meta.path}#${i}`);
      }
      const text = buf.toString('utf8');
      if (text.length !== chunk.charLength) {
        throw new ApiError(50001, `任务正式输出分块长度不一致：${meta.path}#${i}`);
      }
      const localStart = Math.max(0, start - chunk.charOffset);
      const localEnd = Math.min(chunk.charLength, end - chunk.charOffset);
      if (localEnd > localStart) {
        parts.push(text.slice(localStart, localEnd));
      }
    }
    return parts.join('');
  } finally {
    if (fd !== null) {
      try { closeSync(fd); } catch { /* 忽略关闭失败 */ }
    }
  }
}

/** 会话清理时回收该会话下全部已落盘的任务正式输出文件，返回清理结果以便调用方记录告警。 */
export function removeSessionTaskOutputs(home: string, sessionId: string): { removed: boolean; error?: string } {
  try {
    const safeSession = safeSegment(sessionId, '会话 ID');
    const target = join(home, 'task-outputs', safeSession);
    rmSync(target, { recursive: true, force: true });
    return { removed: true };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { removed: false, error: message };
  }
}
