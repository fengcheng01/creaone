import { randomUUID } from 'node:crypto';
import type {
  GuidanceResult, Input, MessageInput, MessageQueue, MessageQueueDagItem, MessageQueueItem, MessageQueueMessageItem, MessageQueueWorkflowItem,
  Publish, WorkflowStartInput,
} from '../shared/contract.ts';
import { freezeAutonomousSnapshot, resolveAutonomousConfig } from '../shared/orchestration-profile.ts';
import { ApiError, apiError, retryableBlockerOf, rpcDeliveryUnknown } from '../shared/errors.ts';
import type { Store } from '../storage/db.ts';
import { ProjectControlRepository } from '../storage/project-control-repository.ts';
import type { TurnInputOperationPatch } from '../storage/turn-input-operations.ts';
import type { SessionRouter } from './harnesses/session-router.ts';
import { turnInputView } from './turn-input.ts';
import type { GuidanceTracker } from './turn-input.ts';

interface Options {
  store: Store;
  publish: Publish;
  agent: SessionRouter;
  hasPending: (id: string) => boolean;
  acceptsInstruction: (id: string, turnId: string, input: Input<'message'>) => boolean;
  checkAvailable: (id: string) => void;
  isBusy: (id: string) => boolean;
  startWorkflow: (id: string, input: WorkflowStartInput, consumeQueueItem: () => void) => Promise<void>;
  startDag: (runId: string, consumeQueueItem: () => void) => Promise<void>;
  /** 在当前事务内同步 DAG 需求与历史正文；返回的函数在事务提交后广播运行变更。 */
  editDagPrompt?: (runId: string, prompt: string) => (() => void) | void;
  /** 在当前事务内取消尚未出队的自由编排运行；返回的函数在事务提交后清理资源并广播。 */
  cancelQueuedDag?: (runId: string) => (() => void) | void;
  /** 手动撤回队列中绑定了执行记录的任务卡/Bot 消息时同步取消对应 Run 并释放任务卡。 */
  cancelQueuedExecutionRun?: (runId: string, reason: string) => void;
  /** 已登记未了结的「停止当前轮并发送」时由优先操作接管推进，普通队列保持暂停。 */
  priority?: { pending(id: string): boolean; settle(id: string): void };
  /** 带请求标识的外部引擎引导：登记并了结真实进度，受理不等于送达。 */
  guidance?: GuidanceTracker;
}

const approval = '需要审批，处理后请手动继续';
const guidancePendingPause = '外部引导尚未确认送达，队列暂时保持暂停';
const guidanceUnconfirmedPause = '外部引导未送达或结果待核对，请核对后继续队列';
const missed = '本轮补充未送达，请转为排队或撤回';
const missedRecord: TurnInputOperationPatch = {
  state: 'missed', reasonCode: null, message: '本轮已结束，这条引导没有送达；可在队列中转为排队或撤回',
};
const unknownRecord: TurnInputOperationPatch = {
  state: 'uncertain', reasonCode: 'DELIVERY_UNKNOWN',
  message: '引擎在回执前断开，无法确认这条引导是否已送达。请查看本轮回复，需要时取回原文',
};
const settledUnknown: TurnInputOperationPatch = {
  state: 'uncertain', reasonCode: 'DELIVERY_UNKNOWN',
  message: '本轮结束前引擎没有报告送达结果，无法确认这条引导是否已送达。请查看本轮回复，需要时取回原文',
};

export interface ExecutionQueueLifecycleHook {
  onExecutionRunStarting?: (info: {
    runId: string;
    sessionId: string;
    turnId: string;
    queueItemId: string;
    ready: Promise<void>;
  }) => void;
  isExecutionRunCancelled?: (runId: string) => boolean;
}

export type QueuePauseKind =
  | 'manual'
  | 'approval'
  | 'guidance_pending'
  | 'guidance_unconfirmed'
  | 'missed'
  | 'restart'
  | 'head_failure'
  | 'retryable_blocker'
  | 'config_changed'
  | 'wait_confirm'
  | 'external';

interface QueuePauseMeta {
  kind: QueuePauseKind | null;
  itemId: string | null;
}

export class MessageQueues {
  private readonly options: Options;
  private readonly starting = new Set<string>();
  /** 精确记录每个会话正在异步启动预检的轮次 ID，避免取消后立即推进的下一条消息干扰旧轮次停机判断。 */
  private readonly startingTurnId = new Map<string, string>();
  // 只有本进程正在等待的那条回执能自动解除暂停，重启后必须由用户确认。
  private readonly waitingGuidance = new Map<string, string>();
  /** 用户已明确选择继续队列时放行的未确认引导；之后的自动推进不再被同一条历史结果反复拦下。 */
  private readonly allowedGuidance = new Set<string>();
  private executionLifecycle?: ExecutionQueueLifecycleHook;

  constructor(options: Options) {
    this.options = options;
    options.store.run(
      `UPDATE session_queues SET paused=?, pause_kind='guidance_unconfirmed', pause_item_id=NULL, revision=revision+1 WHERE paused=?`,
      guidanceUnconfirmedPause, guidancePendingPause,
    );
    options.store.run(
      `UPDATE session_queues SET paused=?, pause_kind='restart', pause_item_id=NULL, revision=revision+1 WHERE item_count>0 AND paused IS NULL`,
      '应用已重启，请确认后继续',
    );
  }

  private getWithPauseMeta(sessionId: string): { queue: MessageQueue; pauseMeta: QueuePauseMeta } {
    const row = this.options.store.get<{
      revision: number;
      paused: string | null;
      pauseKind: QueuePauseKind | null;
      pauseItemId: string | null;
      items_json: string;
    }>(
      `SELECT revision, paused, pause_kind AS pauseKind, pause_item_id AS pauseItemId, items_json
       FROM session_queues WHERE session_id=?`,
      sessionId,
    );
    const stored = row ? JSON.parse(row.items_json) as Array<MessageQueueItem | (Omit<MessageQueueMessageItem, 'kind'> & { kind?: undefined })> : [];
    return {
      queue: {
        sessionId,
        revision: row?.revision ?? 0,
        paused: row?.paused ?? null,
        items: stored.map(item => {
          if (item.kind === 'dag') {
            // 兼容升级前只保存 runId 的队列项，避免旧数据进入前端后按普通消息读取。
            return {
              ...item, title: item.title || '自由流程', prompt: item.prompt ?? '',
              attachmentCount: Number.isInteger(item.attachmentCount) ? item.attachmentCount : 0,
            };
          }
          return item.kind === 'workflow' ? item : { ...item, kind: 'message' as const };
        }),
      },
      pauseMeta: {
        kind: row?.paused ? (row.pauseKind ?? null) : null,
        itemId: row?.paused ? (row.pauseItemId ?? null) : null,
      },
    };
  }

  get(sessionId: string): MessageQueue {
    return this.getWithPauseMeta(sessionId).queue;
  }

  private save(q: MessageQueue, notify = true, pauseMeta?: QueuePauseMeta) {
    let nextKind: QueuePauseKind | null;
    let nextItemId: string | null;
    if (!q.items.length || !q.paused) {
      q.paused = null;
      nextKind = null;
      nextItemId = null;
    } else if (pauseMeta !== undefined) {
      nextKind = pauseMeta.kind;
      nextItemId = pauseMeta.kind === 'head_failure' || pauseMeta.kind === 'retryable_blocker'
        ? (pauseMeta.itemId ?? null) : null;
    } else {
      const existing = this.options.store.get<{ pauseKind: QueuePauseKind | null; pauseItemId: string | null }>(
        'SELECT pause_kind AS pauseKind, pause_item_id AS pauseItemId FROM session_queues WHERE session_id=?',
        q.sessionId,
      );
      nextKind = existing?.pauseKind ?? null;
      nextItemId = existing?.pauseItemId ?? null;
    }
    const json = this.checkCapacity(q);
    const workflowCount = q.items.reduce((count, item) => count + (item.kind === 'workflow' || item.kind === 'dag' ? 1 : 0), 0);
    this.options.store.run(`INSERT INTO session_queues(
        session_id,revision,paused,item_count,workflow_count,items_json,pause_kind,pause_item_id
      ) VALUES(?,?,?,?,?,?,?,?)
      ON CONFLICT(session_id) DO UPDATE SET revision=excluded.revision,paused=excluded.paused,
      item_count=excluded.item_count,workflow_count=excluded.workflow_count,items_json=excluded.items_json,
      pause_kind=excluded.pause_kind,pause_item_id=excluded.pause_item_id`,
    q.sessionId, ++q.revision, q.paused, q.items.length, workflowCount, json, nextKind, nextItemId);
    if (q.paused !== guidancePendingPause) this.waitingGuidance.delete(q.sessionId);
    if (notify) this.notify(q);
    return q;
  }

  /** 在写入任何外部记录之前按最终队列校验容量。 */
  private checkCapacity(q: MessageQueue) {
    const json = JSON.stringify(q.items);
    if (q.items.length > 20 || Buffer.byteLength(json) > 4 * 1024 * 1024) {
      throw new ApiError(40001, '每个会话最多排队 20 条，总大小不超过 4 MB');
    }
    return json;
  }

  private notify({ sessionId, revision }: MessageQueue) {
    this.options.publish('queue_changed', { sessionId, revision });
  }

  /** I03：注册项目控制服务的出队启动生命周期钩子，确保出队预检与取消精确联动。 */
  registerExecutionLifecycle(hook: ExecutionQueueLifecycleHook) {
    this.executionLifecycle = hook;
  }

  unregisterExecutionLifecycle(hook: ExecutionQueueLifecycleHook) {
    if (this.executionLifecycle === hook) this.executionLifecycle = undefined;
  }

  isStarting(sessionId: string, turnId?: string): boolean {
    if (turnId !== undefined) return this.startingTurnId.get(sessionId) === turnId;
    return this.starting.has(sessionId);
  }

  /** I04：按会话与 executionRunId 查找已入队消息，供回执写入失败恢复与去重使用。 */
  findExecutionRun(sessionId: string, runId: string): { item: MessageQueueMessageItem; queueRevision: number } | null {
    const q = this.get(sessionId);
    const found = q.items.find(item => item.kind === 'message' && item.executionRunId === runId);
    if (!found || found.kind !== 'message') return null;
    return { item: found, queueRevision: q.revision };
  }

  private isBusy(id: string) {
    return this.starting.has(id) || this.options.isBusy(id);
  }

  add(id: string, input: MessageInput, options?: {
    executionRunId?: string;
    executionSource?: MessageQueueMessageItem['executionSource'];
    /**
     * 直启撞上临时阻塞后改入队时传入原始阻塞文案：空闲队列不能落 wait_confirm，
     * 必须以 retryable_blocker 暂停等待占用方释放后自动继续；已有暂停（手动/审批等）原样保留。
     */
    blockedReason?: string;
  }) {
    const { queue: q, pauseMeta } = this.getWithPauseMeta(id);
    // I04：同一 executionRunId 严禁重复入队，防止回执失败恢复产生两条消息阻塞后续队列。
    if (options?.executionRunId) {
      const existing = q.items.find(item => item.kind === 'message' && item.executionRunId === options.executionRunId);
      if (existing) return q;
    }
    const { store, hasPending } = this.options;
    let nextPauseMeta = pauseMeta;
    const itemId = randomUUID();
    if (options?.blockedReason) {
      if (!q.paused && hasPending(id)) {
        q.paused = approval;
        nextPauseMeta = { kind: 'approval', itemId: null };
      } else if (!q.paused) {
        q.paused = `等待自动继续：${options.blockedReason}`;
        // 暂停绑定当前队首（空队列时即新入队项），唤醒时只对同一队首自愈。
        nextPauseMeta = { kind: 'retryable_blocker', itemId: q.items[0]?.id ?? itemId };
      }
      // 已有暂停（手动/审批/retryable_blocker 等）保留原暂停与绑定队首，新项排在队尾等待同一唤醒。
    } else if (hasPending(id)) {
      q.paused = approval;
      nextPauseMeta = { kind: 'approval', itemId: null };
    } else if (!this.isBusy(id) && !q.paused) {
      q.paused = '当前轮已结束，请确认后继续';
      nextPauseMeta = { kind: 'wait_confirm', itemId: null };
    }
    q.items.push({
      id: itemId, kind: 'message', queuedAt: new Date().toISOString(),
      ...(options?.executionRunId ? { executionRunId: options.executionRunId } : {}),
      ...(options?.executionSource ? { executionSource: options.executionSource } : {}),
      // 入队瞬间冻结协同快照：之后改设置只影响后续新提交的消息；队列文本编辑只改正文，不替换快照。
      // 已带快照的输入（如从“停止当前轮并发送”转为排队）沿用原快照。
      input: {
        ...input, permissionMode: store.session(id).permissionMode,
        autonomousSnapshot: input.autonomousSnapshot
          ?? freezeAutonomousSnapshot(resolveAutonomousConfig(store.orchestrationProfile()), input.collaborationMode),
      },
    });
    return this.save(q, true, nextPauseMeta);
  }

  addWorkflow(id: string, workflow: WorkflowStartInput) {
    const { queue: q, pauseMeta } = this.getWithPauseMeta(id);
    let nextPauseMeta = pauseMeta;
    if (this.options.hasPending(id)) {
      q.paused = approval;
      nextPauseMeta = { kind: 'approval', itemId: null };
    } else if (!this.isBusy(id) && q.items.length && !q.paused) {
      q.paused = '队列已暂停，请确认后继续';
      nextPauseMeta = { kind: 'wait_confirm', itemId: null };
    }
    q.items.push({ id: randomUUID(), kind: 'workflow', workflow });
    const saved = this.save(q, true, nextPauseMeta);
    if (!saved.paused && !this.isBusy(id)) this.advance(id);
    return saved;
  }

  addDag(
    id: string, runId: string,
    details: Pick<MessageQueueDagItem, 'title' | 'prompt' | 'attachmentCount'>,
    deferAdvance = false,
  ) {
    const { queue: q, pauseMeta } = this.getWithPauseMeta(id);
    let nextPauseMeta = pauseMeta;
    if (this.options.hasPending(id)) {
      q.paused = approval;
      nextPauseMeta = { kind: 'approval', itemId: null };
    } else if (!this.isBusy(id) && q.items.length && !q.paused) {
      q.paused = '队列已暂停，请确认后继续';
      nextPauseMeta = { kind: 'wait_confirm', itemId: null };
    }
    q.items.push({ id: randomUUID(), kind: 'dag', runId, ...details });
    const saved = this.save(q, true, nextPauseMeta);
    if (!deferAdvance && !saved.paused && !this.isBusy(id)) this.advance(id);
    return saved;
  }

  async guide(id: string, input: Input<'guidance'>): Promise<GuidanceResult> {
    const { store, agent, guidance } = this.options;
    const live = (patch: Partial<GuidanceResult>): GuidanceResult =>
      ({ sessionId: id, turnId: input.turnId, mode: 'live', ...patch });
    // 断线重试命中原记录时直接返回当前进度，不再检查轮次：这条引导可能已经送达，而轮次已经结束。
    // 用户确认过结果的记录同样保留：迟到的同一请求只能查到结果，不会再次入队。
    if (input.requestId && guidance) {
      const existing = guidance.find(id, input);
      if (existing) return live({ queue: this.get(id), operation: existing, replayed: true });
    }
    if (agent.activeTurnId(id) !== input.turnId) {
      throw new ApiError(40301, '当前轮次已结束，请改为发送下一轮');
    }
    const session = store.session(id);
    const messageInput: Input<'message'> = {
      content: input.content,
      ...(input.scene ? { scene: input.scene } : {}),
      permissionMode: input.permissionMode ?? session.permissionMode,
      ...(input.providerId ? { providerId: input.providerId } : {}),
      ...(input.modelId ? { modelId: input.modelId } : {}),
      ...(input.harnessId ? { harnessId: input.harnessId } : {}),
      ...(input.modelSource ? { modelSource: input.modelSource } : {}),
      ...(input.reasoning ? { reasoning: input.reasoning } : {}),
    };
    if (!agent.supportsSteering(id, input.turnId)) {
      // 新版客户端明确要求不降级：不支持时直接拒绝，由界面保留原文，而不是静默排到下一轮。
      if (input.fallback === 'reject') {
        throw new ApiError(40901, '当前引擎不支持中途引导；这条内容没有加入队列', 'GUIDANCE_UNAVAILABLE');
      }
      return {
        sessionId: id, turnId: input.turnId, mode: 'queued',
        queue: this.add(id, messageInput),
      };
    }
    if (!agent.acceptsInstruction(id, input.turnId, messageInput)) {
      throw new ApiError(40301, '当前引导的模型、场景、权限或引擎与本轮不一致，请改为发送下一轮');
    }
    if (agent.canSteer(id, input.turnId)) {
      // 不带请求标识的旧客户端沿用原语义：处理器正常返回即按已送达返回。
      if (!input.requestId || !guidance) {
        const sent = await agent.steer(id, input.turnId, input.content);
        return sent.instruction ? live({ instruction: sent.instruction }) : live({});
      }
      const { requestId, revision } = guidance.register(id, input, messageInput, 'steer');
      try {
        const sent = await agent.steer(id, input.turnId, input.content);
        if (sent.instruction) {
          return live({ instruction: sent.instruction,
            operation: guidance.settle(id, requestId, revision, ['pending'], { state: 'delivered', reasonCode: null, message: null }) });
        }
        // 引擎已写入输入通道却没有给出回执：可能已经送达。保留原文并标记待核对，
        // 不按明确拒绝删除记录，也不自动重发；同一标识的重试只会命中原记录。
        if (sent.receipt === 'unknown') {
          return live({ operation: guidance.settle(id, requestId, revision, ['pending'], unknownRecord) ?? guidance.find(id, input)! });
        }
        const accepted = guidance.settle(id, requestId, revision, ['pending'], { state: 'accepted', reasonCode: null, message: null });
        if (!accepted) return live({ operation: guidance.find(id, input)! });
        // 受理不等于送达：最终结果由引擎报告。未送达时保留原文，供用户取回后重新发送。
        void sent.settled.then(outcome => guidance.settle(id, requestId, accepted.revision, ['accepted'], {
          state: outcome,
          reasonCode: outcome === 'uncertain' ? 'DELIVERY_UNKNOWN' : null,
          message: outcome === 'uncertain' ? settledUnknown.message
            : outcome === 'missed' ? '本轮已结束，这条引导没有送达' : null,
        })).catch(() => {});
        return live({ operation: accepted });
      } catch (error) {
        // 请求已经写出、但没有收到回执（超时/断线）：可能已送达，保留原文与请求标识等待核对，
        // 不能按明确拒绝丢弃登记，也不能自动重发。
        if (rpcDeliveryUnknown(error)) {
          return live({ operation: guidance.settle(id, requestId, revision, ['pending'], unknownRecord) ??
            guidance.find(id, input)! });
        }
        if (this.waitingGuidance.get(id) === requestId || agent.activeTurnId(id) !== input.turnId) {
          // 轮次已经结束，明确拒绝也是最终结果。保留原文供用户核对并结束临时等待。
          const operation = guidance.settle(id, requestId, revision, ['pending'], {
            state: 'missed', reasonCode: null, message: '引擎拒绝了这条引导，没有送达本轮',
          });
          if (operation) return live({ operation });
        }
        guidance.discard(id, requestId, revision);
        throw error;
      }
    }
    if (!agent.usesStepSteering(id, input.turnId)) {
      throw new ApiError(40901, '目标引擎尚未准备好接收中途引导，请稍后重试或加入下一轮队列');
    }
    // 内置引擎不能改变正在生成的一段文本，但在下一个安全模型步骤前注入本轮指令。
    const q = this.get(id);
    if (q.paused) throw new ApiError(40301, '指令队列已暂停，请先处理后再引导本轮');
    const item: MessageQueueMessageItem = {
      id: input.requestId ?? randomUUID(), kind: 'message', targetTurnId: input.turnId,
      input: { ...messageInput, permissionMode: session.permissionMode },
    };
    if (!input.requestId || !guidance) {
      q.items.push(item);
      return { sessionId: id, turnId: input.turnId, mode: 'live', queue: this.save(q) };
    }
    // 带请求标识时，登记与入队在同一事务内完成，队列条以请求标识为 ID：
    // 同一标识的重试在前面已按记录返回原结果，不会走到这里再追加一条。
    const { result } = guidance.registerWith(id, input, messageInput, 'step', created => {
      q.items.push(item);
      const queue = this.save(q, false);
      return live({ queue, operation: guidance.settle(id, created.requestId, created.revision, ['pending'],
        { state: 'accepted', reasonCode: null, message: null }) ?? turnInputView(created) });
    });
    this.notify(q);
    return result;
  }

  pause(id: string, reason: string, options?: { kind?: QueuePauseKind; itemId?: string | null }): boolean {
    const { queue: q, pauseMeta } = this.getWithPauseMeta(id);
    // 停止并发送、手动暂停、审批等持久暂停优先于临时等待，后到的失败或 delivered 不得覆盖它们；
    // retryable_blocker 是最弱的临时暂停，后到的手动/审批/失败暂停可以覆盖它，覆盖后不再自动唤醒。
    if (!q.items.length
      || (q.paused && q.paused !== guidancePendingPause && pauseMeta.kind !== 'retryable_blocker')) return false;
    q.paused = reason;
    const kind = options?.kind ?? 'external';
    this.save(q, true, {
      kind,
      itemId: kind === 'head_failure' || kind === 'retryable_blocker' ? (options?.itemId ?? null) : null,
    });
    return true;
  }

  /** 队首启动失败分类：审批 > 临时阻塞（等待自动继续）> 队首永久失败；阻塞只认结构化标记。 */
  private pauseHeadFailure(id: string, headId: string, error: unknown) {
    const message = apiError(error).message;
    if (message === approval) {
      this.pause(id, message, { kind: 'approval' });
    } else if (retryableBlockerOf(error)) {
      this.pause(id, `等待自动继续：${message}`, { kind: 'retryable_blocker', itemId: headId });
    } else {
      this.pause(id, message, { kind: 'head_failure', itemId: headId });
    }
  }

  /**
   * 写锁释放后唤醒等待自动继续的队列；每队只尝试一次，仍被占用则重新落 retryable_blocker。
   * 传 sessionId 时只复核该队（阻塞项入队回执后补唤醒，避免释放通知先于入队到达时丢唤醒）；
   * advance 的 starting/队首绑定/消费事务保证与迟到通知并发时也只启动一次。
   */
  wakeRetryableBlocked(sessionId?: string) {
    const rows = this.options.store.all<{ sessionId: string }>(
      `SELECT session_id AS sessionId FROM session_queues
       WHERE pause_kind='retryable_blocker' AND paused IS NOT NULL AND item_count>0
         AND (? IS NULL OR session_id=?) ORDER BY session_id`,
      sessionId ?? null, sessionId ?? null,
    );
    for (const { sessionId } of rows) {
      try { this.advance(sessionId); } catch { /* 单队唤醒失败不能阻断其他会话。 */ }
    }
  }

  /**
   * 重启后队列分级恢复：只自动继续无中断证据的普通消息队列。
   * 扫描 restart 与 retryable_blocker 暂停逐队判定；合格先持久化清暂停再 advance(id,false)
   * （非手动，权限等原闸门复检保留，启动失败按临时阻塞/head_failure 分类落暂停不自旋）；
   * 不合格保持 restart 并把暂停文案更新为具体原因（retryable_blocker 转 restart），仅文案/分类变化时写库。
   * 构造函数仍 fail-safe 全暂停，本方法幂等：已恢复的队列不再被扫描重复启动。
   */
  resumeAfterRestart() {
    const rows = this.options.store.all<{ sessionId: string }>(
      `SELECT session_id AS sessionId FROM session_queues
       WHERE pause_kind IN ('restart','retryable_blocker') AND paused IS NOT NULL AND item_count>0
       ORDER BY session_id`,
    );
    for (const { sessionId } of rows) {
      try {
        const { queue: q, pauseMeta } = this.getWithPauseMeta(sessionId);
        if (!q.paused || !q.items.length
          || (pauseMeta.kind !== 'restart' && pauseMeta.kind !== 'retryable_blocker')) continue;
        const reason = this.restartResumeBlockReason(sessionId, q);
        if (!reason) {
          q.paused = null;
          this.save(q, true, { kind: null, itemId: null });
          this.advance(sessionId, false);
        } else if (pauseMeta.kind !== 'restart' || q.paused !== reason) {
          q.paused = reason;
          this.save(q, true, { kind: 'restart', itemId: null });
        }
      } catch { /* 单队恢复判定失败保持原暂停，不能阻断其他会话与启动。 */ }
    }
  }

  /**
   * 返回重启后不能自动继续的具体原因；合格返回 null。全队列所有项一并判定，FIFO 不跳项：
   * 任一项不合格整队保持人工。executionRun/workflow/dag 一期明确排除。
   */
  private restartResumeBlockReason(sessionId: string, q: MessageQueue): string | null {
    const { store, hasPending, guidance, priority } = this.options;
    if (q.items.some(item => item.kind !== 'message')) {
      return '应用已重启，队列含编排任务，请确认后继续';
    }
    const items = q.items as MessageQueueMessageItem[];
    if (items.some(item => item.targetTurnId)) {
      return '应用已重启，队列含本轮补充，请核对后继续';
    }
    if (items.some(item => item.executionRunId)) {
      return '应用已重启，队列含任务执行消息，请确认后继续';
    }
    const permissionMode = store.session(sessionId).permissionMode;
    if (items.some(item => !item.input.permissionMode || item.input.permissionMode !== permissionMode)) {
      return '应用已重启，队列消息权限与当前会话不一致，请确认后继续';
    }
    if (guidance?.queueBlock(sessionId)) {
      return '应用已重启，外部引导结果待核对，请核对后继续队列';
    }
    if (priority?.pending(sessionId)) {
      return '应用已重启，请先处理「停止当前轮并发送」后继续队列';
    }
    if (hasPending(sessionId)) {
      return '应用已重启，需要审批，处理后请手动继续';
    }
    // 按轮次 turnId 对账未决状态，结算事件只能结算对应轮次：最新轮次以其
    // user_message/turn_started 为锚，只认同 turnId 的 turn_completed/turn_error
    // 为结算。旧编排报告在启动恢复时补写的 turn_completed（旧 turnId）即使成为
    // 最新事件，也不能覆盖新轮次的未结算/outcome_unknown 证据自动启动下一条；
    // outcome_unknown 的轮次可能已经产生副作用，同样保留现场等待核对。
    // 导入历史不写轮次事件、不是未决任务；延迟补写的 historical 旧错误不作结算。
    // 已被后续已结算轮次越过的旧未决证据不再拦截（用户已手动继续）。
    type Settlement = {
      finishReason: string | null;
      type: string;
      interrupted: number | string | null;
      outcomeStatus: string | null;
      errorCategory: string | null;
    };
    const settlementColumns = `type, json_extract(payload_json,'$.finishReason') AS finishReason, json_extract(payload_json,'$.interrupted') AS interrupted,
              json_extract(payload_json,'$.outcomeStatus') AS outcomeStatus,
              json_extract(payload_json,'$.errorCategory') AS errorCategory`;
    const settlementKind = `(type='turn_completed'
         OR (type='turn_error' AND json_extract(payload_json,'$.historical') IS NOT 1
           AND json_extract(payload_json,'$.historical') IS NOT 'true'))`;
    const anchor = store.get<{ seq: number; type: string; turnId: string | null }>(
      `SELECT seq, type,
              CASE WHEN typeof(json_extract(payload_json,'$.turnId'))='text'
                THEN json_extract(payload_json,'$.turnId') END AS turnId
       FROM events
       WHERE session_id=? AND (
         (type='user_message' AND json_extract(payload_json,'$.imported') IS NOT 1
           AND json_extract(payload_json,'$.imported') IS NOT 'true')
         OR type='turn_started'
       )
       ORDER BY seq DESC LIMIT 1`,
      sessionId,
    );
    const settlement = anchor?.turnId
      ? store.get<Settlement>(
        `SELECT ${settlementColumns} FROM events
         WHERE session_id=? AND seq>? AND json_extract(payload_json,'$.turnId')=?
           AND ${settlementKind}
         ORDER BY seq DESC LIMIT 1`,
        sessionId, anchor.seq, anchor.turnId,
      )
      : store.get<Settlement>(
        `SELECT ${settlementColumns} FROM events
         WHERE session_id=? AND seq>? AND ${settlementKind}
         ORDER BY seq DESC LIMIT 1`,
        sessionId, anchor?.seq ?? 0,
      );
    if (anchor && !settlement) {
      return anchor.type === 'turn_started'
        ? '应用已重启，上一轮已中断，请核对后继续队列'
        : '应用已重启，上一条消息已落库但轮次未结算，请核对后继续队列';
    }
    if (settlement?.type === 'turn_completed' && settlement.finishReason === 'aborted') {
      return '应用已重启，上一轮已停止，请确认后继续队列';
    }
    if (settlement?.type === 'turn_error'
      && (settlement.interrupted === 1 || settlement.interrupted === 'true')) {
      return '应用已重启，上一轮已中断，请核对后继续队列';
    }
    if (settlement?.type === 'turn_error'
      && (settlement.outcomeStatus === 'outcome_unknown' || settlement.errorCategory === 'outcome_unknown')) {
      return '应用已重启，上一轮结果待核对（outcome_unknown），请核对后继续队列';
    }
    if (anchor?.turnId) {
      // 无锚结算（预启动失败等）若发生在最新轮次之后且结果未决，同样是最新未决证据；
      // 已锚定旧轮次的补写结算不属于此类，不得覆盖上面的同轮次对账结论。
      const unanchored = store.get<Settlement>(
        `SELECT ${settlementColumns} FROM events
         WHERE session_id=? AND seq>? AND ${settlementKind}
           AND NOT EXISTS (
             SELECT 1 FROM events AS anchored
             WHERE anchored.session_id=events.session_id
               AND anchored.type IN ('user_message','turn_started')
               AND json_extract(anchored.payload_json,'$.turnId')
                 = json_extract(events.payload_json,'$.turnId')
           )
         ORDER BY seq DESC LIMIT 1`,
        sessionId, anchor.seq,
      );
      if (unanchored?.type === 'turn_completed' && unanchored.finishReason === 'aborted') {
        return '应用已重启，上一轮已停止，请确认后继续队列';
      }
      if (unanchored?.type === 'turn_error'
        && (unanchored.interrupted === 1 || unanchored.interrupted === 'true')) {
        return '应用已重启，上一轮已中断，请核对后继续队列';
      }
      if (unanchored?.type === 'turn_error'
        && (unanchored.outcomeStatus === 'outcome_unknown' || unanchored.errorCategory === 'outcome_unknown')) {
        return '应用已重启，上一轮结果待核对（outcome_unknown），请核对后继续队列';
      }
    }
    if (store.agentTasks(sessionId).some(task =>
      (task.status === 'queued' || task.status === 'running') && task.mode === 'workspace_write')) {
      return '应用已重启，仍有可写后台任务，请等待完成或确认后继续';
    }
    return null;
  }

  /** 本轮已经结束却仍未注入的引导：了结它们的记录。队列条保留，由用户转为排队或撤回。 */
  private missInstructions(sessionId: string, q: MessageQueue) {
    const { agent, guidance } = this.options;
    if (!guidance) return;
    const active = agent.activeTurnId(sessionId);
    for (const item of q.items) {
      if (item.kind !== 'message' || !item.targetTurnId || item.targetTurnId === active) continue;
      guidance.report(sessionId, item.id, ['pending', 'accepted'], missedRecord);
    }
  }

  private canDeliver(id: string, turnId: string, input: Input<'message'>) {
    return !this.options.hasPending(id) && input.permissionMode === this.options.store.session(id).permissionMode &&
      this.options.acceptsInstruction(id, turnId, input);
  }

  takeInstruction(sessionId: string, turnId: string) {
    const q = this.get(sessionId);
    if (q.paused) return;
    const index = q.items.findIndex(item => item.kind === 'message' && item.targetTurnId === turnId && !item.executionRunId);
    if (index < 0) return;
    const item = q.items[index] as MessageQueueMessageItem;
    const { id, input } = item;
    if (!this.canDeliver(sessionId, turnId, input)) {
      // 本轮内已无法再注入（如权限或模型变化）：队列条保留，记录按未送达了结。
      q.paused = missed;
      this.save(q, true, { kind: 'missed', itemId: null });
      this.options.guidance?.report(sessionId, id, ['pending', 'accepted'], missedRecord);
      return;
    }
    const event = { sessionId, turnId, id, content: input.content };
    const { store, publish } = this.options;
    store.transaction(() => {
      q.items.splice(index, 1);
      this.save(q, false);
      store.append(sessionId, 'user', 'turn_instruction', event);
    });
    publish('turn_instruction', event);
    this.notify(q);
    // 带请求标识的引导：注入后了结记录，之后到达的相同请求只返回原结果，不会再入队。
    this.options.guidance?.report(sessionId, id, ['pending', 'accepted'],
      { state: 'delivered', reasonCode: null, message: null });
    return input.content;
  }

  /** K02：只有本次队首失败/临时阻塞实际设置了当前暂停，且队首变化时暂停来源与旧队首仍严格匹配，才允许自动恢复。 */
  private reconcilePauseAfterHeadRemoved(
    sessionId: string,
    q: MessageQueue,
    prevHeadId: string | undefined,
    pauseMeta: QueuePauseMeta,
  ): { cleared: boolean; nextPauseMeta: QueuePauseMeta } {
    if (
      !prevHeadId
      || !q.items.length
      || q.items[0]?.id === prevHeadId
      || !q.paused
      || (pauseMeta.kind !== 'head_failure' && pauseMeta.kind !== 'retryable_blocker')
      || pauseMeta.itemId !== prevHeadId
    ) {
      return { cleared: false, nextPauseMeta: pauseMeta };
    }
    if (this.options.hasPending(sessionId)) {
      q.paused = approval;
      return { cleared: false, nextPauseMeta: { kind: 'approval', itemId: null } };
    }
    q.paused = null;
    return { cleared: true, nextPauseMeta: { kind: null, itemId: null } };
  }

  edit(id: string, change: Input<'queueEdit'>) {
    const { queue: q, pauseMeta } = this.getWithPauseMeta(id);
    let nextPauseMeta = pauseMeta;
    const prevHeadId = q.items[0]?.id;
    if (q.revision !== change.revision || !q.items.length) throw new ApiError(40301, '队列已变化，请核对后重试');
    // 允许用户在异步启动核对（如外部会话续接校验）期间手动暂停队列，其余变更仍需等待本次启动落定。
    if (this.starting.has(id) && change.op !== 'pause') throw new ApiError(40301, '队列项正在启动，请稍候');
    if (change.op === 'resume') {
      if (!q.paused) throw new ApiError(40301, '队列正在运行');
      if (q.items.some(item => item.kind === 'message' && item.targetTurnId)) throw new ApiError(40301, missed);
      if (this.options.hasPending(id)) throw new ApiError(40301, '请先处理待审批操作');
      const blocking = this.options.guidance?.queueBlock(id);
      if (blocking && (blocking.state === 'pending' || blocking.state === 'accepted')) {
        throw new ApiError(40301, '外部引导仍在确认是否送达，请稍候再继续队列');
      }
      if (this.options.priority?.pending(id)) {
        throw new ApiError(40901, '请先处理「停止当前轮并发送」，再继续原有队列', 'OPERATION_ACTIVE');
      }
      q.paused = null;
      this.save(q, true, { kind: null, itemId: null });
      if (blocking) {
        // 用户明确选择继续：这条未确认的历史引导不再反复拦下后续自动推进。
        this.allowedGuidance.add(`${id}:${blocking.requestId}:${blocking.revision}`);
      }
      if (!this.isBusy(id)) this.advance(id, true);
      return this.get(id);
    }
    let retiredStep: { id: string; message: string } | undefined;
    let dagEdit: { runId: string; content: string } | null = null;
    let removedDagRunId: string | null = null;
    let removedExecutionRunId: string | null = null;
    if (change.op === 'pause') {
      q.paused = '已手动暂停';
      nextPauseMeta = { kind: 'manual', itemId: null };
    }
    else {
      const i = q.items.findIndex(item => item.id === change.id);
      if (i < 0) throw new ApiError(40001, '未找到待发送指令');
      const item = q.items[i];
      if (change.op === 'supplement') {
        if (item.kind !== 'message') throw new ApiError(40001, '编排任务不能用于本轮补充');
        if (item.executionRunId) {
          throw new ApiError(40301, '任务卡或 Bot 的独立执行消息不能转为当前轮次的补充指令');
        }
        const { input } = item;
        if (q.paused || q.items.some(entry => entry.kind === 'message' && entry.targetTurnId)) {
          throw new ApiError(40301, '请先处理队列中的暂停或补充指令');
        }
        if (input.attachments?.length || input.attachedFiles?.length || input.skillIds?.length) {
          throw new ApiError(40001, '仅支持无附件、无技能的纯文本补充');
        }
        if (!this.canDeliver(id, change.turnId, input)) throw new ApiError(40301, '请确认内置轮次仍在执行，且模型、场景和权限与本轮一致');
        item.targetTurnId = change.turnId;
      }
      if (change.op === 'requeue' || change.op === 'remove') {
        if (item.kind === 'message' && item.targetTurnId) {
          if (q.paused === missed) {
            q.paused = '请确认后继续队列';
            nextPauseMeta = { kind: 'wait_confirm', itemId: null };
          }
          // 对应的引导记录按未送达了结；之后到达的相同请求只返回这个结果，不会再入队。
          retiredStep = { id: item.id, message: change.op === 'remove'
            ? '这条引导已在队列中撤回，没有送达' : '这条引导没有送达本轮，已转为排队' };
        }
        if (change.op === 'requeue' && item.kind === 'message') item.queuedAt = new Date().toISOString();
        if (item.kind === 'message') delete item.targetTurnId;
      }
      if (change.op === 'edit') {
        if (item.kind === 'workflow') {
          if (change.content.length > 24_000) throw new ApiError(40001, '编排需求最多 24,000 字符');
          item.workflow.prompt = change.content;
        } else if (item.kind === 'dag') {
          if (change.content.length > 24_000) throw new ApiError(40001, '编排需求最多 24,000 字符');
          item.prompt = change.content;
          dagEdit = { runId: item.runId, content: change.content };
        } else {
          item.input.content = change.content;
        }
      }
      if (change.op === 'remove') {
        if (item.kind === 'dag') removedDagRunId = item.runId;
        if (item.kind === 'message' && item.executionRunId) removedExecutionRunId = item.executionRunId;
        q.items.splice(i, 1);
      }
      if (change.op === 'move') {
        const j = i + (change.direction === 'up' ? -1 : 1);
        if (!q.items[j]) throw new ApiError(40001, '无法继续移动');
        [q.items[i], q.items[j]] = [q.items[j], q.items[i]];
      }
    }
    // 先完成容量预检，再让队列、DAG 需求/取消、入队历史及关联执行取消在同一事务里一起生效。
    this.checkCapacity(q);
    let clearedFailurePause = false;
    if (change.op === 'remove' || change.op === 'move') {
      const reconciled = this.reconcilePauseAfterHeadRemoved(id, q, prevHeadId, nextPauseMeta);
      clearedFailurePause = reconciled.cleared;
      nextPauseMeta = reconciled.nextPauseMeta;
    }
    if (dagEdit || retiredStep || removedExecutionRunId || removedDagRunId) {
      const callbacks = this.options.store.transaction(() => {
        const list: Array<() => void> = [];
        const notify = dagEdit
          ? this.options.editDagPrompt?.(dagEdit.runId, dagEdit.content)
          : retiredStep
            ? this.options.guidance?.retireStep(id, retiredStep.id, retiredStep.message)
            : undefined;
        if (notify) list.push(notify);
        if (removedDagRunId) {
          const finalizeDag = this.options.cancelQueuedDag?.(removedDagRunId);
          if (finalizeDag) list.push(finalizeDag);
        }
        if (removedExecutionRunId) {
          const reason = '已在会话队列中手动撤回';
          if (this.options.cancelQueuedExecutionRun) {
            this.options.cancelQueuedExecutionRun(removedExecutionRunId, reason);
          } else {
            new ProjectControlRepository(this.options.store).finishRun({
              type: 'finishRun',
              runId: removedExecutionRunId,
              status: 'cancelled',
              reason,
              eventMessage: '已在会话队列中手动撤回，任务已取消',
            });
          }
        }
        this.save(q, false, nextPauseMeta);
        return list;
      });
      for (const callback of callbacks) callback();
      this.notify(q);
      if (clearedFailurePause && !this.isBusy(id)) {
        queueMicrotask(() => this.advance(id));
      }
      return q;
    }
    const saved = this.save(q, true, nextPauseMeta);
    if (clearedFailurePause && !this.isBusy(id)) {
      queueMicrotask(() => this.advance(id));
    }
    return saved;
  }

  // 仅在上一轮释放会话与仓库锁后，或用户主动继续时尝试一次。
  advance(id: string, manual = false) {
    if (this.options.priority?.pending(id)) return void this.options.priority.settle(id);
    const { queue: q, pauseMeta } = this.getWithPauseMeta(id);
    this.missInstructions(id, q);
    const guidance = this.options.guidance?.queueBlock(id);
    const waiting = this.waitingGuidance.get(id);
    if (waiting && q.paused === guidancePendingPause) {
      const result = this.options.guidance?.receiptState(id, waiting);
      if (result === 'pending' || result === 'accepted') return;
      // 确认提示、撤销登记或记录消失都不代表送达，继续保留手动暂停。
      q.paused = result === 'delivered' ? null : guidanceUnconfirmedPause;
      this.save(q, true, { kind: result === 'delivered' ? null : 'guidance_unconfirmed', itemId: null });
    }
    if (q.paused) {
      // 临时阻塞自愈：暂停绑定队首未变才先持久化清除，再走下方全部原闸门
      // （guidance/targetTurn/isBusy/权限/审批）；队首不匹配或已被手动/审批覆盖则保持暂停。
      if (pauseMeta.kind !== 'retryable_blocker' || !q.items.length || pauseMeta.itemId !== q.items[0]?.id) return;
      q.paused = null;
      this.save(q, true, { kind: null, itemId: null });
    }
    if (!q.items.length) return;
    if (guidance) {
      const key = `${id}:${guidance.requestId}:${guidance.revision}`;
      if (guidance.state === 'pending' || guidance.state === 'accepted') {
        this.waitingGuidance.set(id, guidance.requestId);
        this.pause(id, guidancePendingPause, { kind: 'guidance_pending' });
        return;
      }
      // 未送达或结果待核对：未经用户明确继续，不自动派发后续任务。
      if (!manual && !this.allowedGuidance.has(key)) {
        this.pause(id, guidanceUnconfirmedPause, { kind: 'guidance_unconfirmed' });
        return;
      }
    }
    if (q.items.some(item => item.kind === 'message' && item.targetTurnId)) {
      this.pause(id, missed, { kind: 'missed' });
      return;
    }
    if (this.isBusy(id)) return;
    const head = q.items[0];
    if (head.kind === 'workflow') return void this.advanceWorkflow(id, head);
    if (head.kind === 'dag') return void this.advanceDag(id, head);
    const { checkAvailable, hasPending, agent, store } = this.options;
    try {
      checkAvailable(id);
      if (hasPending(id)) throw new ApiError(40301, approval);
      const { input } = head;
      if (!manual && input.permissionMode !== store.session(id).permissionMode) {
        throw new ApiError(40301, '会话权限已变更，请确认后按当前权限继续');
      }
      this.starting.add(id);
      let rejectedByCancel = false;
      const started = agent.start(id, { ...input, permissionMode: undefined }, () => {
        const current = this.get(id);
        if (current.paused || current.revision !== q.revision || current.items[0]?.id !== head.id) {
          throw new ApiError(40301, '队列项已在启动前变化，请确认后继续');
        }
        // 与 user_message 在同一事务提交。校验失败或写入回滚时保留队首。
        current.items.shift();
        this.save(current, false);
        queueMicrotask(() => this.notify(this.get(id)));
      }, error => {
        // I03：若出队预检因用户取消该执行运行而中止，静默移除该队首且不暂停后续普通消息。
        const current = this.get(id);
        const cancelled = Boolean(head.executionRunId && this.executionLifecycle?.isExecutionRunCancelled?.(head.executionRunId));
        if (cancelled) {
          rejectedByCancel = true;
          if (current.items[0]?.id === head.id) {
            current.items.shift();
            this.save(current);
          }
          return;
        }
        // 外部会话续接的最终核对在启动微任务内完成；未落用户消息时暂停同一队首，
        // 避免本轮结束后自动推进又把必然失败的请求连续重试。
        if (current.items[0]?.id === head.id) this.pauseHeadFailure(id, head.id, error);
      }, undefined, {
        ...(head.executionRunId ? { executionRunId: head.executionRunId, queueItemId: head.id } : {}),
        ...(head.queuedAt ? { queuedAt: head.queuedAt } : {}),
      });
      if (started.turnId) this.startingTurnId.set(id, started.turnId);
      if (head.executionRunId) {
        this.executionLifecycle?.onExecutionRunStarting?.({
          runId: head.executionRunId,
          sessionId: id,
          turnId: started.turnId,
          queueItemId: head.id,
          ready: started.ready,
        });
      }
      // 续接最终核对失败时由 reject 回调暂停队首；这里消费同一 Promise，并保持 starting 保护至落定。
      void started.ready.catch(() => {}).finally(() => {
        if (this.startingTurnId.get(id) === started.turnId) this.startingTurnId.delete(id);
        this.starting.delete(id);
        const wasCancelled = rejectedByCancel || Boolean(
          head.executionRunId && this.executionLifecycle?.isExecutionRunCancelled?.(head.executionRunId),
        );
        if (wasCancelled) {
          const latest = this.get(id);
          if (!latest.paused && latest.items.length > 0 && !this.isBusy(id)) {
            queueMicrotask(() => this.advance(id));
          }
        }
      });
      this.notify(this.get(id));
    } catch (error) {
      this.starting.delete(id);
      this.pauseHeadFailure(id, head.id, error);
    }
  }

  /** 在创建编排运行的事务里复核队首。异步预检期间允许追加队尾，但暂停必须生效。 */
  private consumeWorkflowHead(id: string, item: MessageQueueWorkflowItem | MessageQueueDagItem) {
    const current = this.get(id);
    if (current.paused || current.items[0]?.id !== item.id) {
      throw new ApiError(40301, '队列已暂停或队首已变化，请核对后继续');
    }
    this.options.checkAvailable(id);
    if (this.options.hasPending(id)) throw new ApiError(40301, approval);
    current.items.shift();
    this.save(current, false);
  }

  private async advanceWorkflow(id: string, item: MessageQueueWorkflowItem) {
    this.starting.add(id);
    let failed: unknown;
    try {
      this.options.checkAvailable(id);
      if (this.options.hasPending(id)) throw new ApiError(40301, approval);
      await this.options.startWorkflow(id, item.workflow, () => this.consumeWorkflowHead(id, item));
    } catch (error) {
      failed = error;
    } finally {
      this.starting.delete(id);
    }
    const current = this.get(id);
    let started = false;
    if (current.items[0]?.id !== item.id) {
      // 队首已在创建运行记录的同一事务中消费，提交后再通知界面并继续后续队列。
      this.notify(current);
      if (failed) {
        if (current.items.length) this.pause(id, apiError(failed).message);
      } else {
        started = true;
      }
    } else if (failed) {
      this.pause(id, apiError(failed).message);
    } else {
      this.pause(id, '编排启动后未消费队列项，请核对后重试');
    }
    // 极快的编排可能在 startWorkflow 返回前已经结束；完成回调当时会被 starting 挡住，
    // 所以先释放启动标记，再补一次推进，避免下一条永久等待。
    if (started) this.advance(id);
  }

  private async advanceDag(id: string, item: MessageQueueDagItem) {
    this.starting.add(id);
    let failed: unknown;
    try {
      this.options.checkAvailable(id);
      if (this.options.hasPending(id)) throw new ApiError(40301, approval);
      await this.options.startDag(item.runId, () => this.consumeWorkflowHead(id, item));
    } catch (error) {
      failed = error;
    } finally {
      this.starting.delete(id);
    }
    const current = this.get(id);
    if (current.items[0]?.id !== item.id) {
      this.notify(current);
      if (failed && current.items.length) this.pause(id, apiError(failed).message);
      else if (!failed) this.advance(id);
    } else if (failed) {
      this.pause(id, apiError(failed).message);
    } else {
      this.pause(id, '自由编排启动后未消费队列项，请核对后重试');
    }
  }

  /** 转派或取消任务时静默移除对应执行记录的残留队列项，不额外触发取消回调。 */
  removeExecutionRun(sessionId: string, runId: string, queueItemId?: string | null): boolean {
    const { queue: q, pauseMeta } = this.getWithPauseMeta(sessionId);
    const prevHeadId = q.items[0]?.id;
    const next = q.items.filter(item => !(
      item.kind === 'message'
      && (item.executionRunId === runId || (Boolean(queueItemId) && item.id === queueItemId))
    ));
    if (next.length === q.items.length) return false;
    q.items = next;
    const { cleared, nextPauseMeta } = this.reconcilePauseAfterHeadRemoved(sessionId, q, prevHeadId, pauseMeta);
    this.save(q, true, nextPauseMeta);
    if (cleared && !this.isBusy(sessionId)) {
      queueMicrotask(() => this.advance(sessionId));
    }
    return true;
  }
}
