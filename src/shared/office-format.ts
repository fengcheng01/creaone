import { ApiError } from './errors.ts';

export const documentMime = {
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  pdf: 'application/pdf',
} as const;

export function invalidFile() {
  return new ApiError(40001, '附件类型不受支持或文件格式无效');
}

export type OfficeZipInspection = {
  mime: typeof documentMime[keyof typeof documentMime];
  entries: number;
  expandedBytes: number;
  largestEntryBytes: number;
};

export type OfficeZipLimits = {
  maxExpandedBytes?: number;
  maxEntries?: number;
  maxEntryBytes?: number;
};

export function inspectOfficeZip(bytes: Buffer, limits: OfficeZipLimits = {}): OfficeZipInspection {
  const maxExpandedBytes = limits.maxExpandedBytes ?? 100 * 1024 * 1024;
  const maxEntries = limits.maxEntries ?? 20_000;
  const maxEntryBytes = limits.maxEntryBytes ?? maxExpandedBytes;
  const minOffset = Math.max(0, bytes.length - 22 - 0xffff);
  for (let end = bytes.length - 22; end >= minOffset; end--) {
    if (bytes.readUInt32LE(end) !== 0x06054b50 || end + 22 + bytes.readUInt16LE(end + 20) !== bytes.length) continue;
    const limit = bytes.readUInt32LE(end + 12) + bytes.readUInt32LE(end + 16);
    const names = new Set<string>();
    let offset = bytes.readUInt32LE(end + 16);
    let expandedBytes = 0;
    let largestEntryBytes = 0;
    const entries = bytes.readUInt16LE(end + 10);
    if (limit !== end) break;
    if (entries > maxEntries) throw invalidFile();
    for (let entry = 0; entry < entries; entry++) {
      if (offset + 46 > limit || bytes.readUInt32LE(offset) !== 0x02014b50) throw invalidFile();
      const nameEnd = offset + 46 + bytes.readUInt16LE(offset + 28);
      const entryBytes = bytes.readUInt32LE(offset + 24);
      expandedBytes += entryBytes;
      largestEntryBytes = Math.max(largestEntryBytes, entryBytes);
      if (nameEnd > limit || entryBytes > maxEntryBytes || expandedBytes > maxExpandedBytes) throw invalidFile();
      names.add(bytes.toString('utf8', offset + 46, nameEnd));
      offset = nameEnd + bytes.readUInt16LE(offset + 30) + bytes.readUInt16LE(offset + 32);
    }
    if (offset !== limit || !names.has('[Content_Types].xml')) break;
    if (names.has('word/document.xml')) {
      return { mime: documentMime.docx, entries, expandedBytes, largestEntryBytes };
    }
    if (names.has('xl/workbook.xml')) {
      return { mime: documentMime.xlsx, entries, expandedBytes, largestEntryBytes };
    }
    if (names.has('ppt/presentation.xml')) {
      return { mime: documentMime.pptx, entries, expandedBytes, largestEntryBytes };
    }
    break;
  }
  throw invalidFile();
}

export function officeZipMime(bytes: Buffer, maxExpanded = 100 * 1024 * 1024) {
  return inspectOfficeZip(bytes, { maxExpandedBytes: maxExpanded }).mime;
}
