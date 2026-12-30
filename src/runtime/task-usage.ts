import type { LanguageModelUsage } from 'ai';
import type { ExchangeRateRef, Publish, TaskUsage, UsageSource, UsageTotals } from '../shared/contract.ts';
import { ApiError } from '../shared/errors.ts';
import type { DatabaseWriter } from '../storage/database-writer.ts';
import type { Store } from '../storage/db.ts';
import type { TaskBudgetLedger } from './task-budget.ts';

type Scope = Pick<TaskUsage, 'sessionId' | 'turnId'>;
type Active = {
  usage: TaskUsage;
  refs: number;
  tick: number;
};
type Options = {
  store: Store;
  publish: Publish;
  /** 可选专用 SQLite 写入 Worker：统计落库异步串行执行，避免写锁阻塞主进程事件循环。 */
  writer?: DatabaseWriter;
  /** 可选统一逻辑任务预算账本：提供后自动把真实请求数、加权缓存、预算状态与阶段明细合入 TaskUsage 快照。 */
  budgetLedger?: TaskBudgetLedger;
  /** 可选目标显示币种与当前有效汇率提供器（供账本按每笔请求冻结汇率快照聚合换算值）。 */
  resolveCostConversion?: () => { targetCurrency: string; fallbackRates?: readonly ExchangeRateRef[] } | undefined;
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
  /** 内存中最新快照，保证异步落库在途期间读取与下次 open 不会回退 revision。 */
  private readonly latest = new Map<string, TaskUsage>();
  private readonly retryingDeferred = new Set<string>();
  private readonly logicalTaskIds = new Map<string, string>();

  constructor(options: Options) {
    this.options = options;
  }

  /** 将某个 session/turn 绑定到统一逻辑任务账本（编排用 workflow:<runId>，续发可复用旧任务 ID）。 */
  bindLogicalTask(scope: Scope, logicalTaskId: string) {
    const key = this.key(scope);
    this.logicalTaskIds.set(key, logicalTaskId);
    const active = this.active.get(key);
    if (active) active.usage.logicalTaskId = logicalTaskId;
  }

  /** 查询某个 session/turn 绑定的逻辑任务 ID（默认 turn:<sessionId>:<turnId>）。 */
  logicalTaskIdOf(scope: Scope): string {
    const key = this.key(scope);
    const bound = this.logicalTaskIds.get(key);
    if (bound) return bound;
    const active = this.active.get(key)?.usage.logicalTaskId;
    if (active) return active;
    return `turn:${scope.sessionId}:${scope.turnId}`;
  }

  private enrichWithBudget(usage: TaskUsage): TaskUsage {
    const ledger = this.options.budgetLedger;
    const logicalTaskId = usage.logicalTaskId ?? this.logicalTaskIds.get(this.key(usage));
    if (!ledger || !logicalTaskId) return usage;
    const conversion = this.options.resolveCostConversion?.();
    const budget = ledger.snapshot(logicalTaskId, conversion);
    if (!budget) return { ...usage, logicalTaskId };
    const breakdowns = ledger.breakdowns(logicalTaskId, conversion);
    const cacheRead = budget.used.cacheReadTokens;
    // 直接沿用账本基于已上报缓存字段计算的加权命中率，绝不把未上报当成 0%。
    const cacheHitRate = budget.used.cacheHitRate;
    return {
      ...usage,
      logicalTaskId,
      agentExecutions: budget.used.agentExecutions,
      generationRequests: budget.used.generationRequests,
      cacheReadTokens: cacheRead,
      cacheCreationTokens: budget.used.cacheCreationTokens,
      uncachedInputTokens: budget.used.uncachedInputTokens,
      cacheHitRate,
      usageCompleteness: budget.used.usageCompleteness,
      knownCostUsd: budget.used.knownCostUsd,
      costStatus: budget.used.costStatus,
      ...(budget.used.costSummary ? { costSummary: budget.used.costSummary } : {}),
      budget,
      ...(breakdowns.length ? { breakdowns } : {}),
    };
  }

  private key(scope: Scope) {
    return scope.sessionId + '/' + scope.turnId;
  }

  private open({ sessionId, turnId }: Scope): Active {
    const key = this.key({ sessionId, turnId });
    const { store } = this.options;
    const row = store.get<{ json: string }>('SELECT usage_json AS json FROM task_usage WHERE session_id=? AND turn_id=?', sessionId, turnId);
    const candidates: TaskUsage[] = [];
    if (row) candidates.push(JSON.parse(row.json) as TaskUsage);
    const latest = this.latest.get(key);
    if (latest) candidates.push(latest);
    const deferred = this.deferred.get(key);
    if (deferred) candidates.push(deferred);
    const highest = candidates.reduce<TaskUsage | undefined>(
      (best, item) => (!best || item.revision > best.revision ? item : best),
      undefined,
    );
    const usage: TaskUsage = highest ? structuredClone(highest) : {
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

  /** 预算入口只需要正在运行的实时快照，不扫描历史或触发延迟写入重试。 */
  activeForSessions(sessionIds?: ReadonlySet<string>): TaskUsage[] {
    return [...this.active.values()]
      .filter(state => !sessionIds || sessionIds.has(state.usage.sessionId))
      .map(state => ({ ...structuredClone(state.usage), elapsedMs: this.elapsed(state) }));
  }

  list(sessionId: string, turnIds?: string[]): TaskUsage[] {
    this.retryDeferred();
    // 工作流独立于对话分页，运行页始终可以查看它的用量。
    const filter = turnIds ? ` AND turn_id IN (SELECT value FROM json_each(?)
      UNION SELECT turn_id FROM workflow_runs WHERE session_id=?)` : '';
    const params = turnIds ? [JSON.stringify(turnIds), sessionId] : [];
    const byKey = new Map<string, TaskUsage>();
    const consider = (candidate: TaskUsage, fromDb = false) => {
      const key = this.key(candidate);
      const state = this.active.get(key);
      if (state) {
        byKey.set(key, { ...state.usage, elapsedMs: this.elapsed(state) });
        return;
      }
      const existing = byKey.get(key);
      if (existing && existing.revision > candidate.revision) return;
      byKey.set(key, fromDb ? { ...candidate, running: false, stopping: false, waiting: false } : { ...candidate });
    };

    const storedRows = this.options.store.all<{ json: string }>(
      'SELECT usage_json AS json FROM task_usage WHERE session_id=?' + filter,
      sessionId, ...params,
    );
    for (const { json } of storedRows) {
      consider(JSON.parse(json) as TaskUsage, true);
    }
    const matchesTurn = (usage: TaskUsage) =>
      !turnIds || turnIds.includes(usage.turnId) ||
      Boolean(this.options.store.get('SELECT 1 AS present FROM workflow_runs WHERE session_id=? AND turn_id=?',
        sessionId, usage.turnId));
    for (const usage of this.deferred.values()) {
      if (usage.sessionId === sessionId && matchesTurn(usage)) consider(usage);
    }
    for (const usage of this.latest.values()) {
      if (usage.sessionId === sessionId && matchesTurn(usage)) consider(usage);
    }
    return [...byKey.values()].map(item => this.enrichWithBudget(item));
  }

  private commitSnapshot(snapshot: TaskUsage, suppressPublishError: boolean) {
    const key = this.key(snapshot);
    this.latest.set(key, snapshot);
    if (this.options.writer) {
      this.options.writer.run({ type: 'saveTaskUsage', usage: snapshot }).then(
        () => {
          const deferred = this.deferred.get(key);
          if (deferred && deferred.revision <= snapshot.revision) {
            this.deferred.delete(key);
          }
          const latest = this.latest.get(key);
          if (!this.active.has(key) && latest && latest.revision === snapshot.revision) {
            this.latest.delete(key);
          }
        },
        () => {
          const existing = this.deferred.get(key);
          if (!existing || existing.revision <= snapshot.revision) {
            this.deferred.set(key, snapshot);
          }
        },
      );
      try {
        this.options.publish('task_usage', snapshot);
      } catch (error) {
        if (!suppressPublishError) throw error;
        const existing = this.deferred.get(key);
        if (!existing || existing.revision <= snapshot.revision) {
          this.deferred.set(key, snapshot);
        }
      }
      return;
    }
    this.options.store.saveTaskUsage(snapshot);
    this.deferred.delete(key);
    if (!this.active.has(key)) this.latest.delete(key);
    this.options.publish('task_usage', snapshot);
  }

  private persist(state: Active) {
    const { usage } = state;
    usage.revision++;
    const snapshot = this.enrichWithBudget(structuredClone(usage));
    this.commitSnapshot(snapshot, false);
  }

  private persistStopping(state: Active) {
    const { usage } = state;
    usage.revision++;
    let snapshot = structuredClone(usage);
    try {
      snapshot = this.enrichWithBudget(snapshot);
      this.commitSnapshot(snapshot, true);
    } catch {
      // 停止动作优先于遥测。内存已冻结耗时；数据库或事件通道恢复后再由后续写入校正，
      // 不能因为统计故障让主轮或子任务继续运行。
      const key = this.key(snapshot);
      this.latest.set(key, snapshot);
      const existing = this.deferred.get(key);
      if (!existing || existing.revision <= snapshot.revision) {
        this.deferred.set(key, snapshot);
      }
    }
  }

  private retryDeferred() {
    if (this.options.writer) {
      for (const [key, current] of this.deferred) {
        if (this.retryingDeferred.has(key)) continue;
        this.retryingDeferred.add(key);
        const latestMem = this.latest.get(key);
        const base = latestMem && latestMem.revision > current.revision ? latestMem : current;
        const next: TaskUsage = { ...structuredClone(base), revision: base.revision + 1 };
        this.latest.set(key, next);
        this.options.writer.run({ type: 'saveTaskUsage', usage: next }).then(
          () => {
            const deferred = this.deferred.get(key);
            if (deferred && deferred.revision <= next.revision) this.deferred.delete(key);
            const latest = this.latest.get(key);
            if (!this.active.has(key) && latest && latest.revision === next.revision) this.latest.delete(key);
            try { this.options.publish('task_usage', next); } catch { /* 推送失败不影响已落盘统计 */ }
          },
          () => {
            const existing = this.deferred.get(key);
            if (!existing || existing.revision <= next.revision) this.deferred.set(key, next);
          },
        ).finally(() => {
          this.retryingDeferred.delete(key);
        });
      }
      return;
    }
    for (const [key, current] of this.deferred) {
      const next = { ...current, revision: current.revision + 1 };
      try {
        this.options.store.saveTaskUsage(next);
        this.latest.set(key, next);
        this.options.publish('task_usage', next);
        this.deferred.delete(key);
        if (!this.active.has(key)) this.latest.delete(key);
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
