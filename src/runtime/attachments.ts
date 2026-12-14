import { randomBytes } from 'node:crypto';
import { lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { extname, join, resolve } from 'node:path';
import { attachmentIdPattern, maxAttachmentFileBytes } from '../shared/contract.ts';
import type { AttachmentMeta, Input } from '../shared/contract.ts';
import { ApiError } from '../shared/errors.ts';

export type SaveAttachmentInput = Input<'attachmentUpload'>;

const MiB = 1024 * 1024;
const sessionIdPattern = /^[A-Za-z0-9-]{8,64}$/u;
const tempRoot = join(tmpdir(), 'creaone-attachments');
const pngSignature = Buffer.from('89504e470d0a1a0a', 'hex');
const jpegSignature = Buffer.from('ffd8ff', 'hex');
const jpegFrames = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf]);

export const documentMime = {
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pdf: 'application/pdf',
} as const;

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

function invalidFile() {
  return new ApiError(40001, '附件类型不受支持或文件格式无效');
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

export function officeZipMime(bytes: Buffer, maxExpanded = 100 * MiB) {
  const minOffset = Math.max(0, bytes.length - 22 - 0xffff);
  for (let end = bytes.length - 22; end >= minOffset; end--) {
    if (bytes.readUInt32LE(end) !== 0x06054b50 || end + 22 + bytes.readUInt16LE(end + 20) !== bytes.length) continue;
    const limit = bytes.readUInt32LE(end + 12) + bytes.readUInt32LE(end + 16);
    const names = new Set<string>();
    let offset = bytes.readUInt32LE(end + 16);
    let expandedBytes = 0;
    if (limit !== end) break;
    for (let entry = 0; entry < bytes.readUInt16LE(end + 10); entry++) {
      if (offset + 46 > limit || bytes.readUInt32LE(offset) !== 0x02014b50) throw invalidFile();
      const nameEnd = offset + 46 + bytes.readUInt16LE(offset + 28);
      expandedBytes += bytes.readUInt32LE(offset + 24);
      if (nameEnd > limit || expandedBytes > maxExpanded) throw invalidFile();
      names.add(bytes.toString('utf8', offset + 46, nameEnd));
      offset = nameEnd + bytes.readUInt16LE(offset + 30) + bytes.readUInt16LE(offset + 32);
    }
    if (offset !== limit || !names.has('[Content_Types].xml')) break;
    if (names.has('word/document.xml')) return documentMime.docx;
    if (names.has('xl/workbook.xml')) return documentMime.xlsx;
    break;
  }
  throw invalidFile();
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

  readBytes(sessionId: string, id: string, meta = this.readMeta(sessionId, id)): Buffer {
    const bytes = readRegularFile(this.file(sessionId, id), meta.size);
    if (bytes.length !== meta.size) throw new ApiError(40401, '附件内容已损坏');
    return bytes;
  }

  text(sessionId: string, id: string, meta = this.readMeta(sessionId, id)): { name: string; content: string } {
    if (meta.kind !== 'file' || !meta.mime.startsWith('text/')) throw new ApiError(40001, '仅支持 UTF-8 文本文件');
    return { name: meta.name, content: decodeText(this.readBytes(sessionId, id, meta)) };
  }

  materializeTemp(sessionId: string, id: string): string {
    const meta = this.readMeta(sessionId, id);
    const extension = imageExtensions.get(meta.mime) ?? extnameForMime(meta.mime);
    const file = join(this.directory(sessionId, true, tempRoot)!, id + extension);
    const bytes = this.readBytes(sessionId, id, meta);
    try {
      writeFileSync(file, bytes, { flag: 'wx', mode: 0o600 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      if (!readRegularFile(file, meta.size).equals(bytes)) throw new ApiError(40301, '附件临时文件不合法');
    }
    return file;
  }

  listSession(sessionId: string): AttachmentMeta[] {
    const directory = this.directory(sessionId);
    return directory ? readdirSync(directory)
      .filter(name => /^[a-f0-9]{24}\.json$/u.test(name))
      .map(name => this.readMeta(sessionId, name.slice(0, -5))) : [];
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
