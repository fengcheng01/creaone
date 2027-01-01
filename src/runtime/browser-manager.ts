import { emptyBrowserState, isHttpUrl, withoutObservation } from '../shared/contract.ts';
import type {
  BrowserAction, BrowserActionReceipt, BrowserHandoffAction, BrowserHostBridge, BrowserMode, BrowserSessionState, Publish,
} from '../shared/contract.ts';
import { ApiError, replayBlockedAction, staleObservation } from '../shared/errors.ts';
import type { DatabaseWriter } from '../storage/database-writer.ts';
import type { Store } from '../storage/db.ts';

/** 每个会话最多保留多少个未确认的提交类动作，避免长会话里无限增长；超出时最早的一条让位。 */
const unreplayedLimit = 64;

type SessionBrowser = {
  state: BrowserSessionState;
  queue: Promise<unknown>;
  pending?: Handoff;
  /** 最近一次动作的回执，不论动作类型；界面与工具结果展示的是它。 */
  tracked?: BrowserActionReceipt;
  /**
   * 已经交给页面或结果未知的提交类动作，按动作指纹各自保留。滚动、返回、刷新、重新选择以及其它点击、
   * 输入、按键都不会覆盖它们：同一个动作在调用方显式重试之前不会再次发出。
   */
  unreplayed?: Map<string, BrowserActionReceipt>;
  /** 本轮连续同类失败计数，用于无进展收敛保护（内置与外部 Agent 共用）。 */
  turnFailures?: Map<string, number>;
};

/**
 * 会提交或发送内容的动作（同一页面上的同一次点击、同一个按键、同一段输入）才需要防重放；
 * 滚动、返回、刷新和重复选择同一个选项不会造成重复提交。
 */
function actionFingerprint(state: BrowserSessionState, input: BrowserAction): string | undefined {
  const page = state.url.split('#')[0];
  if (input.action === 'press') return JSON.stringify(['press', page, input.key]);
  if (input.action === 'fill_form') {
    const items = (input.fields ?? []).map(field => {
      const element = state.elements.find(item => item.targetId === field.targetId);
      return [field.kind, element?.tag, element?.role, element?.name, field.text ?? null, field.clear !== false];
    });
    return JSON.stringify(['fill_form', page, items]);
  }
  if (input.action !== 'click' && input.action !== 'type') return undefined;
  const element = state.elements.find(item => item.targetId === input.targetId);
  return JSON.stringify([input.action, page, element?.tag, element?.role, element?.name, input.action === 'type' ? input.text : null]);
}
type Handoff = {
  reason: string;
  turnId: string;
  done: Promise<{ action: BrowserHandoffAction; state: BrowserSessionState }>;
  finish: (action: BrowserHandoffAction, state: BrowserSessionState) => void;
};

export type BrowserToolScope = { sessionId: string; turnId: string; signal: AbortSignal };

export class BrowserManager {
  private readonly sessions = new Map<string, SessionBrowser>();
  private readonly bridge?: BrowserHostBridge;
  private readonly store: Store;
  private readonly writer?: DatabaseWriter;
  private readonly publish: Publish;
  private readonly unsubscribe?: () => void;
  private closing = false;

  constructor(store: Store, publish: Publish, bridge?: BrowserHostBridge, writer?: DatabaseWriter) {
    this.store = store;
    this.writer = writer;
    this.publish = publish;
    this.bridge = bridge;
    this.unsubscribe = bridge?.onStateChanged?.(state => {
      const context = this.sessions.get(state.sessionId);
      if (context?.state.mode !== state.mode) return;
      this.update(context, state);
      if (context.pending && !state.isOpen) void this.resolve(state.sessionId, 'cancel').catch(() => {});
    });
  }

  private appendEvent(sessionId: string, type: string, payload: object, turnId?: string): string {
    if (this.writer) return this.writer.enqueueAppend(sessionId, 'system', type, payload, undefined, undefined, turnId).eventId;
    return this.store.append(sessionId, 'system', type, payload);
  }

  private context(id: string) {
    this.store.session(id);
    let context = this.sessions.get(id);
    if (!context) {
      context = { state: emptyBrowserState(id, 'work', Boolean(this.bridge)), queue: Promise.resolve() };
      this.sessions.set(id, context);
    }
    return context;
  }

  get(id: string) {
    return this.context(id).state;
  }

  private host() {
    if (!this.bridge) throw new ApiError(50001, '当前运行时未接入桌面工作浏览器');
    return this.bridge;
  }

  private run<T>(id: string, operation: (context: SessionBrowser) => Promise<T>) {
    if (this.closing) throw new ApiError(50001, '工作浏览器正在关闭');
    const context = this.context(id);
    const work = context.queue.then(() => {
      if (this.sessions.get(id) !== context) throw new ApiError(40401, '会话不存在');
      return operation(context);
    });
    context.queue = work.catch(() => {});
    return work;
  }

  private update(context: SessionBrowser, state: BrowserSessionState, turnId?: string) {
    const pending = context.pending;
    context.state = {
      ...(pending ? withoutObservation(state) : state),
      handoffRequired: Boolean(pending), handoffReason: pending?.reason ?? state.handoffReason,
      updatedAt: new Date().toISOString(),
    };
    if (this.sessions.get(state.sessionId) !== context) return context.state;
    const owner = turnId ?? pending?.turnId;
    const event = { ...context.state, ...(owner && { turnId: owner }) };
    const eventId = this.appendEvent(state.sessionId, 'browser_state_updated', { ...event, screenshotDataUrl: null }, owner);
    this.publish('browser_state_updated', event, undefined, eventId);
    return context.state;
  }

  private ensureAvailable(context: SessionBrowser) {
    if (context.pending) throw new ApiError(40301, '请先完成工作浏览器的人工接管');
  }

  open(
    id: string,
    url: string,
    mode?: BrowserMode,
    scope?: BrowserToolScope,
    options?: { waitFor?: BrowserAction['waitFor']; waitMs?: number },
  ) {
    if (!isHttpUrl(url)) throw new ApiError(40001, '工作浏览器仅允许 HTTP 或 HTTPS 地址');
    return this.run(id, async context => {
      this.ensureAvailable(context);
      scope?.signal.throwIfAborted();
      const host = this.host();
      const nextMode = mode ?? context.state.mode;
      if (context.state.lastObservationId) this.update(context, withoutObservation(context.state), scope?.turnId);
      return this.update(context, await host.open(id, nextMode, url, options), scope?.turnId);
    });
  }

  observe(
    id: string,
    mode?: BrowserMode,
    scope?: BrowserToolScope,
    options?: {
      includeScreenshot?: boolean;
      frameId?: string;
      query?: string;
      roles?: string[];
      interactiveOnly?: boolean;
      maxElements?: number;
    },
  ) {
    return this.run(id, async context => {
      this.ensureAvailable(context);
      scope?.signal.throwIfAborted();
      const host = this.host();
      const nextMode = mode ?? context.state.mode;
      if (context.state.lastObservationId) this.update(context, withoutObservation(context.state), scope?.turnId);
      return this.update(context, await host.observe(id, nextMode, options), scope?.turnId);
    });
  }

  async read(id: string, scope: BrowserToolScope, options: {
    snapshotId?: string; offset?: number; maxChars?: number; query?: string; matchOffset?: number;
    includeValues?: boolean; frameId?: string; waitUntilStable?: boolean; tableIndex?: number;
    waitFor?: BrowserAction['waitFor']; paginate?: boolean; maxPages?: number;
    format?: 'full' | 'tables_only' | 'compact';
  } = {}) {
    const handoffReason = this.context(id).state.handoffReason;
    if (handoffReason) await this.handoff(scope, handoffReason);
    const read = () => this.run(id, async context => {
      scope.signal.throwIfAborted();
      this.ensureAvailable(context);
      return this.host().read(id, context.state.mode, options);
    });
    try {
      const res = await read();
      this.clearTurnFailures(id, scope.turnId);
      return res;
    } catch (error) {
      if (!(error instanceof ApiError) || error.code !== 40302) {
        this.noteTurnFailure(id, scope.turnId, 'browser_read', error);
        throw error;
      }
      await this.handoff(scope, error.message);
      return read();
    }
  }

  async screenshot(id: string, scope: BrowserToolScope, options: { fullPage?: boolean; label?: string; mode?: BrowserMode } = {}) {
    const handoffReason = this.context(id).state.handoffReason;
    if (handoffReason) await this.handoff(scope, handoffReason);
    const capture = () => this.run(id, async context => {
      scope.signal.throwIfAborted();
      this.ensureAvailable(context);
      const host = this.host();
      if (!host.screenshot) throw new ApiError(50001, '当前工作浏览器宿主不支持独立完整截图能力');
      const nextMode = options.mode ?? context.state.mode;
      return host.screenshot(id, nextMode, { fullPage: options.fullPage, label: options.label });
    });
    try {
      return await capture();
    } catch (error) {
      if (!(error instanceof ApiError) || error.code !== 40302) throw error;
      await this.handoff(scope, error.message);
      return capture();
    }
  }

  private noteTurnFailure(sessionId: string, turnId: string | undefined, tool: string, error: unknown) {
    if (!turnId) return;
    const context = this.sessions.get(sessionId);
    if (!context) return;
    context.turnFailures ??= new Map();
    const code = error instanceof ApiError ? error.code : 'err';
    const key = `${turnId}:${tool}:${code}`;
    const count = (context.turnFailures.get(key) ?? 0) + 1;
    context.turnFailures.set(key, count);
    if (context.turnFailures.size > 64) {
      context.turnFailures.delete(context.turnFailures.keys().next().value!);
    }
    if (count >= 3 && error instanceof ApiError && !error.message.includes('连续失败')) {
      throw new ApiError(
        error.code,
        `${error.message}（同类操作已连续失败 ${count} 次，请停止重复尝试，改用人工接管或如实反馈阻塞原因，不要盲目切换到其他工具）`,
      );
    }
  }

  private clearTurnFailures(sessionId: string, turnId: string | undefined) {
    if (!turnId) return;
    const context = this.sessions.get(sessionId);
    if (!context?.turnFailures?.size) return;
    const prefix = `${turnId}:`;
    for (const key of [...context.turnFailures.keys()]) {
      if (key.startsWith(prefix)) context.turnFailures.delete(key);
    }
  }

  async scrollTo(id: string, scope: BrowserToolScope, options: { snapshotId: string; offset: number }) {
    const handoffReason = this.context(id).state.handoffReason;
    if (handoffReason) await this.handoff(scope, handoffReason);
    const scroll = () => this.run(id, async context => {
      scope.signal.throwIfAborted();
      this.ensureAvailable(context);
      this.update(context, withoutObservation(context.state), scope.turnId);
      return this.update(context, await this.host().scrollTo(id, context.state.mode, options), scope.turnId);
    });
    try {
      return await scroll();
    } catch (error) {
      if (!(error instanceof ApiError) || error.code !== 40302) throw error;
      await this.handoff(scope, error.message);
      return scroll();
    }
  }

  act(id: string, input: BrowserAction, scope?: BrowserToolScope) {
    return this.run(id, async context => {
      scope?.signal.throwIfAborted();
      const host = this.host();
      const { mode, lastObservationId } = context.state;
      if (input.observationId !== lastObservationId) throw staleObservation();
      this.ensureAvailable(context);
      // 同一个提交类动作已经交给页面或结果未知：不替模型重放，先重新观察，再由调用方显式重试。
      // 只看这个动作自己的回执：中间做过滚动、观察或别的动作，不代表这次提交已经有了结论。
      const fingerprint = actionFingerprint(context.state, input);
      const previous = fingerprint ? context.unreplayed?.get(fingerprint) : undefined;
      if (previous && input.retry !== true) throw replayBlockedAction();
      this.update(context, withoutObservation(context.state), scope?.turnId);
      try {
        let next = await host.act(id, mode, input, scope?.signal);
        // 宿主没有给出回执（旧桥接）时，返回即视为已经发出。
        const receipt = next.lastAction ?? { state: 'dispatched' as const, action: input.action, at: new Date().toISOString() };
        context.tracked = receipt;
        // 这次确实发出去了（含结果未知）：它的回执取代同一个动作之前的回执。这次没有发出时什么都不动，
        // 同一个动作更早那次可能已经到达页面，仍然不能原样重放。
        if (fingerprint && receipt.state !== 'not_dispatched') this.retainUnreplayed(context, fingerprint, receipt);
        // 兼容未内置后置观察的桥接实现：仅在动作已发出且无拦截/接管时补充一次观察。
        if (input.observeAfter === true && receipt.state === 'dispatched' && !next.lastObservationId && !next.handoffReason && !next.error) {
          try {
            const refreshed = await host.observe(id, mode);
            if (!refreshed.handoffReason && !refreshed.error && refreshed.lastObservationId) {
              next = { ...refreshed, lastAction: receipt };
            }
          } catch {
            // 后置观察失败不影响已发出的动作回执。
          }
        }
        return this.update(context, next, scope?.turnId);
      } catch (error) {
        // 宿主只在页面收到任何输入之前报错：这次动作没有发出，刷新目标后可以重试。
        context.tracked = {
          state: 'not_dispatched', action: input.action,
          error: error instanceof Error ? error.message : String(error), at: new Date().toISOString(),
        };
        throw error;
      }
    });
  }

  private retainUnreplayed(context: SessionBrowser, fingerprint: string, receipt: BrowserActionReceipt) {
    context.unreplayed ??= new Map();
    context.unreplayed.delete(fingerprint);
    context.unreplayed.set(fingerprint, receipt);
    while (context.unreplayed.size > unreplayedLimit) {
      context.unreplayed.delete(context.unreplayed.keys().next().value!);
    }
  }

  /** 最近一次动作的回执；没有执行过动作时缺省。 */
  receipt(id: string) {
    return this.context(id).tracked;
  }

  setVisibility(id: string, visible: boolean) {
    return this.run(id, async context => this.update(context, await this.host().setVisibility(id, context.state.mode, visible)));
  }

  closePage(id: string) {
    return this.run(id, async context => {
      if (context.pending) throw new ApiError(40301, '请先取消或完成工作浏览器人工接管，再关闭网页');
      return this.update(context, await this.host().closePage(id, context.state.mode));
    });
  }

  async handoff({ sessionId, turnId, signal }: BrowserToolScope, reason: string) {
    const pending = await this.run(sessionId, async context => {
      signal.throwIfAborted();
      if (context.pending) return context.pending;
      const host = this.host();
      const { mode } = context.state;
      const state = await host.requestHumanHandoff(sessionId, mode);
      if (this.sessions.get(sessionId) !== context) throw new ApiError(40401, '会话不存在');
      if (signal.aborted) {
        this.update(context, await host.resolveHandoff(sessionId, mode, 'cancel'), turnId);
        signal.throwIfAborted();
      }
      let resolve!: (result: { action: BrowserHandoffAction; state: BrowserSessionState }) => void;
      const done = new Promise<{ action: BrowserHandoffAction; state: BrowserSessionState }>(settle => { resolve = settle; });
      const abort = () => { void this.resolve(sessionId, 'cancel').catch(() => {}); };
      signal.addEventListener('abort', abort, { once: true });
      const handoff: Handoff = {
        reason, turnId, done,
        finish: (action, state) => {
          signal.removeEventListener('abort', abort);
          resolve({ action, state });
        },
      };
      context.pending = handoff;
      this.update(context, state, turnId);
      const event = { sessionId, turnId, mode, reason, url: state.url };
      const eventId = this.appendEvent(sessionId, 'browser_handoff_required', event, turnId);
      this.publish('browser_handoff_required', event, undefined, eventId);
      return handoff;
    });
    let onAbort: (() => void) | undefined;
    const result = await (async () => {
      signal.throwIfAborted();
      try {
        return await Promise.race([
          pending.done,
          new Promise<never>((_, reject) => {
            onAbort = () => reject(signal.reason);
            signal.addEventListener('abort', onAbort, { once: true });
          }),
        ]);
      } finally {
        if (onAbort) signal.removeEventListener('abort', onAbort);
      }
    })();
    signal.throwIfAborted();
    if (result.action === 'cancel') throw new ApiError(40301, '工作浏览器人工接管已取消');
    return result.state;
  }

  resolve(id: string, action: BrowserHandoffAction) {
    return this.run(id, async context => {
      const pending = context.pending;
      if (!pending) return context.state;
      let state = context.state;
      let outcome = action;
      let resolutionError: unknown;
      try {
        state = await this.host().resolveHandoff(id, state.mode, action);
      } catch (error) {
        outcome = 'cancel';
        resolutionError = error;
        state = {
          ...withoutObservation(state),
          error: error instanceof Error ? error.message : String(error),
        };
      }
      context.pending = undefined;
      let current: BrowserSessionState = { ...withoutObservation(state), handoffReason: null };
      if (outcome === 'resume') {
        try {
          const observed = await this.host().observe(id, current.mode);
          current = {
            ...observed,
            handoffReason: observed.handoffReason ?? null,
            error: observed.error ?? (observed.handoffReason
              ? `交还后重新观察发现页面仍需要处理：${observed.handoffReason}`
              : null),
          };
        } catch (error) {
          // 交还本身已经成功。自动观察失败必须如实告诉调用方和界面，不能把它误报成交还失败，
          // 也不能留下看似可用的旧观察；用户或 Agent 可以显式刷新后继续。
          current = {
            ...current,
            error: `已交还，但自动重新观察失败：${error instanceof Error ? error.message : String(error)}。请手动刷新观察。`,
          };
        }
      }
      state = this.update(context, current, pending.turnId);
      if (this.sessions.get(id) === context) {
        const event = { sessionId: id, action: outcome, url: state.url };
        const eventId = this.appendEvent(id, 'browser_handoff_resolved', event, pending.turnId);
        this.publish('browser_handoff_resolved', event, pending.turnId, eventId);
      }
      pending.finish(outcome, state);
      if (resolutionError !== undefined) throw resolutionError;
      return state;
    });
  }

  async clearWorkStorage() {
    await this.host().clearWorkStorage();
    for (const context of this.sessions.values()) {
      if (context.state.mode === 'work' && context.state.lastObservationId) this.update(context, withoutObservation(context.state));
    }
    return { cleared: true };
  }

  async closeSession(id: string) {
    const context = this.sessions.get(id);
    if (!context) return;
    this.sessions.delete(id);
    context.pending?.finish('cancel', context.state);
    await context.queue;
    await this.bridge?.closeSession(id);
  }

  async close() {
    this.closing = true;
    this.unsubscribe?.();
    const closed = await Promise.allSettled([...this.sessions.keys()].map(id => this.closeSession(id)));
    const failure = closed.find(result => result.status === 'rejected');
    if (failure) throw failure.reason;
  }
}
