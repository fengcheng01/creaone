import { createHash } from 'node:crypto';
import { z } from 'zod';
import { ApiError } from '../shared/errors.ts';
import {
  computeProjectTaskAutoDigest,
  enumerateProjectTaskEquivalentDigests,
  normalizeOptionalText,
} from '../storage/personal-assistant-repository.ts';

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const obj = value as Record<string, unknown>;
  return `{${Object.keys(obj).sort().map(k => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(',')}}`;
}

function stableDigest(value: unknown): string {
  return createHash('sha256').update(canonicalJson(value)).digest('hex').slice(0, 24);
}

function describeScheduleRule(rule: z.infer<typeof scheduleRuleSchema>): string {
  switch (rule.scheduleType) {
    case 'daily':
      return `每天 ${rule.time}`;
    case 'weekdays':
      return `工作日 ${rule.time}`;
    case 'weekly':
      return `每周 ${rule.weekdays.join('、')} ${rule.time}`;
    case 'once':
      return `单次 ${rule.runAt}`;
    case 'interval':
      return `每 ${rule.everyMinutes} 分钟`;
  }
}
import {
  assistantCheckModeSchema,
  assistantMemoryKindSchema,
  assistantNotifyPolicySchema,
  assistantStopPolicySchema,
  assistantWatchKindSchema,
} from '../shared/personal-assistant.ts';
import { scheduleRuleSchema } from '../shared/project-control.ts';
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
  acceptanceCriteria: z.array(z.string().trim().min(1).max(2_000)).max(50).default([]),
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
    const rule = input.rule ?? { scheduleType: 'daily' as const, time: '09:00' };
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
    const watchKey = input.idempotencyKey ?? defaultWatchKey;
    const globalPaused = !profile.proactiveEnabled;
    const scheduleLabel = describeScheduleRule(rule);
    const summary = [
      `计划：${scheduleLabel}`,
      `时区：${effectiveTimezone}`,
      `范围：${targetWorkspaceId ? '已授权项目' : '个人范围'}`,
      `检查：${checkMode === 'full_turn' ? '完整只读轮次' : '轻量探针'}`,
      `通知：${notifyPolicy === 'always' ? '每次通知' : '仅异常通知'}`,
      '确认后才会启用',
      ...(globalPaused ? ['主动提醒当前已暂停'] : []),
    ].join(' · ');
    // 新提醒/守望必须先形成可核对的持久化草案，用户确认后才创建并启用真实计划。
    const { draft, duplicate } = svc.createDraft({
      topicId: context.sessionId,
      originMessageId: context.turnId,
      workspaceId: targetWorkspaceId ?? null,
      draftKind: kind,
      title: input.title,
      summary,
      payload: {
        prompt: input.prompt,
        rule,
        timezone: effectiveTimezone,
        workspaceId: targetWorkspaceId ?? null,
        originTopicId: context.sessionId,
        stopPolicy,
        watchCondition,
        checkMode,
        notifyPolicy,
        catchUpPolicy,
        enabled: true,
      },
      idempotencyKey: watchKey,
    });
    return {
      applied: false,
      pendingConfirmation: true,
      action: 'create',
      duplicate,
      draft,
      activeNow: false,
      globalPaused,
      notice: globalPaused
        ? '已生成待确认草案。主动提醒当前已暂停；确认后计划仍不会运行，需先在助手设置中开启主动提醒。'
        : '已生成待确认草案；用户确认后才会创建并启用提醒，不要提前声称已经启用。',
    };
  }

  requestProjectTask(context: AssistantToolContext, raw: z.infer<typeof projectTaskToolSchema>) {
    const input = projectTaskToolSchema.parse(raw);
    const { svc, topic } = this.assertAssistantTopic(context);
    const profile = svc.getProfile();
    const normalizedWorkspaceId = normalizeOptionalText(input.workspaceId);
    const explicitWorkspaceId = normalizedWorkspaceId ?? topic.workspaceId ?? null;
    const normalizedHarnessId = normalizeOptionalText(input.harnessId);
    const normalizedProviderId = normalizeOptionalText(input.providerId);
    const normalizedModelId = normalizeOptionalText(input.modelId);
    const normalizedModelSource = normalizeOptionalText(input.modelSource) as 'default' | 'native' | 'creaone' | null;
    const normalizedReasoning = normalizeOptionalText(input.reasoning) as 'auto' | 'low' | 'medium' | 'high' | null;
    const normalizedIdempotencyKey = normalizeOptionalText(input.idempotencyKey);
    const isDirect = Boolean(
      explicitWorkspaceId
      && svc.repository.isWorkspaceAuthorized(explicitWorkspaceId, profile)
      && profile.permissionCap !== 'read_only',
    );
    // T03：分离面向用户的界面提示与任务执行正文；未填描述或纯空格时使用任务标题。
    const effectiveTaskPrompt = input.description.trim() ? input.description.trim() : input.title.trim();
    const requestCore = {
      topicId: context.sessionId,
      title: input.title,
      effectiveDescription: effectiveTaskPrompt,
      harnessId: normalizedHarnessId,
      providerId: normalizedProviderId,
      modelId: normalizedModelId,
      modelSource: normalizedModelSource,
      reasoning: normalizedReasoning,
      ...(input.acceptanceCriteria.length ? { acceptanceCriteria: input.acceptanceCriteria } : {}),
    };
    // H02/J01/L01/L02：统一规范空值后再计算主摘要，并通过共享枚举补齐旧空串模型/供应商与旧空正文等价键。
    const primaryKey = `proj:${context.turnId}:req:${computeProjectTaskAutoDigest({
      topicId: context.sessionId,
      workspaceId: explicitWorkspaceId,
      title: input.title,
      harnessId: normalizedHarnessId,
      providerId: normalizedProviderId,
      modelId: normalizedModelId,
      modelSource: normalizedModelSource,
      reasoning: normalizedReasoning,
      description: effectiveTaskPrompt,
      ...(input.acceptanceCriteria.length ? { acceptanceCriteria: input.acceptanceCriteria } : {}),
    })}`;
    const legacyKeys: Array<{ key: string; descriptionValue: string; directFlag: boolean }> = [];
    const seenLegacyKeys = new Set<string>([primaryKey]);
    const equivalentDigests = enumerateProjectTaskEquivalentDigests(requestCore, explicitWorkspaceId, {
      allowEmptyLegacyDescription: effectiveTaskPrompt === input.title.trim(),
      allowLegacyEmptyProviderModel: true,
    });
    for (const entry of equivalentDigests) {
      for (const mode of ['req', 'confirm', 'direct'] as const) {
        const key = `proj:${context.turnId}:${mode}:${entry.digest}`;
        if (seenLegacyKeys.has(key)) continue;
        seenLegacyKeys.add(key);
        legacyKeys.push({
          key,
          descriptionValue: entry.descriptionValue,
          directFlag: mode === 'direct',
        });
      }
    }
    const summaryForDraft = !explicitWorkspaceId
      ? '请选择要执行的目标已授权项目（系统不会默认选第一个项目）'
      : profile.permissionCap === 'read_only'
        ? '当前权限上限为只读保护，请调整权限后再确认执行'
        : '目标项目未获授权，请先核对授权范围';
    return svc.resolveOrCreateProjectTaskFromTool({
      topicId: context.sessionId,
      explicitWorkspaceId,
      title: input.title,
      effectiveDescription: effectiveTaskPrompt,
      rawDescription: input.description,
      isDirect,
      ...(normalizedIdempotencyKey ? { explicitIdempotencyKey: normalizedIdempotencyKey } : {}),
      primaryKey,
      legacyKeys,
      summaryForDraft,
      ...(input.acceptanceCriteria.length ? { acceptanceCriteria: input.acceptanceCriteria } : {}),
      ...(normalizedHarnessId ? { harnessId: normalizedHarnessId } : {}),
      ...(normalizedProviderId ? { providerId: normalizedProviderId } : {}),
      ...(normalizedModelId ? { modelId: normalizedModelId } : {}),
      ...(normalizedModelSource ? { modelSource: normalizedModelSource } : {}),
      ...(normalizedReasoning ? { reasoning: normalizedReasoning } : {}),
    });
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
      description: '创建、暂停、恢复或删除提醒/守望/周期检查。创建操作只生成持久化待确认草案，必须由用户在卡片中确认后才会启用，不得提前声称已启用。纯重复提醒传 reminderOnly:true 或 kind:"periodic"（不拉模型、默认 manual+always）；条件守望传 kind:"watch" 与 watchCondition.probeType（默认 once_on_trigger+on_anomaly）；需要模型实际检查时传 checkMode:"full_turn" 并明确 notifyPolicy（"on_anomaly" 仅异常通知，"always" 每次通知）。',
      schema: watchManageSchema,
      run: (input: z.infer<typeof watchManageSchema>) => controller.manageWatch(context, input),
    },
    creaone_assistant_project_task: {
      description: '向已授权项目直接交办工程任务。用 acceptanceCriteria 列出可逐条验收的条件；目标明确且已授权时直接幂等启动，目标不明或权限不足时生成持久化待确认草案供用户核对项目、正文与验收条件。',
      schema: projectTaskToolSchema,
      run: (input: z.infer<typeof projectTaskToolSchema>) => controller.requestProjectTask(context, input),
    },
  };
}
