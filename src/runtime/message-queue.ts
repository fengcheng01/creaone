import { randomUUID } from 'node:crypto';
import type {
  GuidanceResult, Input, MessageQueue, MessageQueueItem, MessageQueueMessageItem, MessageQueueWorkflowItem,
  Publish, WorkflowStartInput,
} from '../shared/contract.ts';
import { ApiError, apiError } from '../shared/errors.ts';
import type { Store } from '../storage/db.ts';
import type { SessionRouter } from './harnesses/session-router.ts';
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
  /** 已登记未了结的「停止当前轮并发送」时由优先操作接管推进，普通队列保持暂停。 */
  priority?: { pending(id: string): boolean; settle(id: string): void };
  /** 带请求标识的外部引擎引导：登记并了结真实进度，受理不等于送达。 */
  guidance?: GuidanceTracker;
}

const approval = '需要审批，处理后请手动继续';
const missed = '本轮补充未送达，请转为排队或撤回';

export class MessageQueues {
  private readonly options: Options;
  private readonly starting = new Set<string>();

  constructor(options: Options) {
    this.options = options;
    options.store.run('UPDATE session_queues SET paused=?, revision=revision+1 WHERE item_count>0 AND paused IS NULL',
      '应用已重启，请确认后继续');
  }

  get(sessionId: string): MessageQueue {
    const row = this.options.store.get<{ revision: number; paused: string | null; items_json: string }>(
      'SELECT revision, paused, items_json FROM session_queues WHERE session_id=?', sessionId);
    const stored = row ? JSON.parse(row.items_json) as Array<MessageQueueItem | (Omit<MessageQueueMessageItem, 'kind'> & { kind?: undefined })> : [];
    return { sessionId, revision: row?.revision ?? 0, paused: row?.paused ?? null,
      items: stored.map(item => item.kind === 'workflow'
        ? item
        : { ...item, kind: 'message' as const }) };
  }

  private save(q: MessageQueue, notify = true) {
    if (!q.items.length) q.paused = null;
    const json = JSON.stringify(q.items);
    const workflowCount = q.items.reduce((count, item) => count + (item.kind === 'workflow' ? 1 : 0), 0);
    if (q.items.length > 20 || Buffer.byteLength(json) > 4 * 1024 * 1024) {
      throw new ApiError(40001, '每个会话最多排队 20 条，总大小不超过 4 MB');
    }
    this.options.store.run(`INSERT INTO session_queues(
        session_id,revision,paused,item_count,workflow_count,items_json
      ) VALUES(?,?,?,?,?,?)
      ON CONFLICT(session_id) DO UPDATE SET revision=excluded.revision,paused=excluded.paused,
      item_count=excluded.item_count,workflow_count=excluded.workflow_count,items_json=excluded.items_json`,
    q.sessionId, ++q.revision, q.paused, q.items.length, workflowCount, json);
    if (notify) this.notify(q);
    return q;
  }

  private notify({ sessionId, revision }: MessageQueue) {
    this.options.publish('queue_changed', { sessionId, revision });
  }

  private isBusy(id: string) {
    return this.starting.has(id) || this.options.isBusy(id);
  }

  add(id: string, input: Input<'message'>) {
    const q = this.get(id);
    const { store, hasPending } = this.options;
    if (hasPending(id)) q.paused = approval;
    else if (!this.isBusy(id)) q.paused ??= '当前轮已结束，请确认后继续';
    q.items.push({
      id: randomUUID(), kind: 'message',
      input: { ...input, permissionMode: store.session(id).permissionMode },
    });
    return this.save(q);
  }

  addWorkflow(id: string, workflow: WorkflowStartInput) {
    const q = this.get(id);
    if (this.options.hasPending(id)) q.paused = approval;
    else if (!this.isBusy(id) && q.items.length) q.paused ??= '队列已暂停，请确认后继续';
    q.items.push({ id: randomUUID(), kind: 'workflow', workflow });
    const saved = this.save(q);
    if (!saved.paused && !this.isBusy(id)) this.advance(id);
    return saved;
  }

  async guide(id: string, input: Input<'guidance'>): Promise<GuidanceResult> {
    const { store, agent } = this.options;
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
      const { guidance } = this.options;
      const live = (patch: Partial<GuidanceResult>): GuidanceResult =>
        ({ sessionId: id, turnId: input.turnId, mode: 'live', ...patch });
      // 不带请求标识的旧客户端沿用原语义：处理器正常返回即按已送达返回。
      if (!input.requestId || !guidance) {
        const sent = await agent.steer(id, input.turnId, input.content);
        return sent.instruction ? live({ instruction: sent.instruction }) : live({});
      }
      const registered = guidance.register(id, input, messageInput);
      const { requestId, revision } = registered.operation;
      if (!registered.created) return live({ operation: registered.operation });
      try {
        const sent = await agent.steer(id, input.turnId, input.content);
        if (sent.instruction) {
          return live({ instruction: sent.instruction,
            operation: guidance.settle(id, requestId, revision, ['pending'], { state: 'delivered', reasonCode: null, message: null }) });
        }
        const accepted = guidance.settle(id, requestId, revision, ['pending'], { state: 'accepted', reasonCode: null, message: null });
        if (!accepted) return live({ operation: registered.operation });
        // 受理不等于送达：最终结果由引擎报告。未送达时保留原文，供用户取回后重新发送。
        void sent.settled.then(outcome => guidance.settle(id, requestId, accepted.revision, ['accepted'], {
          state: outcome,
          reasonCode: outcome === 'uncertain' ? 'DELIVERY_UNKNOWN' : null,
          message: outcome === 'uncertain' ? '无法确认这条引导是否已送达，请查看本轮回复'
            : outcome === 'missed' ? '本轮已结束，这条引导没有送达' : null,
        })).catch(() => {});
        return live({ operation: accepted });
      } catch (error) {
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
    q.items.push({
      id: randomUUID(), kind: 'message', targetTurnId: input.turnId,
      input: { ...messageInput, permissionMode: session.permissionMode },
    });
    return { sessionId: id, turnId: input.turnId, mode: 'live', queue: this.save(q) };
  }

  pause(id: string, reason: string) {
    const q = this.get(id);
    if (!q.items.length || q.paused) return;
    q.paused = reason;
    this.save(q);
  }

  private canDeliver(id: string, turnId: string, input: Input<'message'>) {
    return !this.options.hasPending(id) && input.permissionMode === this.options.store.session(id).permissionMode &&
      this.options.acceptsInstruction(id, turnId, input);
  }

  takeInstruction(sessionId: string, turnId: string) {
    const q = this.get(sessionId);
    if (q.paused) return;
    const index = q.items.findIndex(item => item.kind === 'message' && item.targetTurnId === turnId);
    if (index < 0) return;
    const item = q.items[index] as MessageQueueMessageItem;
    const { id, input } = item;
    if (!this.canDeliver(sessionId, turnId, input)) {
      q.paused = missed;
      this.save(q);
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
    return input.content;
  }

  edit(id: string, change: Input<'queueEdit'>) {
    const q = this.get(id);
    if (q.revision !== change.revision || !q.items.length) throw new ApiError(40301, '队列已变化，请核对后重试');
    if (this.starting.has(id)) throw new ApiError(40301, '队列项正在启动，请稍候');
    if (change.op === 'resume') {
      if (!q.paused) throw new ApiError(40301, '队列正在运行');
      if (q.items.some(item => item.kind === 'message' && item.targetTurnId)) throw new ApiError(40301, missed);
      if (this.options.hasPending(id)) throw new ApiError(40301, '请先处理待审批操作');
      if (this.options.priority?.pending(id)) {
        throw new ApiError(40901, '请先处理「停止当前轮并发送」，再继续原有队列', 'OPERATION_ACTIVE');
      }
      q.paused = null;
      this.save(q);
      if (!this.isBusy(id)) this.advance(id, true);
      return this.get(id);
    }
    if (change.op === 'pause') q.paused = '已手动暂停';
    else {
      const i = q.items.findIndex(item => item.id === change.id);
      if (i < 0) throw new ApiError(40001, '未找到待发送指令');
      const item = q.items[i];
      if (change.op === 'supplement') {
        if (item.kind !== 'message') throw new ApiError(40001, '编排任务不能用于本轮补充');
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
        if (item.kind === 'message' && item.targetTurnId && q.paused === missed) q.paused = '请确认后继续队列';
        if (item.kind === 'message') delete item.targetTurnId;
      }
      if (change.op === 'edit') {
        if (item.kind === 'workflow') {
          if (change.content.length > 24_000) throw new ApiError(40001, '编排需求最多 24,000 字符');
          item.workflow.prompt = change.content;
        } else {
          item.input.content = change.content;
        }
      }
      if (change.op === 'remove') q.items.splice(i, 1);
      if (change.op === 'move') {
        const j = i + (change.direction === 'up' ? -1 : 1);
        if (!q.items[j]) throw new ApiError(40001, '无法继续移动');
        [q.items[i], q.items[j]] = [q.items[j], q.items[i]];
      }
    }
    return this.save(q);
  }

  // 仅在上一轮释放会话与仓库锁后，或用户主动继续时尝试一次。
  advance(id: string, manual = false) {
    if (this.options.priority?.pending(id)) return void this.options.priority.settle(id);
    const q = this.get(id);
    if (q.paused || !q.items.length) return;
    if (q.items.some(item => item.kind === 'message' && item.targetTurnId)) return this.pause(id, missed);
    if (this.isBusy(id)) return;
    const head = q.items[0];
    if (head.kind === 'workflow') return void this.advanceWorkflow(id, head);
    const { checkAvailable, hasPending, agent, store } = this.options;
    try {
      checkAvailable(id);
      if (hasPending(id)) throw new ApiError(40301, approval);
      const { input } = head;
      if (!manual && input.permissionMode !== store.session(id).permissionMode) {
        throw new ApiError(40301, '会话权限已变更，请确认后按当前权限继续');
      }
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
        // 外部会话续接的最终核对在启动微任务内完成；未落用户消息时暂停同一队首，
        // 避免本轮结束后自动推进又把必然失败的请求连续重试。
        const current = this.get(id);
        if (current.items[0]?.id === head.id) this.pause(id, apiError(error).message);
      });
      // 续接最终核对失败时由 reject 回调暂停队首；这里消费同一 Promise，避免冒泡为未处理拒绝。
      void started.ready.catch(() => {});
      this.notify(this.get(id));
    } catch (error) {
      this.pause(id, apiError(error).message);
    }
  }

  private async advanceWorkflow(id: string, item: MessageQueueWorkflowItem) {
    this.starting.add(id);
    let failed: unknown;
    try {
      this.options.checkAvailable(id);
      if (this.options.hasPending(id)) throw new ApiError(40301, approval);
      await this.options.startWorkflow(id, item.workflow, () => {
        const current = this.get(id);
        if (current.items[0]?.id !== item.id) throw new ApiError(40301, '队列项已变化，请稍候重试');
        current.items.shift();
        this.save(current, false);
      });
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
}
