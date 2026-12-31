import { createHash } from 'node:crypto';
import { generateText } from 'ai';
import type { ModelProvider } from '../shared/contract.ts';
import { redactSensitiveText } from '../shared/redaction.ts';
import type { Store } from '../storage/db.ts';
import { COMPACTION_SYSTEM_PROMPT, estimateCompactionInputTokens, summaryInputFits, uncompressedMessages } from './history-messages.ts';
import type { Models, ModelTransportOverride } from './models.ts';
import type { TaskBudgetLedger, TaskBudgetReservation } from './task-budget.ts';
import { filterCurrentWorkflowReports } from './workflow-report-history.ts';

type Selection = { id: string; provider: ModelProvider; transport?: ModelTransportOverride };

export interface BackgroundSummary {
  sessionId: string;
  /** 摘要覆盖到的历史事件序号；只有与同步压缩所需游标完全一致时才会被采用。 */
  cursor: number;
  /** 生成摘要所用的模型连接指纹，供应商/模型/密钥任一变化都会重算。 */
  connectionVersion: string;
  summaryText: string;
  inputTokens?: number;
  outputTokens?: number;
  createdAt: number;
}

export interface BackgroundSummaryStats {
  scheduled: number;
  completed: number;
  failed: number;
  /** 前台压缩接管、手动压缩、删会话或关闭开关后被主动取消的后台请求数。 */
  cancelled: number;
  discarded: number;
  consumed: number;
  inputTokens: number;
  outputTokens: number;
  totalMs: number;
}

type Deps = {
  store: Store;
  models: Models;
  signal: AbortSignal;
  /** 历史消息少于此值时没必要预生成摘要，与自动压缩触发门槛保持一致。 */
  minHistory?: number;
  /** 可选任务预算账本：后台压缩同样是付费请求，必须受同一逻辑任务预算约束。 */
  budgetLedger?: TaskBudgetLedger;
};

type InFlightEntry = {
  controller: AbortController;
  promise: Promise<void>;
};

/**
 * 后台摘要预生成（默认关闭，实验）：在轮次结束后用「后台模型名额」预先整理已结束的旧轮，
 * 当主对话真正需要压缩时直接复用，从而不把摘要模型的往返时间算进本轮首字延迟。
 * 任何失败、取消、关闭开关、删会话、游标或模型连接变化都会推进代次、作废缓存并防止迟到结果回写。
 */
export class BackgroundSummarizer {
  private readonly store: Store;
  private readonly models: Models;
  private readonly signal: AbortSignal;
  private readonly minHistory: number;
  private readonly budgetLedger?: TaskBudgetLedger;
  private readonly cache = new Map<string, BackgroundSummary>();
  private readonly inFlight = new Map<string, InFlightEntry>();
  private readonly sessionGenerations = new Map<string, number>();
  private globalGeneration = 0;
  // 每个会话至多一条摘要；总量设上限，长期不用的会话摘要按最早生成淘汰，避免无界增长。
  private readonly maxCacheEntries = 64;
  private readonly counters: BackgroundSummaryStats = {
    scheduled: 0, completed: 0, failed: 0, cancelled: 0, discarded: 0, consumed: 0,
    inputTokens: 0, outputTokens: 0, totalMs: 0,
  };

  constructor({ store, models, signal, minHistory = 4, budgetLedger }: Deps) {
    this.store = store;
    this.models = models;
    this.signal = signal;
    this.minHistory = minHistory;
    this.budgetLedger = budgetLedger;
  }

  private currentGeneration(sessionId: string): number {
    return this.sessionGenerations.get(sessionId) ?? 0;
  }

  private bumpGeneration(sessionId: string): number {
    const next = this.currentGeneration(sessionId) + 1;
    this.sessionGenerations.set(sessionId, next);
    return next;
  }

  private matchesGeneration(sessionId: string, gen: number, globalGen: number): boolean {
    return this.globalGeneration === globalGen && this.currentGeneration(sessionId) === gen;
  }

  /** 手动开启后才生效；未开启时完全不消耗后台模型预算。 */
  isEnabled() {
    return this.store.agentConfig().backgroundSummaryEnabled === true;
  }

  connectionVersion({ id, provider, transport }: Selection): string {
    return createHash('sha256')
      .update([
        provider.id, provider.name, provider.apiType, provider.baseUrl ?? '', id, provider.keyCipher ?? '',
        transport?.baseUrl ?? '', transport?.protocol ?? '', transport?.authMode ?? '',
        transport?.connectionId ?? '', transport?.connectionRevision ?? '',
      ].join('\u0000'))
      .digest('hex')
      .slice(0, 16);
  }

  /** 与主对话压缩使用同一份选区后的连接指纹（都先经 utility 选择）。 */
  versionFor(_base: Selection): string {
    const selection = this.models.utility();
    return selection ? this.connectionVersion(selection) : 'unavailable';
  }

  /** 轮次成功结束后调用：不阻塞本轮收尾，后台按会话去重地预生成摘要。 */
  maybeSchedule(sessionId: string, base: Selection) {
    if (!this.isEnabled() || this.inFlight.has(sessionId)) return;
    this.counters.scheduled++;
    const controller = new AbortController();
    const gen = this.currentGeneration(sessionId);
    const globalGen = this.globalGeneration;
    const entry: InFlightEntry = { controller, promise: Promise.resolve() };
    entry.promise = Promise.resolve()
      .then(() => this.compute(sessionId, base, controller, true, gen, globalGen))
      .catch(() => {})
      .finally(() => {
        if (this.inFlight.get(sessionId) === entry) this.inFlight.delete(sessionId);
      });
    this.inFlight.set(sessionId, entry);
  }

  /** 测试与基准使用的显式触发，立即计算并等待完成（不做 isEnabled 判断）。 */
  async runNow(sessionId: string, base: Selection): Promise<void> {
    const existing = this.inFlight.get(sessionId);
    if (existing) { await existing.promise; return; }
    const controller = new AbortController();
    const gen = this.currentGeneration(sessionId);
    const globalGen = this.globalGeneration;
    const entry: InFlightEntry = { controller, promise: Promise.resolve() };
    entry.promise = this.compute(sessionId, base, controller, false, gen, globalGen)
      .finally(() => {
        if (this.inFlight.get(sessionId) === entry) this.inFlight.delete(sessionId);
      });
    this.inFlight.set(sessionId, entry);
    await entry.promise;
  }

  /**
   * 取消指定会话仍在后台生成的摘要并推进代次：
   * - 防重复计数；
   * - 立即移出 inFlight，避免中止收尾较慢时拦截新一轮调度；
   * - 迟到任务因代次不匹配绝不回写缓存，也不会在 finally 误清新任务。
   */
  cancelInFlight(sessionId: string): void {
    this.bumpGeneration(sessionId);
    const entry = this.inFlight.get(sessionId);
    if (!entry) return;
    this.inFlight.delete(sessionId);
    if (!entry.controller.signal.aborted) {
      entry.controller.abort();
      this.counters.cancelled++;
    }
  }

  hasPending(sessionId: string) {
    return this.inFlight.has(sessionId);
  }

  /** 动态关闭后台摘要开关时调用：取消全部在途任务、推进全局代次并清空缓存。 */
  disableAll(): void {
    this.globalGeneration += 1;
    this.cache.clear();
    const entries = [...this.inFlight.values()];
    this.inFlight.clear();
    for (const entry of entries) {
      if (!entry.controller.signal.aborted) {
        entry.controller.abort();
        this.counters.cancelled++;
      }
    }
  }

  /**
   * 压缩时尝试取用：游标或连接指纹不一致即丢弃并回退。
   * 命中后立即从缓存移除，避免被后续不同轮次误用。
   */
  take(sessionId: string, expectedCursor: number, expectedVersion: string): BackgroundSummary | undefined {
    const entry = this.cache.get(sessionId);
    if (!entry) return undefined;
    if (entry.cursor !== expectedCursor || entry.connectionVersion !== expectedVersion) {
      this.cache.delete(sessionId);
      this.counters.discarded++;
      return undefined;
    }
    this.cache.delete(sessionId);
    return entry;
  }

  /** 取出仅表示候选匹配，只有游标和摘要提交成功才算命中。 */
  recordApplication(applied: boolean) {
    if (applied) this.counters.consumed++;
    else this.counters.discarded++;
  }

  /** 会话发生真实压缩、切换模型或删除时立即作废缓存并推进代次。 */
  invalidate(sessionId: string) {
    this.bumpGeneration(sessionId);
    this.cache.delete(sessionId);
  }

  getStats(): BackgroundSummaryStats {
    return { ...this.counters };
  }

  async whenIdle(): Promise<void> {
    await Promise.allSettled([...this.inFlight.values()].map(item => item.promise));
  }

  async close(): Promise<void> {
    this.globalGeneration += 1;
    const entries = [...this.inFlight.values()];
    this.inFlight.clear();
    for (const { controller } of entries) controller.abort();
    await Promise.allSettled(entries.map(item => item.promise));
  }

  private isStale(sessionId: string, controller: AbortController, enforceEnabled: boolean, gen: number, globalGen: number): boolean {
    return this.signal.aborted
      || controller.signal.aborted
      || (enforceEnabled && !this.isEnabled())
      || !this.matchesGeneration(sessionId, gen, globalGen);
  }

  private async compute(
    sessionId: string,
    _base: Selection,
    controller: AbortController,
    enforceEnabled: boolean,
    gen: number,
    globalGen: number,
  ) {
    const startedAt = performance.now();
    try {
      if (this.isStale(sessionId, controller, enforceEnabled, gen, globalGen)) return;
      const session = this.store.session(sessionId);
      const projected = filterCurrentWorkflowReports(
        this.store.conversationEvents(sessionId, 0, { includeFailureDiagnostics: false }), this.store.workflowReportOrigins(sessionId));
      const cursor = session.compactedBeforeSeq ?? 0;
      const history = uncompressedMessages(projected, cursor);
      if (history.length < this.minHistory) return;
      const latestSeq = projected.at(-1)?.seq ?? 0;
      if (latestSeq <= cursor) return;
      const selection = this.models.utility();
      if (!selection) return;
      const version = this.connectionVersion(selection);
      const existing = this.cache.get(sessionId);
      // 同一游标与连接已算过就直接复用，避免轮次结束反复重生成。
      if (existing && existing.cursor === latestSeq && existing.connectionVersion === version) return;

      const acquire = (this.models as Partial<Pick<Models, 'acquireRequestSlot'>>).acquireRequestSlot;
      let release = () => {};
      if (acquire) {
        release = await acquire.call(this.models, selection.provider.id, 'background',
          AbortSignal.any([this.signal, controller.signal]));
      }
      let text = '';
      let inputTokens: number | undefined;
      let outputTokens: number | undefined;
      let reservation: TaskBudgetReservation | undefined;
      let budgetLogicalId: string | undefined;
      const requestStartedAt = performance.now();
      try {
        // 取得模型名额后再次核对开关、取消信号与代次，避免排队期间失效后仍发起请求。
        if (this.isStale(sessionId, controller, enforceEnabled, gen, globalGen)) return;
        const current = this.models.utility();
        if (!current || this.connectionVersion(current) !== version) return;
        const promptPayload = JSON.stringify({
          已有摘要: cursor > 0 && session.summaryText ? redactSensitiveText(session.summaryText) : null,
          新增对话: history.map(({ role, content }) => ({ role, content })),
        });
        const estInput = estimateCompactionInputTokens(promptPayload);
        if (!summaryInputFits(estInput, this.models.resolveContextWindow?.(current))) return;
        if (this.budgetLedger) {
          budgetLogicalId = this.budgetLedger.getSessionAnchor(sessionId)?.logicalTaskId ?? `turn:${sessionId}:bg-compact`;
          reservation = this.budgetLedger.reserveRequest(
            {
              logicalTaskId: budgetLogicalId,
              sessionId,
              phase: 'compaction',
              harnessId: 'creaone-native',
              modelSource: 'creaone',
              providerName: current.provider.name,
              modelId: current.id,
              controlMode: 'enforced_pre_request',
            },
            { requestId: `bg-compact:${sessionId}:${latestSeq}`, estimatedInputTokens: estInput },
          );
        }
        const summaryOutputLimit = this.models.maxOutputTokens?.(current);
        const result = await generateText({
          model: this.models.connect(current),
          ...(summaryOutputLimit !== undefined ? { maxOutputTokens: summaryOutputLimit } : {}),
          maxRetries: 0,
          abortSignal: AbortSignal.any([this.signal, controller.signal, AbortSignal.timeout(60_000)]),
          system: COMPACTION_SYSTEM_PROMPT,
          prompt: promptPayload,
        });
        text = result.text;
        inputTokens = result.usage?.inputTokens;
        outputTokens = result.usage?.outputTokens;
        reservation?.settle({
          requestId: reservation.requestId,
          source: 'provider',
          inputTokens: inputTokens ?? undefined,
          outputTokens: outputTokens ?? undefined,
          cacheReadInputTokens: result.usage?.cachedInputTokens ?? undefined,
          cacheReported: result.usage?.cachedInputTokens !== undefined,
          outcome: 'complete',
        });
        reservation = undefined;
        this.store.recordUtilityUsage({
          kind: 'background_summary', sessionId, workspaceId: session.workspaceId,
          providerId: current.provider.id, modelId: current.id, route: 'utility', status: 'ok',
          inputTokens: inputTokens ?? null, outputTokens: outputTokens ?? null,
          cachedInputTokens: result.usage?.cachedInputTokens ?? null,
          firstTokenMs: null, latencyMs: performance.now() - requestStartedAt,
        });
      } catch (error) {
        if (reservation) {
          reservation.settle({
            requestId: reservation.requestId,
            source: 'provider',
            cacheReported: false,
            outcome: this.signal.aborted || controller.signal.aborted ? 'cancelled' : 'error',
          });
          reservation = undefined;
        }
        this.store.recordUtilityUsage({
          kind: 'background_summary', sessionId, workspaceId: session.workspaceId,
          providerId: selection.provider.id, modelId: selection.id, route: 'utility',
          status: this.signal.aborted || controller.signal.aborted ? 'aborted' : 'error',
          inputTokens: null, outputTokens: null, cachedInputTokens: null,
          firstTokenMs: null, latencyMs: performance.now() - requestStartedAt,
        });
        throw error;
      } finally {
        release();
      }
      // 写回缓存前再次核对，迟到结果绝不回写。
      if (this.isStale(sessionId, controller, enforceEnabled, gen, globalGen)) return;
      const latest = this.models.utility();
      if (!latest || this.connectionVersion(latest) !== version) return;
      const summaryText = text.trim();
      if (!summaryText) { this.counters.failed++; return; }
      this.evictIfNeeded();
      this.cache.set(sessionId, {
        sessionId, cursor: latestSeq, connectionVersion: version, summaryText, inputTokens, outputTokens, createdAt: Date.now(),
      });
      this.counters.completed++;
      this.counters.inputTokens += inputTokens ?? 0;
      this.counters.outputTokens += outputTokens ?? 0;
    } catch {
      if (!this.signal.aborted && !controller.signal.aborted) this.counters.failed++;
    } finally {
      this.counters.totalMs += performance.now() - startedAt;
    }
  }

  private evictIfNeeded() {
    while (this.cache.size >= this.maxCacheEntries) {
      let oldestKey: string | undefined;
      let oldestAt = Infinity;
      for (const [key, entry] of this.cache) {
        if (entry.createdAt < oldestAt) { oldestAt = entry.createdAt; oldestKey = key; }
      }
      if (oldestKey === undefined) break;
      this.cache.delete(oldestKey);
    }
  }
}
