import type { HandoffMode, HistoryEvent, Session } from '../../shared/contract.ts';
import { redactSensitiveText } from '../../shared/redaction.ts';
import type { SessionHarnessBinding } from '../../storage/db.ts';
import { clipContextText } from '../context-text.ts';
import { object, string } from './types.ts';

const maxFullTurns = 20;
const maxSingleMessage = 16_000;
const dialogue = (event: HistoryEvent) =>
  (event.type === 'user_message' || event.type === 'turn_instruction' || event.type === 'assistant_message') &&
  typeof event.payload.content === 'string';
const changesContext = (event: HistoryEvent) => event.type !== 'harness_switched' &&
  event.type !== 'harness_resume_fallback' && (!event.type.startsWith('task_') || event.type === 'task_merged');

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
  }
  const parts = [
    files.size ? '修改文件：' + [...files].join('、') : '',
    verification && '最近验证：' + verification,
    ...merges.map(merge => '编排合入：' + merge),
    gitStatus === undefined ? '' : '当前 Git 变更：\n' + (gitStatus || '无'),
  ].filter(Boolean);
  return parts.length ? '\n\n执行摘要：\n' + clipContextText(redactSensitiveText(parts.join('\n')), 3_500, true) : '';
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
    historyLookup = true): { mode: HandoffMode; prefix?: string } {
    const mode = this.mode(session, binding, events);
    if (mode === 'none' || mode === 'resume') return { mode };
    const delta = mode === 'delta_handoff';
    const relevant = delta ? events.filter(event => event.seq > binding!.lastSyncedSeq) : events;
    const allMessages = relevant.filter(dialogue);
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
    const budget = Math.min(this.maxBytes, maxBytes);
    const anchor = original ? '\n首轮需求 #' + original.seq + '：' +
      clipContextText(string(original.payload.content), Math.min(3_200, Math.floor(budget / 5)), true) : '';
    const summary = !delta && session.summaryText ? '\n历史摘要：\n' +
      clipContextText(session.summaryText, Math.min(4_000, Math.floor(budget / 8)), true) : '';
    const evidence = clipContextText(executionSummary(relevant, gitStatus), Math.floor(budget / 6), true);
    let remaining = budget - Buffer.byteLength(heading + anchor + summary + evidence) - 500;
    const included = new Set<number>();
    if (original && anchor.endsWith(string(original.payload.content))) included.add(original.seq);
    const lines: string[] = [];
    for (let index = messages.length - 1; index >= 0 && remaining > 80; index--) {
      const event = messages[index];
      const label = '\n' + (event.type === 'assistant_message' ? '助手' : '用户') + ' #' + event.seq + '：';
      const content = string(event.payload.content).trim();
      if (!content) continue;
      const visible = clipContextText(content, Math.min(remaining - Buffer.byteLength(label), maxSingleMessage), true);
      if (visible === content) included.add(event.seq);
      const line = label + visible;
      lines.push(line);
      remaining -= Buffer.byteLength(line);
    }
    const omitted = allMessages.filter(event => !included.has(event.seq) && string(event.payload.content).trim());
    const first = omitted[0]?.seq;
    const last = omitted.at(-1)?.seq;
    // 只有目标引擎确实能拿到 read_session_history 工具时才提示按序号回查。
    const lookup = first === undefined ? '' : '\n\n' + (historyLookup
      ? '历史有省略，可用 read_session_history 按序号回查 #' + first + (last === first ? '。' : ' 至 #' + last + '。')
      : '历史有省略：更早的对话未包含在本次交接中。');
    return { mode, prefix: heading + anchor + summary + lines.reverse().join('') + evidence + lookup };
  }
}
