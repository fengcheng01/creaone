import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { ApiError } from '../shared/errors.ts';
import {
  assistantMemoryKindSchema,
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
  stopPolicy: assistantStopPolicySchema.default('once_on_trigger'),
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
    const scope = input.scope === 'personal' ? 'personal' : (topic.workspaceId ?? input.scope);
    const memory = svc.createMemory({
      kind: input.kind,
      scope,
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
    const { svc } = this.assertAssistantTopic(context);
    return svc.listWatches();
  }

  manageWatch(context: AssistantToolContext, raw: z.infer<typeof watchManageSchema>) {
    const input = watchManageSchema.parse(raw);
    const { svc, topic } = this.assertAssistantTopic(context);
    if (input.action === 'pause' || input.action === 'resume') {
      if (!input.watchId) throw new ApiError(40001, '必须指定 watchId');
      const watch = svc.updateWatch(input.watchId, { enabled: input.action === 'resume' });
      return { applied: true, action: input.action, watch };
    }
    if (input.action === 'delete') {
      if (!input.watchId) throw new ApiError(40001, '必须指定 watchId');
      return { applied: true, action: 'delete', ...svc.deleteWatch(input.watchId) };
    }
    if (!input.title || !input.prompt || !input.rule) {
      throw new ApiError(40001, '创建守望或计划必须提供 title、prompt 与 rule');
    }
    const profile = svc.getProfile();
    const targetWorkspaceId = input.workspaceId ?? topic.workspaceId ?? null;
    // 低风险只读守望/计划直接幂等生效并附暂停/撤销出口。
    const { watch, duplicate } = svc.createWatch({
      kind: input.kind,
      title: input.title,
      prompt: input.prompt,
      workspaceId: targetWorkspaceId,
      originTopicId: context.sessionId,
      rule: input.rule,
      timezone: input.timezone ?? profile.timezone,
      stopPolicy: input.stopPolicy,
      watchCondition: input.watchCondition,
      checkMode: input.kind === 'watch' ? 'lightweight_probe' : 'full_turn',
      notifyPolicy: 'on_anomaly',
      catchUpPolicy: 'latest',
      enabled: true,
      idempotencyKey: input.idempotencyKey ?? `watch:${context.turnId}:${randomUUID()}`,
    });
    return { applied: true, action: 'create', duplicate, watch };
  }

  requestProjectTask(context: AssistantToolContext, raw: z.infer<typeof projectTaskToolSchema>) {
    const input = projectTaskToolSchema.parse(raw);
    const { svc, topic } = this.assertAssistantTopic(context);
    const profile = svc.getProfile();
    const explicitWorkspaceId = input.workspaceId ?? topic.workspaceId ?? null;
    const idempotencyKey = input.idempotencyKey ?? `proj:${context.turnId}:${input.title}`;

    // 多授权项目且未明确指定目标时：生成持久化待确认草案供用户在卡片内显式选定，严禁盲猜第一个项目。
    if (!explicitWorkspaceId || !svc.repository.isWorkspaceAuthorized(explicitWorkspaceId, profile)
        || profile.permissionCap === 'read_only') {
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
          description: input.description,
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
      description: input.description,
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
      description: '创建（低风险只读直接幂等生效并可暂停/撤销）、暂停、恢复或删除条件守望与周期检查计划。',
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
