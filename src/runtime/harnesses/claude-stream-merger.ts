/**
 * Claude Code 流式 delta、完整 assistant 快照与终态 result 的统一归并器：
 * 1. 按消息 ID + 真实内容块索引/ID 精确关联，绝不跨块误删同一消息内的重复文本块；
 * 2. 严格隔离父 Agent 与子 Agent（parent_tool_use_id 非空），子 Agent 输出不污染父 Agent 正文状态；
 * 3. 错误 result（is_error / 非 success subtype）绝不当正文输出；
 * 4. 区分过程正文（如“开始处理”）与最终答复：最终轮无 assistant 文本或过程后仅剩不同终态 result 时，
 *    安全补发最终 result，同时绝不覆盖或重复已知完整的最终正文。
 */
import { object, string } from './types.ts';

interface BlockBuffer {
  key: string;
  index: number;
  type: 'text' | 'thinking' | 'other';
  emitted: string;
  fromStream: boolean;
  claimedBySnapshot: boolean;
}

interface MessageBuffer {
  id: string;
  blocks: Map<string, BlockBuffer>;
  sawStreamEvents: boolean;
  emittedText: string;
  emittedReasoning: string;
  finalizedBySnapshot: boolean;
}

export interface MergedDelta {
  kind: 'text_delta' | 'reasoning_delta';
  delta: string;
  messageId: string;
  blockIndex: number;
  fromSnapshot?: boolean;
  fromResultFallback?: boolean;
}

/** 提取同一内容块内相对已发射内容的增量尾部；无法确认前缀时避免整段重复输出。 */
function diffBlockToEmit(alreadyEmitted: string, full: string): string {
  if (!full) return '';
  if (!alreadyEmitted) return full;
  if (full === alreadyEmitted) return '';
  if (full.startsWith(alreadyEmitted)) return full.slice(alreadyEmitted.length);
  if (alreadyEmitted.includes(full)) return '';
  const max = Math.min(alreadyEmitted.length, full.length);
  for (let len = max; len > 0; len--) {
    if (alreadyEmitted.endsWith(full.slice(0, len))) return full.slice(len);
  }
  return full;
}

function blockKeyFor(type: BlockBuffer['type'], index: number, rawId?: string): string {
  if (rawId && rawId.trim()) return `id:${rawId.trim()}`;
  return `${type}:${index}`;
}

export class ClaudeStreamMerger {
  private readonly messages = new Map<string, MessageBuffer>();
  private activeMessageId = '';
  private messageSequence = 0;
  private totalParentText = '';
  private totalParentReasoning = '';
  /** 当前最终助手消息已发射的正文（遇新消息、工具活动或 user 帧后清空）。 */
  private currentFinalMessageText = '';
  /** 标记本轮是否出现过过程正文（如工具前或上一消息中的“开始处理”）。 */
  private sawProcessActivity = false;
  /** 标记当前最终消息是否已收到完整的纯文本 assistant 快照（stop_reason=end_turn 且无 tool_use）。 */
  private hasCompletedFinalSnapshot = false;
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
      buffer = {
        id,
        blocks: new Map(),
        sawStreamEvents: false,
        emittedText: '',
        emittedReasoning: '',
        finalizedBySnapshot: false,
      };
      this.messages.set(id, buffer);
    }
    this.activeMessageId = id;
    return buffer;
  }

  private ensureBlock(
    buffer: MessageBuffer,
    key: string,
    index: number,
    type: BlockBuffer['type'],
    fromStream: boolean,
  ): BlockBuffer {
    let block = buffer.blocks.get(key);
    if (!block) {
      block = { key, index, type, emitted: '', fromStream, claimedBySnapshot: false };
      buffer.blocks.set(key, block);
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

  /** 标记出现过程活动（工具调用、工具结果或非最终过渡），清空当前最终消息正文指针。 */
  markIntermediateActivity(): void {
    this.sawProcessActivity = true;
    this.currentFinalMessageText = '';
    this.hasCompletedFinalSnapshot = false;
  }

  /** 标记当前最终助手消息已由完整终态快照确认结束。 */
  markFinalMessageComplete(): void {
    this.hasCompletedFinalSnapshot = true;
    const buffer = this.activeMessageId ? this.messages.get(this.activeMessageId) : undefined;
    if (buffer) buffer.finalizedBySnapshot = true;
  }

  /** 处理 stream_event.message_start。 */
  startMessage(rawId?: string, isSubagent = false): string {
    if (isSubagent) return '';
    const nextId = rawId && rawId.trim() ? rawId.trim() : `claude-msg-${++this.messageSequence}`;
    if (this.activeMessageId && this.activeMessageId !== nextId) {
      this.sawProcessActivity = true;
      this.currentFinalMessageText = '';
      this.hasCompletedFinalSnapshot = false;
    }
    const buffer = this.ensureMessage(nextId);
    buffer.sawStreamEvents = true;
    return nextId;
  }

  /** 处理 stream_event.content_block_start。 */
  startBlock(rawIndex: unknown, rawType: unknown, isSubagent = false, rawId?: string): void {
    if (isSubagent) return;
    const index = typeof rawIndex === 'number' && Number.isInteger(rawIndex) && rawIndex >= 0 ? rawIndex : 0;
    const type: BlockBuffer['type'] = rawType === 'text' ? 'text' : rawType === 'thinking' ? 'thinking' : 'other';
    if (rawType === 'tool_use') {
      this.markIntermediateActivity();
    }
    const buffer = this.ensureMessage();
    buffer.sawStreamEvents = true;
    this.ensureBlock(buffer, blockKeyFor(type, index, rawId), index, type, true);
  }

  /** 处理 stream_event.content_block_delta，按消息 ID 与块索引精确累积。 */
  applyStreamDelta(stream: Record<string, unknown>, isSubagent = false): MergedDelta | null {
    if (isSubagent) return null;
    const delta = object(stream.delta);
    const index = typeof stream.index === 'number' && Number.isInteger(stream.index) && stream.index >= 0 ? stream.index : 0;
    const buffer = this.ensureMessage();
    buffer.sawStreamEvents = true;
    if (delta.type === 'text_delta') {
      const text = string(delta.text);
      if (!text) return null;
      const block = this.ensureBlock(buffer, blockKeyFor('text', index), index, 'text', true);
      block.emitted += text;
      buffer.emittedText += text;
      this.totalParentText += text;
      this.currentFinalMessageText += text;
      return { kind: 'text_delta', delta: text, messageId: buffer.id, blockIndex: index };
    }
    if (delta.type === 'thinking_delta') {
      const thinking = string(delta.thinking);
      if (!thinking) return null;
      const block = this.ensureBlock(buffer, blockKeyFor('thinking', index), index, 'thinking', true);
      block.emitted += thinking;
      buffer.emittedReasoning += thinking;
      this.totalParentReasoning += thinking;
      return { kind: 'reasoning_delta', delta: thinking, messageId: buffer.id, blockIndex: index };
    }
    return null;
  }

  /**
   * 处理完整 assistant 快照：
   * - 按真实块 ID 或 `${type}:${index}` 逐块精准归并；
   * - 绝不跨块拿 `buffer.emittedText` 去重，确保同一消息的两个相同文本块（如两个 "OK"）都被完整保留；
   * - 若索引发生偏移，仅认领一个尚未被快照认领、同类型且前缀匹配的流式块。
   */
  applyAssistantSnapshot(event: Record<string, unknown>, content: unknown[]): MergedDelta[] {
    if (ClaudeStreamMerger.isSubagentEvent(event)) return [];
    const message = object(event.message);
    const messageId = string(message.id);
    if (messageId && this.activeMessageId && messageId !== this.activeMessageId) {
      this.sawProcessActivity = true;
      this.currentFinalMessageText = '';
      this.hasCompletedFinalSnapshot = false;
    }
    const buffer = this.ensureMessage(messageId || undefined);
    const emitted: MergedDelta[] = [];
    let hasToolUse = false;
    let hasText = false;

    const findUnclaimedStreamBlock = (type: BlockBuffer['type'], full: string): BlockBuffer | undefined => {
      if (!buffer.sawStreamEvents) return undefined;
      for (const block of buffer.blocks.values()) {
        if (!block.fromStream || block.claimedBySnapshot || block.type !== type) continue;
        if (block.emitted && (full.startsWith(block.emitted) || block.emitted === full)) {
          return block;
        }
      }
      return undefined;
    };

    for (let index = 0; index < content.length; index++) {
      const blockObj = object(content[index]);
      const blockType = string(blockObj.type);
      const rawBlockId = string(blockObj.id);
      if (blockType === 'tool_use') {
        hasToolUse = true;
        this.markIntermediateActivity();
        continue;
      }
      if (blockType === 'text') {
        const fullText = string(blockObj.text);
        if (!fullText) continue;
        hasText = true;
        const key = blockKeyFor('text', index, rawBlockId);
        let existingBlock = buffer.blocks.get(key);
        if (!existingBlock && buffer.sawStreamEvents) {
          existingBlock = findUnclaimedStreamBlock('text', fullText);
        }
        if (existingBlock) {
          existingBlock.claimedBySnapshot = true;
          const missing = diffBlockToEmit(existingBlock.emitted, fullText);
          if (missing) {
            existingBlock.emitted += missing;
            buffer.emittedText += missing;
            this.totalParentText += missing;
            this.currentFinalMessageText += missing;
            this.snapshotFilledFlag = true;
            emitted.push({
              kind: 'text_delta',
              delta: missing,
              messageId: buffer.id,
              blockIndex: index,
              fromSnapshot: true,
            });
          }
        } else {
          // 全新内容块（snapshot-only 或同消息内的第二块相同文本）：完整发射，绝不跨块误吞。
          const targetBlock = this.ensureBlock(buffer, key, index, 'text', false);
          targetBlock.emitted = fullText;
          targetBlock.claimedBySnapshot = true;
          buffer.emittedText += fullText;
          this.totalParentText += fullText;
          this.currentFinalMessageText += fullText;
          this.snapshotFilledFlag = true;
          emitted.push({
            kind: 'text_delta',
            delta: fullText,
            messageId: buffer.id,
            blockIndex: index,
            fromSnapshot: true,
          });
        }
      } else if (blockType === 'thinking') {
        const fullThinking = string(blockObj.thinking);
        if (!fullThinking) continue;
        const key = blockKeyFor('thinking', index, rawBlockId);
        let existingBlock = buffer.blocks.get(key);
        if (!existingBlock && buffer.sawStreamEvents) {
          existingBlock = findUnclaimedStreamBlock('thinking', fullThinking);
        }
        if (existingBlock) {
          existingBlock.claimedBySnapshot = true;
          const missing = diffBlockToEmit(existingBlock.emitted, fullThinking);
          if (missing) {
            existingBlock.emitted += missing;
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
        } else {
          const targetBlock = this.ensureBlock(buffer, key, index, 'thinking', false);
          targetBlock.emitted = fullThinking;
          targetBlock.claimedBySnapshot = true;
          buffer.emittedReasoning += fullThinking;
          this.totalParentReasoning += fullThinking;
          this.snapshotFilledFlag = true;
          emitted.push({
            kind: 'reasoning_delta',
            delta: fullThinking,
            messageId: buffer.id,
            blockIndex: index,
            fromSnapshot: true,
          });
        }
      }
    }

    if (hasText && !hasToolUse && string(message.stop_reason) === 'end_turn') {
      this.markFinalMessageComplete();
    }
    return emitted;
  }

  /** user 工具结果回传后关闭当前助手消息指针，后续助手回复使用独立缓冲。 */
  endCurrentMessage(): void {
    this.activeMessageId = '';
    this.currentFinalMessageText = '';
    this.sawProcessActivity = true;
    this.hasCompletedFinalSnapshot = false;
  }

  /**
   * 终态 result 的有条件正文补齐：
   * - 错误 result（is_error=true 或 subtype!=='success'）严禁当正文发射；
   * - 若完全无正文（result-only）或最终轮无正文（如前面只有“开始处理”过程正文）：补发最终 result；
   * - 若当前最终消息已有内容且已包含 result 或收到完整终态快照：不重复输出、不覆盖已知完整正文；
   * - 若当前最终消息仅输出了前缀，则只补发增量尾部。
   */
  applyResult(event: Record<string, unknown>): MergedDelta | null {
    if (event.is_error === true || event.subtype !== 'success') return null;
    const rawResult = typeof event.result === 'string' ? event.result : '';
    const trimmed = rawResult.trim();
    if (!trimmed) return null;

    const emitFallback = (delta: string): MergedDelta => {
      const buffer = this.ensureMessage(`claude-result-${++this.messageSequence}`);
      const key = blockKeyFor('text', 0);
      const block = this.ensureBlock(buffer, key, 0, 'text', false);
      block.emitted = delta;
      buffer.emittedText += delta;
      this.totalParentText += delta;
      this.currentFinalMessageText += delta;
      this.resultFallbackUsedFlag = true;
      return {
        kind: 'text_delta',
        delta,
        messageId: buffer.id,
        blockIndex: 0,
        fromResultFallback: true,
      };
    };

    // 1. 完全 result-only 或最终轮（工具/换消息后）没有任何 assistant 正文：直接补发最终 result。
    if (this.totalParentText.trim().length === 0 || this.currentFinalMessageText.trim().length === 0) {
      return emitFallback(rawResult);
    }

    const currentTrimmed = this.currentFinalMessageText.trim();
    // 2. 当前最终消息已完整包含 result：不重复输出，也不覆盖。
    if (currentTrimmed === trimmed || this.currentFinalMessageText.includes(trimmed)) {
      return null;
    }

    // 3. result 严格延续当前最终消息（仅补发缺失尾部）。
    if (rawResult.startsWith(this.currentFinalMessageText) && rawResult.length > this.currentFinalMessageText.length) {
      return emitFallback(rawResult.slice(this.currentFinalMessageText.length));
    }

    // 4. 此前仅输出过过程文本（未收到完整的最终 end_turn 快照），而最终 result 是不同结论：补发避免丢失最终回复。
    if (!this.hasCompletedFinalSnapshot && (this.sawProcessActivity || trimmed.length >= currentTrimmed.length)) {
      return emitFallback(rawResult);
    }

    // 5. 已有完整终态快照且比 result 更长/更完整：绝不覆盖。
    return null;
  }
}
