import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { ApiError } from '../shared/errors.ts';
import { nextScheduleDue } from '../shared/project-control.ts';
import type {
  BotScheduleInput,
  ProjectTask,
} from '../shared/project-control.ts';
import type { Store } from '../storage/db.ts';
import type { ProjectControlService } from './project-control.ts';

export interface BotProductivityContext {
  sessionId: string;
  turnId: string;
  botId?: string;
  signal?: AbortSignal;
}

type EmptyInput = Record<string, never>;

const emptySchema = z.object({}).strict() as z.ZodType<EmptyInput>;
const schedulePrepareSchema = z.object({
  action: z.enum(['create', 'update', 'pause', 'resume', 'cancel']),
  text: z.string().trim().min(1).max(100_000).optional(),
  prompt: z.string().trim().min(1).max(100_000).optional(),
  scheduleId: z.string().trim().min(1).max(256).optional(),
  workspaceId: z.string().trim().min(1).max(256).optional(),
  timezone: z.string().trim().min(1).max(80).optional(),
  notifyPolicy: z.enum(['always', 'on_anomaly']).optional(),
}).superRefine((value, ctx) => {
  if ((value.action === 'create' || value.action === 'update') && !value.text) {
    ctx.addIssue({ code: 'custom', path: ['text'], message: '必须提供明确的自然语言执行时间' });
  }
  if (value.action !== 'create' && !value.scheduleId) {
    ctx.addIssue({ code: 'custom', path: ['scheduleId'], message: '必须指定要修改的计划' });
  }
});
const scheduleCommitSchema = z.object({
  confirmationId: z.string().trim().min(4).max(32),
});
const consultSchema = z.object({
  recipientBotId: z.string().trim().min(1).max(256),
  question: z.string().trim().min(1).max(20_000),
  timeoutMs: z.number().int().min(1_000).max(20_000).default(20_000),
  maxOutputTokens: z.number().int().min(64).max(512).default(256),
});
const delegatePrepareSchema = z.object({
  recipientBotId: z.string().trim().min(1).max(256),
  workspaceId: z.string().trim().min(1).max(256).optional(),
  title: z.string().trim().min(1).max(256),
  description: z.string().trim().max(100_000).default(''),
  priority: z.enum(['low', 'normal', 'high', 'urgent']).default('normal'),
  dueAt: z.string().datetime({ offset: true }).optional(),
  acceptanceCriteria: z.array(z.string().trim().min(1).max(2_000)).max(100).default([]),
  dedupeKey: z.string().trim().max(512).optional(),
  start: z.boolean().default(false),
});
const delegateCommitSchema = scheduleCommitSchema;

type Pending =
  | {
    kind: 'schedule';
    id: string;
    sessionId: string;
    botId: string;
    afterSeq: number;
    expiresAt: number;
    applying: boolean;
    action: 'create' | 'update' | 'pause' | 'resume' | 'cancel';
    expectedRevision?: number;
    scheduleId?: string;
    input?: BotScheduleInput;
  }
  | {
    kind: 'delegate';
    id: string;
    sessionId: string;
    botId: string;
    afterSeq: number;
    expiresAt: number;
    applying: boolean;
    recipientBotId: string;
    input: z.infer<typeof delegatePrepareSchema>;
    sourceTaskId?: string;
  };

function taskPreview(input: z.infer<typeof delegatePrepareSchema>, workspaceId: string) {
  return {
    workspaceId,
    recipientBotId: input.recipientBotId,
    title: input.title,
    description: input.description,
    priority: input.priority,
    dueAt: input.dueAt ?? null,
    acceptanceCriteria: input.acceptanceCriteria,
    execution: input.start ? '确认后立即委派并启动' : '只创建任务卡，启动仍需在任务中心确认',
  };
}

export class BotProductivityController {
  private readonly pending = new Map<string, Pending>();
  private readonly store: Store;
  private readonly getService: () => ProjectControlService | undefined;

  constructor(store: Store, getService: () => ProjectControlService | undefined) {
    this.store = store;
    this.getService = getService;
  }

  private service() {
    const service = this.getService();
    if (!service) throw new ApiError(40901, 'Bot 服务尚未就绪，请稍后重试');
    return service;
  }

  private context(context: BotProductivityContext) {
    context.signal?.throwIfAborted();
    const session = this.store.session(context.sessionId);
    const bot = this.service().botBySession(session.id);
    if (!bot) throw new ApiError(40301, '该功能只能在 Bot 主对话或 Bot 独立会话中使用');
    const binding = this.store.get<{ kind: string }>(
      'SELECT kind FROM bot_sessions WHERE session_id=? AND bot_id=? LIMIT 1', session.id, bot.id,
    );
    if (!binding || (binding.kind !== 'home' && binding.kind !== 'extra')) {
      throw new ApiError(40301, '后台定时或任务执行会话不能创建计划、咨询其他 Bot 或委派新任务');
    }
    if (context.botId && context.botId !== bot.id) throw new ApiError(40301, '当前工具调用身份与 Bot 会话不一致');
    if (!bot.enabled || bot.archivedAt) throw new ApiError(40301, '该 Bot 已停用或归档');
    return { session, bot };
  }

  private latestUserMessage(sessionId: string) {
    const row = this.store.get<{ seq: number; payloadJson: string }>(
      `SELECT seq, payload_json AS payloadJson FROM events
       WHERE session_id=? AND role='user' AND type='user_message'
       ORDER BY seq DESC LIMIT 1`, sessionId,
    );
    if (!row) return undefined;
    try {
      const payload = JSON.parse(row.payloadJson) as { content?: unknown };
      return { seq: row.seq, content: typeof payload.content === 'string' ? payload.content : '' };
    } catch {
      return { seq: row.seq, content: '' };
    }
  }

  private nextPendingId() {
    return randomUUID().replace(/-/gu, '').slice(0, 8);
  }

  private remember(sessionId: string, pending: Pending) {
    this.pending.set(sessionId, pending);
    return {
      status: 'awaiting_confirmation' as const,
      confirmationId: pending.id,
      confirmationPrompt: `请回复“确认执行 ${pending.id}”。未收到这条新的用户消息前不会保存任何变更。`,
      expiresAt: new Date(pending.expiresAt).toISOString(),
    };
  }

  private takeConfirmed(sessionId: string, confirmationId: string) {
    const pending = this.pending.get(sessionId);
    if (!pending || pending.id !== confirmationId) {
      throw new ApiError(40901, '确认信息不存在、已使用或已被新的草稿替换');
    }
    if (pending.expiresAt <= Date.now()) {
      this.pending.delete(sessionId);
      throw new ApiError(40901, '确认信息已过期，请重新生成预览');
    }
    if (pending.applying) throw new ApiError(40901, '该确认正在执行，请勿重复提交');
    const user = this.latestUserMessage(sessionId);
    if (!user || user.seq <= pending.afterSeq) {
      throw new ApiError(40901, '必须先向用户展示完整预览，并等待用户在后续消息中明确确认');
    }
    if (/(?:不|不要|暂不|先不|取消).{0,4}确认执行/iu.test(user.content)
        || !user.content.includes(`确认执行 ${confirmationId}`)) {
      throw new ApiError(40301, '未收到与预览一致的明确确认，变更未提交');
    }
    pending.applying = true;
    return pending;
  }

  catalog(context: BotProductivityContext) {
    const { session, bot } = this.context(context);
    return this.service().bots().filter(item => item.enabled && !item.archivedAt
      && item.id !== bot.id && this.service().repository.botCanAccessWorkspace(item, session.workspaceId))
      .map(item => ({
        id: item.id, name: item.name, kind: item.kind, purpose: item.purpose,
        permissionCap: item.permissionCap, allowedHarnesses: item.allowedHarnesses,
      }));
  }

  async consult(context: BotProductivityContext, input: z.infer<typeof consultSchema>) {
    const { session, bot } = this.context(context);
    if (input.recipientBotId === bot.id) throw new ApiError(40001, 'Bot 不能向自身发起轻量咨询');
    return this.service().consultBot(input.recipientBotId, {
      question: input.question,
      callerBotId: bot.id,
      sourceSessionId: session.id,
      workspaceId: session.workspaceId,
      timeoutMs: input.timeoutMs,
      maxOutputTokens: input.maxOutputTokens,
    });
  }

  schedules(context: BotProductivityContext) {
    const { bot } = this.context(context);
    return this.service().schedules(bot.id);
  }

  private confirmationExpiry(nextDueAt: string | null) {
    const fallback = Date.now() + 15 * 60_000;
    const due = nextDueAt ? Date.parse(nextDueAt) : Number.NaN;
    return Number.isFinite(due) ? Math.min(fallback, due) : fallback;
  }

  async prepareSchedule(
    context: BotProductivityContext,
    rawInput: z.infer<typeof schedulePrepareSchema>,
  ) {
    const input = schedulePrepareSchema.parse(rawInput);
    const { session, bot } = this.context(context);
    const service = this.service();
    const existing = input.scheduleId ? service.repository.schedule(input.scheduleId) : undefined;
    if (input.scheduleId && (!existing || existing.botId !== bot.id)) {
      throw new ApiError(40401, '定时计划不存在');
    }
    const workspaceId = existing?.workspaceId ?? input.workspaceId ?? session.workspaceId;
    if (!service.repository.botCanAccessWorkspace(bot, workspaceId)) {
      throw new ApiError(40301, '该 Bot 未获准访问计划所在工作空间');
    }
    const afterSeq = this.latestUserMessage(session.id)?.seq ?? this.store.latestEventSeq(session.id);
    const id = this.nextPendingId();

    if (input.action === 'create') {
      const draft = await service.draftSchedule(bot.id, {
        text: input.text!,
        timezone: input.timezone ?? bot.timezone,
        originSessionId: session.id,
        workspaceId,
      });
      const origin = draft.input.deliveryMode === 'origin_chat' ? session.id : undefined;
      let candidate: BotScheduleInput = {
        ...draft.input,
        prompt: input.prompt ?? draft.input.prompt,
        notifyPolicy: input.notifyPolicy ?? draft.input.notifyPolicy,
        workspaceId,
        ...(origin ? { originSessionId: origin } : {}),
      };
      const previewNextDueAt = nextScheduleDue(candidate.rule, candidate.timezone, new Date());
      if (candidate.enabled && !previewNextDueAt) {
        throw new ApiError(40001, '一次性计划的执行时间已经过去，请指定未来时间');
      }
      if (candidate.rule.scheduleType === 'interval' && !candidate.rule.startAt && previewNextDueAt) {
        candidate = {
          ...candidate,
          rule: { ...candidate.rule, startAt: previewNextDueAt },
        };
      }
      return {
        ...this.remember(session.id, {
          kind: 'schedule', id, sessionId: session.id, botId: bot.id, afterSeq,
          expiresAt: this.confirmationExpiry(previewNextDueAt), applying: false,
          action: 'create', input: candidate,
        }),
        preview: {
          ...draft.preview,
          task: candidate.prompt,
          destination: candidate.deliveryMode === 'origin_chat' ? '原始 Bot 对话' : '独立运行记录',
          reportPolicy: candidate.notifyPolicy === 'on_anomaly' ? '仅异常通知' : '每次汇报',
          workspaceId,
          nextDueAt: previewNextDueAt,
          authorization: `工作空间 ${workspaceId}；沿用 Bot 当前引擎、模型与权限上限。新增外部通信或高后果操作仍需单独确认。`,
        },
      };
    }

    if (!existing) throw new ApiError(40401, '定时计划不存在');
    if (input.action === 'cancel') {
      return {
        ...this.remember(session.id, {
          kind: 'schedule', id, sessionId: session.id, botId: bot.id, afterSeq,
          expiresAt: this.confirmationExpiry(null), applying: false,
          action: 'cancel', scheduleId: existing.id, expectedRevision: existing.revision,
        }),
        preview: {
          action: 'cancel', scheduleId: existing.id, task: existing.prompt,
          rule: existing.normalizedRule, timezone: existing.timezone,
          destination: existing.deliveryMode === 'origin_chat' ? '原始 Bot 对话' : '独立运行记录',
          authorization: `工作空间 ${existing.workspaceId}`,
        },
      };
    }

    let candidate: BotScheduleInput = {
      jobKind: existing.jobKind,
      enabled: input.action === 'pause' ? false : input.action === 'resume' ? true : existing.enabled,
      prompt: existing.prompt,
      template: existing.template,
      targetRef: existing.targetRef,
      fetchBeforeRun: existing.fetchBeforeRun,
      workspaceId: existing.workspaceId,
      deliveryMode: existing.deliveryMode,
      originSessionId: existing.originSessionId,
      notifyPolicy: existing.notifyPolicy,
      timezone: existing.timezone,
      catchUpPolicy: existing.catchUpPolicy,
      rule: existing.normalizedRule,
    };
    if (input.action === 'update') {
      const text = input.text!;
      const draft = await service.draftSchedule(bot.id, {
        text, timezone: input.timezone ?? existing.timezone,
        originSessionId: session.id, workspaceId: existing.workspaceId,
      });
      const mentionsOrigin = /(?:回到|发到|投递到).{0,12}(?:原对话|原聊天|这个对话|当前会话)/u.test(text);
      const mentionsRunRecord = /(?:独立运行记录|仅保存到运行记录|不投递)/u.test(text);
      const deliveryMode = mentionsOrigin ? 'origin_chat' : mentionsRunRecord ? 'run_record' : existing.deliveryMode;
      const originSessionId = deliveryMode === 'origin_chat' ? session.id : null;
      const notifyPolicy = input.notifyPolicy ?? (
        /(?:仅(?:在)?异常|异常通知|有变化才|无变化不通知|only\s+(?:on\s+)?anomal)/iu.test(text)
          ? 'on_anomaly'
          : /(?:每次汇报|每次通知|都通知|always)/iu.test(text) ? 'always' : existing.notifyPolicy
      );
      candidate = {
        ...candidate,
        prompt: input.prompt ?? candidate.prompt,
        timezone: draft.input.timezone,
        rule: draft.input.rule,
        deliveryMode,
        originSessionId,
        notifyPolicy,
      };
    }
    const previewNextDueAt = candidate.enabled
      ? nextScheduleDue(candidate.rule, candidate.timezone, new Date()) : null;
    if (candidate.enabled && !previewNextDueAt) {
      throw new ApiError(40001, '一次性计划的执行时间已经过去，请先修改为未来时间');
    }
    if (candidate.enabled && candidate.rule.scheduleType === 'interval'
        && !candidate.rule.startAt && previewNextDueAt) {
      candidate = {
        ...candidate,
        rule: { ...candidate.rule, startAt: previewNextDueAt },
      };
    }
    return {
      ...this.remember(session.id, {
        kind: 'schedule', id, sessionId: session.id, botId: bot.id, afterSeq,
        expiresAt: this.confirmationExpiry(previewNextDueAt), applying: false,
        action: input.action, scheduleId: existing.id, expectedRevision: existing.revision, input: candidate,
      }),
      preview: {
        action: input.action, scheduleId: existing.id, task: candidate.prompt,
        rule: candidate.rule, nextDueAt: previewNextDueAt,
        timezone: candidate.timezone,
        destination: candidate.deliveryMode === 'origin_chat' ? '原始 Bot 对话' : '独立运行记录',
        reportPolicy: candidate.notifyPolicy === 'on_anomaly' ? '仅异常通知' : '每次汇报',
        authorization: `工作空间 ${existing.workspaceId}；沿用 Bot 当前引擎、模型与权限上限。`,
      },
    };
  }

  async commitSchedule(context: BotProductivityContext, input: z.infer<typeof scheduleCommitSchema>) {
    const { session, bot } = this.context(context);
    const pending = this.takeConfirmed(session.id, input.confirmationId);
    if (pending.kind !== 'schedule' || pending.botId !== bot.id || pending.sessionId !== session.id) {
      throw new ApiError(40901, '确认信息类型或 Bot 身份不一致');
    }
    try {
      const service = this.service();
      if (pending.action === 'create') {
        const schedule = await service.createSchedule(bot.id, pending.input!);
        return { applied: true, action: pending.action, schedule };
      }
      const current = service.repository.schedule(pending.scheduleId!);
      if (current.botId !== bot.id || current.revision !== pending.expectedRevision) {
        throw new ApiError(40901, '计划在确认期间已变化，请重新生成并确认预览');
      }
      if (pending.action === 'cancel') {
        await service.deleteSchedule(current.id, bot.id);
        return { applied: true, action: pending.action, scheduleId: current.id };
      }
      const schedule = await service.updateSchedule(current.id, {
        ...(pending.input ?? {}),
        enabled: pending.action === 'pause' ? false : pending.action === 'resume' ? true : pending.input!.enabled,
      }, bot.id);
      return { applied: true, action: pending.action, schedule };
    } finally {
      this.pending.delete(session.id);
    }
  }

  prepareDelegate(
    context: BotProductivityContext,
    rawInput: z.infer<typeof delegatePrepareSchema>,
  ) {
    const input = delegatePrepareSchema.parse(rawInput);
    const { session, bot } = this.context(context);
    const service = this.service();
    const recipient = service.bot(input.recipientBotId);
    if (recipient.id === bot.id) throw new ApiError(40001, 'Bot 不能向自身委派任务');
    const workspaceId = input.workspaceId ?? session.workspaceId;
    if (!service.repository.botCanAccessWorkspace(bot, workspaceId)
        || !service.repository.botCanAccessWorkspace(recipient, workspaceId)) {
      throw new ApiError(40301, '调用方与接收方都必须显式获准访问目标工作空间');
    }
    const run = service.repository.runByTurnId(context.turnId);
    const sourceTaskId = run?.taskId
      ?? this.store.get<{ taskId: string | null }>(
        'SELECT task_id AS taskId FROM execution_runs WHERE session_id=? AND task_id IS NOT NULL ORDER BY created_at DESC LIMIT 1',
        session.id,
      )?.taskId ?? undefined;
    const afterSeq = this.latestUserMessage(session.id)?.seq ?? this.store.latestEventSeq(session.id);
    const id = this.nextPendingId();
    return {
      ...this.remember(session.id, {
        kind: 'delegate', id, sessionId: session.id, botId: bot.id, afterSeq,
        expiresAt: Date.now() + 15 * 60_000, applying: false,
        recipientBotId: recipient.id, input: { ...input, workspaceId }, sourceTaskId,
      }),
      preview: taskPreview({ ...input, workspaceId }, workspaceId),
    };
  }

  async commitDelegate(context: BotProductivityContext, input: z.infer<typeof delegateCommitSchema>): Promise<{
    applied: true;
    action: 'delegate';
    task: ProjectTask;
  }> {
    const { session, bot } = this.context(context);
    const pending = this.takeConfirmed(session.id, input.confirmationId);
    if (pending.kind !== 'delegate' || pending.botId !== bot.id || pending.sessionId !== session.id) {
      throw new ApiError(40901, '确认信息类型或 Bot 身份不一致');
    }
    try {
      const delegate = pending.input;
      const workspaceId = delegate.workspaceId ?? session.workspaceId;
      const task = await this.service().delegateBotTask(pending.recipientBotId, {
        callerBotId: bot.id,
        sourceSessionId: session.id,
        ...(pending.sourceTaskId ? { sourceTaskId: pending.sourceTaskId } : {}),
        workspaceId,
        title: delegate.title,
        description: delegate.description,
        priority: delegate.priority,
        ...(delegate.dueAt ? { dueAt: delegate.dueAt } : {}),
        acceptanceCriteria: delegate.acceptanceCriteria.map((text, index) => ({
          id: `criterion-${index + 1}`, text, required: true, status: 'unverified' as const, evidenceRefs: [],
        })),
        ...(delegate.dedupeKey ? { dedupeKey: delegate.dedupeKey } : {}),
        start: delegate.start,
      });
      return { applied: true, action: 'delegate', task };
    } finally {
      this.pending.delete(session.id);
    }
  }
}

export function botProductivityToolSpecs(
  controller: BotProductivityController,
  context: BotProductivityContext,
) {
  return {
    creaone_bot_catalog: {
      description: '列出当前工作空间中可咨询或委派的启用 Bot；不暴露其他用户或未授权工作空间。',
      schema: emptySchema,
      run: () => controller.catalog(context),
    },
    creaone_bot_consult: {
      description: '向另一个 Bot 做简短、无工具的只读咨询，不创建任务；调用方、接收方与原会话会被记录。',
      schema: consultSchema,
      run: (input: z.infer<typeof consultSchema>) => controller.consult(context, input),
    },
    creaone_bot_schedules: {
      description: '列出当前 Bot 已保存的定时计划及其 ID、规则、时区、结果去向和启用状态，供修改、暂停、恢复或取消前定位。',
      schema: emptySchema,
      run: () => controller.schedules(context),
    },
    creaone_bot_schedule_prepare: {
      description: '创建、修改、暂停、恢复或取消 Bot 定时计划前，仅在宿主生成完整预览和确认码，不保存变更。'
        + '必须先向用户展示执行时间、时区、任务内容、结果去向、授权范围，并要求用户回复确认提示。',
      schema: schedulePrepareSchema,
      run: (input: z.infer<typeof schedulePrepareSchema>) => controller.prepareSchedule(context, input),
    },
    creaone_bot_schedule_commit: {
      description: '仅当宿主产生了确认码且用户在之后的新消息中明确输入确认码时，提交已预览的定时计划变更。',
      schema: scheduleCommitSchema,
      run: (input: z.infer<typeof scheduleCommitSchema>) => controller.commitSchedule(context, input),
    },
    creaone_bot_delegate_prepare: {
      description: '准备把任务委派给另一个具备能力的 Bot。只生成任务卡预览和确认码，不创建或启动任务。',
      schema: delegatePrepareSchema,
      run: (input: z.infer<typeof delegatePrepareSchema>) => controller.prepareDelegate(context, input),
    },
    creaone_bot_delegate_commit: {
      description: '仅当宿主产生确认码且用户在之后的新消息中明确确认时，创建或启动已预览的 Bot 委派任务。',
      schema: delegateCommitSchema,
      run: (input: z.infer<typeof delegateCommitSchema>) => controller.commitDelegate(context, input),
    },
  };
}
