export type WorkflowAttachmentText = {
  text: string;
  extractedTruncated: boolean;
  totalLength: number;
};

type ExtractedText = Pick<WorkflowAttachmentText, 'text' | 'extractedTruncated'>;

const codePointLength = (value: string) => {
  let length = 0;
  for (const _ of value) length++;
  return length;
};

/**
 * 单个 Worker 生命周期内复用的附件正文缓存。
 * 调用方仍需在每次读取时校验文件摘要，缓存只保存已经提取的文本和字符总数。
 */
export class WorkflowAttachmentTextCache {
  private readonly entries = new Map<string, WorkflowAttachmentText>();
  private readonly pending = new Map<string, Promise<WorkflowAttachmentText>>();
  private cachedChars = 0;
  private readonly maxEntries: number;
  private readonly maxChars: number;

  constructor(
    maxEntries = 8,
    maxChars = 4_000_000,
  ) {
    this.maxEntries = maxEntries;
    this.maxChars = maxChars;
  }

  async get(key: string, load: () => Promise<ExtractedText>): Promise<WorkflowAttachmentText> {
    const cached = this.entries.get(key);
    if (cached) {
      this.entries.delete(key);
      this.entries.set(key, cached);
      return cached;
    }
    const pending = this.pending.get(key);
    if (pending) return pending;
    const task = load().then(extracted => {
      const value = { ...extracted, totalLength: codePointLength(extracted.text) };
      this.store(key, value);
      return value;
    }).finally(() => {
      this.pending.delete(key);
    });
    this.pending.set(key, task);
    return task;
  }

  private store(key: string, value: WorkflowAttachmentText) {
    if (this.maxEntries <= 0 || value.text.length > this.maxChars) return;
    const previous = this.entries.get(key);
    if (previous) {
      this.cachedChars -= previous.text.length;
      this.entries.delete(key);
    }
    while (this.entries.size >= this.maxEntries || this.cachedChars + value.text.length > this.maxChars) {
      const oldest = this.entries.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      const removed = this.entries.get(oldest)!;
      this.entries.delete(oldest);
      this.cachedChars -= removed.text.length;
    }
    this.entries.set(key, value);
    this.cachedChars += value.text.length;
  }
}

export function sliceWorkflowAttachmentText(text: string, offset: number, limit: number) {
  if (limit <= 0) return { text: '', end: offset };
  let index = 0;
  let taken = 0;
  let value = '';
  for (const character of text) {
    if (index >= offset) {
      if (taken >= limit) break;
      value += character;
      taken++;
    }
    index++;
  }
  return { text: value, end: offset + taken };
}
