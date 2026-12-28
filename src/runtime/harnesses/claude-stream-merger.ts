/**
 * Claude Code 流式 delta、完整 assistant 快照与终态 result 的统一归并器：
 * 1. 按消息 ID + 内容块索引精确关联，杜绝部分流后快照补齐时重复或漏字；
 * 2. 严格隔离父 Agent 与子 Agent（parent_tool_use_id 非空），子 Agent 输出不污染父 Agent 正文状态；
 * 3. 错误 result（is_error / 非 success subtype）绝不当正文输出；
 * 4. 成功 result 仅在无完整正文时作为补充来源，绝不覆盖已知更长完整正文。
 */
import { object, string } from './types.ts';

interface BlockBuffer {
  type: 'text' | 'thinking' | 'other';
  emitted: string;
}

interface MessageBuffer {
  id: string;
  blocks: Map<number, BlockBuffer>;
  emittedText: string;
  emittedReasoning: string;
}

export interface MergedDelta {
  kind: 'text_delta' | 'reasoning_delta';
  delta: string;
  messageId: string;
  blockIndex: number;
  fromSnapshot?: boolean;
  fromResultFallback?: boolean;
}

/** 计算 candidate 相对于 alreadyEmitted 末尾的重叠长度，用于无索引/偏移场景安全去重。 */
function suffixPrefixOverlap(alreadyEmitted: string, candidate: string): number {
  const max = Math.min(alreadyEmitted.length, candidate.length);
  for (let len = max; len > 0; len--) {
    if (alreadyEmitted.endsWith(candidate.slice(0, len))) return len;
  }
  return 0;
}

/** 提取相对已发射内容的增量尾部；无法确认前缀时避免整段重复输出。 */
function diffToEmit(alreadyEmitted: string, full: string): string {
  if (!full) return '';
  if (!alreadyEmitted) return full;
  if (full === alreadyEmitted) return '';
  if (full.startsWith(alreadyEmitted)) return full.slice(alreadyEmitted.length);
  if (alreadyEmitted.includes(full)) return '';
  const overlap = suffixPrefixOverlap(alreadyEmitted, full);
  if (overlap > 0) return full.slice(overlap);
  // 若两者完全无前缀/包含关系（极少见的块重排），仍补发全文以免漏字，由上层按消息ID记录。
  return full;
}

export class ClaudeStreamMerger {
  private readonly messages = new Map<string, MessageBuffer>();
  private activeMessageId = '';
  private messageSequence = 0;
  private totalParentText = '';
  private totalParentReasoning = '';
  private snapshotFilledFlag = false;
  private resultFallbackUsedFlag = false;

  get snapshotFilled(): boolean {
    return this.snapshotFilledFlag;
  }

  get resultFallbackUsed(): boolean {
    return this.resultFallbackUsedFlag;
  }

  get currentMessageId(): string {
    return this.activeMessageId;
  }

  /** 父 Agent 有效正文长度（剔除纯空白）。 */
  get effectiveTextLength(): number {
    return this.totalParentText.trim().length;
  }

  /** 父 Agent 有效思考长度（剔除纯空白）。 */
  get effectiveReasoningLength(): number {
    return this.totalParentReasoning.trim().length;
  }

  private ensureMessage(rawId?: string): MessageBuffer {
    const id = rawId && rawId.trim() ? rawId.trim() : (this.activeMessageId || `claude-msg-${++this.messageSequence}`);
    let buffer = this.messages.get(id);
    if (!buffer) {
      buffer = { id, blocks: new Map(), emittedText: '', emittedReasoning: '' };
      this.messages.set(id, buffer);
    }
    this.activeMessageId = id;
    return buffer;
  }

  private ensureBlock(buffer: MessageBuffer, index: number, type: BlockBuffer['type']): BlockBuffer {
    let block = buffer.blocks.get(index);
    if (!block) {
      block = { type, emitted: '' };
      buffer.blocks.set(index, block);
    } else if (block.type === 'other' && type !== 'other') {
      block.type = type;
    }
    return block;
  }

  /** 判断事件是否属于子 Agent（带有非空 parent_tool_use_id）。 */
  static isSubagentEvent(event: Record<string, unknown>, stream?: Record<string, unknown>): boolean {
    const topParent = string(event.parent_tool_use_id).trim();
    if (topParent) return true;
    if (stream && string(stream.parent_tool_use_id).trim()) return true;
    return false;
  }

  /** 处理 stream_event.message_start。 */
  startMessage(rawId?: string, isSubagent = false): string {
    if (isSubagent) return '';
    const nextId = rawId && rawId.trim() ? rawId.trim() : `claude-msg-${++this.messageSequence}`;
    this.ensureMessage(nextId);
    return nextId;
  }

  /** 处理 stream_event.content_block_start。 */
  startBlock(rawIndex: unknown, rawType: unknown, isSubagent = false): void {
    if (isSubagent) return;
    const index = typeof rawIndex === 'number' && Number.isInteger(rawIndex) && rawIndex >= 0 ? rawIndex : 0;
    const type: BlockBuffer['type'] = rawType === 'text' ? 'text' : rawType === 'thinking' ? 'thinking' : 'other';
    this.ensureBlock(this.ensureMessage(), index, type);
  }

  /** 处理 stream_event.content_block_delta，按消息 ID 与块索引精确累积。 */
  applyStreamDelta(stream: Record<string, unknown>, isSubagent = false): MergedDelta | null {
    if (isSubagent) return null;
    const delta = object(stream.delta);
    const index = typeof stream.index === 'number' && Number.isInteger(stream.index) && stream.index >= 0 ? stream.index : 0;
    const buffer = this.ensureMessage();
    if (delta.type === 'text_delta') {
      const text = string(delta.text);
      if (!text) return null;
      const block = this.ensureBlock(buffer, index, 'text');
      block.emitted += text;
      buffer.emittedText += text;
      this.totalParentText += text;
      return { kind: 'text_delta', delta: text, messageId: buffer.id, blockIndex: index };
    }
    if (delta.type === 'thinking_delta') {
      const thinking = string(delta.thinking);
      if (!thinking) return null;
      const block = this.ensureBlock(buffer, index, 'thinking');
      block.emitted += thinking;
      buffer.emittedReasoning += thinking;
      this.totalParentReasoning += thinking;
      return { kind: 'reasoning_delta', delta: thinking, messageId: buffer.id, blockIndex: index };
    }
    return null;
  }

  /**
   * 处理完整 assistant 快照：
   * 按 message.id + 内容块索引逐块补齐未流式输出或部分缺失的内容，避免重复。
   */
  applyAssistantSnapshot(event: Record<string, unknown>, content: unknown[]): MergedDelta[] {
    if (ClaudeStreamMerger.isSubagentEvent(event)) return [];
    const message = object(event.message);
    const messageId = string(message.id);
    const buffer = this.ensureMessage(messageId || undefined);
    const emitted: MergedDelta[] = [];

    for (let index = 0; index < content.length; index++) {
      const blockObj = object(content[index]);
      const blockType = string(blockObj.type);
      if (blockType === 'text') {
        const fullText = string(blockObj.text);
        if (!fullText) continue;
        const existingBlock = buffer.blocks.get(index);
        let missing = '';
        if (existingBlock && existingBlock.type === 'text') {
          missing = diffToEmit(existingBlock.emitted, fullText);
        } else {
          // 块索引在流式帧与快照间可能偏移，先对比本消息已发正文避免重复。
          missing = diffToEmit(buffer.emittedText, fullText);
        }
        if (missing) {
          const targetBlock = this.ensureBlock(buffer, index, 'text');
          targetBlock.emitted += missing;
          buffer.emittedText += missing;
          this.totalParentText += missing;
          this.snapshotFilledFlag = true;
          emitted.push({
            kind: 'text_delta',
            delta: missing,
            messageId: buffer.id,
            blockIndex: index,
            fromSnapshot: true,
          });
        }
      } else if (blockType === 'thinking') {
        const fullThinking = string(blockObj.thinking);
        if (!fullThinking) continue;
        const existingBlock = buffer.blocks.get(index);
        let missing = '';
        if (existingBlock && existingBlock.type === 'thinking') {
          missing = diffToEmit(existingBlock.emitted, fullThinking);
        } else {
          missing = diffToEmit(buffer.emittedReasoning, fullThinking);
        }
        if (missing) {
          const targetBlock = this.ensureBlock(buffer, index, 'thinking');
          targetBlock.emitted += missing;
          buffer.emittedReasoning += missing;
          this.totalParentReasoning += missing;
          this.snapshotFilledFlag = true;
          emitted.push({
            kind: 'reasoning_delta',
            delta: missing,
            messageId: buffer.id,
            blockIndex: index,
            fromSnapshot: true,
          });
        }
      }
    }
    return emitted;
  }

  /** user 工具结果回传后关闭当前助手消息指针，后续助手回复使用独立缓冲。 */
  endCurrentMessage(): void {
    this.activeMessageId = '';
  }

  /**
   * 终态 result 的有条件正文补齐：
   * - 错误 result（is_error=true 或 subtype!=='success'）严禁当正文发射；
   * - 仅在当前父 Agent 尚无有效正文时，使用 result 文本作为补充来源；
   * - 已有完整正文时不重复输出、也不覆盖已知更长完整正文。
   */
  applyResult(event: Record<string, unknown>): MergedDelta | null {
    if (event.is_error === true || event.subtype !== 'success') return null;
    const rawResult = typeof event.result === 'string' ? event.result : '';
    const trimmed = rawResult.trim();
    if (!trimmed) return null;
    if (this.totalParentText.trim().length > 0) {
      // 已有正文时：若完全一致或已包含，直接跳过；即使略短也不强行用汇总覆盖完整正文。
      return null;
    }
    const buffer = this.ensureMessage(`claude-result-${++this.messageSequence}`);
    const block = this.ensureBlock(buffer, 0, 'text');
    block.emitted = rawResult;
    buffer.emittedText = rawResult;
    this.totalParentText = rawResult;
    this.resultFallbackUsedFlag = true;
    return {
      kind: 'text_delta',
      delta: rawResult,
      messageId: buffer.id,
      blockIndex: 0,
      fromResultFallback: true,
    };
  }
}
