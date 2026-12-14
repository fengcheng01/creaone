import { ApiError } from './errors.ts';

export const documentMime = {
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pdf: 'application/pdf',
} as const;

export function invalidFile() {
  return new ApiError(40001, '附件类型不受支持或文件格式无效');
}

export function officeZipMime(bytes: Buffer, maxExpanded = 100 * 1024 * 1024) {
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
