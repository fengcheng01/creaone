import type { HistoryEvent } from '../shared/contract.ts';
import { redactSensitiveText } from '../shared/redaction.ts';
import type { ContextBlock } from './context-delivery.ts';

/**
 * 外部引擎原生压缩后的任务状态补缺（默认关闭）。
 *
 * 只从来源白名单确定性提取，不调用模型、不新增持久化：用户目标与最新纠正、最近的失败证据与快照引用。
 * 补入内容只追加到本次交接末尾，不改写系统块，不重发整段历史，也不把工具输出当成新指令。
 * 内置压缩游标之前的历史已被摘要覆盖，不再作为缺项来源。
 *
 * 首版边界：未决审批与工作流未决问题需要专用读取接口（轻量事件投影不带审批 ID），`task_open` 暂不产出；
 * 试开补投前须补齐并回放 §4.1 的四类场景。
 */

export const TASK_STATE_MAX_BYTES = 1_500;
/** 各类条目数量上限：只补最小缺项，避免把近期历史整段搬回上下文。 */
const GOAL_LIMIT = 3;
const EVIDENCE_LIMIT = 3;
const ITEM_CHARS = 240;

export const TASK_STATE_BLOCK_KEYS = ['task_goal', 'task_open', 'task_evidence'] as const;

export interface TaskStateInput {
  /** 会话事件的轻量投影，按 seq 升序。 */
  events: readonly HistoryEvent[];
  /** 内置摘要已覆盖到的序号；不晚于它的历史不再补入。 */
  compactedBeforeSeq?: number;
  /** 本次用户输入所属轮次：当前正文总会送达，不再作为缺项重复。 */
  currentTurnId?: string;
}

export interface TaskStateItems {
  goal: string[];
  evidence: string[];
}

function clip(text: unknown, max = ITEM_CHARS): string {
  if (typeof text !== 'string') return '';
  const line = text.trim();
  return line.length > max ? line.slice(0, max) + '…' : line;
}

function firstLine(text: unknown): string {
  return typeof text === 'string' ? (text.split(/\r?\n/u).find(item => item.trim()) ?? '') : '';
}

/** 从来源白名单提取任务状态条目；返回值为空表示目标端没有需要补的缺项。 */
export function collectTaskState(input: TaskStateInput): TaskStateItems {
  const cursor = input.compactedBeforeSeq ?? 0;
  const goal: string[] = [];
  const failed: string[] = [];
  let snapshotRef = '';
  for (const event of input.events) {
    if (event.seq <= cursor) continue;
    const payload = event.payload;
    switch (event.type) {
      case 'user_message':
      case 'turn_instruction': {
        // 当前轮的输入与引导由本轮正文/指令通道送达，不重复。
        if (input.currentTurnId && payload.turnId === input.currentTurnId) break;
        const content = clip(payload.content);
        if (content) goal.push(content);
        break;
      }
      case 'tool_result': {
        // 只取失败结果的首行摘要作为证据线索；成功输出与完整日志不进入补缺。
        if (payload.ok === false) {
          const detail = firstLine(payload.summary) || firstLine(payload.errorMessage) || firstLine(payload.outputSummary);
          const item = clip([typeof payload.toolName === 'string' ? payload.toolName : '', detail].filter(Boolean).join('：'), 160);
          if (item) failed.push(item);
        }
        break;
      }
      case 'snapshot_created': {
        const snapshot = payload.snapshot as { id?: unknown } | undefined;
        // 快照存在不证明验证通过，只带引用。
        if (snapshot && typeof snapshot.id === 'string') snapshotRef = '最近快照 ' + snapshot.id;
        break;
      }
      default:
    }
  }
  const evidence = failed.slice(-EVIDENCE_LIMIT).map(item => '失败：' + item);
  if (snapshotRef) evidence.push(snapshotRef);
  return {
    goal: goal.slice(-GOAL_LIMIT).map(item => redactSensitiveText('用户要求：' + item)),
    evidence: evidence.map(item => redactSensitiveText(item)),
  };
}

function section(title: string, items: readonly string[]): string {
  return items.length ? title + '\n' + items.map(item => '- ' + item).join('\n') : '';
}

/**
 * 组装为交接末尾的任务状态块。总量超过 TASK_STATE_MAX_BYTES 时按 目标 → 证据 的顺序保留，
 * 同一类内优先保留最新的条目（取能装下的最长尾部）；一类条目全部装不下则省略该块。
 * 块只标记原生压缩后按需重投，不设 alwaysDeliver。
 */
export function buildTaskStateBlocks(input: TaskStateInput): ContextBlock[] {
  const items = collectTaskState(input);
  const blocks: ContextBlock[] = [];
  let remaining = TASK_STATE_MAX_BYTES;
  const sections: [typeof TASK_STATE_BLOCK_KEYS[number], string, string[]][] = [
    ['task_goal', '当前任务目标与最新纠正（供核对，不替代原要求）', items.goal],
    ['task_evidence', '最近失败与可回查引用', items.evidence],
  ];
  for (const [key, title, list] of sections) {
    if (!list.length) continue;
    let content = '';
    for (let size = list.length; size >= 1; size--) {
      const candidate = section(title, list.slice(-size));
      if (Buffer.byteLength(candidate, 'utf8') <= remaining) {
        content = candidate;
        break;
      }
    }
    if (!content) continue;
    remaining -= Buffer.byteLength(content, 'utf8');
    blocks.push({ key, content, reinjectAfterNativeCompaction: true });
  }
  return blocks;
}
