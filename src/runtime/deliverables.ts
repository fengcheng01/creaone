import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { basename, extname, join } from 'node:path';
import { fileInfo, hostPathProtection, isPortablePathSegment, workspacePath } from '../platform/paths.ts';
import type { DeliverableInfo } from '../shared/contract.ts';
import { ApiError } from '../shared/errors.ts';
import type { Store } from '../storage/db.ts';
import { imageInfo } from './attachments.ts';

// 路径来自模型回复，只有会话和桌面宿主能决定可访问的目录。
export function resolveDeliverable(store: Store, home: string, sessionId: string, input: string) {
  const denied = () => new ApiError(40301, '只能访问当前工作空间或本会话导出目录中的文件');
  if (!isPortablePathSegment(sessionId) || sessionId.length > 128 || !input || input.length > 4096) throw denied();
  const path = input.replaceAll('\\', '/');
  if (path.startsWith('//') || /[\x00-\x1f]/u.test(path) || path.split('/').includes('..') ||
      (process.platform === 'win32' ? path.replace(/^[A-Za-z]:\//u, '') : path).includes(':')) throw denied();
  const { rootPath } = store.workspace(store.session(sessionId).workspaceId);
  const root = rootPath ?? workspacePath(home, join('exports', sessionId));
  const target = workspacePath(root, path, false, rootPath ? home : undefined);
  if (rootPath && hostPathProtection(target, home)) throw denied();
  const stat = fileInfo(target);
  if (!stat?.isFile()) throw new ApiError(40401, '文件不存在或已移动');
  return { target, stat };
}

const textLimit = 64 * 1024;
const imageLimit = 4 * 1024 * 1024;
const textType = /^\.(txt|log|md|csv|tsv|jsonl?|xml|ya?ml|toml|ini|html?|css|[cm]?[jt]sx?|vue|py|java|go|rs|c|cpp|h|sql|sh|diff|patch|svg)$/iu;

export async function inspectDeliverable({ target, stat }: ReturnType<typeof resolveDeliverable>): Promise<DeliverableInfo> {
  const info: DeliverableInfo = { name: basename(target), path: target, bytes: stat.size, modified: stat.mtimeMs };
  const ext = extname(target);
  const image = /^\.(png|jpe?g|webp|gif)$/iu.test(ext);
  if (!stat.size || (image ? stat.size > imageLimit : !textType.test(ext))) return info;
  const handle = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const current = await handle.stat();
    if (!current.isFile() || current.nlink !== 1 || current.dev !== stat.dev || current.ino !== stat.ino || current.size !== stat.size) {
      throw new ApiError(40901, '文件已变动，请重新打开');
    }
    const buffer = Buffer.allocUnsafe(image ? stat.size : Math.min(stat.size, textLimit));
    const { bytesRead } = await handle.read(buffer);
    if (bytesRead !== buffer.length) return info;
    if (image) {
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
