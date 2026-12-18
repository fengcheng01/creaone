import { emptyBrowserState, isHttpUrl, withoutObservation } from '../shared/contract.ts';
import type {
  BrowserAction, BrowserActionReceipt, BrowserHandoffAction, BrowserHostBridge, BrowserMode, BrowserSessionState, Publish,
} from '../shared/contract.ts';
import { ApiError, replayBlockedAction, staleObservation } from '../shared/errors.ts';
import type { Store } from '../storage/db.ts';

type SessionBrowser = {
  state: BrowserSessionState;
  queue: Promise<unknown>;
  pending?: Handoff;
  /** 最近一次动作的回执；fingerprint 用来识别「同一个动作」。 */
  tracked?: { receipt: BrowserActionReceipt; fingerprint?: string };
};

/**
 * 会提交或发送内容的动作（同一页面上的同一次点击、同一个按键、同一段输入）才需要防重放；
 * 滚动、返回、刷新和重复选择同一个选项不会造成重复提交。
 */
function actionFingerprint(state: BrowserSessionState, input: BrowserAction): string | undefined {
  const page = state.url.split('#')[0];
  if (input.action === 'press') return JSON.stringify(['press', page, input.key]);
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
  private readonly publish: Publish;
  private readonly unsubscribe?: () => void;
  private closing = false;

  constructor(store: Store, publish: Publish, bridge?: BrowserHostBridge) {
    this.store = store;
    this.publish = publish;
    this.bridge = bridge;
    this.unsubscribe = bridge?.onStateChanged?.(state => {
      const context = this.sessions.get(state.sessionId);
      if (context?.state.mode !== state.mode) return;
      this.update(context, state);
      if (context.pending && !state.isOpen) void this.resolve(state.sessionId, 'cancel').catch(() => {});
    });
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
    this.store.append(state.sessionId, 'system', 'browser_state_updated', { ...event, screenshotDataUrl: null });
    this.publish('browser_state_updated', event);
    return context.state;
  }

  private ensureAvailable(context: SessionBrowser) {
    if (context.pending) throw new ApiError(40301, '请先完成工作浏览器的人工接管');
  }

  open(id: string, url: string, mode?: BrowserMode, scope?: BrowserToolScope) {
    if (!isHttpUrl(url)) throw new ApiError(40001, '工作浏览器仅允许 HTTP 或 HTTPS 地址');
    return this.run(id, async context => {
      this.ensureAvailable(context);
      scope?.signal.throwIfAborted();
      const host = this.host();
      const nextMode = mode ?? context.state.mode;
      if (context.state.lastObservationId) this.update(context, withoutObservation(context.state), scope?.turnId);
      return this.update(context, await host.open(id, nextMode, url), scope?.turnId);
    });
  }

  observe(id: string, mode?: BrowserMode, scope?: BrowserToolScope) {
    return this.run(id, async context => {
      this.ensureAvailable(context);
      scope?.signal.throwIfAborted();
      const host = this.host();
      const nextMode = mode ?? context.state.mode;
      if (context.state.lastObservationId) this.update(context, withoutObservation(context.state), scope?.turnId);
      return this.update(context, await host.observe(id, nextMode), scope?.turnId);
    });
  }

  async read(id: string, scope: BrowserToolScope, options: {
    snapshotId?: string; offset?: number; maxChars?: number; query?: string; matchOffset?: number;
    includeValues?: boolean;
  } = {}) {
    const handoffReason = this.context(id).state.handoffReason;
    if (handoffReason) await this.handoff(scope, handoffReason);
    const read = () => this.run(id, async context => {
      scope.signal.throwIfAborted();
      this.ensureAvailable(context);
      return this.host().read(id, context.state.mode, options);
    });
    try {
      return await read();
    } catch (error) {
      if (!(error instanceof ApiError) || error.code !== 40302) throw error;
      await this.handoff(scope, error.message);
      return read();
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
      // 上一个相同动作已经交给页面或结果未知：不替模型重放，先重新观察，再由调用方显式重试。
      const fingerprint = actionFingerprint(context.state, input);
      const previous = context.tracked;
      if (fingerprint && previous?.fingerprint === fingerprint && previous.receipt.state !== 'not_dispatched' && input.retry !== true) {
        throw replayBlockedAction();
      }
      this.update(context, withoutObservation(context.state), scope?.turnId);
      try {
        const next = await host.act(id, mode, input);
        // 宿主没有给出回执（旧桥接）时，返回即视为已经发出。
        const receipt = next.lastAction ?? { state: 'dispatched' as const, action: input.action, at: new Date().toISOString() };
        context.tracked = { receipt, fingerprint };
        return this.update(context, next, scope?.turnId);
      } catch (error) {
        // 宿主只在页面收到任何输入之前报错：这次动作没有发出，刷新目标后可以重试。
        context.tracked = {
          receipt: {
            state: 'not_dispatched', action: input.action,
            error: error instanceof Error ? error.message : String(error), at: new Date().toISOString(),
          },
          fingerprint,
        };
        throw error;
      }
    });
  }

  /** 最近一次动作的回执；没有执行过动作时缺省。 */
  receipt(id: string) {
    return this.context(id).tracked?.receipt;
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
      this.store.append(sessionId, 'system', 'browser_handoff_required', event);
      this.publish('browser_handoff_required', event);
      return handoff;
    });
    const result = await pending.done;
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
      try {
        state = await this.host().resolveHandoff(id, state.mode, action);
      } catch (error) {
        outcome = 'cancel';
        throw error;
      } finally {
        context.pending = undefined;
        const current = { ...withoutObservation(state), handoffReason: null };
        try {
          state = this.update(context, current, pending.turnId);
          if (this.sessions.get(id) === context) {
            const event = { sessionId: id, action: outcome, url: state.url };
            this.store.append(id, 'system', 'browser_handoff_resolved', event);
            this.publish('browser_handoff_resolved', event, pending.turnId);
          }
        } finally {
          pending.finish(outcome, state);
        }
      }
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
