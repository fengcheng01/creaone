import { createHash } from 'node:crypto';

/** 单个可按指纹做增量去重投递的上下文块（绝不持久化原文正文，仅存 SHA-256 短哈希）。 */
export interface ContextBlock {
  /** 本轮用户明确指定的指令，即使内容未变也要送达。 */
  alwaysDeliver?: boolean;
  key: string;
  content: string;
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
  cwd?: string;
  compactionCursor?: number;
}

export interface PersistedContextDeliveryRecord {
  scopeKey: string;
  sessionId: string;
  harnessId: string;
  externalSessionId: string;
  routeId: string;
  permissionCap: string;
  cwd: string;
  compactionCursor: number;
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
  scope: ContextDeliveryScope;
  /** 本次需要真正投递的上下文块（首次、环境失效或哈希变化）。 */
  toDeliver: ContextBlock[];
  /** 因未变化且原上下文仍有效而跳过的上下文块键名。 */
  skippedKeys: string[];
  /** 因跳过重复投递而节省的字节数（UTF-8）。 */
  savedBytes: number;
  /** 是否因会话重建、压缩、路由/权限/目录变化导致全量重投。 */
  rebuilt: boolean;
  invalidateReason?: 'no_history' | 'external_session_changed' | 'route_changed' | 'permission_changed' | 'cwd_changed' | 'compacted' | 'harness_changed';
  /** 全部候选块的最新哈希映射（仅在 commitDelivery 时落库，严禁在计划阶段提前写入）。 */
  pendingHashes: Record<string, string>;
}

/** 计算文本块的稳定 SHA-256 短指纹（前 16 位十六进制）。 */
export function contextBlockDigest(content: string): string {
  return createHash('sha256').update(content).digest('hex').slice(0, 16);
}

/**
 * 参考 Orca PR #71711 的持久化上下文增量投递追踪器：
 * - 按作用域（会话 + 引擎 + 原生线程 + 路由 + 权限 + 目录 + 压缩游标）持久化已送达块哈希；
 * - 计划阶段仅比对差异并产出增量块，绝不提前标记已送达；
 * - 仅在引擎确认接收（delivered）后调用 commitDelivery 落库，失败或中止不会吞掉上下文；
 * - 压缩、重建、换模型/路由、权限变更、切项目或回滚时按实际失效范围重新投递。
 */
export class ContextDeliveryTracker {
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

  private checkInvalidation(
    existing: PersistedContextDeliveryRecord | undefined,
    scope: ContextDeliveryScope,
  ): ContextDeliveryPlan['invalidateReason'] {
    if (!existing) return 'no_history';
    if (existing.harnessId !== scope.harnessId) return 'harness_changed';
    const nextExt = scope.externalSessionId ?? '';
    const prevExt = existing.externalSessionId ?? '';
    // 新建 Worker 或缺失原生会话 ID 时严禁沿用旧原生会话的已投递记录。
    if (scope.requireExternalSessionMatch && !nextExt) {
      return 'external_session_changed';
    }
    if (prevExt !== nextExt) {
      return 'external_session_changed';
    }
    if ((scope.routeId ?? '') !== existing.routeId) return 'route_changed';
    if ((scope.permissionCap ?? '') !== existing.permissionCap) return 'permission_changed';
    if ((scope.cwd ?? '') !== existing.cwd) return 'cwd_changed';
    if ((scope.compactionCursor ?? 0) !== existing.compactionCursor) return 'compacted';
    return undefined;
  }

  /**
   * 计算本轮需要投递的增量上下文块（只读计算，不更新持久化状态）。
   */
  planDelivery(scope: ContextDeliveryScope, rawBlocks: readonly ContextBlock[]): ContextDeliveryPlan {
    const blocks = rawBlocks.filter(item => item.key && item.content.trim().length > 0);
    const existing = this.load(scope.scopeKey);
    const invalidateReason = this.checkInvalidation(existing, scope);
    const rebuilt = Boolean(invalidateReason);
    const prevHashes = rebuilt ? {} : (existing?.blocks ?? {});

    const toDeliver: ContextBlock[] = [];
    const skippedKeys: string[] = [];
    let savedBytes = 0;
    const pendingHashes: Record<string, string> = {};

    for (const block of blocks) {
      const digest = contextBlockDigest(block.content);
      pendingHashes[block.key] = digest;
      if (!block.alwaysDeliver && !rebuilt && prevHashes[block.key] === digest) {
        skippedKeys.push(block.key);
        savedBytes += Buffer.byteLength(block.content, 'utf8');
      } else {
        toDeliver.push(block);
      }
    }

    return {
      scope,
      toDeliver,
      skippedKeys,
      savedBytes,
      rebuilt,
      ...(invalidateReason ? { invalidateReason } : {}),
      pendingHashes,
    };
  }

  /**
   * 仅在引擎确认接收本轮输入后提交已送达哈希记录；
   * 若本轮为增量投递，则保留之前已送达且未被本次移除的块哈希。
   */
  commitDelivery(plan: ContextDeliveryPlan, actualExternalSessionId?: string) {
    const existing = plan.rebuilt ? undefined : this.load(plan.scope.scopeKey);
    const resolvedExt = actualExternalSessionId ?? plan.scope.externalSessionId ?? (plan.rebuilt ? '' : existing?.externalSessionId) ?? '';
    // 要求原生会话匹配的作用域若未能取得真实原生会话 ID，严禁写入空会话 ID 记录污染后续新建 Worker。
    if (plan.scope.requireExternalSessionMatch && !resolvedExt) {
      this.invalidateScope(plan.scope.scopeKey);
      return;
    }
    const mergedBlocks: Record<string, string> = {
      ...(existing?.blocks ?? {}),
      ...plan.pendingHashes,
    };
    const record: PersistedContextDeliveryRecord = {
      scopeKey: plan.scope.scopeKey,
      sessionId: plan.scope.sessionId,
      harnessId: plan.scope.harnessId,
      externalSessionId: resolvedExt,
      routeId: plan.scope.routeId ?? '',
      permissionCap: plan.scope.permissionCap ?? '',
      cwd: plan.scope.cwd ?? '',
      compactionCursor: plan.scope.compactionCursor ?? 0,
      blocks: mergedBlocks,
      updatedAt: new Date().toISOString(),
    };
    this.memory.set(plan.scope.scopeKey, record);
    this.persistence?.saveContextDeliveryRecord(record);
  }

  /** 失效单个作用域的已投递指纹（如原生会话 resume 失败回退新建线程时）。 */
  invalidateScope(scopeKey: string) {
    this.memory.delete(scopeKey);
    this.persistence?.deleteContextDeliveryByScope(scopeKey);
  }

  /** 失效整条会话的已投递指纹（如上下文压缩、回滚或切换项目时）。 */
  invalidateSession(sessionId: string) {
    for (const [key, item] of this.memory) {
      if (item.sessionId === sessionId) this.memory.delete(key);
    }
    this.persistence?.deleteContextDeliveryBySession(sessionId);
  }
}
