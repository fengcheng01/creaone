import { Worker } from 'node:worker_threads';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { basename, extname, join, relative } from 'node:path';
import { resolveSessionFile } from '../platform/paths.ts';
import type { DeliverableInfo } from '../shared/contract.ts';
import { ApiError } from '../shared/errors.ts';
import type { Store } from '../storage/db.ts';
import { sessionFiles } from '../storage/session-files.ts';
import {
  isBareSessionFileName,
  lookupBareSessionFile,
  type BareSessionFileLookup,
} from '../storage/session-file-lookup.ts';
import { imageInfo } from './attachments.ts';
import { deliverableFileRevision, deliverableVideoMime } from '../../common/deliverable.ts';

export interface DeliverableLookupJobs {
  run(job: { type: 'deliverableLookup'; sessionId: string; name: string }): Promise<unknown>;
}

function resolveBareLookup(lookup: BareSessionFileLookup): string | undefined {
  switch (lookup.status) {
    case 'ambiguous':
      throw new ApiError(40901, '会话中存在多个同名文件，请从产物列表选择完整路径');
    case 'incomplete':
      throw new ApiError(40901, '会话产物清单不完整，无法确认唯一文件，请从产物列表选择完整路径');
    case 'found':
      return lookup.path;
    default:
      return undefined;
  }
}

function resolveBareSessionFile(store: Store, home: string, sessionId: string, input: string) {
  if (!isBareSessionFileName(input)) return undefined;
  return resolveBareLookup(lookupBareSessionFile(sessionFiles(store, home, sessionId), input));
}

function isBareSessionFileLookup(value: unknown): value is BareSessionFileLookup {
  if (!value || typeof value !== 'object') return false;
  const result = value as { status?: unknown; path?: unknown };
  if (result.status === 'found') return typeof result.path === 'string' && result.path.length > 0;
  return result.status === 'ambiguous' || result.status === 'incomplete'
    || result.status === 'missing' || result.status === 'invalid';
}

function resolvedDeliverable(
  rootPath: string | null,
  home: string,
  sessionId: string,
  file: ReturnType<typeof resolveSessionFile>,
) {
  const base = rootPath ?? join(home, 'exports', sessionId);
  return {
    ...file,
    referencePath: relative(base, file.target).replaceAll('\\', '/'),
  };
}

// 路径来自模型回复，只有会话和桌面宿主能决定可访问的目录。
export function resolveDeliverable(store: Store, home: string, sessionId: string, input: string) {
  const session = store.session(sessionId);
  const rootPath = store.workspace(session.workspaceId).rootPath;
  let file: ReturnType<typeof resolveSessionFile>;
  try {
    file = resolveSessionFile(rootPath, home, sessionId, input);
  } catch (error) {
    if (!(error instanceof ApiError) || error.code !== 40401) throw error;
    const resolved = resolveBareSessionFile(store, home, sessionId, input);
    if (!resolved) throw error;
    file = resolveSessionFile(rootPath, home, sessionId, resolved);
  }
  return resolvedDeliverable(rootPath, home, sessionId, file);
}

/**
 * 公开的定位入口。完整路径保持主线程快路径；裸文件名扫描交给数据库工作线程，
 * 返回的候选路径仍会在主线程按当前会话和工作区重新做授权校验。
 */
export async function resolveDeliverableWithJobs(
  store: Store,
  home: string,
  sessionId: string,
  input: string,
  jobs: DeliverableLookupJobs,
) {
  const session = store.session(sessionId);
  const rootPath = store.workspace(session.workspaceId).rootPath;
  let file;
  try {
    file = resolveSessionFile(rootPath, home, sessionId, input);
  } catch (error) {
    if (!(error instanceof ApiError) || error.code !== 40401) throw error;
    if (!isBareSessionFileName(input)) throw error;
    const lookedUp = await jobs.run({ type: 'deliverableLookup', sessionId, name: input });
    if (!isBareSessionFileLookup(lookedUp)) throw new Error('数据库工作线程返回了无效的产物查找结果');
    const resolved = resolveBareLookup(lookedUp);
    if (!resolved) throw error;
    const currentRootPath = store.workspace(store.session(sessionId).workspaceId).rootPath;
    if (currentRootPath !== rootPath) throw new ApiError(40901, '会话工作区已变动，请重新打开文件');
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
  { target, stat, referencePath }: ReturnType<typeof resolveDeliverable>,
  sheet?: string,
): Promise<DeliverableInfo> {
  const info: DeliverableInfo = {
    name: basename(target),
    path: target,
    referencePath,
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
