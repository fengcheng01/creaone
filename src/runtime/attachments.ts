import { documentMime, invalidFile, officeZipMime } from '../shared/office-format.ts';
import { randomBytes } from 'node:crypto';
import { accessSync, closeSync, constants, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, extname, join, resolve } from 'node:path';
import { attachmentIdPattern, maxAttachmentFileBytes } from '../shared/contract.ts';
import type { AttachmentKind, AttachmentMeta, Input } from '../shared/contract.ts';
import { ApiError } from '../shared/errors.ts';

export type SaveAttachmentInput = Input<'attachmentUpload'>;

const MiB = 1024 * 1024;
const sessionIdPattern = /^[A-Za-z0-9-]{8,64}$/u;
const tempRoot = join(tmpdir(), 'creaone-attachments');
const pngSignature = Buffer.from('89504e470d0a1a0a', 'hex');
const jpegSignature = Buffer.from('ffd8ff', 'hex');
const jpegFrames = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf]);

export { documentMime, officeZipMime };

const textMimeByExtension = new Map([
  ['.csv', 'text/csv'], ['.tsv', 'text/tab-separated-values'], ['.md', 'text/markdown'],
  ['.html', 'text/html'], ['.css', 'text/css'], ['.js', 'text/javascript'], ['.mjs', 'text/javascript'],
]);
const documentMimeByExtension = new Map(Object.entries(documentMime).map(([ext, mime]) => ['.' + ext, mime]));
const imageExtensions = new Map([
  ['image/png', '.png'], ['image/jpeg', '.jpg'], ['image/webp', '.webp'], ['image/gif', '.gif'],
]);

export function workspaceAttachmentMime(path: string): string {
  const extension = extname(path).toLowerCase();
  return documentMimeByExtension.get(extension) ?? textMimeByExtension.get(extension) ?? 'text/plain';
}

function decodeText(bytes: Buffer) {
  try {
    if (/[\x00-\x08\x0b\x0e-\x1f\x7f]/u.test(bytes.toString('latin1'))) throw invalidFile();
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new ApiError(40001, '仅支持 UTF-8 文本文件');
  }
}

function jpegSize(bytes: Buffer): [number, number] | undefined {
  for (let offset = 2; offset + 4 <= bytes.length;) {
    if (bytes[offset++] !== 0xff) return;
    while (bytes[offset] === 0xff) offset++;
    const marker = bytes[offset++];
    if (marker === 0xda || marker === 0xd9 || offset + 2 > bytes.length) return;
    const length = bytes.readUInt16BE(offset);
    if (length < 2 || offset + length > bytes.length) return;
    if (jpegFrames.has(marker) && length >= 8) {
      return [bytes.readUInt16BE(offset + 5), bytes.readUInt16BE(offset + 3)];
    }
    offset += length;
  }
}

function webpSize(bytes: Buffer): [number, number] | undefined {
  if (bytes.length < 25 || bytes.readUInt32LE(4) + 8 > bytes.length) return;
  const chunk = bytes.toString('ascii', 12, 16);
  const length = bytes.readUInt32LE(16);
  if (20 + length > bytes.length) return;
  if (chunk === 'VP8X' && length >= 10) {
    return [bytes.readUIntLE(24, 3) + 1, bytes.readUIntLE(27, 3) + 1];
  }
  if (chunk === 'VP8L' && length >= 5 && bytes[20] === 0x2f) {
    const packed = bytes.readUInt32LE(21);
    return [(packed & 0x3fff) + 1, ((packed >>> 14) & 0x3fff) + 1];
  }
  if (chunk === 'VP8 ' && length >= 10 && bytes.subarray(23, 26).equals(Buffer.from('9d012a', 'hex'))) {
    return [bytes.readUInt16LE(26) & 0x3fff, bytes.readUInt16LE(28) & 0x3fff];
  }
}

export function imageInfo(bytes: Buffer): Pick<AttachmentMeta, 'kind' | 'mime' | 'width' | 'height'> | undefined {
  let mime: string;
  let dimensions: [number, number] | undefined;
  if (bytes.subarray(0, 8).equals(pngSignature)) {
    mime = 'image/png';
    if (bytes.length >= 33 && bytes.readUInt32BE(8) === 13 && bytes.toString('ascii', 12, 16) === 'IHDR') {
      dimensions = [bytes.readUInt32BE(16), bytes.readUInt32BE(20)];
    }
  } else if (/^GIF8[79]a$/u.test(bytes.toString('ascii', 0, 6))) {
    mime = 'image/gif';
    if (bytes.length >= 13) dimensions = [bytes.readUInt16LE(6), bytes.readUInt16LE(8)];
  } else if (bytes.subarray(0, 3).equals(jpegSignature)) {
    mime = 'image/jpeg';
    dimensions = jpegSize(bytes);
  } else if (bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') {
    mime = 'image/webp';
    dimensions = webpSize(bytes);
  } else {
    return;
  }
  if (!dimensions?.[0] || !dimensions[1]) throw invalidFile();
  return { kind: 'image', mime, width: dimensions[0], height: dimensions[1] };
}

function sniff(bytes: Buffer, name: string): Pick<AttachmentMeta, 'kind' | 'mime' | 'width' | 'height'> {
  const image = imageInfo(bytes);
  if (image) return image;
  if (bytes.toString('ascii', 0, 5) === '%PDF-') return { kind: 'file', mime: documentMime.pdf };
  if (bytes.length >= 4 && bytes.readUInt32LE(0) === 0x04034b50) return { kind: 'file', mime: officeZipMime(bytes) };
  decodeText(bytes);
  const extension = extname(name).toLowerCase();
  if (documentMimeByExtension.has(extension) || ['.png', '.jpg', '.jpeg', '.gif', '.webp'].includes(extension)) throw invalidFile();
  return { kind: 'file', mime: workspaceAttachmentMime(name) };
}

function checkedDirectory(path: string, create: boolean) {
  let info = lstatSync(path, { throwIfNoEntry: false });
  if (!info && create) {
    try {
      mkdirSync(path, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    info = lstatSync(path, { throwIfNoEntry: false });
  }
  if (info && !info.isDirectory()) throw new ApiError(40301, '附件存储路径不合法');
  return info;
}

function readRegularFile(path: string, limit: number) {
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (!info) throw new ApiError(40401, '附件不存在');
  if (!info.isFile() || info.nlink !== 1 || info.size > limit) throw new ApiError(40301, '附件存储路径不合法');
  return readFileSync(path);
}

export class AttachmentStore {
  private readonly root: string;

  constructor(home: string) {
    this.root = resolve(home, 'attachments');
  }

  private directory(sessionId: string, create = false, root = this.root) {
    if (!sessionIdPattern.test(sessionId)) throw new ApiError(40001, '会话标识无效');
    if (!checkedDirectory(root, create)) return;
    const directory = join(root, sessionId);
    return checkedDirectory(directory, create) ? directory : undefined;
  }

  private file(sessionId: string, id: string) {
    if (!attachmentIdPattern.test(id)) throw new ApiError(40001, '附件标识无效');
    const directory = this.directory(sessionId);
    if (!directory) throw new ApiError(40401, '附件不存在');
    return join(directory, id);
  }

  save(sessionId: string, input: SaveAttachmentInput, sentIds: ReadonlySet<string> = new Set()): AttachmentMeta {
    const { fileName, size, base64Data } = input;
    if (!fileName.trim() || fileName.length > 255 || /[\\/\x00-\x1f\x7f]/u.test(fileName) ||
        !Number.isInteger(size) || size < 0 || size > maxAttachmentFileBytes) throw invalidFile();
    if (base64Data.length !== Math.ceil(size / 3) * 4) throw new ApiError(40001, '附件大小或编码无效');
    const bytes = Buffer.from(base64Data, 'base64');
    if (bytes.length !== size || bytes.toString('base64') !== base64Data) throw new ApiError(40001, '附件大小或编码无效');
    const type = sniff(bytes, fileName);
    if (type.kind === 'image' && size > 10 * MiB) throw new ApiError(40001, '图片不能超过 10 MiB');
    const pending = this.listSession(sessionId).filter(meta => !sentIds.has(meta.id));
    if (pending.length >= 30 || size + pending.reduce((sum, meta) => sum + meta.size, 0) > 100 * MiB) {
      throw new ApiError(40001, '会话待发送附件不能超过 30 个或 100 MiB');
    }
    const id = randomBytes(12).toString('hex');
    const meta: AttachmentMeta = { id, ...type, name: fileName, size };
    const file = join(this.directory(sessionId, true)!, id);
    const options = { flag: 'wx', mode: 0o600 };
    writeFileSync(file, bytes, options);
    try {
      writeFileSync(file + '.json', JSON.stringify(meta), options);
    } catch (error) {
      rmSync(file, { force: true });
      throw error;
    }
    return meta;
  }

  readMeta(sessionId: string, id: string): AttachmentMeta {
    const bytes = readRegularFile(this.file(sessionId, id) + '.json', 4096);
    const meta = JSON.parse(bytes.toString('utf8')) as AttachmentMeta;
    if (!meta || meta.id !== id || typeof meta.name !== 'string' || !Number.isInteger(meta.size) ||
        meta.size < 0 || meta.size > maxAttachmentFileBytes ||
        (meta.kind === 'image' ? !imageExtensions.has(meta.mime) :
          meta.kind !== 'file' || typeof meta.mime !== 'string' ||
          (!meta.mime.startsWith('text/') && !documentMimeByExtension.has(extnameForMime(meta.mime))))) {
      throw new ApiError(40301, '附件元数据无效');
    }
    return meta;
  }

  /** 只读校验已上传附件是否存在且元数据、类型、单链接、可读性与文件大小均完整（不读取大文件内容）。 */
  isAvailable(sessionId: string, id: string, expectedKind?: AttachmentKind): boolean {
    try {
      const meta = this.readMeta(sessionId, id);
      if (expectedKind && meta.kind !== expectedKind) return false;
      const target = this.file(sessionId, id);
      const info = lstatSync(target, { throwIfNoEntry: false });
      if (!info || !info.isFile() || info.isSymbolicLink() || info.nlink !== 1 || info.size !== meta.size) {
        return false;
      }
      accessSync(target, constants.R_OK);
      return true;
    } catch {
      return false;
    }
  }

  readBytes(sessionId: string, id: string, meta = this.readMeta(sessionId, id)): Buffer {
    const bytes = readRegularFile(this.file(sessionId, id), meta.size);
    if (bytes.length !== meta.size) throw new ApiError(40401, '附件内容已损坏');
    return bytes;
  }

  text(sessionId: string, id: string, meta = this.readMeta(sessionId, id)): { name: string; content: string } {
    if (meta.kind !== 'file' || !meta.mime.startsWith('text/')) throw new ApiError(40001, '仅支持 UTF-8 文本文件');
    return { name: meta.name, content: decodeText(this.readBytes(sessionId, id, meta)) };
  }

  /** 只计算发送时使用的临时路径，不创建目录或文件；供上下文预检前读取。 */
  previewTemp(sessionId: string, id: string): { path: string; meta: AttachmentMeta } {
    const meta = this.readMeta(sessionId, id);
    const extension = imageExtensions.get(meta.mime) ?? extnameForMime(meta.mime);
    if (!sessionIdPattern.test(sessionId)) throw new ApiError(40001, '会话标识无效');
    return { path: join(tempRoot, sessionId, id + extension), meta };
  }

  private materializeTempEntry(sessionId: string, id: string): { path: string; created: boolean } {
    const preview = this.previewTemp(sessionId, id);
    const { meta } = preview;
    const extension = imageExtensions.get(meta.mime) ?? extnameForMime(meta.mime);
    const file = join(this.directory(sessionId, true, tempRoot)!, id + extension);
    const bytes = this.readBytes(sessionId, id, meta);
    let fd: number | undefined;
    let created = false;
    try {
      // open 成功即代表本次独占创建了文件；写入中途失败时也必须回收残片。
      fd = openSync(file, 'wx', 0o600);
      created = true;
      writeFileSync(fd, bytes);
      closeSync(fd);
      fd = undefined;
    } catch (error) {
      if (fd !== undefined) {
        try { closeSync(fd); } catch { /* 清理残片优先，不覆盖原始写入错误 */ }
      }
      if (created) {
        rmSync(file, { force: true });
        throw error;
      }
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      if (!readRegularFile(file, meta.size).equals(bytes)) throw new ApiError(40301, '附件临时文件不合法');
    }
    return { path: file, created };
  }

  tempAttachmentName(sessionId: string, path: string) {
    const id = basename(path, extname(path));
    if (!attachmentIdPattern.test(id)) return undefined;
    try {
      const preview = this.previewTemp(sessionId, id);
      if (preview.path === path) return preview.meta.name;
      const canonical = join(realpathSync.native(tempRoot), sessionId, basename(preview.path));
      return canonical === path ? preview.meta.name : undefined;
    } catch {
      return undefined;
    }
  }

  materializeTemp(sessionId: string, id: string): string {
    return this.materializeTempEntry(sessionId, id).path;
  }

  /**
   * 批量物化发送附件。只有本批新建的文件会在中途失败时回收，
   * 之前已存在的共享临时副本不会因为本次失败被删除。
   */
  materializeTemps(sessionId: string, ids: string[]): { paths: string[]; cleanup(): void } {
    const created: string[] = [];
    try {
      const paths = ids.map(id => {
        const result = this.materializeTempEntry(sessionId, id);
        if (result.created) created.push(result.path);
        return result.path;
      });
      return {
        paths,
        cleanup() {
          for (const path of created) rmSync(path, { force: true });
        },
      };
    } catch (error) {
      for (const path of created) rmSync(path, { force: true });
      throw error;
    }
  }

  listSession(sessionId: string): AttachmentMeta[] {
    const directory = this.directory(sessionId);
    if (!directory) return [];
    const items: AttachmentMeta[] = [];
    for (const name of readdirSync(directory)) {
      if (!/^[a-f0-9]{24}\.json$/u.test(name)) continue;
      try {
        items.push(this.readMeta(sessionId, name.slice(0, -5)));
      } catch {
        // 单个元数据文件损坏时跳过，避免阻断整会话其他附件读取与新上传。
      }
    }
    return items;
  }

  removeSession(sessionId: string): void {
    try {
      const directory = this.directory(sessionId);
      if (directory) rmSync(directory, { recursive: true, force: true });
    } finally {
      const directory = this.directory(sessionId, false, tempRoot);
      if (directory) rmSync(directory, { recursive: true, force: true });
    }
  }

  sweep(maxAgeDays = 30, sessionExists?: (sessionId: string) => boolean): void {
    if (!sessionExists || !checkedDirectory(this.root, false)) return;
    const cutoff = Date.now() - maxAgeDays * 24 * 60 * 60 * 1000;
    for (const entry of readdirSync(this.root, { withFileTypes: true })) {
      if (!entry.isDirectory() || !sessionIdPattern.test(entry.name) || sessionExists(entry.name)) continue;
      const info = lstatSync(join(this.root, entry.name), { throwIfNoEntry: false });
      if (info?.isDirectory() && info.mtimeMs < cutoff) this.removeSession(entry.name);
    }
  }
}

function extnameForMime(mime: string): string {
  for (const [extension, type] of documentMimeByExtension) if (mime === type) return extension;
  for (const [extension, type] of textMimeByExtension) if (mime === type) return extension;
  return '.txt';
}
