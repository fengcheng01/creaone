import { createHash } from 'node:crypto';
import type { SQLInputValue } from 'node:sqlite';
import { settledTurnInputStates, unresolvedStopAndSend } from '../shared/contract.ts';
import type {
  Input, TurnInputGuidanceChannel, TurnInputOperation, TurnInputOperationState, TurnInputReasonCode,
} from '../shared/contract.ts';
import type { Store } from './db.ts';

export type StoredTurnInputOperation = Omit<TurnInputOperation, 'content' | 'channel'> & {
  /** 登记时冻结的输入快照；启动前复核、重启对账和转为排队都读取这一份。 */
  input: Input<'message'>;
  payloadHash: string;
  routeRevision: string;
  /** 引导进入本轮的通道；其他操作为空串。 */
  channel: TurnInputGuidanceChannel | '';
  /** 用户确认已看到结果的时间。此后记录不再展示、不保留正文，只作为同一请求标识的去重依据。 */
  acknowledgedAt?: string;
};

/** null 表示清除原值，缺省表示保持不变。 */
export interface TurnInputOperationPatch {
  state: TurnInputOperationState;
  newTurnId?: string;
  routeRevision?: string;
  reasonCode?: TurnInputReasonCode | null;
  message?: string | null;
}

type Row = Omit<StoredTurnInputOperation, 'input'> & { inputJson: string };

const columns = `session_id AS sessionId,request_id AS requestId,kind,target_turn_id AS targetTurnId,state,revision,
  input_json AS inputJson,payload_hash AS payloadHash,queue_revision AS queueRevision,route_revision AS routeRevision,
  new_turn_id AS newTurnId,reason_code AS reasonCode,message,channel,created_at AS createdAt,updated_at AS updatedAt,
  acknowledged_at AS acknowledgedAt`;
const settledStates = settledTurnInputStates;
const unresolvedStates = [...unresolvedStopAndSend, 'pending', 'accepted', 'uncertain'];
const placeholders = (count: number) => Array.from({ length: count }, () => '?').join(',');

export function payloadDigest(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

/**
 * 执行中改方向的操作记录。状态只经带版本条件的更新改变：调用方先在内存中完成判定，
 * 再用 revision 与允许的来源状态做条件更新，受影响行数为 0 说明记录已被其他请求改变。
 */
export class TurnInputOperations {
  private readonly store: Store;

  constructor(store: Store) {
    this.store = store;
  }

  private decode(row: Row | undefined): StoredTurnInputOperation | undefined {
    if (!row) return undefined;
    const { inputJson, newTurnId, reasonCode, message, acknowledgedAt, ...rest } = row;
    // 空列按缺省值返回，调用方与界面不需要区分「未设置」和数据库里的 NULL。
    return { ...rest, newTurnId: newTurnId ?? undefined, reasonCode: reasonCode ?? undefined,
      message: message ?? undefined, acknowledgedAt: acknowledgedAt ?? undefined,
      input: JSON.parse(inputJson) as Input<'message'> };
  }

  get(sessionId: string, requestId: string) {
    return this.decode(this.store.get<Row>(
      `SELECT ${columns} FROM turn_input_operations WHERE session_id=? AND request_id=?`, sessionId, requestId));
  }

  /** 仍需展示给用户的记录；用户已确认结果的不在其中，但可以按请求标识单独查到。 */
  list(sessionId: string) {
    // 已了结且视图不再展示正文的状态（送达、已提交、已转排队）只读空正文，
    // 避免为了展示状态条把大量历史长文本一并读出和解析；待核对/未送达仍保留原文。
    return this.store.all<Row>(`SELECT session_id AS sessionId,request_id AS requestId,kind,
        target_turn_id AS targetTurnId,state,revision,
        CASE WHEN state IN ('delivered','committed','requeued') THEN '{"content":""}' ELSE input_json END AS inputJson,
        payload_hash AS payloadHash,queue_revision AS queueRevision,route_revision AS routeRevision,
        new_turn_id AS newTurnId,reason_code AS reasonCode,message,channel,
        created_at AS createdAt,updated_at AS updatedAt,acknowledged_at AS acknowledgedAt
      FROM turn_input_operations
      WHERE session_id=? AND acknowledged_at IS NULL ORDER BY rowid`, sessionId).map(row => this.decode(row)!);
  }

  /** 同一会话未了结的停止当前轮并发送；部分唯一索引保证最多一条。 */
  pending(sessionId: string) {
    return this.decode(this.store.get<Row>(`SELECT ${columns} FROM turn_input_operations
      WHERE session_id=? AND kind='stop_and_send' AND state IN (${placeholders(unresolvedStopAndSend.length)})
      ORDER BY updated_at DESC LIMIT 1`, sessionId, ...unresolvedStopAndSend));
  }

  /**
   * 已受理、还没有最终结果的实时引导。同一时间只允许一条：送达事件按内容对应，多条并行时无法可靠区分。
   * 内置引擎的引导经指令队列逐条注入，不在此列。
   */
  pendingSteer(sessionId: string) {
    return this.decode(this.store.get<Row>(`SELECT ${columns} FROM turn_input_operations
      WHERE session_id=? AND kind='guidance' AND channel='steer' AND state IN ('pending','accepted')
      ORDER BY updated_at DESC LIMIT 1`, sessionId));
  }

  hasUnresolved(sessionIds?: string[]) {
    const filter = sessionIds?.length ? ` AND session_id IN (${placeholders(sessionIds.length)})` : '';
    return Boolean(this.store.get(`SELECT 1 FROM turn_input_operations WHERE state IN (${placeholders(unresolvedStates.length)})${filter} LIMIT 1`,
      ...unresolvedStates, ...(sessionIds ?? [])));
  }

  /**
   * 仍可能阻断普通队列自动推进的外部实时引导：引擎尚未确认送达，或明确未送达/结果未知且用户还没有确认。
   * 已确认的历史记录只在同一请求标识去重时可见，不再阻塞新任务。
   */
  blockingGuidance(sessionId: string) {
    return this.decode(this.store.get<Row>(`SELECT ${columns} FROM turn_input_operations
      WHERE session_id=? AND kind='guidance' AND channel='steer' AND acknowledged_at IS NULL
        AND state IN ('pending','accepted','missed','uncertain')
      ORDER BY state IN ('pending','accepted') DESC, updated_at DESC, rowid DESC LIMIT 1`, sessionId));
  }

  /** 队列条已撤回或转为普通消息。只保留去重信息，既有未送达记录也一并收尾。 */
  retireStep(sessionId: string, requestId: string, message: string) {
    const now = new Date().toISOString();
    const result = this.store.run(`UPDATE turn_input_operations SET state='missed', reason_code=NULL,
        message=?, input_json='{"content":""}', acknowledged_at=?, updated_at=?, revision=revision+1
      WHERE session_id=? AND request_id=? AND kind='guidance' AND channel='step'
        AND acknowledged_at IS NULL AND state IN ('pending','accepted','missed','uncertain')`,
    message, now, now, sessionId, requestId);
    return Number(result.changes) === 1 ? this.get(sessionId, requestId) : undefined;
  }

  insert(operation: StoredTurnInputOperation) {
    this.store.run(`INSERT INTO turn_input_operations(session_id,request_id,kind,target_turn_id,state,revision,input_json,
        payload_hash,queue_revision,route_revision,new_turn_id,reason_code,message,channel,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    operation.sessionId, operation.requestId, operation.kind, operation.targetTurnId, operation.state, operation.revision,
    JSON.stringify(operation.input), operation.payloadHash, operation.queueRevision, operation.routeRevision,
    operation.newTurnId ?? null, operation.reasonCode ?? null, operation.message ?? null, operation.channel ?? '',
    operation.createdAt, operation.updatedAt);
  }

  /** 仅当版本与来源状态都匹配时生效；未命中返回 undefined，调用方不得当作已完成。 */
  transition(sessionId: string, requestId: string, revision: number, states: TurnInputOperationState[],
    patch: TurnInputOperationPatch) {
    const sets: string[] = ['state=?', 'revision=revision+1', 'updated_at=?'];
    const values: SQLInputValue[] = [patch.state, new Date().toISOString()];
    if (Object.hasOwn(patch, 'newTurnId')) {
      sets.push('new_turn_id=?');
      values.push(patch.newTurnId ?? null);
    }
    if (Object.hasOwn(patch, 'routeRevision')) {
      sets.push('route_revision=?');
      values.push(patch.routeRevision!);
    }
    if (Object.hasOwn(patch, 'reasonCode')) {
      sets.push('reason_code=?');
      values.push(patch.reasonCode ?? null);
    }
    if (Object.hasOwn(patch, 'message')) {
      sets.push('message=?');
      values.push(patch.message ?? null);
    }
    const result = this.store.run(`UPDATE turn_input_operations SET ${sets.join(',')}
      WHERE session_id=? AND request_id=? AND revision=? AND state IN (${placeholders(states.length)})`,
    ...values, sessionId, requestId, revision, ...states);
    return Number(result.changes) === 1 ? this.get(sessionId, requestId) : undefined;
  }

  /**
   * 由引擎事件驱动的了结（送达、未送达），调用方不持有版本号：只要求记录仍处于给定的来源状态。
   * 与带版本的 transition 互斥生效，谁先到谁了结，另一方不命中。
   */
  settle(sessionId: string, requestId: string, states: TurnInputOperationState[], patch: TurnInputOperationPatch) {
    const sets: string[] = ['state=?', 'revision=revision+1', 'updated_at=?'];
    const values: SQLInputValue[] = [patch.state, new Date().toISOString()];
    if (Object.hasOwn(patch, 'reasonCode')) {
      sets.push('reason_code=?');
      values.push(patch.reasonCode ?? null);
    }
    if (Object.hasOwn(patch, 'message')) {
      sets.push('message=?');
      values.push(patch.message ?? null);
    }
    const result = this.store.run(`UPDATE turn_input_operations SET ${sets.join(',')}
      WHERE session_id=? AND request_id=? AND state IN (${placeholders(states.length)})`,
    ...values, sessionId, requestId, ...states);
    return Number(result.changes) === 1 ? this.get(sessionId, requestId) : undefined;
  }

  /**
   * 用户确认已看到结果。只隐藏记录并清掉正文，不删除行：请求标识、内容摘要与终态继续保留，
   * 迟到的同一请求只能查到这个结果，不能再次入队或发送。只对已了结的版本生效，且只生效一次。
   */
  acknowledge(sessionId: string, requestId: string, revision: number) {
    const now = new Date().toISOString();
    const result = this.store.run(`UPDATE turn_input_operations
      SET input_json='{"content":""}', acknowledged_at=?, revision=revision+1, updated_at=?
      WHERE session_id=? AND request_id=? AND revision=? AND acknowledged_at IS NULL
        AND state IN (${placeholders(settledStates.length)})`,
    now, now, sessionId, requestId, revision, ...settledStates);
    return Number(result.changes) === 1;
  }

  /** 引擎拒绝了引导：移除仍停在登记状态的记录，同一请求标识可以重试。 */
  forgetPendingGuidance(sessionId: string, requestId: string, revision: number) {
    return Number(this.store.run(`DELETE FROM turn_input_operations
      WHERE session_id=? AND request_id=? AND revision=? AND kind='guidance' AND state='pending'`,
    sessionId, requestId, revision).changes) === 1;
  }

  /**
   * 运行时重启后的对账。已提交记录与新用户消息在同一事务写入，不需要重放；
   * 仍在停止、收尾或启动中的记录必然没有写出用户消息，一律转为待核对，由用户决定下一步。
   * 已登记或已被引擎受理的引导无法再观察到送达事件，转为结果未知，不自动重发。
   */
  recoverInterrupted() {
    const states = ['stopping', 'settling', 'starting'];
    const interrupted = Number(this.store.run(`UPDATE turn_input_operations SET state='blocked',reason_code='RESTART_INTERRUPTED',
        message='运行时已重启，没有自动发送这条消息。请核对上一轮的结果，再重试、转为排队或撤回。',
        revision=revision+1,updated_at=?
      WHERE kind='stop_and_send' AND state IN (${placeholders(states.length)})`,
    new Date().toISOString(), ...states).changes);
    const guidance = Number(this.store.run(`UPDATE turn_input_operations SET state='uncertain',reason_code='DELIVERY_UNKNOWN',
        message='运行时已重启，无法确认这条引导是否已送达。请查看本轮回复或队列中的补充指令，需要时重新发送。',
        revision=revision+1,updated_at=?
      WHERE kind='guidance' AND state IN ('pending','accepted')`,
    new Date().toISOString()).changes);
    return interrupted + guidance;
  }

  /**
   * 终态记录（含用户已确认、只剩去重信息的记录）只保留最近 7 天；未决记录不参与清理。
   * 未送达/待核对的引导只有在用户确认后才允许过期清理，否则提示与原文会被静默丢弃。
   */
  prune(now = Date.now()) {
    // 升级旧库时，仅清理已经没有对应本轮队列条的内置引导。外部引导仍由用户确认。
    this.store.run(`UPDATE turn_input_operations AS op
      SET input_json='{"content":""}', acknowledged_at=?, revision=revision+1
      WHERE channel='step' AND kind='guidance' AND state IN ('missed','uncertain') AND acknowledged_at IS NULL
        AND NOT EXISTS (
          SELECT 1 FROM session_queues q, json_each(q.items_json) item WHERE q.session_id=op.session_id
            AND json_extract(item.value,'$.id')=op.request_id
            AND json_extract(item.value,'$.targetTurnId')=op.target_turn_id
        )`, new Date(now).toISOString());
    return Number(this.store.run(`DELETE FROM turn_input_operations
      WHERE state IN (${placeholders(settledStates.length)}) AND updated_at<?
        AND (state NOT IN ('missed','uncertain') OR acknowledged_at IS NOT NULL)`,
    ...settledStates, new Date(now - 7 * 24 * 60 * 60_000).toISOString()).changes);
  }
}
