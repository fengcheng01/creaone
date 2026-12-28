import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { isAbsolute, relative, resolve } from 'node:path';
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
import { nextScheduleDue } from '../shared/project-control.ts';
import type { Store } from '../storage/db.ts';
import { detectGitRepo, git } from '../storage/git-checkpoints.ts';
import { PersonalAssistantRepository } from '../storage/personal-assistant-repository.ts';

/** 条件探针或检查轮次的结构化输出。 */
export interface WatchProbeOutcome {
  matched: boolean;
  anomaly?: boolean;
  summary: string;
  evidence?: Record<string, unknown>;
  newCondition?: Record<string, unknown>;
  usage?: {
    inputTokens?: number;
    outputTokens?: number;
    calls?: number;
    durationMs?: number;
    costUsd?: number | null;
  };
}

export interface WatchCancelledRunRef {
  runId: string;
  taskId: string | null;
  sessionId: string | null;
  queueItemId: string | null;
}

export interface PersonalAssistantServiceOptions {
  store: Store;
  /** 可选时钟注入（默认系统时钟），便于假时钟精准测试调度/补偿/跨日重置。 */
  now?: () => Date;
  /** 停机中止信号。 */
  signal?: AbortSignal;
  /** 全局 SSE 轻量通知广播（仅携带实体 ID 与动作，不含正文或密钥）。 */
  broadcast?: (payload: AssistantUpdatedPayload) => void;
  /** 产生新的 execution_outbox（守望通知或交办任务）后立即唤醒投递服务。 */
  onOutboxCreated?: () => void;
  /** 撤销授权后联动失效内存缓存、通知路由层并清理助手已排队队列项。 */
  onWorkspaceRevoked?: (
    workspaceIds: string[],
    detail: { clearedBindingSessionIds: string[]; cancelledRuns: WatchCancelledRunRef[] },
  ) => void;
  /** 可选自定义轻量条件探针（缺省使用内置文件/Git/HTTP/任务状态探针）。 */
  probeRunner?: (
    watch: AssistantWatch,
    ctx: { now: Date; scheduledFor: string; workspaceRootPath: string | null },
  ) => Promise<WatchProbeOutcome>;
  /** 可选 full_turn 检查执行器（供 checkMode === 'full_turn' 使用）。 */
  fullTurnRunner?: (
    watch: AssistantWatch,
    ctx: { now: Date; scheduledFor: string; workspaceRootPath: string | null },
  ) => Promise<WatchProbeOutcome>;
}

/** 安全解析守望目标文件路径：工作区内禁止 .. 越界。 */
function resolveProbeFilePath(rawPath: string, workspaceRootPath: string | null): string | null {
  const trimmed = rawPath.trim();
  if (!trimmed) return null;
  if (isAbsolute(trimmed)) return trimmed;
  if (!workspaceRootPath) return null;
  const full = resolve(workspaceRootPath, trimmed);
  const rel = relative(workspaceRootPath, full);
  if (rel.startsWith('..') || isAbsolute(rel)) return null;
  return full;
}

/** 安全读取嵌套 JSON 路径（如 "data.version"）。 */
function readJsonPath(value: unknown, path: string): unknown {
  let cursor = value;
  for (const part of path.split('.').map(s => s.trim()).filter(Boolean)) {
    if (!cursor || typeof cursor !== 'object' || !(part in cursor)) return undefined;
    cursor = (cursor as Record<string, unknown>)[part];
  }
  return cursor;
}

/**
 * V2.1 全局唯一长期个人助手领域服务。
 * 统一负责免打扰分级执行、单事务幂等确认、预算/频率门禁、
 * 真实守望/周期调度与条件探针、原子通知投递、记忆整理与授权撤销联动。
 */
export class PersonalAssistantService {
  readonly store: Store;
  readonly repository: PersonalAssistantRepository;
  private readonly now: () => Date;
  private readonly signal?: AbortSignal;
  private readonly broadcast?: (payload: AssistantUpdatedPayload) => void;
  private readonly onOutboxCreated?: () => void;
  private readonly onWorkspaceRevoked?: PersonalAssistantServiceOptions['onWorkspaceRevoked'];
  private readonly probeRunner?: PersonalAssistantServiceOptions['probeRunner'];
  private readonly fullTurnRunner?: PersonalAssistantServiceOptions['fullTurnRunner'];
  private timer?: ReturnType<typeof setTimeout>;
  private ticking = false;
  private tickAgain = false;
  private disposed = false;

  constructor(options: PersonalAssistantServiceOptions) {
    this.store = options.store;
    this.repository = new PersonalAssistantRepository(options.store);
    this.now = options.now ?? (() => new Date());
    this.signal = options.signal;
    this.broadcast = options.broadcast;
    this.onOutboxCreated = options.onOutboxCreated;
    this.onWorkspaceRevoked = options.onWorkspaceRevoked;
    this.probeRunner = options.probeRunner;
    this.fullTurnRunner = options.fullTurnRunner;
  }

  private emit(payload: Omit<AssistantUpdatedPayload, 'at'>) {
    this.broadcast?.({ ...payload, at: this.now().toISOString() });
  }

  /** 启动守望与周期调度器：立即扫描一次到期项并安排下次唤醒。 */
  async start(): Promise<void> {
    if (this.disposed || this.signal?.aborted) return;
    await this.tickWatches();
    this.reschedule();
  }

  /** 停止调度定时器并阻止后续触发。 */
  dispose(): void {
    this.disposed = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
  }

  /** 根据库内最早到期守望重排定时器。 */
  reschedule(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    if (this.disposed || this.signal?.aborted) return;
    const nextDue = this.repository.nextWatchDueAt();
    if (!nextDue) return;
    const dueMs = Date.parse(nextDue);
    if (!Number.isFinite(dueMs)) return;
    const waitMs = Math.max(50, Math.min(60_000, dueMs - this.now().getTime()));
    this.timer = setTimeout(() => {
      this.timer = undefined;
      if (this.disposed || this.signal?.aborted) return;
      void this.tickWatches()
        .catch(() => {})
        .finally(() => this.reschedule());
    }, waitMs);
    this.timer.unref?.();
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
      this.onWorkspaceRevoked?.(result.revokedWorkspaceIds, {
        clearedBindingSessionIds: invalidated.clearedBindingSessionIds,
        cancelledRuns: invalidated.cancelledRuns,
      });
      this.emit({
        entity: 'profile',
        action: 'revoked',
        id: result.profile.id,
        revision: result.profile.revision,
      });
      this.reschedule();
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
    return this.repository.getDailyUsageSummary(date ?? this.now());
  }

  /** 判断当前预算与频率上限是否允许启动主动守望、周期检查或记忆整理。 */
  canRunProactive(
    kind: 'watch' | 'proactive' | 'memory_upkeep' = 'watch',
    date?: Date,
  ): { allowed: boolean; reason?: string } {
    const usage = this.repository.getDailyUsageSummary(date ?? this.now());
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

  /**
   * 消费运行时真实 `task_usage` 事件流，仅将个人助手话题、守望和助手交办任务的用量写入 `assistant_usage_turns`。
   * 普通项目会话与普通项目任务绝不混入助手预算统计。
   */
  observeTaskUsage(data: unknown): { recorded: boolean; kind?: 'chat' | 'watch' | 'proactive'; exceeded?: boolean } {
    if (!data || typeof data !== 'object') return { recorded: false };
    const payload = data as Record<string, unknown>;
    const sessionId = typeof payload.sessionId === 'string' ? payload.sessionId : '';
    const turnId = typeof payload.turnId === 'string' ? payload.turnId : '';
    if (!sessionId || !turnId) return { recorded: false };

    let kind: 'chat' | 'watch' | 'proactive' | undefined;
    if (this.repository.getTopic(sessionId)) {
      kind = 'chat';
    } else {
      const runRow = this.store.get<{ trigger: string }>(
        'SELECT trigger FROM execution_runs WHERE turn_id=? ORDER BY created_at DESC LIMIT 1',
        turnId,
      );
      if (runRow?.trigger === 'watch') kind = 'watch';
      else if (runRow?.trigger === 'assistant') kind = 'proactive';
    }
    if (!kind) return { recorded: false };

    const usage = {
      calls: typeof payload.calls === 'number' && Number.isFinite(payload.calls) ? payload.calls : 0,
      inputTokens: typeof payload.inputTokens === 'number' && Number.isFinite(payload.inputTokens) ? payload.inputTokens : 0,
      outputTokens: typeof payload.outputTokens === 'number' && Number.isFinite(payload.outputTokens) ? payload.outputTokens : 0,
      durationMs: typeof payload.elapsedMs === 'number' && Number.isFinite(payload.elapsedMs) ? payload.elapsedMs : 0,
      ...(typeof payload.costUsd === 'number' && Number.isFinite(payload.costUsd) ? { costUsd: payload.costUsd } : {}),
    };
    const revision = typeof payload.revision === 'number' && Number.isFinite(payload.revision) ? payload.revision : 1;
    this.repository.recordUsageTurn({ sessionId, turnId, kind, usage, revision }, this.now());
    const summary = this.repository.getDailyUsageSummary(this.now());
    return { recorded: true, kind, exceeded: summary.exceeded };
  }

  /** 执行一次受预算与频率上限管控的记忆整理（真实清理过期与冗余记忆并记账）。 */
  runMemoryUpkeep(): {
    ran: boolean;
    reason?: string;
    expiredDeleted?: number;
    deduplicated?: number;
  } {
    const profile = this.getProfile();
    if (!profile.memoryUpkeepEnabled) {
      return { ran: false, reason: '记忆自动整理已停用' };
    }
    const now = this.now();
    const gate = this.canRunProactive('memory_upkeep', now);
    if (!gate.allowed) {
      return { ran: false, reason: gate.reason };
    }
    const startedAt = Date.now();
    const result = this.repository.runMemoryUpkeepAtomic(now);
    const durationMs = Math.max(0, Date.now() - startedAt);
    const home = this.ensureHomeTopic();
    this.repository.recordUsageTurn({
      sessionId: home.sessionId,
      turnId: `upkeep:${randomUUID()}`,
      kind: 'memory_upkeep',
      usage: { calls: 1, durationMs },
    }, now);
    if (result.expiredDeleted > 0 || result.deduplicated > 0) {
      this.emit({ entity: 'memory', action: 'updated', id: 'upkeep' });
    }
    return { ran: true, ...result };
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
    this.emit({
      entity: 'topic',
      action: 'created',
      id: topic.sessionId,
      topicId: topic.sessionId,
      workspaceId: topic.workspaceId ?? undefined,
    });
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
    const result = this.repository.createWatchIdempotent(input, this.now());
    if (!result.duplicate) {
      this.emit({ entity: 'watch', action: 'created', id: result.watch.id, revision: result.watch.revision });
      this.reschedule();
    }
    return result;
  }

  updateWatch(id: string, patch: AssistantWatchPatch): AssistantWatch {
    const watch = this.repository.updateWatch(id, patch, this.now());
    this.emit({ entity: 'watch', action: 'updated', id: watch.id, revision: watch.revision });
    this.reschedule();
    return watch;
  }

  deleteWatch(id: string): { id: string } {
    const result = this.repository.deleteWatch(id);
    this.emit({ entity: 'watch', action: 'deleted', id: result.id });
    this.reschedule();
    return result;
  }

  /** 原子触发条件守望命中（同事务生成 execution_runs + outbox + 推进游标 + 停用）。 */
  triggerWatch(watchId: string, input: {
    occurrenceKey: string;
    scheduledFor?: string;
    summary: string;
    evidence?: Record<string, unknown>;
    newCondition?: Record<string, unknown>;
    notifyPayload?: Record<string, unknown>;
  }): AssistantWatchTriggerResult {
    const result = this.repository.triggerWatchAtomic(watchId, input, this.now());
    if (result.triggered) {
      this.emit({ entity: 'watch', action: 'triggered', id: result.watch.id, revision: result.watch.revision });
      this.onOutboxCreated?.();
    }
    this.reschedule();
    return result;
  }

  /** 执行内置真实条件探针或周期提醒检查。 */
  private async evaluateWatch(
    watch: AssistantWatch,
    ctx: { now: Date; scheduledFor: string; workspaceRootPath: string | null },
  ): Promise<WatchProbeOutcome> {
    if (watch.checkMode === 'full_turn' && this.fullTurnRunner) {
      return this.fullTurnRunner(watch, ctx);
    }
    if (this.probeRunner) {
      return this.probeRunner(watch, ctx);
    }
    const condition = watch.watchCondition ?? {};
    const probeType = typeof condition.probeType === 'string' ? condition.probeType : '';

    // 纯周期提醒（未配置条件探针）：按计划时间生成提醒结论。
    if (!probeType && watch.kind === 'periodic') {
      return {
        matched: true,
        anomaly: true,
        summary: watch.prompt,
        evidence: { kind: 'periodic', scheduledFor: ctx.scheduledFor },
      };
    }

    // 文件存在探针。
    if (probeType === 'file_exists') {
      const target = typeof condition.path === 'string' ? condition.path : '';
      const resolved = resolveProbeFilePath(target, ctx.workspaceRootPath);
      if (!resolved) {
        return { matched: false, summary: '文件探针路径无效或越出授权项目目录' };
      }
      const exists = existsSync(resolved);
      return {
        matched: exists,
        anomaly: exists,
        summary: exists ? `检测到目标文件已出现：${target}` : `目标文件尚未出现：${target}`,
        evidence: { probeType, path: target, exists },
      };
    }

    // 文件内容匹配探针。
    if (probeType === 'file_contains') {
      const target = typeof condition.path === 'string' ? condition.path : '';
      const needle = typeof condition.pattern === 'string' ? condition.pattern : '';
      const resolved = resolveProbeFilePath(target, ctx.workspaceRootPath);
      if (!resolved || !needle) {
        return { matched: false, summary: '文件内容探针参数不完整或路径越界' };
      }
      if (!existsSync(resolved)) {
        return { matched: false, summary: `目标文件不存在：${target}` };
      }
      const content = readFileSync(resolved, 'utf8');
      const matched = condition.isRegex === true
        ? new RegExp(needle, 'u').test(content)
        : content.includes(needle);
      return {
        matched,
        anomaly: matched,
        summary: matched ? `文件 ${target} 已命中条件「${needle}」` : `文件 ${target} 尚未命中条件`,
        evidence: { probeType, path: target, pattern: needle, matched },
      };
    }

    // 文件修改时间变化探针。
    if (probeType === 'file_mtime') {
      const target = typeof condition.path === 'string' ? condition.path : '';
      const resolved = resolveProbeFilePath(target, ctx.workspaceRootPath);
      if (!resolved || !existsSync(resolved)) {
        return { matched: false, summary: `目标文件不存在或路径越界：${target}` };
      }
      const mtimeMs = Math.floor(statSync(resolved).mtimeMs);
      const baseline = typeof condition.baselineMtimeMs === 'number' ? condition.baselineMtimeMs : null;
      if (baseline === null) {
        // 首次记录基线，不误报。
        return {
          matched: false,
          summary: `已建立文件修改时间基线：${target}`,
          newCondition: { ...condition, baselineMtimeMs: mtimeMs },
        };
      }
      const changed = mtimeMs > baseline;
      return {
        matched: changed,
        anomaly: changed,
        summary: changed ? `检测到文件 ${target} 已更新` : `文件 ${target} 未发生变化`,
        evidence: { probeType, path: target, baselineMtimeMs: baseline, mtimeMs },
        newCondition: changed ? { ...condition, baselineMtimeMs: mtimeMs } : undefined,
      };
    }

    // Git 分支/HEAD 变化探针。
    if (probeType === 'git_head') {
      if (!ctx.workspaceRootPath) {
        return { matched: false, summary: 'Git 探针缺少授权项目根目录' };
      }
      const repo = detectGitRepo(ctx.workspaceRootPath);
      if (!repo) return { matched: false, summary: '目标目录不是有效的 Git 仓库' };
      const ref = typeof condition.ref === 'string' && condition.ref.trim() ? condition.ref.trim() : 'HEAD';
      const sha = (await git(repo, ['rev-parse', '--verify', ref])).toString('utf8').trim();
      const lastSha = typeof condition.lastSha === 'string' ? condition.lastSha : null;
      if (!lastSha) {
        return {
          matched: false,
          summary: `已记录 ${ref} 基线提交 ${sha.slice(0, 8)}`,
          newCondition: { ...condition, lastSha: sha },
        };
      }
      const changed = sha !== lastSha;
      return {
        matched: changed,
        anomaly: changed,
        summary: changed ? `检测到 ${ref} 提交更新：${lastSha.slice(0, 8)} → ${sha.slice(0, 8)}` : `${ref} 无新提交`,
        evidence: { probeType, ref, previousSha: lastSha, sha },
        newCondition: changed ? { ...condition, lastSha: sha } : undefined,
      };
    }

    // Git Tag 变化探针（按版本号倒序并支持 knownTags 集合，避免同秒创建的轻量标签排序并列）。
    if (probeType === 'git_tag') {
      if (!ctx.workspaceRootPath) {
        return { matched: false, summary: 'Git Tag 探针缺少授权项目根目录' };
      }
      const repo = detectGitRepo(ctx.workspaceRootPath);
      if (!repo) return { matched: false, summary: '目标目录不是有效的 Git 仓库' };
      const rawTags = (await git(repo, ['tag', '--sort=-creatordate', '--sort=-v:refname'])).toString('utf8').trim();
      const tags = rawTags ? rawTags.split(/\r?\n/u).map(t => t.trim()).filter(Boolean) : [];
      const latestTag = tags[0] ?? '';
      const lastTag = typeof condition.lastTag === 'string' ? condition.lastTag : null;
      const knownTags = Array.isArray(condition.knownTags)
        ? condition.knownTags.filter((t): t is string => typeof t === 'string')
        : (lastTag ? [lastTag] : null);
      if (knownTags === null) {
        return {
          matched: false,
          summary: latestTag ? `已记录最新标签 ${latestTag}` : '暂无标签，已建立空基线',
          newCondition: { ...condition, lastTag: latestTag, knownTags: tags },
        };
      }
      const knownSet = new Set(knownTags);
      const newTags = tags.filter(t => !knownSet.has(t));
      const changed = newTags.length > 0;
      return {
        matched: changed,
        anomaly: changed,
        summary: changed ? `检测到新发布标签：${newTags.join(', ')}` : '暂无新发布标签',
        evidence: { probeType, previousTag: lastTag, latestTag: newTags[0] ?? latestTag, newTags },
        newCondition: changed ? { ...condition, lastTag: newTags[0] ?? latestTag, knownTags: tags } : undefined,
      };
    }

    // HTTP 状态码 / JSON 字段探针。
    if (probeType === 'http_status' || probeType === 'http_json') {
      const url = typeof condition.url === 'string' ? condition.url.trim() : '';
      if (!/^https?:\/\//iu.test(url)) {
        return { matched: false, summary: 'HTTP 探针 URL 无效' };
      }
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), Math.min(15_000, Number(condition.timeoutMs ?? 8_000)));
      try {
        const res = await fetch(url, { signal: controller.signal });
        if (probeType === 'http_status') {
          const expected = typeof condition.expectedStatus === 'number' ? condition.expectedStatus : 200;
          const matched = condition.matchOnMismatch === true ? res.status !== expected : res.status === expected;
          return {
            matched,
            anomaly: matched,
            summary: matched ? `接口 ${url} 返回状态 ${res.status}（符合守望条件）` : `接口 ${url} 状态 ${res.status}`,
            evidence: { probeType, url, status: res.status, expectedStatus: expected },
          };
        }
        const body = await res.json();
        const jsonPath = typeof condition.jsonPath === 'string' ? condition.jsonPath : '';
        const actual = jsonPath ? readJsonPath(body, jsonPath) : body;
        const expected = condition.expectedValue;
        const matched = expected !== undefined
          ? actual === expected
          : Boolean(actual);
        return {
          matched,
          anomaly: matched,
          summary: matched ? `接口 ${url} 字段 ${jsonPath || '$'} 命中条件` : `接口 ${url} 字段未命中条件`,
          evidence: { probeType, url, jsonPath, actual, expected },
        };
      } finally {
        clearTimeout(timeout);
      }
    }

    // 项目任务状态探针。
    if (probeType === 'workspace_task_status') {
      const taskId = typeof condition.taskId === 'string' ? condition.taskId : '';
      const statuses = Array.isArray(condition.statuses)
        ? condition.statuses.filter((s): s is string => typeof s === 'string')
        : ['done', 'failed', 'pending_acceptance'];
      if (!taskId) return { matched: false, summary: '任务状态探针缺少 taskId' };
      const row = this.store.get<{ status: string; title: string; workspaceId: string }>(
        'SELECT status, title, workspace_id AS workspaceId FROM project_tasks WHERE id=? LIMIT 1',
        taskId,
      );
      if (!row) return { matched: false, summary: `任务不存在：${taskId}` };
      if (watch.workspaceId && row.workspaceId !== watch.workspaceId) {
        return { matched: false, summary: '目标任务不属于守望绑定项目' };
      }
      const matched = statuses.includes(row.status);
      return {
        matched,
        anomaly: matched,
        summary: matched ? `任务「${row.title}」已进入状态：${row.status}` : `任务「${row.title}」当前状态：${row.status}`,
        evidence: { probeType, taskId, status: row.status, expectedStatuses: statuses },
      };
    }

    return {
      matched: false,
      summary: probeType ? `不支持的探针类型：${probeType}` : '守望尚未配置可执行的条件探针',
    };
  }

  /**
   * 到期守望/周期计划调度主循环：
   * 处理截止停用、授权撤销、主动开关、补偿策略（skip/latest 最多 1 次）、
   * 预算与频率门禁、重启幂等防重、探针执行、真实用量记账及原子通知入队。
   */
  async tickWatches(): Promise<{ checked: number; triggered: number; skipped: number }> {
    if (this.disposed || this.signal?.aborted) {
      return { checked: 0, triggered: 0, skipped: 0 };
    }
    if (this.ticking) {
      this.tickAgain = true;
      return { checked: 0, triggered: 0, skipped: 0 };
    }
    this.ticking = true;
    let checked = 0;
    let triggered = 0;
    let skipped = 0;
    try {
      do {
        this.tickAgain = false;
        const now = this.now();
        const due = this.repository.dueWatches(now.toISOString());
        for (const watch of due) {
          if (this.disposed || this.signal?.aborted) break;
          checked += 1;
          const scheduledFor = watch.nextDueAt ?? now.toISOString();
          const occurrenceKey = `watch:${watch.id}:${scheduledFor}:gen${watch.cursorGeneration}`;
          const nextFutureDue = nextScheduleDue(watch.rule, watch.timezone, now);

          // 1. until_at 到期自动停用。
          if (watch.stopPolicy === 'until_at') {
            const untilRaw = typeof watch.watchCondition.untilAt === 'string' ? watch.watchCondition.untilAt : '';
            const untilMs = untilRaw ? Date.parse(untilRaw) : NaN;
            if (Number.isFinite(untilMs) && now.getTime() >= untilMs) {
              const updated = this.repository.advanceWatchAfterCheck(watch.id, {
                expectedRevision: watch.revision,
                enabled: false,
                nextDueAt: null,
                lastResult: { at: now.toISOString(), status: 'expired', summary: '已达截止时间，守望已自动停用' },
                nowDate: now,
              });
              this.emit({ entity: 'watch', action: 'updated', id: updated.id, revision: updated.revision });
              skipped += 1;
              continue;
            }
          }

          // 2. 实时复核授权：撤销后立即停用并记录 skipped。
          if (watch.workspaceId && !this.repository.isWorkspaceAuthorized(watch.workspaceId)) {
            const updated = this.repository.advanceWatchAfterCheck(watch.id, {
              expectedRevision: watch.revision,
              enabled: false,
              nextDueAt: null,
              lastResult: { at: now.toISOString(), status: 'revoked', summary: '项目授权已撤销，已自动暂停' },
              nowDate: now,
              skipRun: { occurrenceKey, scheduledFor, reason: 'workspace_authorization_revoked' },
            });
            this.emit({ entity: 'watch', action: 'updated', id: updated.id, revision: updated.revision });
            skipped += 1;
            continue;
          }

          // 3. 主动开关关闭：推进到未来避免空转。
          const profile = this.getProfile();
          if (!profile.proactiveEnabled) {
            this.repository.advanceWatchAfterCheck(watch.id, {
              expectedRevision: watch.revision,
              nextDueAt: nextFutureDue,
              lastResult: { at: now.toISOString(), status: 'paused_global', summary: '全局主动提醒已暂停' },
              nowDate: now,
            });
            skipped += 1;
            continue;
          }

          // 4. 补偿策略：skip 跨周期直接跳过；latest 最多补跑 1 次并推进到未来。
          const nextAfterScheduled = nextScheduleDue(watch.rule, watch.timezone, new Date(scheduledFor));
          const missedMultiple = Boolean(nextAfterScheduled && Date.parse(nextAfterScheduled) <= now.getTime());
          if (watch.catchUpPolicy === 'skip' && missedMultiple) {
            this.repository.advanceWatchAfterCheck(watch.id, {
              expectedRevision: watch.revision,
              nextDueAt: nextFutureDue,
              lastResult: { at: now.toISOString(), status: 'skipped_catchup', summary: '错过多个周期，按策略跳过补跑' },
              nowDate: now,
              skipRun: { occurrenceKey, scheduledFor, reason: 'catch_up_skip' },
            });
            skipped += 1;
            continue;
          }

          // 5. 重启幂等检查：相同 occurrenceKey 若已触发过则仅推进 next_due_at，绝不重复触发或重复通知。
          const existingRun = this.store.get<{ id: string }>(
            'SELECT id FROM execution_runs WHERE idempotency_key=? LIMIT 1',
            occurrenceKey,
          );
          if (existingRun) {
            const shouldStop = watch.stopPolicy === 'once_on_trigger';
            this.repository.advanceWatchAfterCheck(watch.id, {
              expectedRevision: watch.revision,
              enabled: shouldStop ? false : watch.enabled,
              nextDueAt: shouldStop ? null : nextFutureDue,
              lastResult: { at: now.toISOString(), status: 'deduplicated', runId: existingRun.id },
              nowDate: now,
            });
            skipped += 1;
            continue;
          }

          // 6. 预算与频率门禁检查。
          const gate = this.canRunProactive('watch', now);
          if (!gate.allowed) {
            this.repository.advanceWatchAfterCheck(watch.id, {
              expectedRevision: watch.revision,
              nextDueAt: nextFutureDue,
              lastResult: { at: now.toISOString(), status: 'budget_blocked', summary: gate.reason ?? '预算或频率受限' },
              nowDate: now,
              skipRun: { occurrenceKey, scheduledFor, reason: gate.reason ?? 'budget_blocked' },
            });
            skipped += 1;
            continue;
          }

          // 7. 执行真实探针或受限检查轮次，并记录真实耗时与调用次数。
          const wsRow = watch.workspaceId
            ? this.store.get<{ rootPath: string | null }>('SELECT root_path AS rootPath FROM workspaces WHERE id=? LIMIT 1', watch.workspaceId)
            : undefined;
          const startedAt = Date.now();
          let outcome: WatchProbeOutcome;
          try {
            outcome = await this.evaluateWatch(watch, {
              now,
              scheduledFor,
              workspaceRootPath: wsRow?.rootPath ?? null,
            });
          } catch (error) {
            outcome = {
              matched: false,
              summary: `探针执行异常：${error instanceof Error ? error.message : String(error)}`,
            };
          }
          const durationMs = Math.max(0, Date.now() - startedAt);
          const usageTopicId = watch.originTopicId ?? this.ensureHomeTopic().sessionId;
          this.repository.recordUsageTurn({
            sessionId: usageTopicId,
            turnId: occurrenceKey,
            kind: 'watch',
            usage: {
              calls: outcome.usage?.calls ?? 1,
              inputTokens: outcome.usage?.inputTokens ?? 0,
              outputTokens: outcome.usage?.outputTokens ?? 0,
              durationMs: outcome.usage?.durationMs ?? durationMs,
              ...(outcome.usage?.costUsd !== undefined ? { costUsd: outcome.usage.costUsd } : {}),
            },
          }, now);

          // 8. 命中判定与原子通知落库（或未命中推进游标与基线）。
          const shouldNotify = outcome.matched && (
            watch.notifyPolicy === 'always'
            || outcome.anomaly === true
            || watch.kind === 'watch'
          );
          if (shouldNotify) {
            const res = this.repository.triggerWatchAtomic(watch.id, {
              occurrenceKey,
              scheduledFor,
              summary: outcome.summary,
              evidence: outcome.evidence,
              newCondition: outcome.newCondition,
            }, now);
            if (res.triggered) {
              triggered += 1;
              this.emit({ entity: 'watch', action: 'triggered', id: res.watch.id, revision: res.watch.revision });
              this.onOutboxCreated?.();
            } else {
              skipped += 1;
            }
          } else {
            const untilRaw = typeof watch.watchCondition.untilAt === 'string' ? watch.watchCondition.untilAt : '';
            const untilMs = untilRaw ? Date.parse(untilRaw) : NaN;
            const pastUntil = watch.stopPolicy === 'until_at' && Number.isFinite(untilMs)
              && (now.getTime() >= untilMs || (nextFutureDue ? Date.parse(nextFutureDue) > untilMs : true));
            const updated = this.repository.advanceWatchAfterCheck(watch.id, {
              expectedRevision: watch.revision,
              enabled: pastUntil ? false : watch.enabled,
              nextDueAt: pastUntil ? null : nextFutureDue,
              newCondition: outcome.newCondition,
              lastResult: {
                at: now.toISOString(),
                status: 'checked',
                matched: outcome.matched,
                summary: outcome.summary,
                evidence: outcome.evidence ?? null,
              },
              nowDate: now,
            });
            this.emit({ entity: 'watch', action: 'updated', id: updated.id, revision: updated.revision });
          }
        }
      } while (this.tickAgain && !this.disposed && !this.signal?.aborted);
    } finally {
      this.ticking = false;
    }
    return { checked, triggered, skipped };
  }

  listDrafts(topicId?: string): AssistantActionDraft[] {
    return this.repository.listDrafts(topicId);
  }

  createDraft(input: AssistantDraftCreate): { draft: AssistantActionDraft; duplicate: boolean } {
    const result = this.repository.createDraft(input);
    if (!result.duplicate) {
      this.emit({
        entity: 'draft',
        action: 'created',
        id: result.draft.id,
        topicId: result.draft.topicId ?? undefined,
        revision: result.draft.revision,
      });
    }
    return result;
  }

  confirmDraft(draftId: string, input?: AssistantDraftConfirm): AssistantDraftConfirmResult {
    const result = this.repository.confirmDraftAtomic(draftId, input);
    if (!result.duplicate) {
      this.emit({
        entity: 'draft',
        action: 'confirmed',
        id: result.draft.id,
        topicId: result.draft.topicId ?? undefined,
        revision: result.draft.revision,
      });
      if (result.outboxId) this.onOutboxCreated?.();
      if (result.watch) this.reschedule();
    }
    return result;
  }

  cancelDraft(draftId: string, expectedRevision?: number): AssistantActionDraft {
    const draft = this.repository.cancelDraft(draftId, expectedRevision);
    this.emit({
      entity: 'draft',
      action: 'cancelled',
      id: draft.id,
      topicId: draft.topicId ?? undefined,
      revision: draft.revision,
    });
    return draft;
  }

  /**
   * 免打扰直接创建/启动已授权项目任务（同样强制幂等键、预算门禁与最新授权检查）：
   * 目标项目必须显式传入且位于 authorizedWorkspaceIds 内，permissionCap 须为 standard。
   */
  createProjectTaskDirect(input: AssistantProjectTaskCreate): AssistantDraftConfirmResult {
    const profile = this.getProfile();
    const usage = this.repository.getDailyUsageSummary(this.now());
    if (usage.exceeded && profile.budgetExceededAction === 'block_new') {
      throw new ApiError(42901, `已达今日预算上限：${usage.reasons.join('；')}`);
    }
    if (!this.repository.isWorkspaceAuthorized(input.workspaceId, profile)) {
      throw new ApiError(40301, '目标项目未获授权，请先在授权范围中启用');
    }
    if (profile.permissionCap === 'read_only') {
      throw new ApiError(40301, '当前权限上限为只读保护，无法启动项目写入任务');
    }
    // 复用同一单事务幂等闭环创建任务与执行记录（独立项目执行会话在派发时创建）。
    const { draft, duplicate } = this.repository.createDraft({
      topicId: input.topicId ?? null,
      workspaceId: input.workspaceId,
      draftKind: 'project_task',
      title: input.title,
      summary: input.description || input.title,
      payload: {
        description: input.description,
        autoStart: input.autoStart,
        directExecute: true,
        ...(input.harnessId ? { harnessId: input.harnessId } : {}),
        ...(input.providerId ? { providerId: input.providerId } : {}),
        ...(input.modelId ? { modelId: input.modelId } : {}),
        ...(input.modelSource ? { modelSource: input.modelSource } : {}),
        ...(input.reasoning ? { reasoning: input.reasoning } : {}),
      },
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
    if (result.outboxId) this.onOutboxCreated?.();
    return result;
  }

  /** 生成唯一幂等键辅助函数。 */
  nextIdempotencyKey(prefix: string): string {
    return `${prefix}:${randomUUID()}`;
  }
}
