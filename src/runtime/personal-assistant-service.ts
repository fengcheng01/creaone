import { randomUUID } from 'node:crypto';
import { ApiError } from '../shared/errors.ts';
import type {
  AssistantActionDraft,
  AssistantDraftConfirm,
  AssistantDraftConfirmResult,
  AssistantDraftCreate,
  AssistantEngineSpec,
  AssistantMemory,
  AssistantMemoryCreate,
  AssistantMemoryPatch,
  AssistantProfile,
  AssistantProfilePatch,
  AssistantProjectTaskCreate,
  AssistantTopic,
  AssistantUpdatedPayload,
  AssistantUsageSummary,
  AssistantWatch,
  AssistantWatchCreate,
  AssistantWatchPatch,
  AssistantWatchTriggerResult,
} from '../shared/personal-assistant.ts';
import type { Store } from '../storage/db.ts';
import { PersonalAssistantRepository } from '../storage/personal-assistant-repository.ts';

export interface PersonalAssistantServiceOptions {
  store: Store;
  /** 全局 SSE 轻量通知广播（仅携带实体 ID 与动作，不含正文或密钥）。 */
  broadcast?: (payload: AssistantUpdatedPayload) => void;
  /** 撤销授权后联动失效内存缓存或通知路由层的可选钩子。 */
  onWorkspaceRevoked?: (workspaceIds: string[], clearedSessionIds: string[]) => void;
}

/**
 * V2.1 全局唯一长期个人助手领域服务。
 * 统一负责免打扰分级执行、单事务幂等确认、预算/频率门禁、守望原子通知与授权撤销联动。
 */
export class PersonalAssistantService {
  readonly store: Store;
  readonly repository: PersonalAssistantRepository;
  private readonly broadcast?: (payload: AssistantUpdatedPayload) => void;
  private readonly onWorkspaceRevoked?: (workspaceIds: string[], clearedSessionIds: string[]) => void;

  constructor(options: PersonalAssistantServiceOptions) {
    this.store = options.store;
    this.repository = new PersonalAssistantRepository(options.store);
    this.broadcast = options.broadcast;
    this.onWorkspaceRevoked = options.onWorkspaceRevoked;
  }

  private emit(payload: Omit<AssistantUpdatedPayload, 'at'>) {
    this.broadcast?.({ ...payload, at: new Date().toISOString() });
  }

  getProfile(): AssistantProfile {
    return this.repository.getProfile();
  }

  updateProfile(patch: AssistantProfilePatch): AssistantProfile {
    const result = this.repository.updateProfile(patch);
    if (result.revokedWorkspaceIds.length > 0 || result.permissionDowngraded) {
      const invalidated = this.repository.invalidateRevokedWorkspaceAccess(
        result.revokedWorkspaceIds,
        result.permissionDowngraded,
      );
      this.onWorkspaceRevoked?.(result.revokedWorkspaceIds, invalidated.clearedBindingSessionIds);
      this.emit({
        entity: 'profile',
        action: 'revoked',
        id: result.profile.id,
        revision: result.profile.revision,
      });
    } else {
      this.emit({
        entity: 'profile',
        action: 'updated',
        id: result.profile.id,
        revision: result.profile.revision,
      });
    }
    return result.profile;
  }

  getUsage(date?: Date): AssistantUsageSummary {
    return this.repository.getDailyUsageSummary(date);
  }

  /** 判断当前预算是否允许启动主动守望或周期检查。 */
  canRunProactive(kind: 'watch' | 'proactive' | 'memory_upkeep' = 'watch'): { allowed: boolean; reason?: string } {
    const usage = this.repository.getDailyUsageSummary();
    if (usage.exceeded) {
      return { allowed: false, reason: usage.reasons.join('；') };
    }
    if ((kind === 'watch' || kind === 'proactive') && usage.proactiveCapExceeded) {
      return { allowed: false, reason: '已达今日主动守望/检查频率上限' };
    }
    if (kind === 'memory_upkeep' && usage.memoryUpkeepCapExceeded) {
      return { allowed: false, reason: '已达今日记忆整理频率上限' };
    }
    return { allowed: true };
  }

  ensureHomeTopic(): AssistantTopic {
    return this.repository.ensureHomeTopic();
  }

  listTopics(): AssistantTopic[] {
    return this.repository.listTopics();
  }

  getTopic(sessionId: string): AssistantTopic | null {
    return this.repository.getTopic(sessionId);
  }

  createTopic(title?: string, workspaceId?: string | null): AssistantTopic {
    const topic = this.repository.createTopic(title, workspaceId);
    this.emit({ entity: 'topic', action: 'created', id: topic.sessionId, topicId: topic.sessionId, workspaceId: topic.workspaceId ?? undefined });
    return topic;
  }

  /** 切换底座：区分本话题临时排队覆盖与助手默认底座。 */
  switchEngine(sessionId: string, scope: 'topic' | 'default', engine: AssistantEngineSpec): {
    topic?: AssistantTopic;
    profile?: AssistantProfile;
  } {
    if (scope === 'default') {
      const profile = this.updateProfile({
        defaultHarnessId: engine.harnessId,
        defaultProviderId: engine.providerId,
        defaultModelId: engine.modelId,
        defaultModelSource: engine.modelSource,
      });
      return { profile, topic: this.repository.getTopic(sessionId) ?? undefined };
    }
    const topic = this.repository.queueTopicEngine(sessionId, engine);
    this.emit({ entity: 'topic', action: 'updated', id: topic.sessionId, topicId: topic.sessionId });
    return { topic };
  }

  clearTopicEngine(sessionId: string): AssistantTopic {
    const topic = this.repository.clearTopicEngine(sessionId);
    this.emit({ entity: 'topic', action: 'updated', id: topic.sessionId, topicId: topic.sessionId });
    return topic;
  }

  promoteQueuedTopicEngine(sessionId: string): AssistantTopic | null {
    const topic = this.repository.promoteQueuedTopicEngine(sessionId);
    if (topic) {
      this.emit({ entity: 'topic', action: 'updated', id: topic.sessionId, topicId: topic.sessionId });
    }
    return topic;
  }

  listMemories(filters?: { scope?: string; query?: string; includeExpired?: boolean }): AssistantMemory[] {
    return this.repository.listMemories(filters);
  }

  searchMemoriesForContext(input: { workspaceId?: string | null; query?: string; limit?: number }): AssistantMemory[] {
    return this.repository.searchMemoriesForContext(input);
  }

  createMemory(input: AssistantMemoryCreate): AssistantMemory {
    const memory = this.repository.createMemory(input);
    this.emit({ entity: 'memory', action: 'created', id: memory.id, revision: memory.revision });
    return memory;
  }

  updateMemory(id: string, patch: AssistantMemoryPatch): AssistantMemory {
    const memory = this.repository.updateMemory(id, patch);
    this.emit({ entity: 'memory', action: 'updated', id: memory.id, revision: memory.revision });
    return memory;
  }

  deleteMemory(id: string): { id: string } {
    const result = this.repository.deleteMemory(id);
    this.emit({ entity: 'memory', action: 'deleted', id: result.id });
    return result;
  }

  listWatches(): AssistantWatch[] {
    return this.repository.listWatches();
  }

  createWatch(input: AssistantWatchCreate): { watch: AssistantWatch; duplicate: boolean } {
    const result = this.repository.createWatchIdempotent(input);
    if (!result.duplicate) {
      this.emit({ entity: 'watch', action: 'created', id: result.watch.id, revision: result.watch.revision });
    }
    return result;
  }

  updateWatch(id: string, patch: AssistantWatchPatch): AssistantWatch {
    const watch = this.repository.updateWatch(id, patch);
    this.emit({ entity: 'watch', action: 'updated', id: watch.id, revision: watch.revision });
    return watch;
  }

  deleteWatch(id: string): { id: string } {
    const result = this.repository.deleteWatch(id);
    this.emit({ entity: 'watch', action: 'deleted', id: result.id });
    return result;
  }

  /** 原子触发条件守望命中（同事务生成 execution_runs + outbox + 推进游标 + 停用）。 */
  triggerWatch(watchId: string, input: {
    occurrenceKey: string;
    summary: string;
    evidence?: Record<string, unknown>;
    newCondition?: Record<string, unknown>;
    notifyPayload?: Record<string, unknown>;
  }): AssistantWatchTriggerResult {
    const result = this.repository.triggerWatchAtomic(watchId, input);
    if (result.triggered) {
      this.emit({ entity: 'watch', action: 'triggered', id: result.watch.id, revision: result.watch.revision });
    }
    return result;
  }

  listDrafts(topicId?: string): AssistantActionDraft[] {
    return this.repository.listDrafts(topicId);
  }

  createDraft(input: AssistantDraftCreate): { draft: AssistantActionDraft; duplicate: boolean } {
    const result = this.repository.createDraft(input);
    if (!result.duplicate) {
      this.emit({ entity: 'draft', action: 'created', id: result.draft.id, topicId: result.draft.topicId ?? undefined, revision: result.draft.revision });
    }
    return result;
  }

  confirmDraft(draftId: string, input?: AssistantDraftConfirm): AssistantDraftConfirmResult {
    const result = this.repository.confirmDraftAtomic(draftId, input);
    if (!result.duplicate) {
      this.emit({ entity: 'draft', action: 'confirmed', id: result.draft.id, topicId: result.draft.topicId ?? undefined, revision: result.draft.revision });
    }
    return result;
  }

  cancelDraft(draftId: string, expectedRevision?: number): AssistantActionDraft {
    const draft = this.repository.cancelDraft(draftId, expectedRevision);
    this.emit({ entity: 'draft', action: 'cancelled', id: draft.id, topicId: draft.topicId ?? undefined, revision: draft.revision });
    return draft;
  }

  /**
   * 免打扰直接创建/启动已授权项目任务（同样强制幂等键与最新授权检查）：
   * 目标项目必须显式传入且位于 authorizedWorkspaceIds 内，permissionCap 须为 standard。
   */
  createProjectTaskDirect(input: AssistantProjectTaskCreate): AssistantDraftConfirmResult {
    const profile = this.getProfile();
    const usage = this.repository.getDailyUsageSummary();
    if (usage.exceeded && profile.budgetExceededAction === 'block_new') {
      throw new ApiError(42901, `已达今日预算上限：${usage.reasons.join('；')}`);
    }
    if (!this.repository.isWorkspaceAuthorized(input.workspaceId, profile)) {
      throw new ApiError(40301, '目标项目未获授权，请先在授权范围中启用');
    }
    if (profile.permissionCap === 'read_only') {
      throw new ApiError(40301, '当前权限上限为只读保护，无法启动项目写入任务');
    }
    // 复用同一单事务幂等闭环创建任务与执行记录。
    const { draft, duplicate } = this.repository.createDraft({
      topicId: input.topicId ?? null,
      workspaceId: input.workspaceId,
      draftKind: 'project_task',
      title: input.title,
      summary: input.description || input.title,
      payload: { description: input.description, autoStart: input.autoStart, directExecute: true },
      idempotencyKey: input.idempotencyKey,
    });
    if (duplicate && draft.status === 'confirmed') {
      return this.repository.confirmDraftAtomic(draft.id);
    }
    const result = this.repository.confirmDraftAtomic(draft.id, { workspaceId: input.workspaceId });
    this.emit({
      entity: 'draft',
      action: 'confirmed',
      id: result.draft.id,
      topicId: result.draft.topicId ?? undefined,
      workspaceId: input.workspaceId,
      revision: result.draft.revision,
    });
    return result;
  }

  /** 生成唯一幂等键辅助函数。 */
  nextIdempotencyKey(prefix: string): string {
    return `${prefix}:${randomUUID()}`;
  }
}
