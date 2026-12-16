import type { AgentTaskRecord, HandoffMode, HistoryEvent, Session } from '../../shared/contract.ts';
import { redactSensitiveText } from '../../shared/redaction.ts';
import type { SessionHarnessBinding } from '../../storage/db.ts';
import { estimateTokens } from '../../../common/token-estimate.ts';
import { clipContextText } from '../context-text.ts';
import { object, string } from './types.ts';
import type { WorkflowReportOrigin } from './handoff-card.ts';

const maxHandoffBytes = 40_000;
const maxHandoffTokens = 16_000;
const maxFullTurns = 20;
const maxSingleMessage = 16_000;
const maxAttachmentEntries = 8;
const dialogue = (event: HistoryEvent) =>
  (event.type === 'user_message' || event.type === 'turn_instruction' || event.type === 'assistant_message') &&
  typeof event.payload.content === 'string';
const changesContext = (event: HistoryEvent) =>
  dialogue(event) ||
  event.type === 'task_merged' ||
  event.type === 'task_completed' ||
  event.type === 'task_discarded' ||
  event.type === 'snapshot_created' ||
  event.type === 'checkpoint_created' ||
  (event.type === 'tool_result' && event.payload.toolName === 'run_project_action');

function contextReserves(contextWindow: number) {
  return {
    outputReserve: Math.min(8_192, Math.max(512, Math.ceil(contextWindow * 0.15))),
    safetyReserve: Math.max(512, Math.ceil(contextWindow * 0.10)),
  };
}

/**
 * 按目标模型窗口给历史交接留出保守空间。
 * 本轮输入始终由调用方完整放在交接内容之后，这里只压缩可回溯的历史。
 */
export function handoffMaxBytes({
  contextWindow, systemText = '', currentInput = '', extraContext = '', retainedContextTokens = 0,
}: {
  contextWindow?: number;
  systemText?: string;
  currentInput?: string;
  extraContext?: string;
  retainedContextTokens?: number;
}): number {
  if (typeof contextWindow !== 'number' || !Number.isSafeInteger(contextWindow) || contextWindow <= 0) return maxHandoffBytes;
  const fixedTokens = estimateTokens(systemText) + estimateTokens(currentInput) + estimateTokens(extraContext);
  const { outputReserve, safetyReserve } = contextReserves(contextWindow);
  const retained = Number.isFinite(retainedContextTokens) ? Math.max(0, Math.ceil(retainedContextTokens)) : 0;
  const availableTokens = contextWindow - fixedTokens - outputReserve - safetyReserve - retained;
  if (availableTokens < 768) return 0;
  const budgetTokens = Math.min(maxHandoffTokens, Math.floor(contextWindow * 0.25), availableTokens);
  return Math.min(maxHandoffBytes, Math.floor(budgetTokens * 2.5));
}

/**
 * 判断已有原生会话能否直接容纳新模型下的一轮输入。
 * 仅在目标窗口与已占用上下文都有真实数据时返回布尔值；未知时保留原续接行为。
 */
export function resumeFitsContextWindow({
  contextWindow, systemText = '', currentInput = '', extraContext = '', retainedContextTokens,
}: {
  contextWindow?: number;
  systemText?: string;
  currentInput?: string;
  extraContext?: string;
  retainedContextTokens?: number;
}): boolean | undefined {
  if (typeof contextWindow !== 'number' || !Number.isSafeInteger(contextWindow) || contextWindow <= 0) return undefined;
  if (typeof retainedContextTokens !== 'number' || !Number.isFinite(retainedContextTokens) || retainedContextTokens <= 0) {
    return undefined;
  }
  const fixedTokens = estimateTokens(systemText) + estimateTokens(currentInput) + estimateTokens(extraContext);
  const retained = Math.ceil(retainedContextTokens);
  const { outputReserve, safetyReserve } = contextReserves(contextWindow);
  return retained + fixedTokens + outputReserve + safetyReserve <= contextWindow;
}

function executionSummary(events: HistoryEvent[], gitStatus?: string) {
  const files = new Set<string>();
  const merges: string[] = [];
  let verification = '';
  for (let index = events.length - 1; index >= 0; index--) {
    const { type, payload } = events[index];
    if (type === 'snapshot_created' && files.size < 10) {
      const path = string(object(payload.snapshot).filePath);
      if (path) files.add(path);
    }
    if (type === 'checkpoint_created' && files.size < 10) {
      const changes = object(payload.checkpoint).files;
      if (Array.isArray(changes)) {
        for (const change of changes) {
          const path = string(object(change).filePath);
          if (path && files.size < 10) files.add(path);
        }
      }
    }
    if (type === 'tool_result' && payload.toolName === 'run_project_action' && !verification) {
      const output = object(payload.output);
      verification = string(output.summary) || string(payload.summary) || (payload.ok ? '通过' : '未通过');
    }
    if (type === 'task_merged' && merges.length < 3) {
      const paths = Array.isArray(payload.mergedFiles) ? payload.mergedFiles.filter(path => typeof path === 'string').slice(0, 5) : [];
      const task = object(payload.task);
      merges.push([paths.join('、'), string(task.summary) || string(task.role)].filter(Boolean).join(' · ') || '已合入');
    }
    if ((type === 'task_completed' || type === 'task_discarded') && merges.length < 3) {
      const task = object(payload.task);
      const status = type === 'task_discarded' ? '已丢弃' : ({
        completed: '已完成（未合入）', failed: '失败', cancelled: '已取消',
      } as Record<string, string>)[string(task.status)] || string(task.status);
      const detail = string(task.summary) || string(task.errorMessage) || string(task.role);
      if (status) merges.push([string(task.role), status, detail].filter(Boolean).join(' · '));
    }
  }
  const parts = [
    files.size ? '修改文件：' + [...files].join('、') : '',
    verification && '最近验证：' + verification,
    ...merges.map(merge => '编排合入：' + merge),
    gitStatus === undefined ? '' : '当前 Git 变更：\n' + (gitStatus || '无'),
  ].filter(Boolean);
  return parts.length ? '\n\n执行摘要：\n' + clipContextText(redactSensitiveText(parts.join('\n')), 3_500, true) : '';
}

/** 交接时只列尚未进入历史终态的后台任务，避免把仍在运行的工作误当成已完成。 */
function activeTaskSummary(tasks: readonly AgentTaskRecord[]) {
  const active = tasks.filter(task => task.status === 'queued' || task.status === 'running');
  if (!active.length) return '';
  const lines = active.slice(0, 12).map(task =>
    '- ' + task.id + ' · ' + task.role + ' · ' +
    (task.status === 'queued' ? '排队中' : '执行中') + ' · ' +
    (task.mode === 'workspace_write' ? '可写' : '只读') +
    (task.worktreeBranch ? ' · 工作树 ' + task.worktreeBranch : ''));
  if (active.length > lines.length) lines.push('- 另有 ' + (active.length - lines.length) + ' 个后台任务');
  return '\n\n后台任务（仍在运行，结果会在下一轮交接中补充）：\n' + lines.join('\n');
}

type AttachmentEntry = { kind: '图片' | '文件'; name: string; mime: string; round: number; count: number };

export function attachmentName(value: string) {
  const leaf = value.replaceAll('\\', '/').replace(/\/+$/u, '').split('/').pop() ?? '';
  const name = leaf.replace(/[\x00-\x1f\x7f]/gu, '').trim().slice(0, 120);
  return name === '.' || name === '..' ? '' : name;
}

export function attachmentMime(value: string) {
  return /^[\w.+-]+\/[\w.+-]+$/u.test(value) ? value.slice(0, 80) : '';
}

/** 历史附件只交接名称、类型、来源轮次和数量，不复制字节，也不把本机路径带入新引擎。 */
function attachmentSummary(events: HistoryEvent[], relevant = events) {
  const rounds = new Map<number, number>();
  let round = 0;
  for (const event of events) {
    if (event.type === 'user_message') rounds.set(event.seq, ++round);
  }
  const entries = new Map<string, AttachmentEntry>();
  let total = 0;
  const add = (kind: AttachmentEntry['kind'], rawName: string, rawMime: string, sourceRound: number) => {
    const name = attachmentName(rawName);
    if (!name) return;
    const mime = attachmentMime(rawMime);
    const key = sourceRound + '\0' + kind + '\0' + name + '\0' + mime;
    const current = entries.get(key);
    if (current) current.count++;
    else entries.set(key, { kind, name, mime, round: sourceRound, count: 1 });
    total++;
  };
  for (let index = relevant.length - 1; index >= 0; index--) {
    const event = relevant[index];
    if (event.type !== 'user_message') continue;
    const sourceRound = rounds.get(event.seq) ?? 0;
    const metas = Array.isArray(event.payload.attachments) ? event.payload.attachments : [];
    if (metas.length) {
      for (const value of metas) {
        const meta = object(value);
        add(string(meta.kind) === 'image' ? '图片' : '文件', string(meta.name), string(meta.mime), sourceRound);
      }
      continue;
    }
    const files = Array.isArray(event.payload.attachedFiles) ? event.payload.attachedFiles : [];
    for (const value of files) add('文件', string(value), '', sourceRound);
  }
  if (!entries.size) return '';
  const all = [...entries.values()];
  const shown = all.slice(0, maxAttachmentEntries);
  const shownCount = shown.reduce((count, item) => count + item.count, 0);
  const lines = shown.map(item =>
    '- ' + (item.round ? '第 ' + item.round + ' 轮 · ' : '') + item.name + '（' + item.kind +
    (item.mime ? '，' + item.mime : '') + (item.count > 1 ? ' ×' + item.count : '') + '）');
  if (total > shownCount) lines.push('- 另有 ' + (total - shownCount) + ' 个附件未列出');
  return '\n\n历史附件（仅清单，按来源轮次区分；不会自动重新发送）：\n' + lines.join('\n') +
    '\n如需目标 Agent 读取某个旧附件，可在切换卡中明确选择后随下一条消息交接，或在当前消息中重新附加。';
}

export class HandoffBuilder {
  // UTF-8 字节作为跨引擎预算代理。40 KB 按约 2.5 字节/token 估算约为 16K tokens。
  private readonly maxBytes: number;

  constructor(maxBytes = 40_000) {
    this.maxBytes = maxBytes;
  }

  mode(session: Pick<Session, 'summaryText'>, binding: SessionHarnessBinding | undefined, events: HistoryEvent[]): HandoffMode {
    const previous = events.findLast(changesContext)?.seq ?? 0;
    if (binding?.externalSessionId) return binding.lastSyncedSeq >= previous ? 'resume' : 'delta_handoff';
    return events.some(event => dialogue(event) || event.type === 'task_merged') || session.summaryText ? 'full_handoff' : 'none';
  }

  build(session: Pick<Session, 'summaryText' | 'compactedBeforeSeq'>, binding: SessionHarnessBinding | undefined,
    events: HistoryEvent[], gitStatus?: string, maxBytes = this.maxBytes,
    historyLookup = true, workflowOrigins: readonly WorkflowReportOrigin[] = [],
    activeTasks: readonly AgentTaskRecord[] = []): { mode: HandoffMode; prefix?: string } {
    const mode = this.mode(session, binding, events);
    if (mode === 'none' || mode === 'resume') return { mode };
    const delta = mode === 'delta_handoff';
    const relevant = delta ? events.filter(event => event.seq > binding!.lastSyncedSeq) : events;
    const versionedOrigins = workflowOrigins.filter(origin => typeof origin.revision === 'number');
    const originByRunId = new Map(versionedOrigins.map(origin => [origin.runId, origin]));
    const originByTurnId = new Map(versionedOrigins.map(origin => [origin.turnId, origin]));
    const originOfReport = (event: HistoryEvent) => {
      if (event.type !== 'assistant_message') return undefined;
      const runId = string(event.payload.workflowRunId);
      const turnId = string(event.payload.turnId);
      return (runId ? originByRunId.get(runId) : undefined) ??
        (turnId ? originByTurnId.get(turnId) : undefined);
    };
    // 无版本的历史报告只有在运行从未进入后续版本、且没有同运行的新格式报告时，才作为兼容回退保留。
    const currentVersionedReportRuns = new Set(events.flatMap(event => {
      const origin = originOfReport(event);
      return origin && event.payload.runRevision === origin.revision ? [origin.runId] : [];
    }));
    const isSupersededWorkflowReport = (event: HistoryEvent) => {
      const origin = originOfReport(event);
      if (!origin) return false;
      const deliveredRevision = typeof event.payload.runRevision === 'number' ? event.payload.runRevision : undefined;
      if (deliveredRevision !== undefined) return deliveredRevision !== origin.revision;
      return (origin.revision ?? 0) > 1 || currentVersionedReportRuns.has(origin.runId);
    };
    const allMessages = relevant.filter(event => dialogue(event) && !isSupersededWorkflowReport(event));
    const original = delta ? undefined : allMessages.find(event => event.type === 'user_message');
    const candidates = allMessages.filter(event => event !== original);
    let messages = candidates;
    if (!delta) {
      const uncompacted = candidates.filter(event => event.seq > (session.compactedBeforeSeq ?? 0));
      if (uncompacted.length) messages = uncompacted;
      const turn = (event: HistoryEvent) => event.payload.turnId ?? event.seq;
      const recent = new Set([...new Set(messages.map(turn).reverse())].slice(0, maxFullTurns));
      messages = messages.filter(event => recent.has(turn(event)));
    }

    const heading = delta ? '[引擎交接：上次运行后新增的对话]' : '[引擎交接：会话历史]';
    const budget = Math.max(0, Math.min(this.maxBytes, maxBytes));
    if (budget === 0) return { mode };
    const headingBytes = Buffer.byteLength(heading);
    if (headingBytes >= budget) return { mode, prefix: clipContextText(heading, budget, true) };
    let available = budget - headingBytes;
    const take = (value: string, share: number, cap: number) => {
      if (!value || available <= 0) return '';
      // 必须先对完整字段脱敏再裁剪，避免长凭据被截断后绕过敏感字段识别。
      const clipped = clipContextText(redactSensitiveText(value), Math.min(cap, Math.floor(available * share)), true);
      available -= Buffer.byteLength(clipped);
      return clipped;
    };
    const originalContent = original ? redactSensitiveText(string(original.payload.content)) : '';
    const anchorRaw = original ? '\n首轮需求 #' + original.seq + '：' + originalContent : '';
    const anchor = take(anchorRaw, 0.18, 3_200);
    const summary = take(!delta && session.summaryText ? '\n历史摘要：\n' + session.summaryText : '', 0.14, 4_000);
    // 增量交接优先让新增对话拿到预算，避免执行摘要和附件清单挤掉用户刚补充的关键约束。
    const evidence = take(executionSummary(relevant, gitStatus), delta ? 0.12 : 0.22, 3_500);
    const background = take(activeTaskSummary(activeTasks), 0.14, 1_800);
    const attachments = take(attachmentSummary(events, relevant), delta ? 0.10 : 0.18, 2_400);
    const lookupReserve = Math.min(available, delta ? 180 : 260);
    let remaining = Math.max(0, available - lookupReserve);
    const included = new Set<number>();
    if (original && originalContent.trim() && anchor.endsWith(originalContent)) included.add(original.seq);
    const lines: string[] = [];
    for (let index = messages.length - 1; index >= 0 && remaining > 80; index--) {
      const event = messages[index];
      const explicitWorkflow = string(event.payload.sourceKind) === 'workflow' || Boolean(string(event.payload.workflowRunId));
      const turnId = string(event.payload.turnId);
      const legacyWorkflow = event.type === 'assistant_message' && Boolean(turnId) &&
        workflowOrigins.some(origin => origin.turnId === turnId);
      const roleLabel = event.type === 'assistant_message'
        ? (explicitWorkflow || legacyWorkflow ? '编排报告' : '助手') : '用户';
      const label = '\n' + roleLabel + ' #' + event.seq + '：';
      const content = redactSensitiveText(string(event.payload.content)).trim();
      if (!content) continue;
      const contentBudget = remaining - Buffer.byteLength(label);
      if (contentBudget <= 0) break;
      const visible = clipContextText(content, Math.min(contentBudget, maxSingleMessage), true);
      if (visible === content) included.add(event.seq);
      const line = label + visible;
      lines.push(line);
      remaining -= Buffer.byteLength(line);
    }
    const omitted = allMessages.filter(event => !included.has(event.seq) && string(event.payload.content).trim());
    const first = omitted[0]?.seq;
    const last = omitted.at(-1)?.seq;
    // 只有目标引擎确实能拿到 read_session_history 工具时才提示按序号回查。
    const lookupRaw = first === undefined ? '' : '\n\n' + (historyLookup
      ? '历史有省略，可用 read_session_history 按序号回查 #' + first + (last === first ? '。' : ' 至 #' + last + '。')
      : '历史有省略：更早的对话未包含在本次交接中。');
    const lookup = lookupRaw ? clipContextText(lookupRaw, lookupReserve, true) : '';
    return { mode, prefix: heading + anchor + summary + lines.reverse().join('') + evidence + background + attachments + lookup };
  }
}
