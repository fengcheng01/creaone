import { z } from 'zod';
import type { PermissionCap } from './project-control.ts';

const id = z.string().trim().min(1).max(256);
const text = (max: number) => z.string().trim().min(1).max(max);

export const roundtableModeSchema = z.enum(['deep', 'light']);
export type RoundtableMode = z.infer<typeof roundtableModeSchema>;

export const roundtableStatusSchema = z.enum([
  'idle', 'proposing', 'reviewing', 'synthesizing', 'paused', 'stopped',
  'interrupted', 'budget_exhausted', 'completed', 'failed',
]);
export type RoundtableStatus = z.infer<typeof roundtableStatusSchema>;

export const roundtableRoundStageSchema = z.enum([
  'proposing', 'reviewing', 'synthesizing', 'paused', 'completed', 'stopped',
  'interrupted', 'budget_exhausted', 'failed',
]);
export type RoundtableRoundStage = z.infer<typeof roundtableRoundStageSchema>;

export const roundtablePausedFromStageSchema = z.enum(['proposing', 'reviewing', 'synthesizing']);
export type RoundtablePausedFromStage = z.infer<typeof roundtablePausedFromStageSchema>;

export const roundtableTurnStageSchema = z.enum(['proposing', 'reviewing', 'synthesizing', 'mention']);
export type RoundtableTurnStage = z.infer<typeof roundtableTurnStageSchema>;

export const roundtableTurnStatusSchema = z.enum([
  'queued', 'running', 'succeeded', 'failed', 'timed_out', 'skipped', 'cancelled', 'interrupted',
]);
export type RoundtableTurnStatus = z.infer<typeof roundtableTurnStatusSchema>;

export const roundtableExecutionModeSchema = z.enum(['deep_harness', 'light_consult']);
export type RoundtableExecutionMode = z.infer<typeof roundtableExecutionModeSchema>;

export const createRoundtableSchema = z.object({
  workspaceId: id,
  title: text(200),
  mode: roundtableModeSchema.default('deep'),
  plannedRounds: z.number().int().min(1).max(3).default(2),
  memberBotIds: z.array(id).min(2).max(5).refine(
    items => new Set(items).size === items.length,
    { message: '圆桌成员不能重复' },
  ),
  hostBotId: id,
  fallbackProviderId: z.string().trim().max(256).default(''),
  fallbackModelId: z.string().trim().max(256).default(''),
  maxConcurrency: z.number().int().min(1).max(5).default(3),
  memberTimeoutMs: z.number().int().min(5_000).max(600_000).default(180_000),
  tokenBudget: z.number().int().min(1_000).max(10_000_000).nullable().optional(),
  synthesisTokenReserve: z.number().int().min(0).max(500_000).optional(),
  callBudget: z.number().int().min(2).max(200).default(24),
  synthesisCallReserve: z.number().int().min(1).max(5).default(1),
}).superRefine((value, ctx) => {
  if (!value.memberBotIds.includes(value.hostBotId)) {
    ctx.addIssue({ code: 'custom', path: ['hostBotId'], message: '主持 Bot 必须是圆桌成员之一' });
  }
});
export type CreateRoundtableInput = z.input<typeof createRoundtableSchema>;

export const updateRoundtableSchema = z.object({
  title: text(200).optional(),
  archived: z.boolean().optional(),
  hostBotId: id.optional(),
  mode: roundtableModeSchema.optional(),
  plannedRounds: z.number().int().min(1).max(3).optional(),
  maxConcurrency: z.number().int().min(1).max(5).optional(),
  memberTimeoutMs: z.number().int().min(5_000).max(600_000).optional(),
  tokenBudget: z.number().int().min(1_000).max(10_000_000).nullable().optional(),
  synthesisTokenReserve: z.number().int().min(0).max(500_000).optional(),
  callBudget: z.number().int().min(2).max(200).optional(),
  synthesisCallReserve: z.number().int().min(1).max(5).optional(),
  fallbackProviderId: z.string().trim().max(256).optional(),
  fallbackModelId: z.string().trim().max(256).optional(),
  expectedRevision: z.number().int().min(1).optional(),
}).strict();
export type UpdateRoundtableInput = z.infer<typeof updateRoundtableSchema>;

export const roundtableMemberAddSchema = z.object({
  botId: id,
  replaceBotId: id.optional(),
  makeHost: z.boolean().optional(),
  expectedRevision: z.number().int().min(1).optional(),
}).strict();
export type RoundtableMemberAddInput = z.infer<typeof roundtableMemberAddSchema>;

export const roundtableMemberRemoveSchema = z.object({
  newHostBotId: id.optional(),
  expectedRevision: z.number().int().min(1).optional(),
}).strict();
export type RoundtableMemberRemoveInput = z.infer<typeof roundtableMemberRemoveSchema>;

export const roundtableMessageSchema = z.object({
  content: text(100_000),
  /** 结构化定向追问目标 Bot ID；不靠解析显示名判断。 */
  targetBotId: id.optional(),
  plannedRounds: z.number().int().min(1).max(3).optional(),
  expectedRevision: z.number().int().min(1).optional(),
}).strict();
export type RoundtableMessageInput = z.infer<typeof roundtableMessageSchema>;

export const roundtableControlSchema = z.object({
  action: z.enum(['pause', 'resume', 'stop', 'finalize_now']),
  hostBotId: id.optional(),
  expectedRevision: z.number().int().min(1).optional(),
}).strict();
export type RoundtableControlInput = z.infer<typeof roundtableControlSchema>;

export const roundtableCreateTaskSchema = z.object({
  title: text(256).optional(),
  description: z.string().trim().max(100_000).optional(),
  assigneeBotId: id.optional(),
  priority: z.enum(['low', 'normal', 'high', 'urgent']).default('normal'),
  acceptanceCriteria: z.array(text(2_000)).max(100).optional(),
}).strict();
export type RoundtableCreateTaskInput = z.infer<typeof roundtableCreateTaskSchema>;

export interface BotRoundtableMember {
  roundtableId: string;
  botId: string;
  role: 'host' | 'member';
  memberSessionId: string;
  isolatedStateDir?: string | null;
  active: boolean;
  sortOrder: number;
  addedAt: string;
  removedAt?: string | null;
  // 关联 Bot 实时只读投影
  botName: string;
  botAvatar: string;
  botPurpose: string;
  botEnabled: boolean;
  botPermissionCap: PermissionCap;
  preferredHarnessId: string;
  modelId: string;
  providerId: string;
  // 本场圆桌累计统计
  latestStatus?: RoundtableTurnStatus;
  externalSessionId?: string | null;
  totalDurationMs: number;
  totalInputTokens: number | null;
  totalOutputTokens: number | null;
  usageUnknown: boolean;
}

export interface BotRoundtableTurn {
  id: string;
  roundtableId: string;
  roundId: string;
  botId: string;
  botName?: string;
  botAvatar?: string;
  memberSessionId: string;
  stage: RoundtableTurnStage;
  reviewPass: number;
  attempt: number;
  idempotencyKey: string;
  status: RoundtableTurnStatus;
  executionMode: RoundtableExecutionMode;
  harnessId: string;
  providerId: string;
  modelId: string;
  externalSessionId?: string | null;
  sessionTurnId?: string | null;
  contentMarkdown: string;
  summaryText: string;
  errorMessage?: string | null;
  inputTokens: number | null;
  outputTokens: number | null;
  durationMs: number;
  startedAt?: string | null;
  finishedAt?: string | null;
  createdAt: string;
}

export interface BotRoundtableRound {
  id: string;
  roundtableId: string;
  roundIndex: number;
  kind: 'full' | 'mention';
  stage: RoundtableRoundStage;
  pausedFromStage?: RoundtablePausedFromStage | null;
  reviewPass: number;
  plannedReviewPasses: number;
  hostBotId: string;
  userPrompt: string;
  targetBotId?: string | null;
  confirmedDecisions: string[];
  disputeDigest: string[];
  revision: number;
  startedAt: string;
  finishedAt?: string | null;
  durationMs: number;
  turns: BotRoundtableTurn[];
}

export interface BotRoundtableArtifact {
  id: string;
  roundtableId: string;
  roundId: string;
  sourceTurnId: string;
  version: number;
  title: string;
  markdown: string;
  consensus: string[];
  dissents: string[];
  acceptanceCriteria: string[];
  confirmedByUser: boolean;
  linkedTaskId?: string | null;
  supersedesId?: string | null;
  createdAt: string;
}

export interface BotRoundtable {
  id: string;
  workspaceId: string;
  workspaceName?: string;
  title: string;
  mode: RoundtableMode;
  plannedRounds: number;
  hostBotId: string;
  fallbackProviderId: string;
  fallbackModelId: string;
  status: RoundtableStatus;
  archivedAt?: string | null;
  maxConcurrency: number;
  memberTimeoutMs: number;
  tokenBudget?: number | null;
  synthesisTokenReserve: number;
  callBudget: number;
  synthesisCallReserve: number;
  goalTaskId?: string | null;
  latestArtifactId?: string | null;
  revision: number;
  createdAt: string;
  updatedAt: string;
}

export interface BotRoundtableUsageSummary {
  callsUsed: number;
  inFlightCalls: number;
  callBudget: number;
  discussionCallLimit: number;
  synthesisCallReserve: number;
  knownInputTokens: number;
  knownOutputTokens: number;
  knownTotalTokens: number;
  hasUnknownUsage: boolean;
  tokenBudget: number | null;
  synthesisTokenReserve: number;
  totalDurationMs: number;
}

export interface BotRoundtableSummary extends BotRoundtable {
  members: BotRoundtableMember[];
  roundCount: number;
  latestArtifactVersion: number | null;
  usage: BotRoundtableUsageSummary;
}

export interface BotRoundtableDetail extends BotRoundtableSummary {
  rounds: BotRoundtableRound[];
  artifacts: BotRoundtableArtifact[];
}

/** 圆桌成员逐字流式增量载荷，经全局 SSE 通道下发，仅用于运行中实时展示，不持久化。 */
export interface RoundtableTurnDeltaPayload {
  roundtableId: string;
  roundId: string;
  turnId: string;
  botId: string;
  stage: RoundtableTurnStage;
  delta: string;
  content?: string;
  done?: boolean;
  at: string;
}

/** 确定性提取结构化提案/评审摘要，不额外调用 LLM，避免上下文膨胀。 */
export function extractStructuredSummary(markdown: string, maxChars = 750): string {
  const normalized = markdown.replace(/\r\n?/gu, '\n').trim();
  if (!normalized) return '';
  // 优先提取固定结构段落：核心方案摘要 / 关键改动与取舍 / 主要风险与假设
  const sections: string[] = [];
  const headingRegex = /^#{1,4}\s+(.+)$/gmu;
  const matches = [...normalized.matchAll(headingRegex)];
  if (matches.length > 0) {
    for (let i = 0; i < matches.length; i += 1) {
      const title = matches[i][1].trim();
      const start = matches[i].index! + matches[i][0].length;
      const end = i + 1 < matches.length ? matches[i + 1].index! : normalized.length;
      const body = normalized.slice(start, end).trim();
      if (!body) continue;
      if (/(?:核心|摘要|结论|改动|取舍|风险|假设|缺点|遗漏|分歧|融合|表态|修订)/u.test(title)) {
        sections.push(`【${title}】${body}`);
      }
      if (sections.join('\n').length >= maxChars) break;
    }
  }
  const candidate = sections.length > 0 ? sections.join('\n') : normalized;
  const compact = candidate.replace(/\n{3,}/gu, '\n\n').trim();
  if (compact.length <= maxChars) return compact;
  return `${compact.slice(0, maxChars - 1).trimEnd()}…`;
}

/** 从第 1 轮交叉评审确定性提炼具体争议与待融合修订清单，供第 2 轮交叉评审增量输入。 */
export function extractDisputeDigest(
  reviewTurns: Array<{ botName?: string; botId: string; harnessId: string; contentMarkdown: string; summaryText: string }>,
  maxItems = 8,
): string[] {
  const items: string[] = [];
  const seen = new Set<string>();
  const pushItem = (label: string, textValue: string) => {
    const cleaned = textValue.replace(/^[-*•\d.)\s]+/u, '').replace(/\s+/gu, ' ').trim();
    if (cleaned.length < 8) return;
    const clipped = cleaned.length > 180 ? `${cleaned.slice(0, 179)}…` : cleaned;
    const key = clipped.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    items.push(`[${label}] ${clipped}`);
  };
  for (const turn of reviewTurns) {
    const label = `${turn.botName || turn.botId} · ${turn.harnessId}`;
    const source = (turn.contentMarkdown || turn.summaryText || '').replace(/\r\n?/gu, '\n');
    const lines = source.split('\n').map(line => line.trim()).filter(Boolean);
    const tagged = lines.filter(line =>
      /(?:缺点|缺陷|风险|遗漏|分歧|反对|质疑|争议|融合|建议|修订|折中|补齐|避免)/u.test(line)
      && !line.startsWith('#'));
    if (tagged.length > 0) {
      for (const line of tagged.slice(0, 3)) {
        pushItem(label, line);
        if (items.length >= maxItems) return items;
      }
    } else if (turn.summaryText) {
      pushItem(label, turn.summaryText);
      if (items.length >= maxItems) return items;
    }
  }
  return items;
}

/** 从主持定稿 Markdown 中确定性解析共识、分歧与验收标准。 */
export function extractArtifactSections(markdown: string): {
  consensus: string[];
  dissents: string[];
  acceptanceCriteria: string[];
} {
  const normalized = markdown.replace(/\r\n?/gu, '\n');
  const extractList = (sectionPattern: RegExp): string[] => {
    const headingRegex = /^#{1,4}\s+(.+)$/gmu;
    const matches = [...normalized.matchAll(headingRegex)];
    for (let i = 0; i < matches.length; i += 1) {
      const title = matches[i][1].trim();
      if (!sectionPattern.test(title)) continue;
      const start = matches[i].index! + matches[i][0].length;
      const end = i + 1 < matches.length ? matches[i + 1].index! : normalized.length;
      const body = normalized.slice(start, end).trim();
      const bullets = body.split('\n')
        .map(line => line.trim())
        .filter(line => /^[-*•]|\d+[.)]/u.test(line))
        .map(line => line.replace(/^(?:[-*•]|\d+[.)])\s+/u, '').replace(/^\[[ xX]\]\s+/u, '').trim())
        .filter(Boolean);
      if (bullets.length > 0) return bullets.slice(0, 12);
      if (body) return [body.slice(0, 300)];
    }
    return [];
  };
  return {
    consensus: extractList(/共识/u),
    dissents: extractList(/分歧|争议/u),
    acceptanceCriteria: extractList(/验收|标准/u),
  };
}
