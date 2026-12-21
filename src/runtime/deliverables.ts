import { Worker } from 'node:worker_threads';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { basename, extname, join, relative, resolve } from 'node:path';
import {
  classifyExternalFilePath,
  isAbsoluteDeliverablePath,
  resolveSessionFile,
} from '../platform/paths.ts';
import type {
  DeliverableContext,
  DeliverableErrorReason,
  DeliverableInfo,
  DeliverableResult,
} from '../shared/contract.ts';
import { ApiError } from '../shared/errors.ts';
import type { Store } from '../storage/db.ts';
import { isBareFileName, linkedAssistantContents, lookupMessageFileReference } from '../storage/message-file-lookup.ts';
import { sessionFiles } from '../storage/session-files.ts';
import { mentionedFiles } from '../storage/file-sources.ts';
import {
  isSessionFileLookupInput,
  lookupSessionFileDetailed,
  type SessionFileLookupDetailed,
} from '../storage/session-file-lookup.ts';
import { imageInfo } from './attachments.ts';
import { deliverableFileRevision, deliverableVideoMime } from '../../common/deliverable.ts';

export interface DeliverableLookupJobs {
  run(job: { type: 'deliverableLookup'; sessionId: string; input: string }): Promise<unknown>;
}

export interface DeliverableErrorMeta {
  reason: DeliverableErrorReason;
  resolvedPath?: string;
  candidates?: string[];
  canSelectFile?: boolean;
  hasHistoryHint?: boolean;
}

/** 带结构化错误分类与操作建议的文件解析异常。 */
export class DeliverableError extends ApiError {
  readonly deliverableReason: DeliverableErrorReason;
  readonly resolvedPath?: string;
  readonly candidates?: string[];
  readonly canSelectFile?: boolean;
  readonly hasHistoryHint?: boolean;

  constructor(code: ApiError['code'], message: string, meta: DeliverableErrorMeta) {
    super(code, message);
    this.deliverableReason = meta.reason;
    this.resolvedPath = meta.resolvedPath;
    this.candidates = meta.candidates;
    this.canSelectFile = meta.canSelectFile;
    this.hasHistoryHint = meta.hasHistoryHint;
  }
}

export function serializeDeliverableError(error: unknown, fallback = '文件操作失败，请检查文件或应用是否可用'): Extract<DeliverableResult, { ok: false }> {
  if (error instanceof DeliverableError) {
    return {
      ok: false,
      code: error.code,
      reason: error.deliverableReason,
      message: error.message,
      ...(error.resolvedPath ? { resolvedPath: error.resolvedPath } : {}),
      ...(error.candidates?.length ? { candidates: error.candidates } : {}),
      ...(error.canSelectFile !== undefined ? { canSelectFile: error.canSelectFile } : {}),
      ...(error.hasHistoryHint !== undefined ? { hasHistoryHint: error.hasHistoryHint } : {}),
    };
  }
  if (error instanceof ApiError) {
    const reason: DeliverableErrorReason = error.code === 40301 ? 'denied'
      : error.code === 40401 ? 'missing'
      : error.code === 40901 ? 'changed'
      : 'read_failed';
    return { ok: false, code: error.code, reason, message: error.message };
  }
  return { ok: false, reason: 'read_failed', message: fallback };
}

function normalizeHistoryKey(rootPath: string | null, home: string, sessionId: string, value: string): string {
  const base = rootPath ?? join(home, 'exports', sessionId);
  const full = resolve(base, value.replaceAll('\\', '/')).replaceAll('\\', '/');
  return process.platform === 'win32' ? full.toLowerCase() : full;
}

/**
 * 仅依据可信的历史记录表（快照、Git 检查点、移动记录）判断是否存在可找回线索，
 * 绝不把仅“回复提及”视为文件曾存在或可恢复。
 */
export function hasTrustedFileHistory(
  store: Store,
  rootPath: string | null,
  home: string,
  sessionId: string,
  targetPath: string,
): boolean {
  const key = normalizeHistoryKey(rootPath, home, sessionId, targetPath);
  for (const row of store.db.prepare('SELECT file_path AS path FROM file_snapshots WHERE session_id=?').iterate(sessionId)) {
    if (typeof row.path === 'string' && normalizeHistoryKey(rootPath, home, sessionId, row.path) === key) {
      return true;
    }
  }
  for (const row of store.db.prepare('SELECT origin, destination FROM file_moves WHERE session_id=?').iterate(sessionId)) {
    if (typeof row.origin === 'string' && normalizeHistoryKey(rootPath, home, sessionId, row.origin) === key) {
      return true;
    }
    if (typeof row.destination === 'string' && normalizeHistoryKey(rootPath, home, sessionId, row.destination) === key) {
      return true;
    }
  }
  for (const row of store.db.prepare(`SELECT c.repo_root AS repo, f.path
    FROM file_checkpoint_paths f JOIN git_checkpoints c ON c.id=f.checkpoint_id
    WHERE f.session_id=? AND c.after_tree IS NOT NULL`).iterate(sessionId)) {
    if (typeof row.repo === 'string' && typeof row.path === 'string'
      && normalizeHistoryKey(rootPath, home, sessionId, join(row.repo, row.path)) === key) {
      return true;
    }
  }
  return false;
}

function comparableFilePath(value: string): string {
  const normalized = resolve(value.replaceAll('\\', '/')).replaceAll('\\', '/');
  return process.platform === 'win32' ? normalized.normalize('NFC').toLowerCase() : normalized;
}

/**
 * 判断工作区外目标是否明确出现在当前会话的助手回复或已索引产物中。
 * 仅用于把用户点击会话内文件引用视为一次显式只读预览授权，不放宽路径安全分类。
 */
export function isSessionReferencedExternalFile(
  store: Store,
  sessionId: string,
  targetPath: string,
  context?: DeliverableContext,
): boolean {
  const targetKey = comparableFilePath(targetPath);
  for (const content of linkedAssistantContents(store, sessionId, context)) {
    for (const candidate of mentionedFiles(content)) {
      if (isAbsoluteDeliverablePath(candidate) && comparableFilePath(candidate) === targetKey) return true;
    }
  }
  const rows = store.db.prepare(
    "SELECT path FROM file_sources WHERE session_id=? AND kind IN ('mention','export')",
  ).iterate(sessionId) as Iterable<{ path?: unknown }>;
  for (const row of rows) {
    if (typeof row.path === 'string' && isAbsoluteDeliverablePath(row.path)
        && comparableFilePath(row.path) === targetKey) return true;
  }
  return false;
}

function resolveSessionLookup(lookup: SessionFileLookupDetailed): string | undefined {
  switch (lookup.status) {
    case 'ambiguous':
      throw new DeliverableError(40901, '会话中存在多个同名文件，请从产物列表选择完整路径', {
        reason: 'ambiguous',
        candidates: lookup.candidates,
      });
    case 'incomplete':
      throw new DeliverableError(40901, '会话产物清单不完整，无法确认唯一文件，请从产物列表选择完整路径', {
        reason: 'incomplete',
        ...(lookup.candidates?.length ? { candidates: lookup.candidates } : {}),
      });
    case 'found':
      return lookup.path;
    default:
      return undefined;
  }
}

function resolveCatalogSessionFile(store: Store, home: string, sessionId: string, input: string) {
  if (!isSessionFileLookupInput(input)) return undefined;
  return resolveSessionLookup(lookupSessionFileDetailed(sessionFiles(store, home, sessionId), input));
}

function isSessionFileLookup(value: unknown): value is SessionFileLookupDetailed {
  if (!value || typeof value !== 'object') return false;
  const result = value as { status?: unknown; path?: unknown; candidates?: unknown };
  if (result.status === 'found') return typeof result.path === 'string' && result.path.length > 0;
  if (result.status === 'ambiguous') {
    return result.candidates === undefined || (Array.isArray(result.candidates) && result.candidates.every(item => typeof item === 'string'));
  }
  return result.status === 'incomplete' || result.status === 'missing' || result.status === 'invalid';
}

function normalizeLookupResult(value: SessionFileLookupDetailed): SessionFileLookupDetailed {
  if (value.status === 'ambiguous') {
    return { status: 'ambiguous', candidates: Array.isArray(value.candidates) ? value.candidates : [] };
  }
  return value;
}

function throwBoundaryDenied(effectiveInput: string, home: string): never {
  if (classifyExternalFilePath(effectiveInput, home) === 'selectable') {
    throw new DeliverableError(40301, '文件在当前工作区之外，请选择此文件以预览', {
      reason: 'needs_selection',
      resolvedPath: effectiveInput,
      canSelectFile: true,
    });
  }
  throw new DeliverableError(40301, '此路径不允许预览', {
    reason: 'denied',
    canSelectFile: false,
  });
}

function throwMissingError(
  store: Store,
  rootPath: string | null,
  home: string,
  sessionId: string,
  effectiveInput: string,
): never {
  const hasHistoryHint = hasTrustedFileHistory(store, rootPath, home, sessionId, effectiveInput);
  throw new DeliverableError(40401, '文件不存在或已移动', {
    reason: 'missing',
    resolvedPath: effectiveInput,
    hasHistoryHint,
  });
}

function resolveMessageBinding(store: Store, sessionId: string, input: string, context?: DeliverableContext) {
  if (!context) return { effectiveInput: input, boundFromMessage: false };
  const lookup = lookupMessageFileReference(store, sessionId, context, input);
  if (lookup.status === 'ambiguous') {
    throw new DeliverableError(40901, '同一回复中存在多个同名文件，请选择具体路径', {
      reason: 'ambiguous',
      candidates: lookup.candidates,
    });
  }
  if (lookup.status === 'found') {
    return { effectiveInput: lookup.path, boundFromMessage: true };
  }
  return { effectiveInput: input, boundFromMessage: false };
}

export interface ResolvedDeliverable {
  target: string;
  stat: ReturnType<typeof resolveSessionFile>['stat'];
  referencePath?: string;
  externalGrantId?: string;
  externalReadOnly?: boolean;
}

function resolvedDeliverable(
  rootPath: string | null,
  home: string,
  sessionId: string,
  file: ReturnType<typeof resolveSessionFile>,
): ResolvedDeliverable {
  const base = rootPath ?? join(home, 'exports', sessionId);
  return {
    ...file,
    referencePath: relative(base, file.target).replaceAll('\\', '/'),
  };
}

// 路径来自模型回复，只有会话和桌面宿主能决定可访问的目录。
export function resolveDeliverable(
  store: Store,
  home: string,
  sessionId: string,
  input: string,
  context?: DeliverableContext,
): ResolvedDeliverable {
  const session = store.session(sessionId);
  const rootPath = store.workspace(session.workspaceId).rootPath;
  const { effectiveInput, boundFromMessage } = resolveMessageBinding(store, sessionId, input, context);
  let file: ReturnType<typeof resolveSessionFile>;
  try {
    file = resolveSessionFile(rootPath, home, sessionId, effectiveInput);
  } catch (error) {
    if (!(error instanceof ApiError)) throw error;
    if (error.code === 40301) throwBoundaryDenied(effectiveInput, home);
    if (error.code !== 40401) throw error;
    if (boundFromMessage || isAbsoluteDeliverablePath(effectiveInput)) {
      throwMissingError(store, rootPath, home, sessionId, effectiveInput);
    }
    const resolved = resolveCatalogSessionFile(store, home, sessionId, effectiveInput);
    if (!resolved) {
      if (isBareFileName(effectiveInput.trim())) {
        throw new DeliverableError(40401, '未能确定文件位置', {
          reason: 'unresolved',
          canSelectFile: true,
        });
      }
      throwMissingError(store, rootPath, home, sessionId, effectiveInput);
    }
    file = resolveSessionFile(rootPath, home, sessionId, resolved);
  }
  return resolvedDeliverable(rootPath, home, sessionId, file);
}

/**
 * 公开的定位入口。先按同一条回复绑定裸文件名，能直接打开的路径保持主线程快路径；
 * 其他相对引用交给数据库工作线程按规范化路径或唯一文件名查找。返回的候选仍会在主线程重新做授权校验。
 */
export async function resolveDeliverableWithJobs(
  store: Store,
  home: string,
  sessionId: string,
  input: string,
  jobs: DeliverableLookupJobs,
  context?: DeliverableContext,
): Promise<ResolvedDeliverable> {
  const session = store.session(sessionId);
  const rootPath = store.workspace(session.workspaceId).rootPath;
  const { effectiveInput, boundFromMessage } = resolveMessageBinding(store, sessionId, input, context);
  let file;
  try {
    file = resolveSessionFile(rootPath, home, sessionId, effectiveInput);
  } catch (error) {
    if (!(error instanceof ApiError)) throw error;
    if (error.code === 40301) throwBoundaryDenied(effectiveInput, home);
    if (error.code !== 40401) throw error;
    if (boundFromMessage || isAbsoluteDeliverablePath(effectiveInput)) {
      throwMissingError(store, rootPath, home, sessionId, effectiveInput);
    }
    if (!isSessionFileLookupInput(effectiveInput)) {
      throwMissingError(store, rootPath, home, sessionId, effectiveInput);
    }
    const lookedUp = await jobs.run({ type: 'deliverableLookup', sessionId, input: effectiveInput });
    if (!isSessionFileLookup(lookedUp)) throw new Error('数据库工作线程返回了无效的产物查找结果');
    const resolved = resolveSessionLookup(normalizeLookupResult(lookedUp));
    if (!resolved) {
      if (isBareFileName(effectiveInput.trim())) {
        throw new DeliverableError(40401, '未能确定文件位置', {
          reason: 'unresolved',
          canSelectFile: true,
        });
      }
      throwMissingError(store, rootPath, home, sessionId, effectiveInput);
    }
    const currentRootPath = store.workspace(store.session(sessionId).workspaceId).rootPath;
    if (currentRootPath !== rootPath) {
      throw new DeliverableError(40901, '会话工作区已变动，请重新打开文件', { reason: 'changed' });
    }
    file = resolveSessionFile(currentRootPath, home, sessionId, resolved);
  }
  return resolvedDeliverable(rootPath, home, sessionId, file);
}

const textLimit = 64 * 1024;
const imageLimit = 4 * 1024 * 1024;
const textType = /^\.(txt|log|md|csv|tsv|jsonl?|xml|ya?ml|toml|ini|html?|css|[cm]?[jt]sx?|vue|py|java|go|rs|c|cpp|h|sql|sh|diff|patch|svg)$/iu;

// 只向隔离线程传递已校验的文件内容。限制并发、堆大小和执行时间。
const parsing = new Set<Worker>();
function officePreview(buffer: Buffer, ext: string, sheet?: string) {
  return new Promise<Partial<DeliverableInfo>>((resolve) => {
    if (parsing.size >= 2) {
      resolve({ notice: '其他文件正在解析，请稍后重试。' });
      return;
    }
    const url = new URL(import.meta.url.endsWith('.ts') ? './office-preview-worker.ts' : './office-preview-worker.js', import.meta.url);
    const worker = new Worker(url, {
      workerData: { buffer, ext, sheet }, transferList: [buffer.buffer as ArrayBuffer],
      resourceLimits: { maxOldGenerationSizeMb: 192 },
    });
    parsing.add(worker);
    const timer = setTimeout(() => { void worker.terminate(); }, 12000);
    const failed = () => resolve({ notice: '无法预览此文件，可能已损坏、加密或过于复杂。' });
    worker.once('message', result => { resolve(result); void worker.terminate(); });
    worker.once('error', failed);
    worker.once('exit', () => {
      clearTimeout(timer);
      parsing.delete(worker);
      failed();
    });
  });
}

export async function inspectDeliverable(
  { target, stat, referencePath, externalGrantId, externalReadOnly }: ResolvedDeliverable,
  sheet?: string,
): Promise<DeliverableInfo> {
  const info: DeliverableInfo = {
    name: basename(target),
    path: target,
    ...(referencePath !== undefined ? { referencePath } : {}),
    ...(externalGrantId ? { externalGrantId } : {}),
    ...(externalReadOnly ? { externalReadOnly: true } : {}),
    bytes: stat.size,
    modified: stat.mtimeMs,
    revision: deliverableFileRevision(stat),
  };
  const ext = extname(target).toLowerCase();
  const image = /^\.(png|jpe?g|webp|gif)$/iu.test(ext);
  const pdf = ext === '.pdf';
  const office = ext === '.xlsx' || ext === '.docx' || ext === '.csv';
  const video = deliverableVideoMime(target);
  const maxSize = image ? imageLimit : (pdf ? 12 : ext === '.csv' ? 1 : 8) * 1024 * 1024;
  if (!stat.size) return { ...info, notice: '这是一个空文件。' };
  if (video) return { ...info, video };
  if (image || pdf || office) {
    if (stat.size > maxSize) return { ...info, notice: '文件超过 ' + maxSize / 1048576 + ' MiB 的预览上限，可使用其他应用打开。' };
  } else if (!textType.test(ext)) return info;
  const handle = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const current = await handle.stat();
    if (!current.isFile() || current.nlink !== 1 || current.dev !== stat.dev || current.ino !== stat.ino || current.size !== stat.size) {
      throw new ApiError(40901, '文件已变动，请重新打开');
    }
    const buffer = Buffer.allocUnsafeSlow(image || office || pdf ? stat.size : Math.min(stat.size, textLimit));
    const { bytesRead } = await handle.read(buffer);
    if (bytesRead !== buffer.length) return info;
    if (pdf) {
      if (buffer.toString('latin1', 0, 5) === '%PDF-') info.pdf = new Uint8Array(buffer.buffer);
      else info.notice = '无法识别 PDF 格式。';
    } else if (office) {
      return officePreview(buffer, ext, sheet).then(preview => ({ ...info, ...preview }));
    } else if (image) {
      try {
        const meta = imageInfo(buffer);
        if (meta?.width && meta.height && meta.width * meta.height <= 8_000_000) {
          info.image = `data:${meta.mime};base64,${buffer.toString('base64')}`;
        }
      } catch { /* 损坏或无法识别的图片只显示文件信息。 */ }
    } else if (!buffer.includes(0)) {
      const truncated = stat.size > bytesRead;
      try {
        info.text = new TextDecoder('utf-8', { fatal: true }).decode(buffer, { stream: truncated });
        info.truncated = truncated;
      } catch { /* 非 UTF-8 文件不展示乱码。 */ }
    }
    return info;
  } finally { await handle.close(); }
}
