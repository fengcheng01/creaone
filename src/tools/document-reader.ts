import mammoth from 'mammoth';
import { getDocumentProxy } from 'unpdf';
import { ApiError } from '../shared/errors.ts';

export type DocumentRead =
  | { format: 'docx'; text: string; truncated: boolean }
  | { format: 'pdf'; totalPages: number; pages: { page: number; text: string }[]; text: string; truncated: boolean };

/** 在受限 Worker 线程内安全提取 .docx 与 .pdf 文本，避免畸形文件阻塞或撑爆主进程堆内存。 */
export async function parseDocumentBytesSafe(
  bytes: Uint8Array,
  extension: '.docx' | '.pdf',
  maxChars: number,
): Promise<DocumentRead> {
  try {
    if (extension === '.docx') {
      const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      const { value } = await mammoth.extractRawText({ buffer });
      const text = value.trim();
      return { format: 'docx', text: text.slice(0, maxChars), truncated: text.length > maxChars };
    }
    const pdf = await getDocumentProxy(Uint8Array.from(bytes));
    try {
      const pages: { page: number; text: string }[] = [];
      let remaining = maxChars;
      let truncated = false;
      for (let page = 1; page <= pdf.numPages; page++) {
        const proxy = await pdf.getPage(page);
        const { items } = await proxy.getTextContent();
        const value = items.map(item => 'str' in item ? item.str + (item.hasEOL ? '\n' : ' ') : '').join('').trim();
        const separator = pages.length ? 2 : 0;
        if (remaining < separator) {
          truncated = true;
          break;
        }
        remaining -= separator;
        const text = value.slice(0, remaining);
        pages.push({ page, text });
        remaining -= text.length;
        if (value.length > text.length || (!remaining && page < pdf.numPages)) {
          truncated = true;
          break;
        }
      }
      return { format: 'pdf', totalPages: pdf.numPages, pages, text: pages.map(page => page.text).join('\n\n'), truncated };
    } finally {
      await pdf.loadingTask.destroy();
    }
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw new ApiError(40001, '无法读取文档，请检查文件格式或是否加密');
  }
}
