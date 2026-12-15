import { randomUUID } from 'node:crypto';
import type { LanguageModelUsage } from 'ai';
import type { Publish, TaskUsage, UsageSource, UsageTotals } from '../shared/contract.ts';
import { ApiError } from '../shared/errors.ts';
import type { Store } from '../storage/db.ts';
import type { PermissionGate } from './permission-gate.ts';

type Scope = Pick<TaskUsage, 'sessionId' | 'turnId'>;
type Active = {
  usage: TaskUsage;
  refs: number;
  tick: number;
  pending?: Promise<void>;
  denied?: boolean;
};
type Options = {
  store: Store;
  gate: PermissionGate;
  publish: Publish;
  stop: (scope: Scope) => void;
};

function empty(): UsageTotals {
  return { calls: 0, inputTokens: 0, outputTokens: 0, partialCalls: 0 };
}

function tokens(value: number | undefined) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

// 普通轮次和编排均以根 turnId 汇总。并行任务共享时钟、额度和同一张确认卡。
export class TaskBudgets {
  private readonly options: Options;
  private readonly active = new Map<string, Active>();

  constructor(options: Options) {
    this.options = options;
  }

  private key(scope: Scope) {
    return scope.sessionId + '/' + scope.turnId;
  }

  private open({ sessionId, turnId }: Scope): Active {
    const { store } = this.options;
    const row = store.get<{ json: string }>('SELECT usage_json AS json FROM task_usage WHERE session_id=? AND turn_id=?', sessionId, turnId);
    const config = store.agentConfig();
    const tokenIncrement = config.taskTokenLimit ?? 0;
    const timeIncrementMs = (config.taskTimeLimitMinutes ?? 0) * 60_000;
    const usage: TaskUsage = row ? JSON.parse(row.json) : {
      sessionId, turnId, ...empty(), sources: {}, elapsedMs: 0, revision: 0,
      tokenIncrement, timeIncrementMs, tokenLimit: tokenIncrement, timeLimitMs: timeIncrementMs,
    };
    usage.running = true;
    usage.waiting = false;
    return { usage, refs: 0, tick: performance.now() };
  }

  private elapsed(state: Active) {
    return state.usage.elapsedMs + (state.usage.waiting ? 0 : Math.max(0, Math.floor(performance.now() - state.tick)));
  }

  activeElapsed(sessionId: string, turnId: string) {
    const state = this.active.get(this.key({ sessionId, turnId }));
    return state ? this.elapsed(state) : undefined;
  }

  list(sessionId: string, turnIds?: string[]): TaskUsage[] {
    // 工作流独立于对话分页，运行页始终可以查看它的用量。
    const filter = turnIds ? ` AND turn_id IN (SELECT value FROM json_each(?)
      UNION SELECT turn_id FROM workflow_runs WHERE session_id=?)` : '';
    const params = turnIds ? [JSON.stringify(turnIds), sessionId] : [];
    return this.options.store.all<{ json: string }>('SELECT usage_json AS json FROM task_usage WHERE session_id=?' + filter,
      sessionId, ...params)
      .map(({ json }) => {
        const usage: TaskUsage = JSON.parse(json);
        const state = this.active.get(this.key(usage));
        return state ? { ...state.usage, elapsedMs: this.elapsed(state) } : { ...usage, running: false, waiting: false };
      });
  }

  private save(state: Active) {
    const { usage } = state;
    usage.elapsedMs = this.elapsed(state);
    state.tick = performance.now();
    usage.revision++;
    this.options.store.run(`INSERT INTO task_usage(session_id,turn_id,usage_json) VALUES(?,?,?)
      ON CONFLICT(session_id,turn_id) DO UPDATE SET usage_json=excluded.usage_json`,
    usage.sessionId, usage.turnId, JSON.stringify(usage));
    this.options.publish('task_usage', usage);
  }

  async track(scope: Scope, signal: AbortSignal, external: boolean, run: () => Promise<void>, taskId?: string) {
    const key = this.key(scope);
    const state = this.active.get(key) ?? this.open(scope);
    this.active.set(key, state);
    state.refs++;
    try {
      this.save(state);
      if (external) await this.before(scope, 'external', signal, taskId);
      await run();
    } finally {
      if (!--state.refs) {
        this.active.delete(key);
        state.usage.running = false;
        this.save(state);
      }
    }
  }

  waiting(scope: Scope) {
    return Boolean(this.active.get(this.key(scope))?.pending);
  }

  private async confirm(state: Active, signal: AbortSignal, taskId?: string) {
    const { usage } = state;
    const { sessionId, turnId, tokenLimit, timeLimitMs } = usage;
    const total = usage.inputTokens + usage.outputTokens;
    const elapsed = this.elapsed(state);
    const overTokens = tokenLimit > 0 && total >= tokenLimit;
    const overTime = timeLimitMs > 0 && elapsed >= timeLimitMs;
    const nextTokens = total + usage.tokenIncrement;
    const nextMs = elapsed + usage.timeIncrementMs;
    const detail = [
      overTokens && `已用 ${total.toLocaleString()} / ${tokenLimit.toLocaleString()} Token，追加后上限 ${nextTokens.toLocaleString()}`,
      overTime && `已用 ${Math.floor(elapsed / 1000)} / ${Math.ceil(timeLimitMs / 1000)} 秒，追加后上限 ${Math.ceil(nextMs / 1000)} 秒`,
    ].filter(Boolean).join(' · ');
    const { store, gate, stop } = this.options;
    usage.elapsedMs = elapsed;
    usage.waiting = true;
    this.save(state);
    try {
      const allowed = await gate.wait({
        sessionId, turnId, taskId, workspaceId: store.session(sessionId).workspaceId,
        kind: 'budget', toolName: 'task_budget', callId: randomUUID(), riskLevel: 'L2',
        commandOrPath: detail, guardrail: 'force_confirm', allowSession: false,
      }, signal);
      if (!allowed) throw new ApiError(40301, '任务预算未获追加');
      if (overTokens) usage.tokenLimit = nextTokens;
      if (overTime) usage.timeLimitMs = nextMs;
    } catch (error) {
      state.denied = true;
      if (!signal.aborted) stop({ sessionId, turnId });
      throw error;
    } finally {
      state.tick = performance.now();
      usage.waiting = false;
      state.pending = undefined;
      this.save(state);
    }
  }

  async before(scope: Scope, source: UsageSource, signal: AbortSignal, taskId?: string) {
    const state = this.active.get(this.key(scope));
    if (!state) throw new ApiError(50001, '任务用量未初始化');
    const u = state.usage;
    for (;;) {
      signal.throwIfAborted();
      if (state.denied) throw new ApiError(40301, '任务预算未获追加');
      if (!state.pending && !(u.tokenLimit && u.inputTokens + u.outputTokens >= u.tokenLimit) &&
          !(u.timeLimitMs && this.elapsed(state) >= u.timeLimitMs)) break;
      state.pending ??= this.confirm(state, signal, taskId);
      await state.pending;
    }
    // 失败、中断或外部引擎未报告用量时，保留调用次数并标记统计不完整。
    const group = u.sources[source] ??= empty();
    for (const part of [u, group]) {
      part.calls++;
      part.partialCalls++;
    }
    this.save(state);
  }

  record(scope: Scope, source: UsageSource, usage: Pick<LanguageModelUsage, 'inputTokens' | 'outputTokens'>) {
    const state = this.active.get(this.key(scope));
    const group = state?.usage.sources[source];
    if (!state || !group) return;
    const input = tokens(usage.inputTokens);
    const output = tokens(usage.outputTokens);
    for (const part of [state.usage, group]) {
      part.inputTokens += input ?? 0;
      part.outputTokens += output ?? 0;
      if (input !== undefined && output !== undefined) part.partialCalls--;
    }
    this.save(state);
  }
}
