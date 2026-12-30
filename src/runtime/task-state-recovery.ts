import { workflowReviewEvidence } from '../../common/workflow-delivery.ts';
import { activeWorkflowStatuses, type HistoryEvent, type WorkflowRun, type PendingApprovalRecord } from '../shared/contract.ts';
import { redactSensitiveLogText } from '../shared/redaction.ts';
import type { ContextBlock } from './context-delivery.ts';

/**
 * 外部引擎原生压缩与交接恢复时的任务状态补缺（默认关闭）。
 *
 * 只从来源白名单确定性提取，不调用模型、不新增持久化：用户目标与最新纠正、最近的失败证据与快照引用。
 * 补入内容只追加到本次交接末尾，不改写系统块，不重发整段历史，也不把工具输出当成新指令。
 * 内置压缩游标之前的历史已被摘要覆盖，不再作为缺项来源。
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
  sessionId?: string;
  startTurnId?: string;
  visible?: readonly string[];
  pending?: readonly Pick<PendingApprovalRecord, 'sessionId' | 'turnId' | 'approvalId'>[];
  workflow?: WorkflowRun;
  maxBytes?: number;
}

export interface TaskStateItems {
  goal: string[];
  open: string[];
  evidence: string[];
}

function clip(text: unknown, max = ITEM_CHARS): string {
  if (typeof text !== 'string') return '';
  const line = redactSensitiveLogText(text).trim().replace(/\s+/gu, ' ');
  return line.length > max ? line.slice(0, max) + '…' : line;
}

function firstLine(text: unknown): string {
  return typeof text === 'string' ? (text.split(/\r?\n/u).find(item => item.trim()) ?? '') : '';
}

const failureLine = /(?:^|\b)(?:error|failed|failure|exception|panic|assert(?:ion)?(?:error)?|timeout|timed out|not ok)\b|[✖✗]|错误|失败|异常|超时/iu;

/** 控制日志可能很长；只扫描前后有界片段，优先给出能定位问题的第一行。 */
function firstProblemLine(text: unknown): string {
  if (typeof text !== 'string' || !text) return '';
  const sample = text.length > 65_536 ? `${text.slice(0, 49_152)}\n${text.slice(-16_384)}` : text;
  return sample.split(/\r?\n/u).find(line => failureLine.test(line))?.trim() ?? '';
}

/** 从来源白名单提取任务状态条目；返回值为空表示目标端没有需要补的缺项。 */
export function collectTaskState(input: TaskStateInput): TaskStateItems {
  const cursor = input.compactedBeforeSeq ?? 0;
  const normalize = (value: string) => redactSensitiveLogText(value).trim().replace(/\s+/gu, ' ');
  const visible = (input.visible ?? []).map(normalize);
  const covered = (value: string) => {
    const normalized = normalize(value);
    return Boolean(normalized) && visible.some(text => text.includes(normalized));
  };
  const goal = new Map<string, string>();
  const open: string[] = [];
  const turns = new Set<string>();
  let started = !input.startTurnId;
  const failed: string[] = [];
  let snapshotRef = '';
  for (const event of input.events) {
    if (input.sessionId && event.sessionId !== input.sessionId) continue;
    const payload = event.payload;
    if (input.startTurnId && payload.turnId === input.startTurnId) started = true;
    if (!started || event.seq <= cursor || (input.currentTurnId && payload.turnId === input.currentTurnId)) continue;
    if (typeof payload.turnId === 'string') turns.add(payload.turnId);
    switch (event.type) {
      case 'user_message':
      case 'turn_instruction': {
        if (typeof payload.content !== 'string') break;
        const content = normalize(payload.content);
        if (content) {
          // 限定最近要求后再排除可见项，避免回捞更早、可能已撤回的要求。
          goal.delete(content);
          goal.set(content, content.length > ITEM_CHARS ? content.slice(0, 120) + '…' + content.slice(-120) : content);
          if (goal.size > GOAL_LIMIT) goal.delete(goal.keys().next().value!);
        }
        break;
      }
      case 'tool_result': {
        const output = payload.output as Record<string, unknown> | undefined;
        const code = output?.exitCode ?? output?.exit_code;
        const exit = typeof code === 'number' && Number.isSafeInteger(code) ? code : undefined;
        if (payload.ok === false || output?.timedOut === true || (exit !== undefined && exit !== 0)) {
          const detail = clip(firstLine(output?.errorMessage) || firstLine(payload.errorMessage) ||
            firstProblemLine(output?.stderr) || firstProblemLine(output?.stdout) ||
            firstProblemLine(output?.aggregatedOutput) || firstLine(output?.stderr) ||
            firstLine(output?.summary) || firstLine(output?.aggregatedOutput) || firstLine(payload.summary), 160);
          const status = [exit !== undefined ? '退出码 ' + exit : '', output?.timedOut === true ? '超时' : ''].filter(Boolean);
          if (detail && covered(detail) && status.every(covered)) break;
          const item = [clip(payload.toolName, 60), ...status, detail].filter(Boolean).join('：');
          if (item) failed.push(item);
        }
        break;
      }
      case 'checkpoint_created':
      case 'snapshot_created': {
        const snapshot = payload.snapshot as { id?: unknown } | undefined;
        const checkpoint = payload.checkpoint as { id?: unknown } | undefined;
        // 快照存在不证明验证通过，只带引用。
        const sourceId = event.type === 'checkpoint_created' ? checkpoint?.id : snapshot?.id;
        const ref = typeof sourceId === 'string' ? sourceId : '事件 #' + event.seq;
        snapshotRef = covered(ref) ? '' : (event.type === 'snapshot_created' ? '最近快照 ' : '最近检查点 ') + ref;
        break;
      }
      default:
    }
  }
  const run = input.workflow;
  if (run && run.sessionId === input.sessionId && run.turnId === input.startTurnId &&
      !['cancelled', 'completed'].includes(run.status)) {
    if (workflowReviewEvidence(run).state === 'failed') {
      const review = run.reviews.at(-1);
      for (const issue of review?.issues ?? []) {
        if (issue.severity !== 'minor' && !covered(issue.summary)) {
          open.push('审测待核对 ' + clip(issue.id, 50) + ' ' + clip(issue.summary, 160));
        }
      }
    }
    if (activeWorkflowStatuses.some(status => status === run.status)) {
      const current = '工作流当前阶段 ' + clip(run.currentPhase, 80) + '（第 ' + run.round + ' 轮）';
      if (!covered(current)) open.push(current);
      const activeStages = [
        ...run.stages.filter(stage => !stage.invalidatedAt && stage.status === 'running').slice(-2),
        ...run.stages.filter(stage => !stage.invalidatedAt && stage.status === 'queued').slice(-1),
      ];
      for (const stage of activeStages) {
        const state = stage.status === 'running' ? '进行中' : '排队中';
        const summary = clip(stage.summary, 120) || '状态待核对';
        const item = '阶段' + state + ' ' + stage.phase + '/' + stage.role + ' 第 ' + stage.round +
          ' 轮（' + clip(stage.id, 60) + '）：' + summary;
        if (!covered(item)) open.push(item);
      }
    }
  }
  // 只取权限门当前仍在等待的记录，并放在最后以保留容量优先。审批 ID 只作定位，历史记录绝不授予新权限。
  for (const pending of input.pending ?? []) {
    if (pending.sessionId === input.sessionId && turns.has(pending.turnId) && !covered(pending.approvalId)) {
      open.push('待审批 ' + pending.approvalId + '（尚未授权）');
    }
  }
  const evidence = failed.slice(-EVIDENCE_LIMIT).map(item => '失败：' + item);
  if (snapshotRef) evidence.push(snapshotRef);
  return {
    open: open.slice(-3).map(item => redactSensitiveLogText(item)),
    goal: [...goal].filter(([full, excerpt]) => !covered(full) && !covered(excerpt))
      .map(([, excerpt]) => '用户要求：' + excerpt),
    evidence: evidence.map(item => redactSensitiveLogText(item)),
  };
}

function section(title: string, items: readonly string[]): string {
  return items.length ? title + '\n' + items.map(item => '- ' + item).join('\n') : '';
}

/**
 * 组装为交接末尾的任务状态块。总量超过 TASK_STATE_MAX_BYTES 时按 目标 → 待处理 → 证据 的顺序保留，
 * 同一类内优先保留最新的条目（取能装下的最长尾部）；一类条目全部装不下则省略该块。
 * 块只标记原生压缩后按需重投，不设 alwaysDeliver。
 */
export function buildTaskStateBlocks(input: TaskStateInput): ContextBlock[] {
  const items = collectTaskState(input);
  const blocks: ContextBlock[] = [];
  let remaining = Math.min(input.maxBytes ?? TASK_STATE_MAX_BYTES, TASK_STATE_MAX_BYTES);
  const sections: [typeof TASK_STATE_BLOCK_KEYS[number], string, string[]][] = [
    ['task_goal', '当前任务目标与最新纠正（供核对，不替代原要求）', items.goal],
    ['task_open', '待处理事项（仅供核对）', items.open],
    ['task_evidence', '最近失败与可回查引用', items.evidence],
  ];
  for (const [key, title, list] of sections) {
    if (!list.length) continue;
    if (blocks.length) remaining -= 2;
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
