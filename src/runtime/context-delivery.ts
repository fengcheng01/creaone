import { createHash, randomUUID } from 'node:crypto';

/** 单个可按指纹做增量去重投递的上下文块（绝不持久化原文正文，仅存 SHA-256 短哈希）。 */
export interface ContextBlock {
  /** 本轮用户明确指定的指令，即使内容未变也要送达。 */
  alwaysDeliver?: boolean;
  /** 外部引擎发生原生上下文压缩后，是否需要按需重新投递该块。 */
  reinjectAfterNativeCompaction?: boolean;
  key: string;
  content: string;
}

export type ContextDeliveryBlockReason =
  | 'first_delivery'
  | 'changed'
  | 'always_deliver'
  | 'rebuilt'
  | 'native_compacted'
  | 'unchanged';

export type ContextDeliveryReinjectReason =
  | 'none'
  | 'no_history'
  | 'external_session_changed'
  | 'route_changed'
  | 'permission_changed'
  | 'cwd_changed'
  | 'compacted'
  | 'native_compacted'
  | 'harness_changed'
  | 'resume_fallback'
  | 'blocks_changed'
  | 'explicit_always';

export interface ContextDeliveryBlockTelemetry {
  key: string;
  chars: number;
  bytes: number;
  digest: string;
  status: 'delivered' | 'skipped';
  reason: ContextDeliveryBlockReason;
}

/** 脱敏投递统计（绝不包含原文、密钥或隐私数据）。 */
export interface ContextDeliveryTelemetry {
  blocks: ContextDeliveryBlockTelemetry[];
  totalCandidateBytes: number;
  totalCandidateChars: number;
  deliveredBytes: number;
  deliveredChars: number;
  skippedBytes: number;
  skippedChars: number;
  newOrChangedRatio: number;
  duplicateSkippedRatio: number;
  reinjectReason: ContextDeliveryReinjectReason;
}

export interface ContextDeliveryScope {
  /** 作用域键：如 `chat:${sessionId}:${harnessId}` 或 `worker:${runId}:${role}`。 */
  scopeKey: string;
  sessionId: string;
  harnessId: string;
  externalSessionId?: string;
  /** 为 true 时必须明确匹配同一个非空原生会话 ID，否则一律判定失效并全量重投。 */
  requireExternalSessionMatch?: boolean;
  routeId?: string;
  permissionCap?: string;
  /** 会话权限模式（standard / workspace / full），切换后须重新确认受影响指令。 */
  permissionMode?: string;
  cwd?: string;
  compactionCursor?: number;
  /** 外部引擎原生上下文压缩代次（被动感知，递增时仅重投必要恢复块，不触发全量重建）。 */
  nativeCompactionEpoch?: number;
}

export interface PersistedContextDeliveryRecord {
  scopeKey: string;
  sessionId: string;
  harnessId: string;
  externalSessionId: string;
  routeId: string;
  permissionCap: string;
  permissionMode?: string;
  cwd: string;
  compactionCursor: number;
  /** 外部引擎已发生的原生上下文压缩总次数（权威最新代次）。 */
  nativeCompactionEpoch?: number;
  /** 最近一次确认送达的恢复块所对应的原生压缩代次。 */
  deliveredCompactionEpoch?: number;
  blocks: Record<string, string>;
  updatedAt: string;
}

export interface ContextDeliveryPersistence {
  loadContextDeliveryRecord(scopeKey: string): PersistedContextDeliveryRecord | undefined;
  saveContextDeliveryRecord(record: PersistedContextDeliveryRecord): void;
  deleteContextDeliveryBySession(sessionId: string): void;
  deleteContextDeliveryByScope(scopeKey: string): void;
}

export interface ContextDeliveryPlan {
  /** 仅用于本进程的投递确认。作用域失效后，旧尝试不能重建被删除的记录。 */
  attempt: { sessionId: string };
  scope: ContextDeliveryScope;
  /** 计划生成时实际看到的原生压缩代次（记录与作用域取大）；提交只能把已确认代次推进到这里。 */
  plannedNativeCompactionEpoch: number;
  /** 计划生成时的记录版本（仅内存，不落库）；提交时据此丢弃生成后已被更新提交改写的旧计划。 */
  plannedRecord?: DeliveryRecordVersion;
  /** 本次需要真正投递的上下文块（首次、环境失效、原生压缩按需恢复或哈希变化）。 */
  toDeliver: ContextBlock[];
  /** 因未变化且原上下文仍有效而跳过的上下文块键名。 */
  skippedKeys: string[];
  /** 因跳过重复投递而节省的字节数（UTF-8）。 */
  savedBytes: number;
  /** 是否因会话重建、压缩、路由/权限/目录变化导致全量重投。 */
  rebuilt: boolean;
  invalidateReason?: 'no_history' | 'external_session_changed' | 'route_changed' | 'permission_changed' | 'cwd_changed' | 'compacted' | 'native_compacted' | 'harness_changed';
  /** 全部候选块的最新哈希映射（仅在 commitDelivery 时落库，严禁在计划阶段提前写入）。 */
  pendingHashes: Record<string, string>;
  /** 脱敏投递统计明细（仅记录大小、短哈希与原因）。 */
  telemetry: ContextDeliveryTelemetry;
}

/** 计算文本块的稳定 SHA-256 短指纹（前 16 位十六进制）。 */
export function contextBlockDigest(content: string): string {
  return createHash('sha256').update(content).digest('hex').slice(0, 16);
}

/** 记录中会被一次提交改写的部分。原生压缩代次与更新时间只由通知推进，不参与新旧计划比较。 */
type DeliveryRecordVersion = Pick<PersistedContextDeliveryRecord,
  'externalSessionId' | 'routeId' | 'permissionCap' | 'permissionMode' | 'cwd' | 'compactionCursor' | 'deliveredCompactionEpoch' | 'blocks'>;

function recordVersion(record: PersistedContextDeliveryRecord): DeliveryRecordVersion {
  return {
    externalSessionId: record.externalSessionId,
    routeId: record.routeId,
    permissionCap: record.permissionCap,
    permissionMode: record.permissionMode ?? '',
    cwd: record.cwd,
    compactionCursor: record.compactionCursor,
    deliveredCompactionEpoch: record.deliveredCompactionEpoch ?? 0,
    blocks: { ...record.blocks },
  };
}

function sameRecordVersion(a: DeliveryRecordVersion, b: DeliveryRecordVersion): boolean {
  return a.externalSessionId === b.externalSessionId && a.routeId === b.routeId && a.permissionCap === b.permissionCap
    && a.permissionMode === b.permissionMode && a.cwd === b.cwd && a.compactionCursor === b.compactionCursor
    && a.deliveredCompactionEpoch === b.deliveredCompactionEpoch
    && Object.keys(a.blocks).length === Object.keys(b.blocks).length
    && Object.keys(a.blocks).every(key => a.blocks[key] === b.blocks[key]);
}

function roundRatio(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  if (value >= 1) return 1;
  return Math.round(value * 10_000) / 10_000;
}

/**
 * 持久化上下文增量投递追踪器：
 * - 按作用域（会话 + 引擎 + 原生线程 + 路由 + 权限 + 目录 + 压缩游标 + 原生压缩代次）持久化已送达块哈希；
 * - 计划阶段仅比对差异并产出增量块，绝不提前标记已送达；
 * - 仅在引擎确认接收（delivered）后调用 commitDelivery 落库，失败或中止不会吞掉上下文；
 * - 外部引擎原生上下文压缩时仅重投标记为 reinjectAfterNativeCompaction 的必要恢复块；
 * - 压缩、重建、换模型/路由、权限变更、切项目或回滚时按实际失效范围重新投递。
 */
export class ContextDeliveryTracker {
  private readonly attempts = new Map<string, ContextDeliveryPlan['attempt']>();
  private readonly memory = new Map<string, PersistedContextDeliveryRecord>();
  private readonly persistence?: ContextDeliveryPersistence;

  constructor(persistence?: ContextDeliveryPersistence) {
    this.persistence = persistence;
  }

  private load(scopeKey: string): PersistedContextDeliveryRecord | undefined {
    const persisted = this.persistence?.loadContextDeliveryRecord(scopeKey);
    if (persisted) {
      this.memory.set(scopeKey, persisted);
      return persisted;
    }
    return this.memory.get(scopeKey);
  }

  /** 读取当前作用域记录的原生上下文压缩代次（无记录时为 0）。 */
  getNativeCompactionEpoch(scopeKey: string): number {
    return this.load(scopeKey)?.nativeCompactionEpoch ?? 0;
  }

  /**
   * 外部引擎发生原生上下文压缩时递增代次并持久化（不清空原生会话 ID，不触发全量历史重投）。
   */
  recordNativeCompaction(scopeKey: string, fallbackScope?: Partial<Pick<ContextDeliveryScope, 'sessionId' | 'harnessId' | 'externalSessionId'>>): number {
    const existing = this.load(scopeKey);
    const nextEpoch = (existing?.nativeCompactionEpoch ?? 0) + 1;
    if (existing) {
      const updated: PersistedContextDeliveryRecord = {
        ...existing,
        nativeCompactionEpoch: nextEpoch,
        updatedAt: new Date().toISOString(),
      };
      this.memory.set(scopeKey, updated);
      this.persistence?.saveContextDeliveryRecord(updated);
      return nextEpoch;
    }
    if (fallbackScope?.sessionId && fallbackScope?.harnessId) {
      const seeded: PersistedContextDeliveryRecord = {
        scopeKey,
        sessionId: fallbackScope.sessionId,
        harnessId: fallbackScope.harnessId,
        externalSessionId: fallbackScope.externalSessionId ?? '',
        routeId: '',
        permissionCap: '',
        permissionMode: '',
        cwd: '',
        compactionCursor: 0,
        nativeCompactionEpoch: nextEpoch,
        deliveredCompactionEpoch: 0,
        blocks: {},
        updatedAt: new Date().toISOString(),
      };
      this.memory.set(scopeKey, seeded);
      this.persistence?.saveContextDeliveryRecord(seeded);
    }
    return nextEpoch;
  }

  private checkInvalidation(
    existing: PersistedContextDeliveryRecord | undefined,
    scope: ContextDeliveryScope,
  ): ContextDeliveryPlan['invalidateReason'] {
    if (!existing) return 'no_history';
    if (existing.harnessId !== scope.harnessId) return 'harness_changed';
    if ((scope.routeId ?? '') !== existing.routeId) return 'route_changed';
    if ((scope.permissionCap ?? '') !== existing.permissionCap) return 'permission_changed';
    if ((scope.permissionMode ?? '') !== (existing.permissionMode ?? '')) return 'permission_changed';
    const nextExt = scope.externalSessionId ?? '';
    const prevExt = existing.externalSessionId ?? '';
    // 新建 Worker 或缺失原生会话 ID 时严禁沿用旧原生会话的已投递记录。
    if (scope.requireExternalSessionMatch && !nextExt) {
      return 'external_session_changed';
    }
    if (prevExt !== nextExt) {
      return 'external_session_changed';
    }
    if ((scope.cwd ?? '') !== existing.cwd) return 'cwd_changed';
    if ((scope.compactionCursor ?? 0) !== existing.compactionCursor) return 'compacted';
    const latestEpoch = Math.max(existing.nativeCompactionEpoch ?? 0, scope.nativeCompactionEpoch ?? 0);
    if ((existing.deliveredCompactionEpoch ?? 0) < latestEpoch) return 'native_compacted';
    return undefined;
  }

  /**
   * 计算本轮需要投递的增量上下文块（只读计算，不更新持久化状态）。
   * 若仅发生外部引擎原生上下文压缩，则不标记全量重建，仅重投必要恢复块及内容变化块。
   */
  planDelivery(
    scope: ContextDeliveryScope,
    rawBlocks: readonly ContextBlock[],
    options?: { preview?: boolean },
  ): ContextDeliveryPlan {
    const blocks = rawBlocks.filter(item => item.key && item.content.trim().length > 0);
    const existing = this.load(scope.scopeKey);
    const invalidateReason = this.checkInvalidation(existing, scope);
    const nativeCompacted = invalidateReason === 'native_compacted';
    const rebuilt = Boolean(invalidateReason && !nativeCompacted);
    const prevHashes = rebuilt ? {} : (existing?.blocks ?? {});

    const toDeliver: ContextBlock[] = [];
    const skippedKeys: string[] = [];
    let savedBytes = 0;
    const pendingHashes: Record<string, string> = {};

    const telemetryBlocks: ContextDeliveryBlockTelemetry[] = [];
    let totalCandidateBytes = 0;
    let totalCandidateChars = 0;
    let deliveredBytes = 0;
    let deliveredChars = 0;
    let skippedChars = 0;
    let hasChanged = false;
    let hasAlways = false;

    for (const block of blocks) {
      const digest = contextBlockDigest(block.content);
      const bytes = Buffer.byteLength(block.content, 'utf8');
      const chars = block.content.length;
      pendingHashes[block.key] = digest;
      totalCandidateBytes += bytes;
      totalCandidateChars += chars;

      const prevDigest = prevHashes[block.key];
      const unchanged = prevDigest === digest;
      let shouldDeliver = false;
      let reason: ContextDeliveryBlockReason = 'unchanged';

      if (rebuilt) {
        shouldDeliver = true;
        reason = invalidateReason === 'no_history' ? 'first_delivery' : 'rebuilt';
      } else if (block.alwaysDeliver) {
        shouldDeliver = true;
        reason = 'always_deliver';
        hasAlways = true;
      } else if (nativeCompacted && block.reinjectAfterNativeCompaction) {
        shouldDeliver = true;
        reason = 'native_compacted';
      } else if (!unchanged) {
        shouldDeliver = true;
        reason = prevDigest === undefined ? 'first_delivery' : 'changed';
        hasChanged = true;
      }

      if (shouldDeliver) {
        toDeliver.push(block);
        deliveredBytes += bytes;
        deliveredChars += chars;
        telemetryBlocks.push({ key: block.key, chars, bytes, digest, status: 'delivered', reason });
      } else {
        skippedKeys.push(block.key);
        savedBytes += bytes;
        skippedChars += chars;
        telemetryBlocks.push({ key: block.key, chars, bytes, digest, status: 'skipped', reason: 'unchanged' });
      }
    }

    const reinjectReason: ContextDeliveryReinjectReason = invalidateReason
      ? invalidateReason
      : toDeliver.length === 0
        ? 'none'
        : hasChanged
          ? 'blocks_changed'
          : hasAlways
            ? 'explicit_always'
            : 'blocks_changed';

    // 真实发送每次分配唯一 attempt token，避免并发/重试计划复用同一引用；只读预览不覆盖活跃尝试。
    const attempt = { sessionId: scope.sessionId, token: randomUUID() };
    if (!options?.preview) {
      this.attempts.set(scope.scopeKey, attempt);
    }
    return {
      scope, attempt,
      plannedNativeCompactionEpoch: Math.max(existing?.nativeCompactionEpoch ?? 0, scope.nativeCompactionEpoch ?? 0),
      ...(existing ? { plannedRecord: recordVersion(existing) } : {}),
      toDeliver,
      skippedKeys,
      savedBytes,
      rebuilt,
      ...(invalidateReason ? { invalidateReason } : {}),
      pendingHashes,
      telemetry: {
        blocks: telemetryBlocks,
        totalCandidateBytes,
        totalCandidateChars,
        deliveredBytes,
        deliveredChars,
        skippedBytes: savedBytes,
        skippedChars,
        newOrChangedRatio: totalCandidateBytes > 0 ? roundRatio(deliveredBytes / totalCandidateBytes) : 0,
        duplicateSkippedRatio: totalCandidateBytes > 0 ? roundRatio(savedBytes / totalCandidateBytes) : 0,
        reinjectReason,
      },
    };
  }

  /**
   * 为运行时动态确认后才挂载的额外块（如 ACP/Pi 握手后的宿主指引）做去重计划，并合并进主计划。
   */
  planAdditionalBlocks(
    basePlan: ContextDeliveryPlan,
    rawBlocks: readonly ContextBlock[],
  ): { toDeliver: ContextBlock[]; mergedPlan: ContextDeliveryPlan } {
    const blocks = rawBlocks.filter(item => item.key && item.content.trim().length > 0);
    if (!blocks.length) return { toDeliver: [], mergedPlan: basePlan };
    const existing = this.load(basePlan.scope.scopeKey);
    const nativeCompacted = basePlan.invalidateReason === 'native_compacted';
    const prevHashes = basePlan.rebuilt ? {} : (existing?.blocks ?? {});

    const toDeliver: ContextBlock[] = [];
    const addedSkippedKeys: string[] = [];
    let addedSavedBytes = 0;
    let addedSavedChars = 0;
    let addedDeliveredBytes = 0;
    let addedDeliveredChars = 0;
    let addedTotalBytes = 0;
    let addedTotalChars = 0;
    const addedHashes: Record<string, string> = {};
    const addedTelemetry: ContextDeliveryBlockTelemetry[] = [];

    for (const block of blocks) {
      if (Object.hasOwn(basePlan.pendingHashes, block.key)) continue;
      const digest = contextBlockDigest(block.content);
      const bytes = Buffer.byteLength(block.content, 'utf8');
      const chars = block.content.length;
      addedHashes[block.key] = digest;
      addedTotalBytes += bytes;
      addedTotalChars += chars;
      const prevDigest = prevHashes[block.key];
      const shouldDeliver = basePlan.rebuilt
        || Boolean(block.alwaysDeliver)
        || (nativeCompacted && Boolean(block.reinjectAfterNativeCompaction))
        || prevDigest !== digest;
      const reason: ContextDeliveryBlockReason = basePlan.rebuilt
        ? (basePlan.invalidateReason === 'no_history' ? 'first_delivery' : 'rebuilt')
        : block.alwaysDeliver
          ? 'always_deliver'
          : (nativeCompacted && block.reinjectAfterNativeCompaction)
            ? 'native_compacted'
            : prevDigest !== digest
              ? (prevDigest === undefined ? 'first_delivery' : 'changed')
              : 'unchanged';
      if (shouldDeliver) {
        toDeliver.push(block);
        addedDeliveredBytes += bytes;
        addedDeliveredChars += chars;
        addedTelemetry.push({ key: block.key, chars, bytes, digest, status: 'delivered', reason });
      } else {
        addedSkippedKeys.push(block.key);
        addedSavedBytes += bytes;
        addedSavedChars += chars;
        addedTelemetry.push({ key: block.key, chars, bytes, digest, status: 'skipped', reason: 'unchanged' });
      }
    }

    const totalCandidateBytes = basePlan.telemetry.totalCandidateBytes + addedTotalBytes;
    const totalCandidateChars = basePlan.telemetry.totalCandidateChars + addedTotalChars;
    const deliveredBytes = basePlan.telemetry.deliveredBytes + addedDeliveredBytes;
    const deliveredChars = basePlan.telemetry.deliveredChars + addedDeliveredChars;
    const skippedBytes = basePlan.telemetry.skippedBytes + addedSavedBytes;
    const skippedChars = basePlan.telemetry.skippedChars + addedSavedChars;
    const allToDeliver = [...basePlan.toDeliver, ...toDeliver];
    const mergedPlan: ContextDeliveryPlan = {
      ...basePlan,
      toDeliver: allToDeliver,
      skippedKeys: [...basePlan.skippedKeys, ...addedSkippedKeys],
      savedBytes: basePlan.savedBytes + addedSavedBytes,
      pendingHashes: { ...basePlan.pendingHashes, ...addedHashes },
      telemetry: {
        blocks: [...basePlan.telemetry.blocks, ...addedTelemetry],
        totalCandidateBytes,
        totalCandidateChars,
        deliveredBytes,
        deliveredChars,
        skippedBytes,
        skippedChars,
        newOrChangedRatio: totalCandidateBytes > 0 ? roundRatio(deliveredBytes / totalCandidateBytes) : 0,
        duplicateSkippedRatio: totalCandidateBytes > 0 ? roundRatio(skippedBytes / totalCandidateBytes) : 0,
        reinjectReason: basePlan.telemetry.reinjectReason === 'none' && toDeliver.length > 0
          ? 'blocks_changed'
          : basePlan.telemetry.reinjectReason,
      },
    };
    return { toDeliver, mergedPlan };
  }

  /**
   * 仅在引擎确认接收本轮输入后提交已送达哈希记录；
   * 以本次活跃候选块全集为准（不再无限保留已消失块的旧哈希，避免动态块移除再恢复时漏投）。
   * - 晚到的旧计划（生成后已有更新提交改写了绑定、块哈希或已确认代次）直接丢弃，由当前状态重新计划；
   * - 持久化最新代次只增不减；已确认代次只能推进到本次投递确实覆盖的代次，即计划生成时实际看到的代次，
   *   通知晚于计划到达时保留差距，下次计划据此重投必要恢复块。
   */
  commitDelivery(plan: ContextDeliveryPlan, actualExternalSessionId?: string) {
    if (this.attempts.get(plan.scope.scopeKey) !== plan.attempt) return;
    const current = this.load(plan.scope.scopeKey);
    if (plan.plannedRecord && !current) return;
    // 仅由原生压缩通知播种、从未提交过的记录不构成冲突。
    const uncommitted = !Object.keys(current?.blocks ?? {}).length && (current?.deliveredCompactionEpoch ?? 0) === 0;
    if (current && !(plan.plannedRecord
      ? sameRecordVersion(recordVersion(current), plan.plannedRecord)
      : uncommitted)) {
      return;
    }
    const existing = plan.rebuilt ? undefined : current;
    const plannedExt = plan.scope.externalSessionId ?? '';
    const actualExt = actualExternalSessionId ?? '';
    // 仅对增量复用计划（!plan.rebuilt，存在跳过块）拦截原生会话 ID 漂移；
    // 全量重建计划已完整投递所有活跃块，允许按实际回报的新线程 ID 绑定落盘。
    if (!plan.rebuilt && plannedExt && actualExt && plannedExt !== actualExt) {
      this.invalidateScope(plan.scope.scopeKey);
      return;
    }
    const resolvedExt = actualExternalSessionId ?? plan.scope.externalSessionId ?? (plan.rebuilt ? '' : existing?.externalSessionId) ?? '';
    // 要求原生会话匹配的作用域若未能取得真实原生会话 ID，严禁写入空会话 ID 记录污染后续新建 Worker。
    if (plan.scope.requireExternalSessionMatch && !resolvedExt) {
      this.invalidateScope(plan.scope.scopeKey);
      return;
    }
    const nextEpoch = Math.max(current?.nativeCompactionEpoch ?? 0, plan.plannedNativeCompactionEpoch);
    const record: PersistedContextDeliveryRecord = {
      scopeKey: plan.scope.scopeKey,
      sessionId: plan.scope.sessionId,
      harnessId: plan.scope.harnessId,
      externalSessionId: resolvedExt,
      routeId: plan.scope.routeId ?? '',
      permissionCap: plan.scope.permissionCap ?? '',
      permissionMode: plan.scope.permissionMode ?? '',
      cwd: plan.scope.cwd ?? '',
      compactionCursor: plan.scope.compactionCursor ?? 0,
      nativeCompactionEpoch: nextEpoch,
      deliveredCompactionEpoch: Math.max(current?.deliveredCompactionEpoch ?? 0, plan.plannedNativeCompactionEpoch),
      blocks: { ...plan.pendingHashes },
      updatedAt: new Date().toISOString(),
    };
    this.attempts.delete(plan.scope.scopeKey);
    this.memory.set(plan.scope.scopeKey, record);
    this.persistence?.saveContextDeliveryRecord(record);
  }

  /** 失效单个作用域的已投递指纹（如原生会话 resume 失败回退新建线程时）。 */
  invalidateScope(scopeKey: string) {
    this.attempts.delete(scopeKey);
    this.memory.delete(scopeKey);
    this.persistence?.deleteContextDeliveryByScope(scopeKey);
  }

  /** 失效整条会话的已投递指纹（如上下文压缩、回滚或切换项目时）。 */
  invalidateSession(sessionId: string) {
    for (const [key, attempt] of this.attempts) {
      if (attempt.sessionId === sessionId) this.attempts.delete(key);
    }
    for (const [key, item] of this.memory) {
      if (item.sessionId === sessionId) this.memory.delete(key);
    }
    this.persistence?.deleteContextDeliveryBySession(sessionId);
  }
}
