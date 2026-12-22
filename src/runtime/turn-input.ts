import { unresolvedStopAndSend } from '../shared/contract.ts';
import type {
  Input, MessageInput, Publish, TurnInputCapabilities, TurnInputGuidanceChannel, TurnInputOperation, TurnInputOperationState,
  TurnInputSnapshot, TurnInputTurnState,
} from '../shared/contract.ts';
import { freezeAutonomousSnapshot, resolveAutonomousConfig } from '../shared/orchestration-profile.ts';
import { ApiError, apiError, routeChanged } from '../shared/errors.ts';
import type { Store } from '../storage/db.ts';
import { payloadDigest } from '../storage/turn-input-operations.ts';
import type { StoredTurnInputOperation, TurnInputOperationPatch, TurnInputOperations } from '../storage/turn-input-operations.ts';
import type { MessageQueues } from './message-queue.ts';

export interface TurnInputOptions {
  store: Store;
  operations: TurnInputOperations;
  queues: MessageQueues;
  publish: Publish;
  activeTurn(sessionId: string): TurnInputTurnState | undefined;
  /** 只停止指定的轮次；该轮已变化时不停止其他轮次。请求返回只代表已发出取消。 */
  abortTurn(sessionId: string, turnId: string): Promise<boolean>;
  /** 首版不支持登记的场景：编排运行中、协同任务执行中、会话正在删除或运行时正在关闭。 */
  busyReason(sessionId: string): string | undefined;
  /** 仍在收尾、尚未释放的事项；返回空表示可以启动新轮。 */
  waitingReason(sessionId: string): string | undefined;
  checkAvailable(sessionId: string): void;
  /** 解析后的路由身份。登记时冻结，启动前与提交前各核对一次；等待期间改了连接就必须回到用户确认。 */
  routeRevision(sessionId: string, input: Input<'message'>): string;
  /** 启动新轮。expectedRoute 是冻结的路由身份，会话路由在正式派发前再核对一次。 */
  startTurn(sessionId: string, input: MessageInput, accept: (turnId: string) => void,
    reject: (error: unknown) => void, expectedRoute: string): { ready: Promise<void> };
}

const queuePauseReason = '已登记「停止当前轮并发送」，原有队列保持暂停，请核对后继续';
const changedState = () => new ApiError(40901, '这条操作的状态已变化，请刷新后查看最新进度', 'OPERATION_ACTIVE');
const resolveActions: Record<Input<'turnInputResolve'>['action'], TurnInputOperationState[]> = {
  cancel: ['stopping', 'settling', 'starting', 'blocked'],
  retry: ['blocked'],
  requeue: ['blocked', 'cancelled'],
  acknowledge: [],
};

/**
 * 对外返回的操作记录。已提交、已转入队列或已送达后不再带原文，界面从用户消息、队列或引导记录读取；
 * 用户确认过结果的记录正文已清除，只作为同一请求标识的去重依据被查到。
 */
export function turnInputView(operation: StoredTurnInputOperation): TurnInputOperation {
  const { input, payloadHash, routeRevision, channel, acknowledgedAt, ...rest } = operation;
  const settled = rest.state === 'committed' || rest.state === 'requeued' || rest.state === 'delivered';
  const guidance = rest.kind === 'guidance' && channel ? { channel } : {};
  return settled || acknowledgedAt ? { ...rest, ...guidance } : { ...rest, ...guidance, content: input.content };
}

/**
 * 引导操作记录。引擎受理（如 Pi 的 steer 回执）只说明已排队，不等于送达；
 * 送达与否以引擎随后报告的结果为准。内置引擎的引导经指令队列在安全步骤注入，
 * 登记与入队在同一事务内完成，队列条本身就是它的进度。
 */
export class GuidanceTracker {
  private readonly options: {
    operations: TurnInputOperations; publish: Publish; transaction?: <T>(work: () => T) => T;
    /** 引导有了最终结果（送达、未送达或待核对）后通知队列调度重新检查。 */
    onSettled?: (sessionId: string) => void;
  };

  constructor(options: {
    operations: TurnInputOperations; publish: Publish; transaction?: <T>(work: () => T) => T;
    onSettled?: (sessionId: string) => void;
  }) {
    this.options = options;
  }

  private changed(operation: StoredTurnInputOperation) {
    this.options.publish('turn_input_changed', {
      sessionId: operation.sessionId, requestId: operation.requestId, kind: operation.kind,
      revision: operation.revision, state: operation.state,
      ...(operation.reasonCode ? { reasonCode: operation.reasonCode } : {}),
    });
  }

  private notifySettled(operation: StoredTurnInputOperation) {
    if (operation.channel !== 'steer') return;
    if (operation.state !== 'delivered' && operation.state !== 'missed' && operation.state !== 'uncertain') return;
    try {
      this.options.onSettled?.(operation.sessionId);
    } catch {
      // 调度通知失败不能影响已经落库的引导结果。
    }
  }

  /** 当前会话里仍可能阻止普通队列自动推进的外部引导。 */
  queueBlock(sessionId: string) {
    return this.options.operations.blockingGuidance(sessionId);
  }

  retireStep(sessionId: string, requestId: string, message: string) {
    const retired = this.options.operations.retireStep(sessionId, requestId, message);
    return retired && (() => this.changed(retired));
  }

  receiptState(sessionId: string, requestId: string) {
    return this.options.operations.get(sessionId, requestId)?.state;
  }

  /** 同一请求标识已有记录：内容一致时返回当前进度（轮次可能已结束），内容不同则拒绝。 */
  find(sessionId: string, input: Input<'guidance'>) {
    const existing = this.options.operations.get(sessionId, input.requestId!);
    if (!existing) return undefined;
    if (existing.kind !== 'guidance' || existing.payloadHash !== payloadDigest([input.turnId, input.content])) {
      throw new ApiError(40901, '同一请求标识已用于不同的内容，请刷新后重新操作', 'REQUEST_ID_CONFLICT');
    }
    return turnInputView(existing);
  }

  /** 查重与排他检查后生成待写入的记录；不产生副作用。 */
  private prepare(sessionId: string, input: Input<'guidance'>, snapshot: Input<'message'>, channel: TurnInputGuidanceChannel) {
    if (this.find(sessionId, input)) throw new Error('登记前必须先按请求标识查重');
    // 实时引导同一时间只保留一条未了结记录：送达事件按内容对应，多条并行时无法可靠区分。
    if (channel === 'steer' && this.options.operations.pendingSteer(sessionId)) {
      throw new ApiError(40901, '已有一条引导等待送达，请等它了结后再引导', 'OPERATION_ACTIVE');
    }
    const now = new Date().toISOString();
    const created: StoredTurnInputOperation = {
      requestId: input.requestId!, sessionId, kind: 'guidance', targetTurnId: input.turnId, state: 'pending',
      revision: 1, input: snapshot, payloadHash: payloadDigest([input.turnId, input.content]),
      queueRevision: 0, routeRevision: '', channel, createdAt: now, updatedAt: now,
    };
    return created;
  }

  /** 登记一条引导并广播；同一请求标识只登记一次。 */
  register(sessionId: string, input: Input<'guidance'>, snapshot: Input<'message'>, channel: TurnInputGuidanceChannel) {
    const created = this.prepare(sessionId, input, snapshot, channel);
    this.options.operations.insert(created);
    this.changed(created);
    return turnInputView(created);
  }

  /** 登记与 enqueue（如把指令放进本轮队列）在同一事务内生效：要么都成功，要么都不留痕迹。 */
  registerWith<T>(sessionId: string, input: Input<'guidance'>, snapshot: Input<'message'>, channel: TurnInputGuidanceChannel,
    enqueue: (created: StoredTurnInputOperation) => T) {
    const created = this.prepare(sessionId, input, snapshot, channel);
    const write = () => {
      this.options.operations.insert(created);
      return enqueue(created);
    };
    const transaction = this.options.transaction;
    const result = transaction ? transaction(write) : write();
    this.changed(created);
    return { operation: turnInputView(created), result };
  }

  /** 仅当版本与来源状态都匹配时生效；未命中返回 undefined，说明记录已被其他结果改变。 */
  settle(sessionId: string, requestId: string, revision: number, states: TurnInputOperationState[],
    patch: TurnInputOperationPatch) {
    const next = this.options.operations.transition(sessionId, requestId, revision, states, patch);
    if (next) {
      this.changed(next);
      this.notifySettled(next);
    }
    return next && turnInputView(next);
  }

  /** 引擎事件驱动的了结（已注入、本轮已结束）：不要求版本号，只要求记录仍在给定的来源状态。 */
  report(sessionId: string, requestId: string, states: TurnInputOperationState[], patch: TurnInputOperationPatch) {
    const next = this.options.operations.settle(sessionId, requestId, states, patch);
    if (next) {
      this.changed(next);
      this.notifySettled(next);
    }
    return next && turnInputView(next);
  }

  /** 引擎明确拒绝了这条引导：记录没有保留价值，删除后同一标识可以重试。 */
  discard(sessionId: string, requestId: string, revision: number) {
    return this.options.operations.forgetPendingGuidance(sessionId, requestId, revision);
  }
}

/**
 * 停止当前轮并发送的协调器。先保住新消息再请求停止：受理时只登记与暂停队列，
 * 旧轮完全收尾后才认领并启动一次；本地以同一事务写出用户消息与已提交状态，保证同一请求最多提交一次。
 */
export class TurnInputCoordinator {
  private readonly options: TurnInputOptions;
  private readonly revisions = new Map<string, number>();

  constructor(options: TurnInputOptions) {
    this.options = options;
  }

  private changed(sessionId: string, operation: StoredTurnInputOperation) {
    this.options.publish('turn_input_changed', {
      sessionId, requestId: operation.requestId, kind: operation.kind,
      revision: operation.revision, state: operation.state,
      ...(operation.reasonCode ? { reasonCode: operation.reasonCode } : {}),
    });
  }

  /** 轮次能力可能变化时只通知界面重新查询，不推送能力本身，避免与真实状态不一致。 */
  capabilitiesChanged(sessionId: string, turnId?: string) {
    const revision = (this.revisions.get(sessionId) ?? 0) + 1;
    this.revisions.set(sessionId, revision);
    this.options.publish('turn_input_capabilities_changed', { sessionId, revision, ...(turnId ? { turnId } : {}) });
  }

  private view(operation: StoredTurnInputOperation): TurnInputOperation {
    return turnInputView(operation);
  }

  private capabilities(sessionId: string, turn: TurnInputTurnState, busy: string | undefined): TurnInputCapabilities {
    const pending = this.options.operations.pending(sessionId);
    return {
      sessionId, turnId: turn.turnId, revision: this.revisions.get(sessionId) ?? 0,
      guidance: turn.stopping ? 'none' : turn.guidance,
      guidanceReady: !turn.stopping && turn.guidanceReady,
      canStopAndSend: !turn.stopping && !busy && !pending,
      canQueue: true,
      reason: turn.stopping ? 'TURN_CHANGED' : pending ? 'OPERATION_ACTIVE' : busy ? 'SETTLEMENT_BLOCKED' : undefined,
    };
  }

  snapshot(sessionId: string): TurnInputSnapshot {
    this.options.store.session(sessionId);
    const queue = this.options.queues.get(sessionId);
    const turn = this.options.activeTurn(sessionId);
    const busy = this.options.busyReason(sessionId);
    const operations = this.options.operations.list(sessionId).map(operation => this.view(operation));
    const pending = operations.find(operation => operation.kind === 'stop_and_send' &&
      unresolvedStopAndSend.includes(operation.state));
    const waiting = pending && (pending.state === 'stopping' || pending.state === 'settling')
      ? this.options.waitingReason(sessionId) : undefined;
    return {
      sessionId, revision: this.revisions.get(sessionId) ?? 0,
      turn: turn ? this.capabilities(sessionId, turn, busy) : null,
      queueRevision: queue.revision, queueCount: queue.items.length, queuePaused: queue.paused,
      operations, ...(waiting ? { blocking: waiting } : {}),
    };
  }

  operation(sessionId: string, requestId: string): TurnInputOperation {
    this.options.store.session(sessionId);
    const operation = this.options.operations.get(sessionId, requestId);
    if (!operation) throw new ApiError(40401, '没有找到这次操作记录');
    return this.view(operation);
  }

  hasPending(sessionId: string) {
    return Boolean(this.options.operations.pending(sessionId));
  }

  /** 首版只受理普通会话的纯文本；附件、技能、活跃协同任务和编排沿用只停止与排队。 */
  private plainInput(input: MessageInput): MessageInput {
    const { attachments, attachedFiles, skillIds, ...rest } = input;
    if (attachments?.length || attachedFiles?.length || skillIds?.length) {
      throw new ApiError(40001, '「停止当前轮并发送」目前只支持纯文本，附件和技能请排到下一轮', 'UNSUPPORTED_INPUT');
    }
    if (!input.content.trim()) throw new ApiError(40001, '请输入停止后要发送的内容', 'UNSUPPORTED_INPUT');
    return rest;
  }

  /** 登记时冻结解析后的路由身份（引擎、模型、供应商地址与协议或共享连接版本、权限与场景）；启动前与会话路由复核。 */
  private freezeRoute(sessionId: string, input: Input<'message'>) {
    return this.options.routeRevision(sessionId, input);
  }

  async stopAndSend(sessionId: string, input: Input<'stopAndSend'>): Promise<TurnInputOperation> {
    const { operations, store } = this.options;
    store.session(sessionId);
    // 摘要只覆盖意图（目标轮次与要发送的内容）。队列版本是受理时的前提，登记本身就会因暂停队列而改变它；
    // 响应丢失后的重试带的是最新版本，不能因此被误判成同一标识换了内容。
    const payloadHash = payloadDigest([input.expectedTurnId, input.input]);
    const existing = operations.get(sessionId, input.requestId);
    if (existing) {
      // 超时重试命中原记录：返回当前进度，不再次停止，也不重复登记。
      // 用户已确认结果的记录同样保留，迟到或已被撤回的同一请求只会查到原结果。
      if (existing.kind !== 'stop_and_send' || existing.payloadHash !== payloadHash) {
        throw new ApiError(40901, '同一请求标识已用于不同的内容，请刷新后重新操作', 'REQUEST_ID_CONFLICT');
      }
      return this.view(existing);
    }
    // 预检同步完成且没有副作用：任何一项不满足都不停止旧轮、不改队列，输入留在草稿里。
    this.options.checkAvailable(sessionId);
    const busy = this.options.busyReason(sessionId);
    if (busy) throw new ApiError(40901, busy, 'SETTLEMENT_BLOCKED');
    const frozen = this.plainInput(input.input);
    const pending = operations.pending(sessionId);
    // 另一个窗口已对同一轮登记时如实说明，比「轮次已变化」更贴近用户看到的情况。
    if (pending && pending.targetTurnId === input.expectedTurnId) {
      throw new ApiError(40901, '这一轮已有另一条「停止当前轮并发送」在处理，请先查看它的进度。输入已保留', 'OPERATION_ACTIVE');
    }
    const turn = this.options.activeTurn(sessionId);
    if (!turn || turn.turnId !== input.expectedTurnId) {
      throw new ApiError(40901, '当前轮次已结束或已变化，没有登记停止并发送。输入已保留，可以单独发送', 'TURN_CHANGED');
    }
    if (turn.stopping) throw new ApiError(40901, '当前轮次已在停止，收尾后可以直接发送。输入已保留', 'TURN_CHANGED');
    const queue = this.options.queues.get(sessionId);
    if (queue.revision !== input.expectedQueueRevision) {
      throw new ApiError(40901, '指令队列已变化，请核对后重试。输入已保留', 'QUEUE_CHANGED');
    }
    if (pending) {
      throw new ApiError(40901, '已有一条等待处理的「停止当前轮并发送」，请先处理该操作', 'OPERATION_ACTIVE');
    }
    const now = new Date().toISOString();
    // 登记优先消息时一并冻结协同快照：新轮启动、重试与重启恢复都回读这一份，不受之后改设置影响。
    const frozenInput: MessageInput = { ...frozen,
      autonomousSnapshot: frozen.autonomousSnapshot
        ?? freezeAutonomousSnapshot(resolveAutonomousConfig(store.orchestrationProfile()), frozen.collaborationMode) };
    const operation = store.transaction(() => {
      const created: StoredTurnInputOperation = {
        requestId: input.requestId, sessionId, kind: 'stop_and_send', targetTurnId: input.expectedTurnId,
        state: 'stopping', revision: 1, input: frozenInput, payloadHash, queueRevision: queue.revision,
        routeRevision: this.freezeRoute(sessionId, frozen), channel: '', createdAt: now, updatedAt: now,
      };
      operations.insert(created);
      // 暂停已有队列并保留原暂停原因、顺序与全部条目；原队列为空时只登记这条优先消息。
      if (queue.items.length) this.options.queues.pause(sessionId, queuePauseReason);
      return created;
    });
    this.changed(sessionId, operation);
    await this.stop(sessionId, operation);
    const current = operations.get(sessionId, input.requestId)!;
    return this.view(current);
  }

  private async stop(sessionId: string, operation: StoredTurnInputOperation) {
    const { operations } = this.options;
    try {
      await this.options.abortTurn(sessionId, operation.targetTurnId);
    } catch (error) {
      const blocked = operations.transition(sessionId, operation.requestId, operation.revision, ['stopping'], {
        state: 'blocked', reasonCode: 'SETTLEMENT_BLOCKED', message: '停止请求失败，没有发送这条消息：' + apiError(error).message,
      });
      if (blocked) this.changed(sessionId, blocked);
      return;
    }
    const settling = operations.transition(sessionId, operation.requestId, operation.revision, ['stopping'],
      { state: 'settling' });
    if (settling) this.changed(sessionId, settling);
    this.advance(sessionId);
  }

  /**
   * 停止请求返回、主轮与协同任务的收尾回调、用户重试都从这里推进，可能先后到达，必须幂等。
   * 返回 true 表示该会话由优先操作接管，普通队列这次不推进。
   */
  advance(sessionId: string) {
    const operation = this.options.operations.pending(sessionId);
    if (!operation) return false;
    if (operation.state !== 'stopping' && operation.state !== 'settling') return true;
    // 仍在收尾时保持等待，由后续回调再次推进；不用固定时间猜测结束。
    if (this.options.waitingReason(sessionId)) return true;
    const claimed = this.options.operations.transition(sessionId, operation.requestId, operation.revision,
      ['stopping', 'settling'], { state: 'starting' });
    if (!claimed) return true;
    this.changed(sessionId, claimed);
    this.start(claimed);
    return true;
  }

  private start(operation: StoredTurnInputOperation) {
    const { sessionId, requestId, revision } = operation;
    const { operations, queues } = this.options;
    // 撤回或状态变化先发生时条件更新不命中，保留用户已经选择的结果。路由变化单独标记，提示用户核对连接。
    const block = (error: unknown) => {
      const reason = error instanceof ApiError && error.reason === 'ROUTE_CHANGED' ? 'ROUTE_CHANGED' : 'START_FAILED';
      const blocked = operations.transition(sessionId, requestId, revision, ['starting'],
        { state: 'blocked', reasonCode: reason, message: apiError(error).message });
      if (blocked) this.changed(sessionId, blocked);
    };
    // 冻结的是解析后的路由身份：引擎、模型，以及实际发起请求的供应商地址与协议或共享连接版本。
    const routeUnchanged = () => this.options.routeRevision(sessionId, operation.input) === operation.routeRevision;
    try {
      this.options.checkAvailable(sessionId);
      if (!routeUnchanged()) throw routeChanged();
      // 等待期间旧队列新增了条目时，再次确认它保持暂停，不随新轮结束自动恢复。
      if (queues.get(sessionId).items.length) queues.pause(sessionId, queuePauseReason);
      const started = this.options.startTurn(sessionId, operation.input, turnId => {
        // 与新用户消息在同一事务提交，提交前再核对一次路由：导入会话等路径在受理与提交之间有异步等待。
        if (!routeUnchanged()) throw routeChanged();
        // 之后到达的撤回不再生效；撤回先发生时这里不命中，整笔事务回滚。
        const committed = operations.transition(sessionId, requestId, revision, ['starting'],
          { state: 'committed', newTurnId: turnId, reasonCode: null, message: null });
        if (!committed) throw new ApiError(40901, '「停止当前轮并发送」的操作已变化，没有发送这条消息', 'OPERATION_ACTIVE');
        // 事务提交或回滚后再按库内状态通知，避免广播没有生效的结果。
        queueMicrotask(() => {
          const current = operations.get(sessionId, requestId);
          if (current) this.changed(sessionId, current);
        });
      }, block, operation.routeRevision);
      // 外部续接的最终核对失败由 reject 回调记录；这里消费同一 Promise，避免冒泡为未处理拒绝。
      void started.ready.catch(() => {});
    } catch (error) {
      block(error);
    }
  }

  resolve(sessionId: string, requestId: string, input: Input<'turnInputResolve'>): TurnInputOperation {
    const { operations, queues, store } = this.options;
    store.session(sessionId);
    const operation = operations.get(sessionId, requestId);
    if (!operation) throw new ApiError(40401, '没有找到这次操作记录');
    if (operation.revision !== input.revision) throw changedState();
    if (input.action === 'acknowledge') {
      if (!operations.acknowledge(sessionId, requestId, operation.revision)) throw changedState();
      // 记录只是不再展示：同一请求标识之后的重试仍会得到这个结果，而不会重新登记。
      return this.view(operations.get(sessionId, requestId)!);
    }
    if (!resolveActions[input.action].includes(operation.state)) throw changedState();
    if (input.action === 'requeue') {
      // 转入普通队列末尾，沿用队列现有的暂停状态，不自动启动。
      const moved = store.transaction(() => {
        queues.add(sessionId, operation.input);
        const next = operations.transition(sessionId, requestId, operation.revision, resolveActions.requeue,
          { state: 'requeued', reasonCode: null, message: null });
        if (!next) throw changedState();
        return next;
      });
      this.changed(sessionId, moved);
      return this.view(moved);
    }
    const retrying = input.action === 'retry';
    const next = operations.transition(sessionId, requestId, operation.revision, resolveActions[input.action],
      input.action === 'cancel'
        ? { state: 'cancelled', reasonCode: null, message: '已撤回，没有发送这条消息' }
        // 用户核对过变化后选择重试：按当前配置重新冻结路由身份，再走一次收尾检查。
        : { state: 'settling', reasonCode: null, message: null,
          routeRevision: this.freezeRoute(sessionId, operation.input) });
    if (!next) throw changedState();
    this.changed(sessionId, next);
    if (retrying) this.advance(sessionId);
    return this.view(next);
  }
}
