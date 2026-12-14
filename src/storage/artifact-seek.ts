import { largeDiff, largeEvent } from './artifact-bytes.ts';
import type { ByteRange } from './artifact-bytes.ts';
import type { DatabaseConnection } from './database-connection.ts';

// 在定位末页的同一趟扫描中记录可独立重放的字节段。偏移量不持有 SQLite 游标和正文。
type Span = { start: number; end: number; format: 'diff' | 'string' | 'array'; indent?: string };
export type TextPart = string | { text: string; span: Span };

function render(data: ByteRange, span: Span) {
  const raw = data.toString('utf8', span.start - data.byteOffset, span.end - data.byteOffset);
  if (span.format === 'diff') return raw;
  if (span.format === 'string') return JSON.parse('"' + raw + '"') as string;
  const batch = JSON.parse('[' + raw + ']');
  // 略去外层数组括号、换行以及首行两个缩进空格。
  return JSON.stringify(batch, null, 2).slice(4, -2).replaceAll('\n', '\n' + span.indent);
}

export function textPart(data: ByteRange, format: Span['format'], start = 0, end = data.length, indent?: string) {
  const span = { start: data.byteOffset + start, end: data.byteOffset + end, format, indent };
  return { span, text: render(data, span) };
}

export class SeekIndex {
  private spans: { end: number; source: Span | string }[] = [];
  private offsets: number[] = [0];
  private literals = 0;
  private full = false;

  // 仅保留短前缀、分隔符等少量原文。无法廉价重放的布局仍走常规分块。
  add(part: TextPart) {
    if (this.full) return;
    const literal = typeof part === 'string';
    const length = literal ? part.length : part.text.length;
    if (!length) return;
    if (literal) this.literals += length;
    if (this.literals > 65536 || this.spans.length >= 8192) {
      this.full = true;
      return;
    }
    const end = (this.spans.at(-1)?.end ?? 0) + length;
    this.spans.push({ end, source: literal ? part : part.span });
  }

  page(end: number) {
    if (this.offsets.length <= 65536 && end <= (this.spans.at(-1)?.end ?? 0)) this.offsets.push(end);
  }

  read(store: DatabaseConnection, key: [string, string, string, string], page: number, check?: () => void) {
    const start = this.offsets[page];
    const end = this.offsets[page + 1];
    if (end === undefined) return;
    let lo = 0, hi = this.spans.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.spans[mid].end <= start) lo = mid + 1;
      else hi = mid;
    }
    const [session, source, id, path] = key;
    const reader = source === 'file_snapshot' ? largeDiff(store, session, id, path, 1, check)
      : largeEvent(store, session, id, source === 'args' ? 'tool_call' : 'tool_result', 1, check);
    if (!reader) return;
    try {
      let text = '';
      let pos = this.spans[lo - 1]?.end ?? 0;
      for (let i = lo; pos < end; i++) {
        check?.();
        const span = this.spans[i];
        const part = typeof span.source === 'string' ? span.source : render(reader.data, span.source);
        text += part.slice(Math.max(0, start - pos), end - pos);
        pos = span.end;
      }
      return text.toWellFormed();
    } finally { reader.close(); }
  }
}
