import type { HandoffMode, HistoryEvent, Session } from '../../shared/contract.ts';
import type { SessionHarnessBinding } from '../../storage/db.ts';

const budget = 48_000;
const summaryBudget = 8_000;
const maxFullTurns = 20;
const maxSingleMessage = 12_000;
const dialogue = (event: HistoryEvent) => event.type === 'user_message' || event.type === 'assistant_message';

export class HandoffBuilder {
  mode(session: Pick<Session, 'summaryText'>, binding: SessionHarnessBinding | undefined, events: HistoryEvent[]): HandoffMode {
    // 切换卡是控制事件，反复切换但未发送消息时无需向模型补发上下文。
    const previous = events.findLast(event => event.type !== 'harness_switched' && !event.type.startsWith('task_'))?.seq ?? 0;
    if (binding?.externalSessionId) return binding.lastSyncedSeq >= previous ? 'resume' : 'delta_handoff';
    return events.some(dialogue) || session.summaryText ? 'full_handoff' : 'none';
  }

  build(session: Pick<Session, 'summaryText' | 'compactedBeforeSeq'>, binding: SessionHarnessBinding | undefined,
    events: HistoryEvent[], gitStatus?: string): { mode: HandoffMode; prefix?: string } {
    const mode = this.mode(session, binding, events);
    if (mode === 'none' || mode === 'resume') return { mode };
    const delta = mode === 'delta_handoff';
    let messages = events.filter(event => dialogue(event) && typeof event.payload.content === 'string' &&
      (!delta || event.seq > binding!.lastSyncedSeq));
    if (!delta) {
      // 若存在已压缩边界，优先保留压缩点之后未摘要的原始对话；无新消息时再回退历史消息。
      const compactedBeforeSeq = session.compactedBeforeSeq ?? 0;
      if (compactedBeforeSeq > 0) {
        const uncompacted = messages.filter(event => event.seq > compactedBeforeSeq);
        if (uncompacted.length) messages = uncompacted;
      }
      const lastTurns = new Set(messages.map(event => event.payload.turnId ?? event.id ?? event.seq).slice().reverse());
      const recent = new Set([...lastTurns].slice(0, maxFullTurns));
      messages = messages.filter(event => recent.has(event.payload.turnId ?? event.id ?? event.seq));
    }
    const heading = delta ? '[引擎交接：上次运行后新增的对话]' : '[引擎交接：会话历史]';
    const summary = !delta && session.summaryText ? '\n历史摘要：\n' + session.summaryText.slice(0, summaryBudget) : '';
    const status = gitStatus === undefined ? '' : '\n\n当前 Git 变更：\n' + (gitStatus.slice(0, 2000) || '无');
    let remaining = budget - heading.length - summary.length - status.length;
    const lines: string[] = [];
    // 从最新一条消息往前优先完整保留原文，避免较早对话均分掉近期核心上下文。
    for (let index = messages.length - 1; index >= 0 && remaining > 20; index--) {
      const event = messages[index];
      const label = event.type === 'user_message' ? '\n用户：' : '\n助手：';
      const content = (event.payload.content as string).trim();
      if (!content) continue;
      const available = remaining - label.length - 1;
      if (available < 1) break;
      const limit = Math.min(available, maxSingleMessage);
      const line = label + (content.length > limit ? content.slice(0, limit) + '…' : content);
      lines.push(line);
      remaining -= line.length;
    }
    return { mode, prefix: heading + summary + lines.reverse().join('') + status };
  }
}
