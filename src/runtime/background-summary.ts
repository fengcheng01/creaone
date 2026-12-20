import { createHash } from 'node:crypto';
import { generateText } from 'ai';
import type { ModelProvider } from '../shared/contract.ts';
import { redactSensitiveText } from '../shared/redaction.ts';
import type { Store } from '../storage/db.ts';
import { COMPACTION_SYSTEM_PROMPT, uncompressedMessages } from './history-messages.ts';
import type { Models } from './models.ts';
import { filterCurrentWorkflowReports } from './workflow-report-history.ts';

type Selection = { id: string; provider: ModelProvider };

export interface BackgroundSummary {
  sessionId: string;
  /** 摘要覆盖到的历史事件序号；只有与同步压缩所需游标完全一致时才会被采用。 */
  cursor: number;
  /** 生成摘要所用的模型连接指纹，供应商/模型/密钥任一变化都会重算。 */
  connectionVersion: string;
  summaryText: string;
  inputTokens: number;
  outputTokens: number;
  createdAt: number;
}

export interface BackgroundSummaryStats {
  scheduled: number;
  completed: number;
  failed: number;
  /** 前台压缩接管后被主动取消的后台请求数。 */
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
};

/**
 * 后台摘要预生成（实验）：在轮次结束后用「后台模型名额」预先整理已结束的旧轮，
 * 当主对话真正需要压缩时直接复用，从而不把摘要模型的往返时间算进本轮首字延迟。
 * 任何失败、取消、游标或模型连接变化都会作废缓存并回退到同步压缩路径。
 */
export class BackgroundSummarizer {
  private readonly store: Store;
  private readonly models: Models;
  private readonly signal: AbortSignal;
  private readonly minHistory: number;
  private readonly cache = new Map<string, BackgroundSummary>();
  private readonly inFlight = new Map<string, { controller: AbortController; promise: Promise<void> }>();
  // 每个会话至多一条摘要；总量设上限，长期不用的会话摘要按最早生成淘汰，避免无界增长。
  private readonly maxCacheEntries = 64;
  private readonly counters: BackgroundSummaryStats = {
    scheduled: 0, completed: 0, failed: 0, cancelled: 0, discarded: 0, consumed: 0,
    inputTokens: 0, outputTokens: 0, totalMs: 0,
  };

  constructor({ store, models, signal, minHistory = 4 }: Deps) {
    this.store = store;
    this.models = models;
    this.signal = signal;
    this.minHistory = minHistory;
  }

  /** 手动开启后才生效；未开启时完全不消耗后台模型预算。 */
  isEnabled() {
    return this.store.agentConfig().backgroundSummaryEnabled === true;
  }

  connectionVersion({ id, provider }: Selection): string {
    return createHash('sha256')
      .update([provider.id, provider.apiType, provider.baseUrl ?? '', id, provider.keyCipher ?? ''].join('\u0000'))
      .digest('hex')
      .slice(0, 16);
  }

  /** 与主对话压缩使用同一份选区后的连接指纹（都先经 utility 选择）。 */
  versionFor(base: Selection): string {
    return this.connectionVersion(this.models.utility(base));
  }

  /** 轮次成功结束后调用：不阻塞本轮收尾，后台按会话去重地预生成摘要。 */
  maybeSchedule(sessionId: string, base: Selection) {
    if (!this.isEnabled() || this.inFlight.has(sessionId)) return;
    this.counters.scheduled++;
    const controller = new AbortController();
    const promise = Promise.resolve()
      .then(() => this.compute(sessionId, base, controller))
      .catch(() => {})
      .finally(() => { this.inFlight.delete(sessionId); });
    this.inFlight.set(sessionId, { controller, promise });
  }

  /** 测试与基准使用的显式触发，立即计算并等待完成（不做 isEnabled 判断）。 */
  async runNow(sessionId: string, base: Selection): Promise<void> {
    const existing = this.inFlight.get(sessionId);
    if (existing) { await existing.promise; return; }
    const controller = new AbortController();
    const promise = this.compute(sessionId, base, controller).finally(() => { this.inFlight.delete(sessionId); });
    this.inFlight.set(sessionId, { controller, promise });
    await promise;
  }

  /**
   * 前台即将对同一段历史执行同步压缩时调用：取消仍在后台生成的请求，
   * 避免同一游标的历史被前台与后台各摘要一次、白花一次额度。
   * 已生成并缓存的摘要不在此列（会被 take() 命中直接复用）。
   */
  cancelInFlight(sessionId: string): void {
    const entry = this.inFlight.get(sessionId);
    if (!entry) return;
    entry.controller.abort();
    this.counters.cancelled++;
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
    this.counters.consumed++;
    return entry;
  }

  /** 会话发生真实压缩、切换模型或删除时立即作废缓存。 */
  invalidate(sessionId: string) {
    this.cache.delete(sessionId);
  }

  getStats(): BackgroundSummaryStats {
    return { ...this.counters };
  }

  async whenIdle(): Promise<void> {
    await Promise.allSettled([...this.inFlight.values()].map(item => item.promise));
  }

  async close(): Promise<void> {
    for (const { controller } of this.inFlight.values()) controller.abort();
    await this.whenIdle();
  }

  private async compute(sessionId: string, base: Selection, controller: AbortController) {
    const startedAt = performance.now();
    try {
      if (this.signal.aborted || controller.signal.aborted) return;
      const session = this.store.session(sessionId);
      const projected = filterCurrentWorkflowReports(
        this.store.conversationEvents(sessionId), this.store.workflowReportOrigins(sessionId));
      const cursor = session.compactedBeforeSeq ?? 0;
      const history = uncompressedMessages(projected, cursor);
      if (history.length < this.minHistory) return;
      const latestSeq = projected.at(-1)?.seq ?? 0;
      if (latestSeq <= cursor) return;
      const selection = this.models.utility(base);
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
      let inputTokens = 0;
      let outputTokens = 0;
      try {
        const result = await generateText({
          model: this.models.connect(selection), maxOutputTokens: 2048, maxRetries: 0,
          abortSignal: AbortSignal.any([this.signal, controller.signal, AbortSignal.timeout(60_000)]),
          system: COMPACTION_SYSTEM_PROMPT,
          prompt: JSON.stringify({
            已有摘要: cursor > 0 && session.summaryText ? redactSensitiveText(session.summaryText) : null,
            新增对话: history.map(({ role, content }) => ({ role, content })),
          }),
        });
        text = result.text;
        inputTokens = result.usage?.inputTokens ?? 0;
        outputTokens = result.usage?.outputTokens ?? 0;
      } finally {
        release();
      }
      if (this.signal.aborted || controller.signal.aborted) return;
      const summaryText = text.trim();
      if (!summaryText) { this.counters.failed++; return; }
      this.evictIfNeeded();
      this.cache.set(sessionId, {
        sessionId, cursor: latestSeq, connectionVersion: version, summaryText, inputTokens, outputTokens, createdAt: Date.now(),
      });
      this.counters.completed++;
      this.counters.inputTokens += inputTokens;
      this.counters.outputTokens += outputTokens;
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
