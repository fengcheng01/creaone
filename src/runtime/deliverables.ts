import { Worker } from 'node:worker_threads';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { basename, extname, join, relative } from 'node:path';
import { resolveSessionFile } from '../platform/paths.ts';
import type { DeliverableInfo } from '../shared/contract.ts';
import { ApiError } from '../shared/errors.ts';
import type { Store } from '../storage/db.ts';
import { sessionFiles } from '../storage/session-files.ts';
import { imageInfo } from './attachments.ts';
import { deliverableFileRevision, deliverableVideoMime } from '../../common/deliverable.ts';

function resolveBareSessionFile(store: Store, home: string, sessionId: string, input: string) {
  if (input.includes('/') || input.includes('\\')) return undefined;
  const key = (value: string) => process.platform === 'win32' ? value.toLowerCase() : value;
  const catalog = sessionFiles(store, home, sessionId);
  const matches = catalog.files
    .filter(file => key(basename(file.path)) === key(input));
  if (matches.length > 1) {
    throw new ApiError(40901, '会话中存在多个同名文件，请从产物列表选择完整路径');
  }
  if (catalog.limited) {
    throw new ApiError(40901, '会话产物清单不完整，无法确认唯一文件，请从产物列表选择完整路径');
  }
  return matches[0]?.path;
}

// 路径来自模型回复，只有会话和桌面宿主能决定可访问的目录。
export function resolveDeliverable(store: Store, home: string, sessionId: string, input: string) {
  const session = store.session(sessionId);
  const rootPath = store.workspace(session.workspaceId).rootPath;
  let file;
  try {
    file = resolveSessionFile(rootPath, home, sessionId, input);
  } catch (error) {
    if (!(error instanceof ApiError) || error.code !== 40401) throw error;
    const resolved = resolveBareSessionFile(store, home, sessionId, input);
    if (!resolved) throw error;
    file = resolveSessionFile(rootPath, home, sessionId, resolved);
  }
  const base = rootPath ?? join(home, 'exports', sessionId);
  return {
    ...file,
    referencePath: relative(base, file.target).replaceAll('\\', '/'),
  };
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
