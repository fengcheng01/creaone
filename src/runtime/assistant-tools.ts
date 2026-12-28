import { createHash } from 'node:crypto';
import { z } from 'zod';
import { ApiError } from '../shared/errors.ts';

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const obj = value as Record<string, unknown>;
  return `{${Object.keys(obj).sort().map(k => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(',')}}`;
}

function stableDigest(value: unknown): string {
  return createHash('sha256').update(canonicalJson(value)).digest('hex').slice(0, 24);
}
import {
  assistantCheckModeSchema,
  assistantMemoryKindSchema,
  assistantNotifyPolicySchema,
  assistantStopPolicySchema,
  assistantWatchKindSchema,
} from '../shared/personal-assistant.ts';
import { scheduleRuleSchema } from '../shared/project-control.ts';
import { isLegacyTitleCompatibleSummary } from '../storage/personal-assistant-repository.ts';
import type { PersonalAssistantService } from './personal-assistant-service.ts';

export interface AssistantToolContext {
  sessionId: string;
  turnId: string;
  /** 当前话题显式绑定的已授权项目 ID（未绑定时为 null，严禁凭文本猜项目）。 */
  workspaceId?: string | null;
  signal?: AbortSignal;
}

const emptySchema = z.object({}).strict();

const memoryProposeSchema = z.object({
  kind: assistantMemoryKindSchema.default('rule'),
  scope: z.string().trim().min(1).max(256).default('personal'),
  title: z.string().trim().min(1).max(200),
  content: z.string().trim().min(1).max(20_000),
  pinned: z.boolean().default(false),
});

const memorySearchSchema = z.object({
  query: z.string().trim().min(1).max(500),
  limit: z.number().int().min(1).max(50).default(10),
});

const watchManageSchema = z.object({
  action: z.enum(['create', 'pause', 'resume', 'delete']),
  watchId: z.string().trim().min(1).max(256).optional(),
  kind: assistantWatchKindSchema.default('watch'),
  title: z.string().trim().min(1).max(200).optional(),
  prompt: z.string().trim().min(1).max(20_000).optional(),
  workspaceId: z.string().trim().min(1).max(256).nullable().optional(),
  rule: scheduleRuleSchema.optional(),
  timezone: z.string().trim().min(1).max(80).optional(),
  /** 停止策略：未传时周期提醒/计划默认 manual（重复运行不首次即停），条件守望默认 once_on_trigger。 */
  stopPolicy: assistantStopPolicySchema.optional(),
  /** 检查模式：lightweight_probe（纯提醒或轻量探针）或 full_turn（受限只读完整检查轮次）。 */
  checkMode: assistantCheckModeSchema.optional(),
  /** 通知策略：always（每次通知）或 on_anomaly（仅异常通知）。 */
  notifyPolicy: assistantNotifyPolicySchema.optional(),
  /** 补偿策略：skip（错过周期跳过）或 latest（最多补跑一次）。 */
  catchUpPolicy: z.enum(['skip', 'latest']).optional(),
  /** 显式声明为纯定时提醒（不拉起模型，默认每次通知、重复执行）。 */
  reminderOnly: z.boolean().optional(),
  watchCondition: z.record(z.string(), z.unknown()).default({}),
  idempotencyKey: z.string().trim().min(1).max(256).optional(),
});

const projectTaskToolSchema = z.object({
  title: z.string().trim().min(1).max(256),
  description: z.string().trim().max(50_000).default(''),
  /** 目标项目必须显式传入；缺省时在多授权项目场景下自动生成待确认选项目草案，绝不盲猜首个项目。 */
  workspaceId: z.string().trim().min(1).max(256).nullable().optional(),
  idempotencyKey: z.string().trim().min(1).max(256).optional(),
  harnessId: z.string().trim().min(1).max(128).optional(),
  providerId: z.string().trim().max(256).optional(),
  modelId: z.string().trim().max(256).optional(),
  modelSource: z.enum(['default', 'native', 'creaone']).optional(),
  reasoning: z.enum(['auto', 'low', 'medium', 'high']).optional(),
});

/**
 * V2.1 个人助手极简受控工具集（彻底替代旧 bot-productivity-tools）。
 * 无 catalog / consult / delegate / 内存 Pending / 文本确认码。
 */
export class AssistantToolController {
  private readonly getService: () => PersonalAssistantService | undefined;

  constructor(getService: () => PersonalAssistantService | undefined) {
    this.getService = getService;
  }

  private service(): PersonalAssistantService {
    const svc = this.getService();
    if (!svc) throw new ApiError(40901, '个人助手服务尚未就绪，请稍后重试');
    return svc;
  }

  private assertAssistantTopic(context: AssistantToolContext) {
    context.signal?.throwIfAborted();
    const svc = this.service();
    const topic = svc.getTopic(context.sessionId);
    if (!topic) throw new ApiError(40301, '该工具仅在个人助手话题中可用');
    return { svc, topic };
  }

  proposeMemory(context: AssistantToolContext, raw: z.infer<typeof memoryProposeSchema>) {
    const input = memoryProposeSchema.parse(raw);
    const { svc, topic } = this.assertAssistantTopic(context);
    const profile = svc.getProfile();
    if (!profile.ambientMemoryEnabled) {
      return { saved: false, reason: '用户已关闭自动/隐式记忆，未写入长期记忆' };
    }
    // P1-01：严禁将跨项目请求静默改写为话题绑定项目，未绑定话题禁止写入项目范围记忆。
    if (input.scope !== 'personal') {
      if (!svc.repository.isWorkspaceAuthorized(input.scope, profile)) {
        throw new ApiError(40301, '不能为未授权项目写入记忆');
      }
      if (!topic.workspaceId) {
        throw new ApiError(40301, '当前话题未绑定项目，仅可写入 personal 个人记忆');
      }
      if (topic.workspaceId !== input.scope) {
        throw new ApiError(40301, '当前话题绑定项目与目标记忆范围不一致，已拒绝写入');
      }
    }
    const memory = svc.createMemory({
      kind: input.kind,
      scope: input.scope,
      title: input.title,
      content: input.content,
      pinned: input.pinned,
      sourceTopicId: context.sessionId,
      sourceTurnId: context.turnId,
      confidence: 1,
    });
    return { saved: true, memory };
  }

  searchMemories(context: AssistantToolContext, raw: z.infer<typeof memorySearchSchema>) {
    const input = memorySearchSchema.parse(raw);
    const { svc, topic } = this.assertAssistantTopic(context);
    // 严格隔离：仅叠加当前话题显式绑定的已授权 workspaceId，绝不根据 query 盲猜项目。
    return svc.searchMemoriesForContext({
      workspaceId: topic.workspaceId ?? context.workspaceId ?? null,
      query: input.query,
      limit: input.limit,
    });
  }

  listWatches(context: AssistantToolContext) {
    const { svc, topic } = this.assertAssistantTopic(context);
    const profile = svc.getProfile();
    // P1-01：模型工具仅可见当前话题或已授权范围内的守望，禁止暴露撤权项目守望。
    return svc.listWatches().filter(w => {
      if (w.workspaceId && !svc.repository.isWorkspaceAuthorized(w.workspaceId, profile)) return false;
      if (topic.workspaceId && w.workspaceId && w.workspaceId !== topic.workspaceId) return false;
      return true;
    });
  }

  manageWatch(context: AssistantToolContext, raw: z.infer<typeof watchManageSchema>) {
    const input = watchManageSchema.parse(raw);
    const { svc, topic } = this.assertAssistantTopic(context);
    if (input.action === 'pause' || input.action === 'resume') {
      if (!input.watchId) throw new ApiError(40001, '必须指定 watchId');
      const existing = svc.repository.getWatch(input.watchId);
      if (!existing) throw new ApiError(40401, '守望或计划不存在');
      if (existing.workspaceId && !svc.repository.isWorkspaceAuthorized(existing.workspaceId)) {
        throw new ApiError(40301, '目标守望关联项目未获授权');
      }
      if (topic.workspaceId && existing.workspaceId && existing.workspaceId !== topic.workspaceId) {
        throw new ApiError(40301, '当前话题不能修改其他项目的守望或计划');
      }
      const watch = svc.updateWatch(input.watchId, { enabled: input.action === 'resume' });
      return { applied: true, action: input.action, watch };
    }
    if (input.action === 'delete') {
      if (!input.watchId) throw new ApiError(40001, '必须指定 watchId');
      const existing = svc.repository.getWatch(input.watchId);
      if (!existing) throw new ApiError(40401, '守望或计划不存在');
      if (existing.workspaceId && !svc.repository.isWorkspaceAuthorized(existing.workspaceId)) {
        throw new ApiError(40301, '目标守望关联项目未获授权');
      }
      if (topic.workspaceId && existing.workspaceId && existing.workspaceId !== topic.workspaceId) {
        throw new ApiError(40301, '当前话题不能删除其他项目的守望或计划');
      }
      return { applied: true, action: 'delete', ...svc.deleteWatch(input.watchId) };
    }
    if (!input.title || !input.prompt || !input.rule) {
      throw new ApiError(40001, '创建守望或计划必须提供 title、prompt 与 rule');
    }
    const profile = svc.getProfile();
    const targetWorkspaceId = input.workspaceId ?? topic.workspaceId ?? null;
    const hasProbe = typeof input.watchCondition.probeType === 'string' && input.watchCondition.probeType.trim().length > 0;
    let kind = input.kind;
    let checkMode: 'lightweight_probe' | 'full_turn';
    let notifyPolicy: 'always' | 'on_anomaly';
    const watchCondition: Record<string, unknown> = { ...input.watchCondition };

    if (input.reminderOnly === true) {
      if (input.checkMode === 'full_turn' || input.notifyPolicy === 'on_anomaly') {
        throw new ApiError(40001, '纯提醒不能同时要求完整轮次检查或仅异常通知');
      }
      kind = 'periodic';
      checkMode = 'lightweight_probe';
      notifyPolicy = 'always';
      watchCondition.reminderOnly = true;
    } else if (kind === 'periodic') {
      if (input.checkMode) {
        checkMode = input.checkMode;
        if (!hasProbe && checkMode === 'lightweight_probe' && input.notifyPolicy !== 'on_anomaly') {
          notifyPolicy = 'always';
          watchCondition.reminderOnly = true;
        } else {
          notifyPolicy = input.notifyPolicy ?? 'on_anomaly';
        }
      } else if (hasProbe) {
        checkMode = 'lightweight_probe';
        notifyPolicy = input.notifyPolicy ?? 'on_anomaly';
      } else if (input.notifyPolicy === 'on_anomaly') {
        checkMode = 'full_turn';
        notifyPolicy = 'on_anomaly';
      } else {
        // 未提供探针且未要求仅异常通知的周期提醒：按纯定时提醒执行，绝不错误拉起模型。
        checkMode = 'lightweight_probe';
        notifyPolicy = 'always';
        watchCondition.reminderOnly = true;
      }
    } else {
      checkMode = input.checkMode ?? (hasProbe ? 'lightweight_probe' : 'full_turn');
      notifyPolicy = input.notifyPolicy ?? 'on_anomaly';
    }

    const stopPolicy = input.stopPolicy ?? (kind === 'periodic' ? 'manual' : 'once_on_trigger');
    const catchUpPolicy = input.catchUpPolicy ?? 'latest';

    if (checkMode === 'lightweight_probe' && !hasProbe && notifyPolicy === 'on_anomaly') {
      throw new ApiError(40001, '仅异常通知必须配置条件探针或使用完整检查（full_turn）');
    }
    if (stopPolicy === 'until_at') {
      const untilRaw = typeof watchCondition.untilAt === 'string' ? watchCondition.untilAt.trim() : '';
      if (!untilRaw || !Number.isFinite(Date.parse(untilRaw))) {
        throw new ApiError(40001, '按截止时间停用必须提供有效的 watchCondition.untilAt');
      }
    }

    // P1-05：默认幂等键覆盖完整规范化条件，同轮等价重复创建自动去重，不同条件可并存。
    const effectiveTimezone = input.timezone ?? profile.timezone;
    const defaultWatchKey = `watch:${context.turnId}:${stableDigest({
      topicId: context.sessionId,
      kind,
      title: input.title,
      prompt: input.prompt,
      workspaceId: targetWorkspaceId,
      rule: input.rule,
      timezone: effectiveTimezone,
      stopPolicy,
      checkMode,
      notifyPolicy,
      catchUpPolicy,
      watchCondition,
    })}`;
    const { watch, duplicate } = svc.createWatch({
      kind,
      title: input.title,
      prompt: input.prompt,
      workspaceId: targetWorkspaceId,
      originTopicId: context.sessionId,
      rule: input.rule,
      timezone: effectiveTimezone,
      stopPolicy,
      watchCondition,
      checkMode,
      notifyPolicy,
      catchUpPolicy,
      enabled: true,
      idempotencyKey: input.idempotencyKey ?? defaultWatchKey,
    });
    const globalPaused = !profile.proactiveEnabled;
    const activeNow = Boolean(watch.enabled && profile.proactiveEnabled);
    const notice = !watch.enabled
      ? '该守望当前处于已暂停或已结束状态，尚未运行'
      : globalPaused
        ? '已保存，尚未启用：请先在个人助手设置中开启主动提醒开关'
        : undefined;
    return {
      applied: true,
      activeNow,
      globalPaused,
      ...(notice ? { notice } : {}),
      action: 'create',
      duplicate,
      watch,
    };
  }

  requestProjectTask(context: AssistantToolContext, raw: z.infer<typeof projectTaskToolSchema>) {
    const input = projectTaskToolSchema.parse(raw);
    const { svc, topic } = this.assertAssistantTopic(context);
    const profile = svc.getProfile();
    const explicitWorkspaceId = input.workspaceId ?? topic.workspaceId ?? null;
    const isDirect = Boolean(
      explicitWorkspaceId
      && svc.repository.isWorkspaceAuthorized(explicitWorkspaceId, profile)
      && profile.permissionCap !== 'read_only',
    );
    // T03：分离面向用户的界面提示与任务执行正文；未填描述或纯空格时使用任务标题。
    const effectiveTaskPrompt = input.description.trim() ? input.description.trim() : input.title.trim();
    const buildDefaultKey = (descValue: string) => `proj:${context.turnId}:${isDirect ? 'direct' : 'confirm'}:${stableDigest({
      topicId: context.sessionId,
      workspaceId: explicitWorkspaceId,
      title: input.title,
      description: descValue,
      harnessId: input.harnessId ?? null,
      providerId: input.providerId ?? null,
      modelId: input.modelId ?? null,
      modelSource: input.modelSource ?? null,
      reasoning: input.reasoning ?? null,
    })}`;
    // P0-03/F03/G03：默认请求键同时核对新版键与仅标题旧键；命中已选项目确认的旧卡时直接返回原结果，严禁再次建待确认卡。
    const expectedDraftWsId = explicitWorkspaceId && svc.repository.isWorkspaceAuthorized(explicitWorkspaceId, profile)
      ? explicitWorkspaceId
      : null;
    const newKey = buildDefaultKey(effectiveTaskPrompt);
    let idempotencyKey = input.idempotencyKey ?? newKey;
    if (!input.idempotencyKey) {
      const legacyKey = input.description.trim() === '' ? buildDefaultKey(input.description) : newKey;
      const newKeyRecord = svc.repository.getDraftByIdempotencyKey(newKey);
      const legacyRecord = !newKeyRecord && legacyKey !== newKey
        ? svc.repository.getDraftByIdempotencyKey(legacyKey)
        : null;
      const matchedRecord = newKeyRecord ?? legacyRecord;
      const matchesCoreFields = (rec: NonNullable<typeof matchedRecord>) => (
        rec.draftKind === 'project_task'
        && (rec.topicId ?? null) === context.sessionId
        && (rec.payload.directExecute === true) === isDirect
        && rec.title === input.title
        && (typeof rec.payload.description !== 'string' || rec.payload.description.trim() === '' || rec.payload.description === effectiveTaskPrompt)
        && (rec.payload.harnessId ?? undefined) === (input.harnessId ?? undefined)
        && (rec.payload.providerId ?? undefined) === (input.providerId ?? undefined)
        && (rec.payload.modelId ?? undefined) === (input.modelId ?? undefined)
        && (rec.payload.modelSource ?? undefined) === (input.modelSource ?? undefined)
        && (rec.payload.reasoning ?? undefined) === (input.reasoning ?? undefined)
      );
      if (
        !isDirect
        && matchedRecord
        && matchedRecord.status === 'confirmed'
        && matchesCoreFields(matchedRecord)
        && (legacyRecord !== matchedRecord || isLegacyTitleCompatibleSummary(matchedRecord.summary, matchedRecord.title))
      ) {
        const hasOriginWs = Object.prototype.hasOwnProperty.call(matchedRecord.payload, '_originWorkspaceId');
        const originMatches = hasOriginWs
          ? ((matchedRecord.payload._originWorkspaceId ?? null) === expectedDraftWsId)
          : (expectedDraftWsId === null || (matchedRecord.workspaceId ?? null) === expectedDraftWsId);
        if (originMatches) {
          return {
            status: 'started',
            duplicate: true,
            draft: matchedRecord,
            taskId: matchedRecord.resultEntityKind === 'project_task' ? (matchedRecord.resultEntityId ?? undefined) : undefined,
            runId: matchedRecord.executionRunId ?? undefined,
            outboxId: matchedRecord.outboxId ?? undefined,
          };
        }
      }
      if (
        legacyRecord
        && matchesCoreFields(legacyRecord)
        && (legacyRecord.workspaceId ?? null) === expectedDraftWsId
        && isLegacyTitleCompatibleSummary(legacyRecord.summary, legacyRecord.title)
      ) {
        idempotencyKey = legacyKey;
      }
    }

    // 多授权项目且未明确指定目标时：生成持久化待确认草案供用户在卡片内显式选定，严禁盲猜第一个项目。
    if (!isDirect || !explicitWorkspaceId) {
      const { draft, duplicate } = svc.createDraft({
        topicId: context.sessionId,
        workspaceId: explicitWorkspaceId && svc.repository.isWorkspaceAuthorized(explicitWorkspaceId, profile)
          ? explicitWorkspaceId : null,
        draftKind: 'project_task',
        title: input.title,
        summary: !explicitWorkspaceId
          ? '请选择要执行的目标已授权项目（系统不会默认选第一个项目）'
          : profile.permissionCap === 'read_only'
            ? '当前权限上限为只读保护，请调整权限后再确认执行'
            : '目标项目未获授权，请先核对授权范围',
        payload: {
          description: effectiveTaskPrompt,
          ...(input.harnessId ? { harnessId: input.harnessId } : {}),
          ...(input.providerId ? { providerId: input.providerId } : {}),
          ...(input.modelId ? { modelId: input.modelId } : {}),
          ...(input.modelSource ? { modelSource: input.modelSource } : {}),
          ...(input.reasoning ? { reasoning: input.reasoning } : {}),
        },
        idempotencyKey,
      });
      return { status: 'awaiting_confirmation', duplicate, draft };
    }

    // 目标明确、已授权且为 standard 权限：直接幂等创建并启动（附撤销/停止出口，避免双重弹窗）。
    const result = svc.createProjectTaskDirect({
      workspaceId: explicitWorkspaceId,
      topicId: context.sessionId,
      title: input.title,
      description: effectiveTaskPrompt,
      idempotencyKey,
      autoStart: true,
      ...(input.harnessId ? { harnessId: input.harnessId } : {}),
      ...(input.providerId ? { providerId: input.providerId } : {}),
      ...(input.modelId ? { modelId: input.modelId } : {}),
      ...(input.modelSource ? { modelSource: input.modelSource } : {}),
      ...(input.reasoning ? { reasoning: input.reasoning } : {}),
    });
    return { status: 'started', ...result };
  }
}

export function assistantToolSpecs(
  controller: AssistantToolController,
  context: AssistantToolContext,
) {
  return {
    creaone_assistant_memory_propose: {
      description: '当用户明确表达长期偏好、规则或事实时，写入个人助手单一权威记忆表（会自动拦截密钥并支持用户撤销）。',
      schema: memoryProposeSchema,
      run: (input: z.infer<typeof memoryProposeSchema>) => controller.proposeMemory(context, input),
    },
    creaone_assistant_memory_search: {
      description: '按关键词检索当前个人助手记忆（仅包含 personal 与当前话题已绑定的授权项目）。',
      schema: memorySearchSchema,
      run: (input: z.infer<typeof memorySearchSchema>) => controller.searchMemories(context, input),
    },
    creaone_assistant_watches: {
      description: '列出当前已保存的条件守望与周期检查计划。',
      schema: emptySchema,
      run: () => controller.listWatches(context),
    },
    creaone_assistant_watch_manage: {
      description: '创建、暂停、恢复或删除提醒/守望/周期检查。纯重复提醒传 reminderOnly:true 或 kind:"periodic"（不拉模型、默认 manual+always）；条件守望传 kind:"watch" 与 watchCondition.probeType（默认 once_on_trigger+on_anomaly）；需要模型实际检查时传 checkMode:"full_turn" 并明确 notifyPolicy（"on_anomaly" 仅异常通知，"always" 每次通知）。',
      schema: watchManageSchema,
      run: (input: z.infer<typeof watchManageSchema>) => controller.manageWatch(context, input),
    },
    creaone_assistant_project_task: {
      description: '向已授权项目直接交办工程任务。目标明确且已授权时直接幂等启动；目标不明或权限不足时生成持久化待确认草案供用户在卡片内选定。',
      schema: projectTaskToolSchema,
      run: (input: z.infer<typeof projectTaskToolSchema>) => controller.requestProjectTask(context, input),
    },
  };
}
