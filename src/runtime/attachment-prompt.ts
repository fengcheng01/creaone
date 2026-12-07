import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import type { ImagePart } from 'ai';
import { attachmentInputSchema, maxMessageAttachments } from '../shared/contract.ts';
import type { AttachmentInput, AttachmentMeta, Input } from '../shared/contract.ts';
import { ApiError } from '../shared/errors.ts';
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

export function buildImageParts(images: ImageAttachment[]): ImagePart[] {
  return images.flatMap(({ meta, bytes }) =>
    bytes ? [{ type: 'image', image: new Uint8Array(bytes), mediaType: meta.mime }] : []);
}
