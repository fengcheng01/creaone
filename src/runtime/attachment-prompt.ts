import { accessSync, closeSync, constants, openSync, readSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import type { ImagePart } from 'ai';
import { fileInfo, resolveHostPath, workspacePath } from '../platform/paths.ts';
import { attachmentInputSchema, maxMessageAttachments, NATIVE_HARNESS } from '../shared/contract.ts';
import type { AttachmentInput, AttachmentMeta, HarnessId, Input } from '../shared/contract.ts';
import { ApiError } from '../shared/errors.ts';
import { maxFileBytes } from '../storage/file-state.ts';
import { isOfficeFile } from '../tools/office-tools.ts';
import { workspaceAttachmentMime } from './attachments.ts';

export const defaultAttachmentPrompt = '请查看并分析附件内容。';
export const unsupportedImagePrompt = '当前模型疑似不支持图片输入，已改为列出附件信息。可切换支持图片的模型后重发。';

export type TextAttachment = { path: string; content: string };
export type ImageAttachment = { meta: AttachmentMeta; bytes?: Uint8Array };

export function normalizeAttachments(input: Pick<Input<'message'>, 'attachments' | 'attachedFiles'>): AttachmentInput[] {
  const { attachments = [], attachedFiles = [] } = input;
  if (!Array.isArray(attachments) || !Array.isArray(attachedFiles) || attachments.length > maxMessageAttachments || attachedFiles.length > 32) {
    throw new ApiError(40001, '最多 12 个附件');
  }
  const refs = new Map<string, AttachmentInput>();
  for (const value of [...attachments, ...attachedFiles.map(path => ({ kind: 'file', path }))]) {
    const parsed = attachmentInputSchema.safeParse(value);
    if (!parsed.success) throw new ApiError(40001, '附件引用无效');
    const ref: AttachmentInput = parsed.data;
    let key: string;
    if ('path' in ref) {
      const path = process.platform === 'win32' ? ref.path.replaceAll('\\', '/') : ref.path;
      key = 'path:' + posix.normalize(path).replace(/\/$/u, '');
      if (process.platform === 'win32') key = key.toLowerCase();
    } else {
      key = ref.kind + ':' + ref.id;
    }
    if (!refs.has(key)) refs.set(key, ref);
  }
  if (refs.size > maxMessageAttachments) throw new ApiError(40001, '最多 12 个附件');
  return [...refs.values()];
}

export function pathAttachment(path: string, size: number): AttachmentMeta {
  return { id: createHash('sha256').update(path).digest('hex').slice(0, 24),
    kind: 'file', name: path, mime: workspaceAttachmentMime(path), size, path };
}

export function buildPromptText(content: string, text: TextAttachment[], images: ImageAttachment[] = []): string {
  const files = text.length ? '\n\n附加文件内容：\n' + JSON.stringify(text) : '';
  const manifest = images.map(({ meta, bytes }, index) =>
    '[图片附件] #' + (index + 1) + ' ' + meta.name +
    ' (' + meta.mime + (meta.width && meta.height ? ', ' + meta.width + '×' + meta.height : '') + ')' +
    (bytes ? '' : '（图片附件无法提供）'));
  return content + files + (manifest.length ? '\n\n' + manifest.join('\n') : '');
}

const previewUtf8ChunkBytes = 64 * 1024;

/** 限制读入量地分块核对文本文件（无 NUL 字节且合法 UTF-8），超限直接拒绝且零读取。 */
function isReadableUtf8TextFile(target: string, size: number, limit = maxFileBytes): boolean {
  if (size > limit) return false;
  let fd: number | undefined;
  try {
    fd = openSync(target, 'r');
    const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
    const chunk = Buffer.allocUnsafe(Math.min(previewUtf8ChunkBytes, Math.max(1, limit)));
    let totalRead = 0;
    for (;;) {
      const read = readSync(fd, chunk, 0, chunk.length, null);
      if (read === 0) break;
      totalRead += read;
      if (totalRead > limit) return false;
      const view = chunk.subarray(0, read);
      if (view.includes(0)) return false;
      decoder.decode(view, { stream: true });
    }
    decoder.decode(new Uint8Array(0), { stream: false });
    return true;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* 忽略关闭错误 */ }
    }
  }
}

/**
 * 与正式发送保持一致的路径附件预检：
 * - 内置引擎走 resolveHostPath，并对非 Office 及 .csv 核对 2 MiB 容量、无 NUL 及合法 UTF-8；
 * - 外部引擎走 workspacePath（不展开 ~），仅核对常规文件与可读性。
 * 正式发送时仍会在 AgentLoop / SessionRouter 内强制重验。
 */
export function isPathAttachmentAvailableForHarness(options: {
  root: string | null;
  path: string;
  harnessId: HarnessId;
  protectedHome?: string;
}): boolean {
  const { root, path: rawPath, harnessId, protectedHome } = options;
  if (!root) return false;
  try {
    const isNative = harnessId === NATIVE_HARNESS;
    const target = isNative
      ? resolveHostPath(root, rawPath, { protectedHome }).target
      : workspacePath(root, rawPath, false, protectedHome);
    const info = fileInfo(target);
    if (!info?.isFile()) return false;
    accessSync(target, constants.R_OK);
    if (isNative && (!isOfficeFile(rawPath) || rawPath.toLowerCase().endsWith('.csv'))) {
      return isReadableUtf8TextFile(target, info.size, maxFileBytes);
    }
    return true;
  } catch {
    return false;
  }
}

export function buildImageParts(images: ImageAttachment[]): ImagePart[] {
  return images.flatMap(({ meta, bytes }) =>
    bytes ? [{ type: 'image', image: new Uint8Array(bytes), mediaType: meta.mime }] : []);
}
