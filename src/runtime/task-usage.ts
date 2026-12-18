import type { LanguageModelUsage } from 'ai';
import type { Publish, TaskUsage, UsageSource, UsageTotals } from '../shared/contract.ts';
import { ApiError } from '../shared/errors.ts';
import type { Store } from '../storage/db.ts';

type Scope = Pick<TaskUsage, 'sessionId' | 'turnId'>;
type Active = {
  usage: TaskUsage;
  refs: number;
  tick: number;
};
type Options = {
  store: Store;
  publish: Publish;
};

function empty(): UsageTotals {
  return { calls: 0, inputTokens: 0, outputTokens: 0, partialCalls: 0 };
}

function tokens(value: number | undefined) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

// 普通轮次和编排均以根 turnId 汇总。并行任务共享时钟与同一份用量记录。
export class TaskUsageTracker {
  private readonly options: Options;
  private readonly active = new Map<string, Active>();
  private readonly deferred = new Map<string, TaskUsage>();

  constructor(options: Options) {
    this.options = options;
  }

  private key(scope: Scope) {
    return scope.sessionId + '/' + scope.turnId;
  }

  private open({ sessionId, turnId }: Scope): Active {
    const { store } = this.options;
    const row = store.get<{ json: string }>('SELECT usage_json AS json FROM task_usage WHERE session_id=? AND turn_id=?', sessionId, turnId);
    const usage: TaskUsage = row ? JSON.parse(row.json) : {
      sessionId, turnId, ...empty(), sources: {}, elapsedMs: 0, running: false, waiting: false, revision: 0,
      tokenIncrement: 0, timeIncrementMs: 0, tokenLimit: 0, timeLimitMs: 0,
    };
    usage.running = true;
    usage.stopping = false;
    usage.waiting = false;
    return { usage, refs: 0, tick: performance.now() };
  }

  private elapsed(state: Active) {
    return state.usage.stopping
      ? state.usage.elapsedMs
      : state.usage.elapsedMs + Math.max(0, Math.floor(performance.now() - state.tick));
  }

  activeElapsed(sessionId: string, turnId: string) {
    const state = this.active.get(this.key({ sessionId, turnId }));
    return state ? this.elapsed(state) : undefined;
  }

  list(sessionId: string, turnIds?: string[]): TaskUsage[] {
    this.retryDeferred();
    // 工作流独立于对话分页，运行页始终可以查看它的用量。
    const filter = turnIds ? ` AND turn_id IN (SELECT value FROM json_each(?)
      UNION SELECT turn_id FROM workflow_runs WHERE session_id=?)` : '';
    const params = turnIds ? [JSON.stringify(turnIds), sessionId] : [];
    const stored = this.options.store.all<{ json: string }>('SELECT usage_json AS json FROM task_usage WHERE session_id=?' + filter,
      sessionId, ...params)
      .map(({ json }) => {
        const usage: TaskUsage = JSON.parse(json);
        const deferred = this.deferred.get(this.key(usage));
        if (deferred && deferred.sessionId === sessionId) return { ...deferred };
        const state = this.active.get(this.key(usage));
        return state
          ? { ...state.usage, elapsedMs: this.elapsed(state) }
          : { ...usage, running: false, stopping: false, waiting: false };
      });
    const present = new Set(stored.map(usage => this.key(usage)));
    for (const usage of this.deferred.values()) {
      if (usage.sessionId !== sessionId || present.has(this.key(usage))) continue;
      if (turnIds && !turnIds.includes(usage.turnId) &&
          !this.options.store.get('SELECT 1 AS present FROM workflow_runs WHERE session_id=? AND turn_id=?',
            sessionId, usage.turnId)) continue;
      stored.push({ ...usage });
    }
    return stored;
  }

  private persist(state: Active) {
    const { usage } = state;
    usage.revision++;
    this.options.store.run(`INSERT INTO task_usage(session_id,turn_id,usage_json) VALUES(?,?,?)
      ON CONFLICT(session_id,turn_id) DO UPDATE SET usage_json=excluded.usage_json`,
    usage.sessionId, usage.turnId, JSON.stringify(usage));
    this.options.publish('task_usage', usage);
  }

  private persistStopping(state: Active) {
    try {
      this.persist(state);
      this.deferred.delete(this.key(state.usage));
    } catch {
      // 停止动作优先于遥测。内存已冻结耗时；数据库或事件通道恢复后再由后续写入校正，
      // 不能因为统计故障让主轮或子任务继续运行。
      this.deferred.set(this.key(state.usage), structuredClone(state.usage));
    }
  }

  private retryDeferred() {
    for (const [key, current] of this.deferred) {
      const next = { ...current, revision: current.revision + 1 };
      try {
        this.options.store.run(`INSERT INTO task_usage(session_id,turn_id,usage_json) VALUES(?,?,?)
          ON CONFLICT(session_id,turn_id) DO UPDATE SET usage_json=excluded.usage_json`,
        next.sessionId, next.turnId, JSON.stringify(next));
        this.options.publish('task_usage', next);
        this.deferred.delete(key);
      } catch {
        // 保留最后一次终态，下一次读取或正常统计写入继续尝试；界面仍从内存读正确状态。
        this.deferred.set(key, next);
      }
    }
  }

  private save(state: Active) {
    if (!state.usage.stopping) {
      state.usage.elapsedMs = this.elapsed(state);
      state.tick = performance.now();
    }
    if (state.usage.stopping) this.persistStopping(state);
    else this.persist(state);
  }

  /** 停止请求先冻结耗时并保留运行引用，等底层任务确认退出后再结束任务。 */
  markStopping(sessionId: string, turnId: string) {
    const state = this.active.get(this.key({ sessionId, turnId }));
    if (!state || state.usage.stopping) return;
    state.usage.elapsedMs = this.elapsed(state);
    state.tick = performance.now();
    state.usage.running = true;
    state.usage.stopping = true;
    state.usage.waiting = false;
    this.persistStopping(state);
  }

  async track(scope: Scope, external: boolean, run: () => Promise<void>) {
    const key = this.key(scope);
    const state = this.active.get(key) ?? this.open(scope);
    this.active.set(key, state);
    state.refs++;
    try {
      this.save(state);
      if (external) this.before(scope, 'external');
      await run();
    } finally {
      if (!--state.refs) {
        this.active.delete(key);
        if (state.usage.stopping) {
          state.usage.running = false;
          state.usage.stopping = false;
          state.usage.waiting = false;
          this.persistStopping(state);
        } else {
          state.usage.running = false;
          state.usage.stopping = false;
          state.usage.waiting = false;
          this.save(state);
        }
      }
    }
  }

  before(scope: Scope, source: UsageSource) {
    const state = this.active.get(this.key(scope));
    if (!state) throw new ApiError(50001, '任务用量未初始化');
    // 失败、中断或外部引擎未报告用量时，保留调用次数并标记统计不完整。
    const group = state.usage.sources[source] ??= empty();
    for (const part of [state.usage, group]) {
      part.calls++;
      part.partialCalls++;
    }
    this.save(state);
  }

  record(scope: Scope, source: UsageSource, usage: Pick<LanguageModelUsage, 'inputTokens' | 'outputTokens'> | {
    inputTokens?: number; outputTokens?: number;
  }) {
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
