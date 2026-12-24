import { Worker } from 'node:worker_threads';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { basename, extname, join, relative, resolve } from 'node:path';
import {
  classifyExternalFilePath,
  fileInfo,
  isAbsoluteDeliverablePath,
  sessionFileTarget,
  workspacePath,
  within,
} from '../platform/paths.ts';
import type {
  DeliverableContext,
  DeliverableErrorReason,
  DeliverableInfo,
  DeliverableKind,
  DeliverableResult,
} from '../shared/contract.ts';
import { ApiError } from '../shared/errors.ts';
import type { Store } from '../storage/db.ts';
import {
  isBareFileName,
  linkedAssistantContents,
  lookupMessageFileReference,
  messageDirectoryContexts,
} from '../storage/message-file-lookup.ts';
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

function lookupCatalogSessionFile(store: Store, home: string, sessionId: string, input: string) {
  if (!isSessionFileLookupInput(input)) return undefined;
  return lookupSessionFileDetailed(sessionFiles(store, home, sessionId), input);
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

export interface ResolvedDeliverable {
  target: string;
  stat: NonNullable<ReturnType<typeof fileInfo>>;
  kind: DeliverableKind;
  referencePath?: string;
  externalGrantId?: string;
  externalReadOnly?: boolean;
}

type EntryStat = NonNullable<ReturnType<typeof fileInfo>>;

interface SessionRoot {
  root: string;
  kind: 'workspace' | 'exports' | 'worktree';
  contextTurn: boolean;
}

interface RootMatch {
  root: SessionRoot;
  target: string;
  stat: EntryStat;
  kind: DeliverableKind;
}

type RootLookup =
  | { status: 'found'; match: RootMatch }
  | { status: 'ambiguous'; candidates: string[] }
  | { status: 'denied'; error: ApiError }
  | { status: 'missing' };

interface PreparedResolution {
  rootPath: string | null;
  roots: SessionRoot[];
  effectiveInput: string;
  boundFromMessage: boolean;
  directoryContexts: string[];
}

/** 仅信任本会话受管工作树记录，并再次按应用数据目录逐段校验软链接与边界。 */
function sessionWorktreeRoots(
  store: Store,
  home: string,
  sessionId: string,
  turnId: string | undefined,
): SessionRoot[] {
  const pool = resolve(join(home, 'worktrees', sessionId));
  let rows: Array<{ parent_turn_id?: unknown; worktree_path?: unknown }>;
  try {
    rows = store.db.prepare(
      'SELECT parent_turn_id,worktree_path FROM agent_tasks WHERE session_id=? AND worktree_path IS NOT NULL',
    ).all(sessionId) as Array<{ parent_turn_id?: unknown; worktree_path?: unknown }>;
  } catch {
    return [];
  }
  const roots: SessionRoot[] = [];
  for (const row of rows) {
    if (typeof row.worktree_path !== 'string' || !row.worktree_path) continue;
    const absolute = resolve(row.worktree_path.replaceAll('\\', '/'));
    if (!within(pool, absolute) || comparableFilePath(absolute) === comparableFilePath(pool)) continue;
    let validated: string;
    try {
      validated = workspacePath(home, relative(home, absolute), false);
    } catch {
      // 工作树已被清理或存在链接/越界时不作为可访问候选。
      continue;
    }
    const stat = fileInfo(validated);
    if (!stat?.isDirectory()) continue;
    roots.push({
      root: validated,
      kind: 'worktree',
      contextTurn: Boolean(turnId) && row.parent_turn_id === turnId,
    });
  }
  return roots;
}

function sessionRoots(
  store: Store,
  home: string,
  sessionId: string,
  rootPath: string | null,
  context: DeliverableContext | undefined,
): SessionRoot[] {
  const worktrees = sessionWorktreeRoots(store, home, sessionId, context?.turnId);
  const roots: SessionRoot[] = [
    ...worktrees.filter(root => root.contextTurn),
    rootPath
      ? { root: rootPath, kind: 'workspace' as const, contextTurn: false }
      : { root: join(home, 'exports', sessionId), kind: 'exports' as const, contextTurn: false },
    ...worktrees.filter(root => !root.contextTurn),
  ];
  const seen = new Set<string>();
  return roots.filter(root => {
    const key = comparableFilePath(root.root);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function findEntryInRoots(
  roots: readonly SessionRoot[],
  home: string,
  sessionId: string,
  input: string,
  options: { filesOnly?: boolean } = {},
): RootLookup {
  const matches: RootMatch[] = [];
  let denied: ApiError | undefined;
  const absolute = isAbsoluteDeliverablePath(input);
  for (const root of roots) {
    if (absolute && !within(root.root, resolve(input))) continue;
    let target: string;
    try {
      target = root.kind === 'worktree'
        ? workspacePath(root.root, input.replaceAll('\\', '/'), true)
        : sessionFileTarget(root.kind === 'exports' ? null : root.root, home, sessionId, input);
    } catch (error) {
      if (error instanceof ApiError) {
        if (!denied) denied = error;
        continue;
      }
      throw error;
    }
    const stat = fileInfo(target);
    if (!stat) continue;
    if (comparableFilePath(target) === comparableFilePath(root.root)) continue;
    if (stat.isFile()) {
      matches.push({ root, target, stat, kind: 'file' });
    } else if (stat.isDirectory() && !options.filesOnly) {
      matches.push({ root, target, stat, kind: 'directory' });
    }
  }
  if (!matches.length) return denied ? { status: 'denied', error: denied } : { status: 'missing' };
  if (matches.length === 1) return { status: 'found', match: matches[0] };
  const contextual = matches.filter(match => match.root.contextTurn);
  if (contextual.length === 1) return { status: 'found', match: contextual[0] };
  return { status: 'ambiguous', candidates: matches.map(match => match.target) };
}

function resolvedDeliverable(match: RootMatch): ResolvedDeliverable {
  const referencePath = relative(match.root.root, match.target).replaceAll('\\', '/');
  return {
    target: match.target,
    stat: match.stat,
    kind: match.kind,
    referencePath: referencePath || '.',
  };
}

function resolveMessageBinding(
  store: Store,
  sessionId: string,
  input: string,
  context?: DeliverableContext,
): { effectiveInput: string; boundFromMessage: boolean; directoryContexts: string[] } {
  if (!context) return { effectiveInput: input, boundFromMessage: false, directoryContexts: [] };
  const lookup = lookupMessageFileReference(store, sessionId, context, input);
  if (lookup.status === 'ambiguous') {
    throw new DeliverableError(40901, '同一回复中存在多个同名文件，请选择具体路径', {
      reason: 'ambiguous',
      candidates: lookup.candidates,
    });
  }
  if (lookup.status === 'found') {
    return { effectiveInput: lookup.path, boundFromMessage: true, directoryContexts: [] };
  }
  if (lookup.status === 'not_bare') {
    return { effectiveInput: input, boundFromMessage: false, directoryContexts: [] };
  }
  return {
    effectiveInput: input,
    boundFromMessage: false,
    directoryContexts: messageDirectoryContexts(linkedAssistantContents(store, sessionId, context)),
  };
}

function prepareResolution(
  store: Store,
  home: string,
  sessionId: string,
  input: string,
  context?: DeliverableContext,
): PreparedResolution {
  const session = store.session(sessionId);
  const rootPath = store.workspace(session.workspaceId).rootPath;
  const binding = resolveMessageBinding(store, sessionId, input, context);
  return {
    rootPath,
    roots: sessionRoots(store, home, sessionId, rootPath, context),
    ...binding,
  };
}

function findDirectoryContextMatch(
  roots: readonly SessionRoot[],
  home: string,
  sessionId: string,
  directories: readonly string[],
  input: string,
): RootLookup | undefined {
  const matches = new Map<string, RootMatch>();
  const candidates = new Set<string>();
  for (const directory of directories) {
    const separator = directory.endsWith('/') || directory.endsWith('\\') ? '' : '/';
    const combined = directory + separator + input;
    const lookup = findEntryInRoots(roots, home, sessionId, combined, { filesOnly: true });
    if (lookup.status === 'found' && lookup.match.kind === 'file') {
      matches.set(comparableFilePath(lookup.match.target), lookup.match);
    } else if (lookup.status === 'ambiguous') {
      for (const candidate of lookup.candidates) candidates.add(candidate);
    }
  }
  for (const match of matches.values()) candidates.add(match.target);
  if (candidates.size === 1 && matches.size === 1) {
    return { status: 'found', match: [...matches.values()][0] };
  }
  if (candidates.size > 1) return { status: 'ambiguous', candidates: [...candidates] };
  return undefined;
}

/** 先校验同轮目录组合与直接路径，再按需进入会话产物清单查找。 */
function resolveBeforeCatalog(
  prepared: PreparedResolution,
  store: Store,
  home: string,
  sessionId: string,
): ResolvedDeliverable | undefined {
  const { roots, effectiveInput, boundFromMessage, directoryContexts, rootPath } = prepared;
  const bare = isBareFileName(effectiveInput.trim());
  // 回复明确给出的目录上下文优先于工作区根目录的同名文件，避免误开旧构建产物；
  // 多个目录都能匹配时必须让用户选择。
  if (!boundFromMessage && bare && directoryContexts.length) {
    const combined = findDirectoryContextMatch(roots, home, sessionId, directoryContexts, effectiveInput.trim());
    if (combined?.status === 'found') return resolvedDeliverable(combined.match);
    if (combined?.status === 'ambiguous') {
      throw new DeliverableError(40901, '同一轮任务中存在多个同名文件，请选择具体路径', {
        reason: 'ambiguous',
        candidates: combined.candidates,
      });
    }
    // 回复已经给出明确的目录上下文，但目录中不存在该文件：不能静默回退到根目录或产物清单里的同名旧文件。
    throw new DeliverableError(40401, '回复指定的目录中没有找到该文件，请重新选择', {
      reason: 'unresolved',
      canSelectFile: true,
    });
  }
  const direct = findEntryInRoots(roots, home, sessionId, effectiveInput);
  if (direct.status === 'found') return resolvedDeliverable(direct.match);
  if (direct.status === 'ambiguous') {
    throw new DeliverableError(40901, '会话中存在多个同名文件，请选择具体路径', {
      reason: 'ambiguous',
      candidates: direct.candidates,
    });
  }
  if (direct.status === 'denied') throwBoundaryDenied(effectiveInput, home);
  if (isAbsoluteDeliverablePath(effectiveInput)) {
    const absolute = resolve(effectiveInput);
    const insideSession = roots.some(root => within(root.root, absolute));
    if (!insideSession) throwBoundaryDenied(effectiveInput, home);
    throwMissingError(store, rootPath, home, sessionId, effectiveInput);
  }
  if (boundFromMessage) {
    throwMissingError(store, rootPath, home, sessionId, effectiveInput);
  }
  return undefined;
}

function unresolvedOrMissing(
  store: Store,
  prepared: PreparedResolution,
  home: string,
  sessionId: string,
): never {
  if (isBareFileName(prepared.effectiveInput.trim())) {
    throw new DeliverableError(40401, '未能确定文件位置', {
      reason: 'unresolved',
      canSelectFile: true,
    });
  }
  throwMissingError(store, prepared.rootPath, home, sessionId, prepared.effectiveInput);
}

function resolveFromCatalog(
  prepared: PreparedResolution,
  store: Store,
  home: string,
  sessionId: string,
  lookup: SessionFileLookupDetailed | undefined,
): ResolvedDeliverable {
  const resolvedPath = lookup ? resolveSessionLookup(lookup) : undefined;
  if (!resolvedPath) unresolvedOrMissing(store, prepared, home, sessionId);
  const currentRootPath = store.workspace(store.session(sessionId).workspaceId).rootPath;
  if (currentRootPath !== prepared.rootPath) {
    throw new DeliverableError(40901, '会话工作区已变动，请重新打开文件', { reason: 'changed' });
  }
  const baseRoot: SessionRoot = currentRootPath
    ? { root: currentRootPath, kind: 'workspace', contextTurn: false }
    : { root: join(home, 'exports', sessionId), kind: 'exports', contextTurn: false };
  const match = findEntryInRoots([baseRoot], home, sessionId, resolvedPath, { filesOnly: true });
  if (match.status === 'found') return resolvedDeliverable(match.match);
  if (match.status === 'ambiguous') {
    throw new DeliverableError(40901, '会话中存在多个同名文件，请选择具体路径', {
      reason: 'ambiguous',
      candidates: match.candidates,
    });
  }
  if (match.status === 'denied') throwBoundaryDenied(resolvedPath, home);
  return unresolvedOrMissing(store, prepared, home, sessionId);
}

// 路径来自模型回复，只有会话和桌面宿主能决定可访问的目录。
export function resolveDeliverable(
  store: Store,
  home: string,
  sessionId: string,
  input: string,
  context?: DeliverableContext,
): ResolvedDeliverable {
  const prepared = prepareResolution(store, home, sessionId, input, context);
  const resolved = resolveBeforeCatalog(prepared, store, home, sessionId);
  if (resolved) return resolved;
  return resolveFromCatalog(
    prepared,
    store,
    home,
    sessionId,
    lookupCatalogSessionFile(store, home, sessionId, prepared.effectiveInput),
  );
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
  const prepared = prepareResolution(store, home, sessionId, input, context);
  const resolved = resolveBeforeCatalog(prepared, store, home, sessionId);
  if (resolved) return resolved;
  if (!isSessionFileLookupInput(prepared.effectiveInput)) {
    return resolveFromCatalog(prepared, store, home, sessionId, undefined);
  }
  const lookedUp = await jobs.run({ type: 'deliverableLookup', sessionId, input: prepared.effectiveInput });
  if (!isSessionFileLookup(lookedUp)) throw new Error('数据库工作线程返回了无效的产物查找结果');
  return resolveFromCatalog(prepared, store, home, sessionId, normalizeLookupResult(lookedUp));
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

/** 只返回路径、类型、大小与时间等元数据，不读取文件内容。 */
export function describeDeliverable({
  target, stat, kind, referencePath, externalGrantId, externalReadOnly,
}: ResolvedDeliverable): DeliverableInfo {
  return {
    name: basename(target),
    path: target,
    kind,
    ...(referencePath !== undefined ? { referencePath } : {}),
    ...(externalGrantId ? { externalGrantId } : {}),
    ...(externalReadOnly ? { externalReadOnly: true } : {}),
    bytes: kind === 'directory' ? 0 : stat.size,
    modified: stat.mtimeMs,
    revision: deliverableFileRevision(stat),
  };
}

export async function inspectDeliverable(
  resolved: ResolvedDeliverable,
  sheet?: string,
): Promise<DeliverableInfo> {
  const { target, stat, kind } = resolved;
  const info = describeDeliverable(resolved);
  if (kind === 'directory') return info;
  const ext = extname(target).toLowerCase();
  const image = /^\.(png|jpe?g|webp|gif)$/iu.test(ext);
  const pdf = ext === '.pdf';
  const office = ext === '.xlsx' || ext === '.docx' || ext === '.csv';
  const video = deliverableVideoMime(target);
  const maxSize = image ? imageLimit : (pdf ? 12 : ext === '.csv' ? 1 : 8) * 1024 * 1024;
  if (!stat.size) return { ...info, notice: '这是一个空文件。' };
  if (video) return { ...info, video };
  // 固件、镜像、动态库等二进制产物只展示元数据，不读取内容，也不自动运行。
  if (/^\.(bin|elf|hex|uf2|img|rom|fw|efi|axf|out|srec|s19|mot|o|a|so|dylib|dll|wasm|dat|db|sqlite3?)$/iu.test(ext)) {
    return info;
  }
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
