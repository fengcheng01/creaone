import { createHash, randomUUID } from 'node:crypto';
import type { SQLInputValue } from 'node:sqlite';
import { emptyMultiCurrencyCostSummary, mergeMultiCurrencyCostSummaries, type MultiCurrencyCostSummary } from '../../common/model-pricing.ts';
import { PERSONAL_WORKSPACE_ID } from '../shared/contract.ts';
import { ApiError } from '../shared/errors.ts';
import {
  ASSISTANT_PROFILE_ID,
  assistantDraftCreateSchema,
  assistantMemoryCreateSchema,
  assistantMemoryPatchSchema,
  assistantProfilePatchSchema,
  assistantProjectTaskCreateSchema,
  assistantWatchCreateSchema,
  assistantWatchPatchSchema,
  type AssistantActionDraft,
  type AssistantDraftConfirm,
  type AssistantDraftConfirmResult,
  type AssistantDraftCreate,
  type AssistantEngineSpec,
  type AssistantMemory,
  type AssistantMemoryCreate,
  type AssistantMemoryPatch,
  type AssistantProfile,
  type AssistantProfilePatch,
  type AssistantProjectTaskCreate,
  type AssistantTopic,
  type AssistantUsageSummary,
  type AssistantWatch,
  type AssistantWatchCreate,
  type AssistantWatchPatch,
  type AssistantWatchTriggerResult,
} from '../shared/personal-assistant.ts';
import { nextScheduleDue, type AcceptanceCriterion, type ScheduleRule } from '../shared/project-control.ts';
import type { Store } from './db.ts';

const nowIso = () => new Date().toISOString();

function stableJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map(k => `${JSON.stringify(k)}:${stableJson(obj[k])}`).join(',')}}`;
}

/** F04：已知旧版个人助手工具生成的界面引导提示，严禁在确认时误作任务指令发给引擎。 */
export const LEGACY_TOOL_CONFIRMATION_HINTS = new Set([
  '请选择要执行的目标已授权项目（系统不会默认选第一个项目）',
  '当前权限上限为只读保护，请调整权限后再确认执行',
  '目标项目未获授权，请先核对授权范围',
]);

/** G04：判定旧记录的摘要是否语义可证明等价于“未填写独立正文（仅标题型）”。 */
export function isLegacyTitleCompatibleSummary(summary: string, title: string): boolean {
  const trimmedSummary = summary.trim();
  return trimmedSummary === ''
    || trimmedSummary === title.trim()
    || LEGACY_TOOL_CONFIRMATION_HINTS.has(trimmedSummary);
}

/** 解析项目任务草案/直接执行的有效描述（优先级：非空 payload.description → 非旧版 UI 提示的非空 summary → title）。 */
function resolveEffectiveProjectTaskDescription(
  payload: Record<string, unknown>,
  summary: string,
  title = '',
): string {
  if (typeof payload.description === 'string' && payload.description.trim().length > 0) {
    return payload.description;
  }
  const trimmedSummary = summary.trim();
  if (trimmedSummary.length > 0 && !LEGACY_TOOL_CONFIRMATION_HINTS.has(trimmedSummary)) {
    return truncateSummary(summary);
  }
  return title;
}

/** e6deadd 版本的旧版有效描述算法（仅用于只读核验 e6deadd 存量无前缀指纹）。 */
function resolveEffectiveProjectTaskDescriptionE6deadd(payload: Record<string, unknown>, summary: string): string {
  if (typeof payload.description === 'string' && payload.description.trim().length > 0) {
    return payload.description;
  }
  return truncateSummary(summary);
}

/** 计算 64880c9 版本的旧版 v1 草案指纹（无前缀 hex，仅用于安全兼容验证旧库记录）。 */
export function computeAssistantDraftFingerprintV1(input: {
  topicId?: string | null;
  draftKind: 'watch' | 'periodic' | 'project_task';
  workspaceId?: string | null;
  title: string;
  payload?: Record<string, unknown>;
  directExecute?: boolean;
}): string {
  const payload = input.payload ?? {};
  const canonical = stableJson({
    topicId: input.topicId ?? null,
    draftKind: input.draftKind,
    workspaceId: input.workspaceId ?? null,
    title: input.title,
    directExecute: input.directExecute === true,
    payload,
  });
  return createHash('sha256').update(canonical).digest('hex');
}

/** 计算 e6deadd 版本的旧版无前缀草案指纹（含 summary 与旧版 effectiveDescription，仅用于升级核验）。 */
export function computeAssistantDraftFingerprintE6deadd(input: {
  topicId?: string | null;
  draftKind: 'watch' | 'periodic' | 'project_task';
  workspaceId?: string | null;
  title: string;
  summary?: string;
  payload?: Record<string, unknown>;
  directExecute?: boolean;
}): string {
  const payload = input.payload ?? {};
  const normalizedSummary = truncateSummary(input.summary ?? '');
  const canonical = stableJson({
    topicId: input.topicId ?? null,
    draftKind: input.draftKind,
    workspaceId: input.workspaceId ?? null,
    title: input.title,
    summary: normalizedSummary,
    ...(input.draftKind === 'project_task'
      ? { effectiveDescription: resolveEffectiveProjectTaskDescriptionE6deadd(payload, normalizedSummary) }
      : {}),
    directExecute: input.directExecute === true,
    payload,
  });
  return createHash('sha256').update(canonical).digest('hex');
}

/** 计算草案或直接执行请求的语义指纹（v2 带显式前缀，绑定话题、类型、项目、标题、有效执行摘要、载荷与执行通道）。 */
export function computeAssistantDraftFingerprint(input: {
  topicId?: string | null;
  draftKind: 'watch' | 'periodic' | 'project_task';
  workspaceId?: string | null;
  title: string;
  summary?: string;
  payload?: Record<string, unknown>;
  directExecute?: boolean;
}): string {
  const payload = input.payload ?? {};
  const normalizedSummary = truncateSummary(input.summary ?? '');
  const canonical = stableJson({
    topicId: input.topicId ?? null,
    draftKind: input.draftKind,
    workspaceId: input.workspaceId ?? null,
    title: input.title,
    summary: normalizedSummary,
    ...(input.draftKind === 'project_task'
      ? { effectiveDescription: resolveEffectiveProjectTaskDescription(payload, normalizedSummary, input.title) }
      : {}),
    directExecute: input.directExecute === true,
    payload,
  });
  return `v2:${createHash('sha256').update(canonical).digest('hex')}`;
}

/** 剥离守望条件里的运行期基线游标字段，确保基线建立与游标推进不影响不可变创建条件语义。 */
const WATCH_RUNTIME_BASELINE_KEYS = new Set(['baselineMtimeMs', 'lastSha', 'lastTag', 'knownTags']);

function stripWatchRuntimeBaseline(condition?: Record<string, unknown>): Record<string, unknown> {
  if (!condition) return {};
  const cleaned: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(condition)) {
    if (WATCH_RUNTIME_BASELINE_KEYS.has(key)) continue;
    cleaned[key] = value;
  }
  return cleaned;
}

/** 计算守望/周期计划的规范化创建指纹（R03/T07：剥离运行基线字段，严禁跨条件/跨项目泄露旧守望）。 */
export function computeWatchCreateFingerprint(input: {
  kind: 'watch' | 'periodic';
  title: string;
  prompt: string;
  workspaceId?: string | null;
  originTopicId?: string | null;
  rule: ScheduleRule;
  timezone: string;
  stopPolicy: string;
  watchCondition?: Record<string, unknown>;
  checkMode: string;
  notifyPolicy: string;
  catchUpPolicy: string;
}): string {
  const canonical = stableJson({
    kind: input.kind,
    title: input.title,
    prompt: input.prompt,
    workspaceId: input.workspaceId ?? null,
    originTopicId: input.originTopicId ?? null,
    rule: input.rule,
    timezone: input.timezone,
    stopPolicy: input.stopPolicy,
    watchCondition: stripWatchRuntimeBaseline(input.watchCondition),
    checkMode: input.checkMode,
    notifyPolicy: input.notifyPolicy,
    catchUpPolicy: input.catchUpPolicy,
  });
  return createHash('sha256').update(canonical).digest('hex');
}

function normalizeMemoryContent(content: string): string {
  return content.trim().replaceAll(/\s+/gu, ' ');
}

function truncateSummary(text: string, maxChars = 2000): string {
  return text.length > maxChars ? text.slice(0, maxChars) : text;
}

function safeJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

/** 基础敏感信息检测：严禁将 API Key、私钥、Bearer Token 等写入长期记忆。 */
const SECRET_PATTERNS: RegExp[] = [
  /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/i,
  /\bsk-[A-Za-z0-9_-]{16,}\b/,
  /\bgh[pousr]_[A-Za-z0-9_]{20,}\b/i,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bBearer\s+[A-Za-z0-9._~+/-]{20,}=*/i,
  /(?:api[_-]?key|access[_-]?token|secret|password)\s*[:=]\s*["']?[A-Za-z0-9._-]{12,}/i,
];

function containsSecret(text: string): boolean {
  return SECRET_PATTERNS.some(pattern => pattern.test(text));
}

function localDay(date: Date, timeZone: string): string {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
    }).formatToParts(date);
    const get = (type: Intl.DateTimeFormatPartTypes) => parts.find(p => p.type === type)?.value ?? '01';
    return `${get('year')}-${get('month')}-${get('day')}`;
  } catch {
    return date.toISOString().slice(0, 10);
  }
}

/** 将可选文本字段规范为去首尾空白的非空字符串或 null，避免空串/空白与省略产生分裂摘要。 */
export function normalizeOptionalText(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

/** 将助手提供的验收文本固化为全新未验证清单，禁止在创建时带入既有结论或证据。 */
function normalizeAssistantAcceptanceCriteria(value: unknown): AcceptanceCriterion[] {
  if (!Array.isArray(value)) return [];
  return value.slice(0, 50).flatMap((item, index) => {
    const text = typeof item === 'string'
      ? item.trim()
      : item && typeof item === 'object' && typeof (item as { text?: unknown }).text === 'string'
        ? (item as { text: string }).text.trim()
        : '';
    if (!text) return [];
    const required = typeof item === 'object' && item !== null
      && (item as { required?: unknown }).required === false ? false : true;
    return [{
      id: `assistant-criterion-${index + 1}`,
      text,
      required,
      status: 'unverified' as const,
      evidenceRefs: [],
    }];
  });
}

/** 计算个人助手工具自动幂等键摘要（与 assistant-tools.ts 单一来源共用，用于旧库无 _originWorkspaceId 等价证明）。 */
export function computeProjectTaskAutoDigest(fields: {
  topicId: string | null;
  workspaceId: string | null;
  title: string;
  harnessId: string | null;
  providerId: string | null;
  modelId: string | null;
  modelSource: string | null;
  reasoning: string | null;
  description: string;
  acceptanceCriteria?: string[];
}): string {
  const canonical = stableJson(fields);
  return createHash('sha256').update(canonical).digest('hex').slice(0, 24);
}

export interface ProjectTaskDigestCore {
  topicId: string | null;
  title: string;
  effectiveDescription: string;
  harnessId: string | null;
  providerId: string | null;
  modelId: string | null;
  modelSource: string | null;
  reasoning: string | null;
  acceptanceCriteria?: string[];
}

/**
 * 枚举当前规范摘要及历史等价摘要（旧空正文、旧空串 providerId/modelId），
 * 供工具重放与草案确认共享同一份单一权威等价判定来源。
 */
export function enumerateProjectTaskEquivalentDigests(
  core: ProjectTaskDigestCore,
  workspaceId: string | null,
  options?: {
    allowEmptyLegacyDescription?: boolean;
    allowLegacyEmptyProviderModel?: boolean;
  },
): Array<{ digest: string; descriptionValue: string; usesLegacyEmptyProviderModel: boolean }> {
  const descCandidates: string[] = [core.effectiveDescription];
  if (
    options?.allowEmptyLegacyDescription
    && core.effectiveDescription === core.title.trim()
    && core.effectiveDescription !== ''
  ) {
    descCandidates.push('');
  }
  const normalizedHarness = normalizeOptionalText(core.harnessId);
  const normalizedProvider = normalizeOptionalText(core.providerId);
  const normalizedModel = normalizeOptionalText(core.modelId);
  const normalizedModelSource = normalizeOptionalText(core.modelSource);
  const normalizedReasoning = normalizeOptionalText(core.reasoning);
  const allowLegacyEmpty = options?.allowLegacyEmptyProviderModel !== false;
  const providerCandidates: Array<string | null> = normalizedProvider === null && allowLegacyEmpty
    ? [null, '']
    : [normalizedProvider];
  const modelCandidates: Array<string | null> = normalizedModel === null && allowLegacyEmpty
    ? [null, '']
    : [normalizedModel];

  const results: Array<{ digest: string; descriptionValue: string; usesLegacyEmptyProviderModel: boolean }> = [];
  const seen = new Set<string>();
  for (const desc of descCandidates) {
    for (const providerId of providerCandidates) {
      for (const modelId of modelCandidates) {
        const digest = computeProjectTaskAutoDigest({
          topicId: core.topicId,
          workspaceId,
          title: core.title,
          harnessId: normalizedHarness,
          providerId,
          modelId,
          modelSource: normalizedModelSource,
          reasoning: normalizedReasoning,
          description: desc,
          ...(core.acceptanceCriteria?.length ? { acceptanceCriteria: core.acceptanceCriteria } : {}),
        });
        if (seen.has(digest)) continue;
        seen.add(digest);
        results.push({
          digest,
          descriptionValue: desc,
          usesLegacyEmptyProviderModel: providerId === '' || modelId === '',
        });
      }
    }
  }
  return results;
}

export function parseProjectTaskAutoKey(
  key: string,
): { turnId: string; mode: 'req' | 'confirm' | 'direct'; digest: string } | null {
  // N05：严格匹配 computeProjectTaskAutoDigest 生成的 24 位小写十六进制摘要，避免短后缀显式键被误判为自动键。
  const match = /^proj:([^:]+):(req|confirm|direct):([a-f0-9]{24})$/u.exec(key);
  if (!match) return null;
  return { turnId: match[1], mode: match[2] as 'req' | 'confirm' | 'direct', digest: match[3] };
}

/** N05：尊重持久化键来源标记；显式自定义键哪怕形似 24 位十六进制自动键也绝不当作自动摘要解析。 */
function parseProjectTaskAutoKeyForRecord(rec: {
  idempotencyKey: string;
  payload: Record<string, unknown>;
}): { turnId: string; mode: 'req' | 'confirm' | 'direct'; digest: string } | null {
  if (rec.payload._idempotencyKeySource === 'explicit') return null;
  return parseProjectTaskAutoKey(rec.idempotencyKey);
}

/** K01/K03：个人助手项目任务原始目标项目的三态表达（严格区分已核实指定、明确未指定、历史未知）。 */
type OriginWorkspaceState =
  | { kind: 'known'; workspaceId: string }
  | { kind: 'unspecified' }
  | { kind: 'unknown' };

interface ProjectTaskOriginCore {
  topicId: string | null;
  title: string;
  harnessId: string | null;
  providerId: string | null;
  modelId: string | null;
  modelSource: string | null;
  reasoning: string | null;
  acceptanceCriteria?: string[];
  hasOriginWs: boolean;
  hasOriginDesc: boolean;
  effectiveDescription: string;
  rawDescription: string;
  allowEmptyLegacyDesc: boolean;
  parsedKey: { turnId: string; mode: 'req' | 'confirm' | 'direct'; digest: string } | null;
}

function extractProjectTaskOriginCore(rec: {
  idempotencyKey: string;
  topicId: string | null;
  title: string;
  summary: string;
  payload: Record<string, unknown>;
}, allowMisclassifiedExplicit = false): ProjectTaskOriginCore {
  const hasOriginWs = Object.prototype.hasOwnProperty.call(rec.payload, '_originWorkspaceId');
  const hasOriginDesc = Object.prototype.hasOwnProperty.call(rec.payload, '_originDescription');
  const parsedKey = allowMisclassifiedExplicit
    ? parseProjectTaskAutoKey(rec.idempotencyKey)
    : parseProjectTaskAutoKeyForRecord(rec);
  const pickStr = (originKey: string, fallbackKey: string): string | null => {
    if (Object.prototype.hasOwnProperty.call(rec.payload, originKey)) {
      return normalizeOptionalText(rec.payload[originKey]);
    }
    return normalizeOptionalText(rec.payload[fallbackKey]);
  };
  const effectiveDescription = hasOriginDesc
    ? String(rec.payload._originDescription ?? '').trim()
    : resolveEffectiveProjectTaskDescription(rec.payload, rec.summary, rec.title);
  const rawDescription = Object.prototype.hasOwnProperty.call(rec.payload, '_originRawDescription')
    ? (typeof rec.payload._originRawDescription === 'string' ? rec.payload._originRawDescription : '')
    : (typeof rec.payload.description === 'string' ? rec.payload.description : '');
  const trimmedRaw = rawDescription.trim();
  const trimmedTitle = rec.title.trim();
  const acceptanceCriteria = normalizeAssistantAcceptanceCriteria(rec.payload.acceptanceCriteria)
    .map(item => item.text);
  // L02：凡正文与标题等价（包括未填描述与显式将标题填入正文），均允许兼容历史空正文自动键。
  const allowEmptyLegacyDesc = Boolean(
    parsedKey
    && effectiveDescription === trimmedTitle
    && (
      hasOriginDesc
        ? (trimmedRaw === '' || trimmedRaw === trimmedTitle)
        : (
            (trimmedRaw === '' && isLegacyTitleCompatibleSummary(rec.summary, rec.title))
            || trimmedRaw === trimmedTitle
          )
    ),
  );
  return {
    topicId: rec.topicId ?? null,
    title: rec.title,
    harnessId: pickStr('_originHarnessId', 'harnessId'),
    providerId: pickStr('_originProviderId', 'providerId'),
    modelId: pickStr('_originModelId', 'modelId'),
    modelSource: pickStr('_originModelSource', 'modelSource'),
    reasoning: pickStr('_originReasoning', 'reasoning'),
    ...(acceptanceCriteria.length ? { acceptanceCriteria } : {}),
    hasOriginWs,
    hasOriginDesc,
    effectiveDescription,
    rawDescription,
    allowEmptyLegacyDesc,
    parsedKey,
  };
}

function doesAutoKeyDigestMatch(
  digest: string,
  workspaceId: string | null,
  core: ProjectTaskOriginCore,
  allowEmptyLegacyDesc: boolean,
): boolean {
  return enumerateProjectTaskEquivalentDigests(core, workspaceId, {
    allowEmptyLegacyDescription: allowEmptyLegacyDesc,
    allowLegacyEmptyProviderModel: true,
  }).some(item => item.digest === digest);
}

/**
 * M01：严格按自动键摘要反证原始目标项目（遍历全部候选，仅在唯一匹配时返回 known/unspecified）。
 */
function verifyOriginByAutoKey(
  core: ProjectTaskOriginCore,
  candidateWsIds: Array<string | null | undefined>,
  getAllWsIds?: () => string[],
): OriginWorkspaceState {
  if (!core.parsedKey) return { kind: 'unknown' };
  const nullMatched = doesAutoKeyDigestMatch(core.parsedKey.digest, null, core, core.allowEmptyLegacyDesc);
  const tried = new Set<string>();
  const matchedWsIds: string[] = [];
  const checkCandidate = (wsId: string | null | undefined) => {
    const normalized = normalizeOptionalText(wsId);
    if (!normalized || tried.has(normalized)) return;
    tried.add(normalized);
    if (doesAutoKeyDigestMatch(core.parsedKey!.digest, normalized, core, core.allowEmptyLegacyDesc)) {
      matchedWsIds.push(normalized);
    }
  };
  for (const c of candidateWsIds) checkCandidate(c);
  if (getAllWsIds) {
    for (const wsId of getAllWsIds()) checkCandidate(wsId);
  }
  if (nullMatched && matchedWsIds.length === 0) return { kind: 'unspecified' };
  if (!nullMatched && matchedWsIds.length === 1) return { kind: 'known', workspaceId: matchedWsIds[0] };
  return { kind: 'unknown' };
}

/**
 * K01/K03/M01：解析草案的原始目标项目（三态：known / unspecified / unknown）。
 * 严禁将过滤后的 workspace_id=NULL 或历史版本误写入的矛盾 _originWorkspaceId 盲目当作「明确未指定」，
 * 遇到自动键与 _originWorkspaceId 矛盾时必须按自动键摘要做唯一反证；无法唯一判定时返回 unknown。
 */
function resolveDraftOriginWorkspace(
  rec: AssistantActionDraft,
  candidateWsIds: Array<string | null | undefined>,
  getAllWsIds?: () => string[],
  allowMisclassifiedExplicit = false,
): OriginWorkspaceState {
  const core = extractProjectTaskOriginCore(rec, allowMisclassifiedExplicit);
  const hasOriginWs = Object.prototype.hasOwnProperty.call(rec.payload, '_originWorkspaceId');
  if (hasOriginWs) {
    const storedWs = normalizeOptionalText(rec.payload._originWorkspaceId);
    if (!core.parsedKey) {
      return storedWs ? { kind: 'known', workspaceId: storedWs } : { kind: 'unspecified' };
    }
    if (doesAutoKeyDigestMatch(core.parsedKey.digest, storedWs, core, core.allowEmptyLegacyDesc)) {
      return storedWs ? { kind: 'known', workspaceId: storedWs } : { kind: 'unspecified' };
    }
    // M01：历史版本误将 _originWorkspaceId 写入矛盾值（如 5b93460 确认时写入 null），按自动键摘要唯一反证。
    return verifyOriginByAutoKey(core, [rec.workspaceId, ...candidateWsIds], getAllWsIds);
  }
  if (core.parsedKey) {
    return verifyOriginByAutoKey(core, [rec.workspaceId, ...candidateWsIds], getAllWsIds);
  }
  if (rec.workspaceId !== null && (rec.status === 'pending' || rec.payload.directExecute === true)) {
    return { kind: 'known', workspaceId: rec.workspaceId };
  }
  return { kind: 'unknown' };
}

/**
 * K01/K03：统一判定两份自动键项目任务草案是否代表同一次原始请求。
 * - 允许 e6deadd 空正文旧键与 b35cd2f 标题正文旧键在原始项目严格等价时互认；
 * - 严格隔离 known(A) / known(B) / unspecified / unknown，绝不跨目标误合并。
 */
function areProjectTaskDraftsEquivalent(
  a: AssistantActionDraft,
  b: AssistantActionDraft,
  candidateWsIds: Array<string | null | undefined>,
  getAllWsIds?: () => string[],
  precomputedOriginA?: OriginWorkspaceState,
  allowMisclassifiedExplicitA = false,
  allowMisclassifiedExplicitB = false,
): boolean {
  if ((a.topicId ?? null) !== (b.topicId ?? null)) return false;
  if (a.title !== b.title) return false;
  const coreA = extractProjectTaskOriginCore(a, allowMisclassifiedExplicitA);
  const coreB = extractProjectTaskOriginCore(b, allowMisclassifiedExplicitB);
  if (!coreA.parsedKey || !coreB.parsedKey || coreA.parsedKey.turnId !== coreB.parsedKey.turnId) return false;
  if (
    coreA.harnessId !== coreB.harnessId
    || coreA.providerId !== coreB.providerId
    || coreA.modelId !== coreB.modelId
    || coreA.modelSource !== coreB.modelSource
    || coreA.reasoning !== coreB.reasoning
    || stableJson(coreA.acceptanceCriteria ?? []) !== stableJson(coreB.acceptanceCriteria ?? [])
  ) {
    return false;
  }
  if (coreA.effectiveDescription !== coreB.effectiveDescription) return false;
  const originA = precomputedOriginA ?? resolveDraftOriginWorkspace(a, [a.workspaceId, b.workspaceId, ...candidateWsIds], getAllWsIds, allowMisclassifiedExplicitA);
  const originB = resolveDraftOriginWorkspace(b, [b.workspaceId, a.workspaceId, ...candidateWsIds], getAllWsIds, allowMisclassifiedExplicitB);
  if (originA.kind === 'unspecified' && originB.kind === 'unspecified') return true;
  if (originA.kind === 'known' && originB.kind === 'known') {
    return originA.workspaceId === originB.workspaceId;
  }
  if (originA.kind === 'unknown' && originB.kind === 'unknown') {
    return coreA.parsedKey.digest === coreB.parsedKey.digest;
  }
  return false;
}

/** O03：统一判定是否正面确证为启动前未执行模型（优先于 runtimeTurnId 判断）。 */
export function isProvenPrestartNoModelOutcome(
  outcome: Record<string, unknown> | null | undefined,
  runtimeTurnId: string | null | undefined,
): boolean {
  return Boolean(outcome && outcome.noModelExecution === true && (!runtimeTurnId || outcome.prestartFailed === true));
}

/**
 * Q04：密码学检测形似自动键的记录是否确实能匹配任一历史自动键 SHA-256 摘要
 * （用于精准自愈中间版本 cd3ff56 误标为 explicit 的旧自动键卡，绝不影响真实自定义显式键）。
 */
function matchesAnyHistoricalAutoKeyDigest(
  draft: AssistantActionDraft,
  extraCandidateWsIds?: Array<string | null | undefined>,
  getAllWsIds?: () => string[],
): boolean {
  const parsed = parseProjectTaskAutoKey(draft.idempotencyKey);
  if (!parsed) return false;
  const core = extractProjectTaskOriginCore(draft, true);
  const candidateWsSet = new Set<string | null>([null]);
  if (Object.prototype.hasOwnProperty.call(draft.payload, '_originWorkspaceId')) {
    candidateWsSet.add(normalizeOptionalText(draft.payload._originWorkspaceId));
  }
  candidateWsSet.add(normalizeOptionalText(draft.workspaceId));
  for (const ws of extraCandidateWsIds ?? []) {
    candidateWsSet.add(normalizeOptionalText(ws));
  }
  if (getAllWsIds) {
    for (const ws of getAllWsIds()) {
      candidateWsSet.add(normalizeOptionalText(ws));
    }
  }
  for (const wsCandidate of candidateWsSet) {
    const equivalents = enumerateProjectTaskEquivalentDigests(core, wsCandidate, {
      allowEmptyLegacyDescription: true,
      allowLegacyEmptyProviderModel: true,
    });
    if (equivalents.some(entry => entry.digest === parsed.digest)) {
      return true;
    }
  }
  return false;
}

/**
 * P03/P06/O06/Q04：统一判定项目任务草案幂等键来源（单一权威规则）。
 * - 'auto'：已标记为 auto，或（含被 cd3ff56 误标为 explicit 的旧卡）按原始快照密码学匹配任一历史自动键摘要；
 * - 'explicit'：格式不是自动键，或排除全部自动键摘要后确系真实/证据充分的旧版显式键；
 * - 'ambiguous'：其余无法证明来源的情况，必须阻止自动放行或降级。
 */
function classifyLegacyProjectTaskKeySource(
  draft: AssistantActionDraft,
  draftRow: DraftRow | null | undefined,
  options: {
    extraCandidateWsIds?: Array<string | null | undefined>;
    getAllWsIds?: () => string[];
  } = {},
): 'explicit' | 'auto' | 'ambiguous' {
  if (draft.payload._idempotencyKeySource === 'explicit') {
    // Q04：若已标记为 explicit 但密码学命中历史自动键 SHA-256 摘要，判定为被中间版本污染的自动键。
    if (matchesAnyHistoricalAutoKeyDigest(draft, options.extraCandidateWsIds, options.getAllWsIds)) {
      return 'auto';
    }
    return 'explicit';
  }
  if (draft.payload._idempotencyKeySource === 'auto') return 'auto';
  const parsed = parseProjectTaskAutoKey(draft.idempotencyKey);
  if (!parsed) return 'explicit';

  if (matchesAnyHistoricalAutoKeyDigest(draft, options.extraCandidateWsIds, options.getAllWsIds)) {
    return 'auto';
  }

  const hasOriginWs = Object.prototype.hasOwnProperty.call(draft.payload, '_originWorkspaceId');
  const hasOriginDesc = Object.prototype.hasOwnProperty.call(draft.payload, '_originDescription');
  const hasOriginRawDesc = Object.prototype.hasOwnProperty.call(draft.payload, '_originRawDescription');
  if (!hasOriginWs || !hasOriginDesc || !hasOriginRawDesc) return 'ambiguous';
  const storedFp = draftRow?.requestFingerprint ?? '';
  if (!storedFp.startsWith('v2:')) return 'ambiguous';
  const originWs = normalizeOptionalText(draft.payload._originWorkspaceId);
  const effectiveDesc = String(draft.payload._originDescription ?? '').trim();
  const pickOriginStr = (originKey: string, fallbackKey: string) => (
    Object.prototype.hasOwnProperty.call(draft.payload, originKey)
      ? normalizeOptionalText(draft.payload[originKey])
      : normalizeOptionalText(draft.payload[fallbackKey])
  );
  const harnessId = pickOriginStr('_originHarnessId', 'harnessId');
  const providerId = pickOriginStr('_originProviderId', 'providerId');
  const modelId = pickOriginStr('_originModelId', 'modelId');
  const modelSource = pickOriginStr('_originModelSource', 'modelSource');
  const reasoning = pickOriginStr('_originReasoning', 'reasoning');
  const enginePayload: Record<string, unknown> = {
    description: effectiveDesc,
    ...(harnessId ? { harnessId } : {}),
    ...(providerId ? { providerId } : {}),
    ...(modelId ? { modelId } : {}),
    ...(modelSource ? { modelSource } : {}),
    ...(reasoning ? { reasoning } : {}),
  };
  const rebuiltFp = computeAssistantDraftFingerprint({
    topicId: draft.topicId ?? null,
    draftKind: 'project_task',
    workspaceId: originWs,
    title: draft.title,
    summary: truncateSummary(draft.summary),
    payload: enginePayload,
    directExecute: draft.payload.directExecute === true,
  });
  if (storedFp === rebuiltFp) return 'explicit';
  // R02：directExecute 旧记录写入指纹时保留 autoStart/directExecute 标记，与创建逻辑保持严格一致。
  if (draft.payload.directExecute === true) {
    const directPayloadFp = computeAssistantDraftFingerprint({
      topicId: draft.topicId ?? null,
      draftKind: 'project_task',
      workspaceId: originWs,
      title: draft.title,
      summary: truncateSummary(draft.summary),
      payload: {
        ...enginePayload,
        ...(draft.payload.autoStart === true ? { autoStart: true } : {}),
        directExecute: true,
      },
      directExecute: true,
    });
    if (storedFp === directPayloadFp) return 'explicit';
  }
  return 'ambiguous';
}

/** 将自由文本检索词安全转换为 SQLite FTS5 查询表达式。 */
function buildFtsQuery(raw: string): string {
  const tokens = raw
    .trim()
    .split(/\s+/)
    .map(token => token.replaceAll(/["*^():]/g, '').trim())
    .filter(token => token.length > 0)
    .slice(0, 8);
  return tokens.map(token => `"${token}"`).join(' OR ');
}

type ProfileRow = {
  id: string;
  name: string;
  avatar: string;
  stylePrompt: string;
  defaultHarnessId: string;
  defaultProviderId: string;
  defaultModelId: string;
  defaultModelSource: 'default' | 'native' | 'creaone';
  defaultReasoning: 'auto' | 'low' | 'medium' | 'high';
  permissionCap: 'read_only' | 'standard';
  authorizedWorkspaceIdsJson: string;
  timezone: string;
  dailyTokenBudget: number | null;
  dailyCallBudget: number | null;
  dailyDurationMsBudget: number | null;
  dailyCostBudgetUsd: number | null;
  userConfiguredCostBudget: number;
  userConfiguredDurationBudget: number;
  budgetExceededAction: 'block_new' | 'pause_proactive';
  proactiveDailyCap: number;
  memoryUpkeepDailyCap: number;
  ambientMemoryEnabled: number;
  proactiveEnabled: number;
  memoryUpkeepEnabled: number;
  lastMemoryUpkeepAt: string | null;
  nextMemoryUpkeepAt: string | null;
  revision: number;
  createdAt: string;
  updatedAt: string;
};

type TopicRow = {
  sessionId: string;
  topicKind: 'home' | 'extra';
  title: string;
  workspaceId: string | null;
  overrideHarnessId: string | null;
  overrideProviderId: string | null;
  overrideModelId: string | null;
  overrideModelSource: string | null;
  queuedHarnessJson: string | null;
  sessionHarnessId: string | null;
  sessionProviderId: string | null;
  sessionModelId: string | null;
  sessionModelSource: string | null;
  hasExecutedTurn: number;
  createdAt: string;
  updatedAt: string;
};

type MemoryRow = {
  id: string;
  kind: 'rule' | 'fact' | 'experience';
  scope: string;
  title: string;
  content: string;
  pinned: number;
  sourceTopicId: string | null;
  sourceTurnId: string | null;
  confidence: number;
  expiresAt: string | null;
  revision: number;
  lastUsedAt: string | null;
  createdAt: string;
  updatedAt: string;
};

type WatchRow = {
  id: string;
  kind: 'watch' | 'periodic';
  title: string;
  prompt: string;
  workspaceId: string | null;
  originTopicId: string | null;
  ruleJson: string;
  timezone: string;
  stopPolicy: 'manual' | 'once_on_trigger' | 'until_at';
  watchConditionJson: string;
  checkMode: 'lightweight_probe' | 'full_turn';
  notifyPolicy: 'always' | 'on_anomaly';
  catchUpPolicy: 'skip' | 'latest';
  enabled: number;
  nextDueAt: string | null;
  cursorGeneration: number;
  consecutiveFailures?: number;
  cooldownUntil?: string | null;
  lastFailureAt?: string | null;
  lastNotifiedOccurrenceKey?: string | null;
  lastResultJson: string | null;
  requestFingerprint: string | null;
  idempotencyKey: string | null;
  revision: number;
  createdAt: string;
  updatedAt: string;
};

type DraftRow = {
  id: string;
  topicId: string | null;
  originMessageId: string | null;
  workspaceId: string | null;
  draftKind: 'watch' | 'periodic' | 'project_task';
  title: string;
  summary: string;
  payloadJson: string;
  requestFingerprint?: string | null;
  status: 'pending' | 'confirmed' | 'cancelled' | 'expired';
  revision: number;
  idempotencyKey: string;
  resultEntityKind: 'watch' | 'project_task' | null;
  resultEntityId: string | null;
  executionRunId: string | null;
  outboxId: string | null;
  expiresAt: string;
  createdAt: string;
  resolvedAt: string | null;
};

function mapProfile(row: ProfileRow): AssistantProfile {
  return {
    id: ASSISTANT_PROFILE_ID,
    name: row.name,
    avatar: row.avatar,
    stylePrompt: row.stylePrompt,
    defaultHarnessId: row.defaultHarnessId,
    defaultProviderId: row.defaultProviderId,
    defaultModelId: row.defaultModelId,
    defaultModelSource: row.defaultModelSource,
    defaultReasoning: row.defaultReasoning,
    permissionCap: row.permissionCap,
    authorizedWorkspaceIds: safeJson<string[]>(row.authorizedWorkspaceIdsJson, []),
    timezone: row.timezone,
    ambientMemoryEnabled: Boolean(row.ambientMemoryEnabled),
    proactiveEnabled: Boolean(row.proactiveEnabled),
    memoryUpkeepEnabled: Boolean(row.memoryUpkeepEnabled),
    lastMemoryUpkeepAt: row.lastMemoryUpkeepAt ?? null,
    nextMemoryUpkeepAt: row.nextMemoryUpkeepAt ?? null,
    revision: row.revision,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function mapTopic(row: TopicRow): AssistantTopic {
  const overrideEngine: AssistantEngineSpec | null = row.overrideHarnessId
    ? {
        harnessId: row.overrideHarnessId,
        providerId: row.overrideProviderId ?? '',
        modelId: row.overrideModelId ?? '',
        modelSource: (row.overrideModelSource === 'native' || row.overrideModelSource === 'creaone'
          ? row.overrideModelSource : 'default'),
      }
    : null;
  const lastExecutedEngine: AssistantEngineSpec | null = row.hasExecutedTurn && row.sessionHarnessId
    ? {
        harnessId: row.sessionHarnessId,
        providerId: row.sessionProviderId ?? '',
        modelId: row.sessionModelId ?? '',
        modelSource: (row.sessionModelSource === 'native' || row.sessionModelSource === 'creaone'
          ? row.sessionModelSource : 'default'),
      }
    : null;
  return {
    sessionId: row.sessionId,
    topicKind: row.topicKind,
    title: row.title,
    workspaceId: row.workspaceId,
    overrideEngine,
    queuedEngine: safeJson<AssistantEngineSpec | null>(row.queuedHarnessJson, null),
    runningEngine: null,
    lastExecutedEngine,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function mapMemory(row: MemoryRow): AssistantMemory {
  return {
    id: row.id,
    kind: row.kind,
    scope: row.scope,
    title: row.title,
    content: row.content,
    pinned: Boolean(row.pinned),
    sourceTopicId: row.sourceTopicId,
    sourceTurnId: row.sourceTurnId,
    confidence: row.confidence,
    expiresAt: row.expiresAt,
    revision: row.revision,
    lastUsedAt: row.lastUsedAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function mapWatch(row: WatchRow): AssistantWatch {
  return {
    id: row.id,
    kind: row.kind,
    title: row.title,
    prompt: row.prompt,
    workspaceId: row.workspaceId,
    originTopicId: row.originTopicId,
    rule: safeJson<ScheduleRule>(row.ruleJson, { scheduleType: 'daily', time: '09:00' }),
    timezone: row.timezone,
    stopPolicy: row.stopPolicy,
    watchCondition: safeJson<Record<string, unknown>>(row.watchConditionJson, {}),
    checkMode: row.checkMode,
    notifyPolicy: row.notifyPolicy,
    catchUpPolicy: row.catchUpPolicy,
    enabled: Boolean(row.enabled),
    nextDueAt: row.nextDueAt,
    cursorGeneration: row.cursorGeneration,
    consecutiveFailures: Number(row.consecutiveFailures ?? 0),
    cooldownUntil: row.cooldownUntil ?? null,
    lastFailureAt: row.lastFailureAt ?? null,
    lastNotifiedOccurrenceKey: row.lastNotifiedOccurrenceKey ?? null,
    lastResult: row.lastResultJson ? safeJson<Record<string, unknown>>(row.lastResultJson, {}) : null,
    idempotencyKey: row.idempotencyKey,
    revision: row.revision,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function mapDraft(row: DraftRow): AssistantActionDraft {
  return {
    id: row.id,
    topicId: row.topicId,
    originMessageId: row.originMessageId,
    workspaceId: row.workspaceId,
    draftKind: row.draftKind,
    title: row.title,
    summary: row.summary,
    payload: safeJson<Record<string, unknown>>(row.payloadJson, {}),
    status: row.status,
    revision: row.revision,
    idempotencyKey: row.idempotencyKey,
    resultEntityKind: row.resultEntityKind,
    resultEntityId: row.resultEntityId,
    executionRunId: row.executionRunId,
    outboxId: row.outboxId,
    expiresAt: row.expiresAt,
    createdAt: row.createdAt,
    resolvedAt: row.resolvedAt,
  };
}

const PROFILE_SELECT = `SELECT
  id, name, avatar, style_prompt AS stylePrompt,
  default_harness_id AS defaultHarnessId, default_provider_id AS defaultProviderId,
  default_model_id AS defaultModelId, default_model_source AS defaultModelSource,
  default_reasoning AS defaultReasoning, permission_cap AS permissionCap,
  authorized_workspace_ids_json AS authorizedWorkspaceIdsJson, timezone,
  daily_token_budget AS dailyTokenBudget, daily_call_budget AS dailyCallBudget,
  daily_duration_ms_budget AS dailyDurationMsBudget, daily_cost_budget_usd AS dailyCostBudgetUsd,
  user_configured_cost_budget AS userConfiguredCostBudget,
  user_configured_duration_budget AS userConfiguredDurationBudget,
  budget_exceeded_action AS budgetExceededAction,
  proactive_daily_cap AS proactiveDailyCap, memory_upkeep_daily_cap AS memoryUpkeepDailyCap,
  ambient_memory_enabled AS ambientMemoryEnabled, proactive_enabled AS proactiveEnabled,
  memory_upkeep_enabled AS memoryUpkeepEnabled,
  last_memory_upkeep_at AS lastMemoryUpkeepAt, next_memory_upkeep_at AS nextMemoryUpkeepAt,
  revision,
  created_at AS createdAt, updated_at AS updatedAt
  FROM assistant_profile WHERE id='default'`;

const TOPIC_SELECT = `SELECT
  t.session_id AS sessionId, t.topic_kind AS topicKind, s.title AS title,
  t.workspace_id AS workspaceId,
  t.override_harness_id AS overrideHarnessId, t.override_provider_id AS overrideProviderId,
  t.override_model_id AS overrideModelId, t.override_model_source AS overrideModelSource,
  t.queued_harness_json AS queuedHarnessJson,
  s.active_harness AS sessionHarnessId, s.active_provider AS sessionProviderId,
  s.active_model AS sessionModelId, s.active_model_source AS sessionModelSource,
  EXISTS(SELECT 1 FROM events e WHERE e.session_id = t.session_id AND e.type = 'turn_started') AS hasExecutedTurn,
  t.created_at AS createdAt, t.updated_at AS updatedAt
  FROM assistant_topics t JOIN sessions s ON s.id = t.session_id`;

const MEMORY_SELECT = `SELECT
  id, kind, scope, title, content, pinned,
  source_topic_id AS sourceTopicId, source_turn_id AS sourceTurnId,
  confidence, expires_at AS expiresAt, revision, last_used_at AS lastUsedAt,
  created_at AS createdAt, updated_at AS updatedAt
  FROM assistant_memories`;

const WATCH_SELECT = `SELECT
  id, kind, title, prompt, workspace_id AS workspaceId, origin_topic_id AS originTopicId,
  rule_json AS ruleJson, timezone, stop_policy AS stopPolicy,
  watch_condition_json AS watchConditionJson, check_mode AS checkMode,
  notify_policy AS notifyPolicy, catch_up_policy AS catchUpPolicy,
  enabled, next_due_at AS nextDueAt, cursor_generation AS cursorGeneration,
  consecutive_failures AS consecutiveFailures, cooldown_until AS cooldownUntil,
  last_failure_at AS lastFailureAt, last_notified_occurrence_key AS lastNotifiedOccurrenceKey,
  last_result_json AS lastResultJson, request_fingerprint AS requestFingerprint,
  idempotency_key AS idempotencyKey,
  revision, created_at AS createdAt, updated_at AS updatedAt
  FROM assistant_watches`;

const DRAFT_SELECT = `SELECT
  id, topic_id AS topicId, origin_message_id AS originMessageId,
  workspace_id AS workspaceId, draft_kind AS draftKind, title, summary,
  payload_json AS payloadJson, request_fingerprint AS requestFingerprint,
  status, revision, idempotency_key AS idempotencyKey,
  result_entity_kind AS resultEntityKind, result_entity_id AS resultEntityId,
  execution_run_id AS executionRunId, outbox_id AS outboxId,
  expires_at AS expiresAt, created_at AS createdAt, resolved_at AS resolvedAt
  FROM assistant_action_drafts`;

/** V2.1 全局唯一长期个人助手数据仓储。 */
export class PersonalAssistantRepository {
  private readonly store: Store;

  constructor(store: Store) {
    this.store = store;
  }

  private ensureProfileRow(): ProfileRow {
    const existing = this.store.get<ProfileRow>(PROFILE_SELECT);
    if (existing) return existing;
    const now = nowIso();
    this.store.run(
      `INSERT OR IGNORE INTO assistant_profile(
        id, name, avatar, style_prompt, default_harness_id, default_provider_id,
        default_model_id, default_model_source, default_reasoning, permission_cap,
        authorized_workspace_ids_json, timezone,
        daily_token_budget, daily_call_budget, daily_duration_ms_budget, daily_cost_budget_usd,
        budget_exceeded_action, proactive_daily_cap, memory_upkeep_daily_cap,
        ambient_memory_enabled, proactive_enabled, memory_upkeep_enabled, revision, created_at, updated_at
      ) VALUES ('default','我的 Bot','','自然、简洁、主动跟进重要事项','creaone-native','','','default',
        'auto','standard','[]','Asia/Shanghai',
        NULL,NULL,NULL,NULL,'pause_proactive',24,2,1,0,0,1,?,?)`,
      now, now,
    );
    return this.store.get<ProfileRow>(PROFILE_SELECT)!;
  }

  getProfile(): AssistantProfile {
    return mapProfile(this.ensureProfileRow());
  }

  /** 更新助手单例配置（CAS），并返回被撤销的项目列表和是否发生权限降级。 */
  updateProfile(
    raw: AssistantProfilePatch,
    nowDate = new Date(),
    upkeepIntervalMs = 6 * 60 * 60_000,
  ): {
    profile: AssistantProfile;
    revokedWorkspaceIds: string[];
    permissionDowngraded: boolean;
    invalidated: {
      pausedWatchIds: string[];
      cancelledRunIds: string[];
      clearedBindingSessionIds: string[];
      cancelledRuns: Array<{ runId: string; taskId: string | null; sessionId: string | null; queueItemId: string | null }>;
    };
  } {
    const input = assistantProfilePatchSchema.parse(raw);
    return this.store.transaction(() => {
      const currentRow = this.ensureProfileRow();
      const current = mapProfile(currentRow);
      if (input.expectedRevision !== undefined && current.revision !== input.expectedRevision) {
        throw new ApiError(40901, '助手配置已变更，请刷新后重试');
      }
      if (input.authorizedWorkspaceIds !== undefined) {
        const deduped = [...new Set(input.authorizedWorkspaceIds)];
        for (const wsId of deduped) {
          const ws = this.store.get<{ id: string; kind: string }>(
            'SELECT id, kind FROM workspaces WHERE id=?', wsId,
          );
          if (!ws || ws.kind === 'personal') {
            throw new ApiError(40001, `无效的授权项目工作空间：${wsId}`);
          }
        }
      }
      const nextAuthorized = input.authorizedWorkspaceIds !== undefined
        ? [...new Set(input.authorizedWorkspaceIds)]
        : current.authorizedWorkspaceIds;
      const revokedWorkspaceIds = current.authorizedWorkspaceIds.filter(id => !nextAuthorized.includes(id));
      const nextPermissionCap = input.permissionCap ?? current.permissionCap;
      const permissionDowngraded = current.permissionCap === 'standard' && nextPermissionCap === 'read_only';
      const nextUpkeepEnabled = input.memoryUpkeepEnabled ?? current.memoryUpkeepEnabled;
      const nextUpkeepAt = !nextUpkeepEnabled
        ? null
        : current.nextMemoryUpkeepAt
          ? current.nextMemoryUpkeepAt
          : new Date(nowDate.getTime() + Math.max(1_000, upkeepIntervalMs)).toISOString();
      const now = nowDate.toISOString();
      this.store.run(
        `UPDATE assistant_profile SET
          name=?, avatar=?, style_prompt=?,
          default_harness_id=?, default_provider_id=?, default_model_id=?, default_model_source=?, default_reasoning=?,
          permission_cap=?, authorized_workspace_ids_json=?, timezone=?,
          daily_token_budget=NULL, daily_call_budget=NULL, daily_duration_ms_budget=NULL, daily_cost_budget_usd=NULL,
          user_configured_cost_budget=0, user_configured_duration_budget=0,
          ambient_memory_enabled=?, proactive_enabled=?, memory_upkeep_enabled=?,
          next_memory_upkeep_at=?,
          revision=revision+1, updated_at=?
        WHERE id='default' AND revision=?`,
        input.name ?? current.name,
        input.avatar ?? current.avatar,
        input.stylePrompt ?? current.stylePrompt,
        input.defaultHarnessId ?? current.defaultHarnessId,
        input.defaultProviderId ?? current.defaultProviderId,
        input.defaultModelId ?? current.defaultModelId,
        input.defaultModelSource ?? current.defaultModelSource,
        input.defaultReasoning ?? current.defaultReasoning,
        nextPermissionCap,
        JSON.stringify(nextAuthorized),
        input.timezone ?? current.timezone,
        (input.ambientMemoryEnabled ?? current.ambientMemoryEnabled) ? 1 : 0,
        (input.proactiveEnabled ?? current.proactiveEnabled) ? 1 : 0,
        nextUpkeepEnabled ? 1 : 0,
        nextUpkeepAt,
        now,
        current.revision,
      );
      // P1-01：与授权变更同一数据库事务完成守望暂停、助手排队取消与绑定清理，失败整笔回滚。
      const invalidated = (revokedWorkspaceIds.length > 0 || permissionDowngraded)
        ? this.invalidateRevokedWorkspaceAccess(revokedWorkspaceIds, permissionDowngraded)
        : { pausedWatchIds: [], cancelledRunIds: [], clearedBindingSessionIds: [], cancelledRuns: [] };
      return {
        profile: this.getProfile(),
        revokedWorkspaceIds,
        permissionDowngraded,
        invalidated,
      };
    });
  }

  /** 单独推进自动记忆整理调度时间戳，不扰动用户配置乐观锁修订号。 */
  setMemoryUpkeepSchedule(input: { lastAt?: string | null; nextAt: string | null }, nowDate = new Date()): void {
    this.ensureProfileRow();
    if (input.lastAt !== undefined) {
      this.store.run(
        `UPDATE assistant_profile SET last_memory_upkeep_at=?, next_memory_upkeep_at=?, updated_at=? WHERE id='default'`,
        input.lastAt, input.nextAt, nowDate.toISOString(),
      );
    } else {
      this.store.run(
        `UPDATE assistant_profile SET next_memory_upkeep_at=?, updated_at=? WHERE id='default'`,
        input.nextAt, nowDate.toISOString(),
      );
    }
  }

  /** 以期望旧值 CAS 校准自动记忆整理的 next_memory_upkeep_at，避免覆盖并发排期更新。 */
  healMemoryUpkeepSchedule(expectedNextAt: string | null, nextAt: string, nowDate = new Date()): boolean {
    this.ensureProfileRow();
    const info = this.store.run(
      `UPDATE assistant_profile SET next_memory_upkeep_at=?, updated_at=?
       WHERE id='default' AND next_memory_upkeep_at IS ?`,
      nextAt, nowDate.toISOString(), expectedNextAt,
    );
    return Number(info.changes) === 1;
  }

  /** 判断指定工作空间当前是否在白名单内。 */
  isWorkspaceAuthorized(workspaceId: string, profile?: AssistantProfile): boolean {
    if (!workspaceId || workspaceId === PERSONAL_WORKSPACE_ID) return false;
    const current = profile ?? this.getProfile();
    return current.authorizedWorkspaceIds.includes(workspaceId);
  }

  /** 撤销授权或降级权限后，仅清理受影响的助手守望、助手排队任务与话题原生会话绑定，严禁影响无关普通项目任务。 */
  invalidateRevokedWorkspaceAccess(revokedWorkspaceIds: string[], permissionDowngraded = false): {
    pausedWatchIds: string[];
    cancelledRunIds: string[];
    clearedBindingSessionIds: string[];
    cancelledRuns: Array<{ runId: string; taskId: string | null; sessionId: string | null; queueItemId: string | null }>;
  } {
    if (!revokedWorkspaceIds.length && !permissionDowngraded) {
      return { pausedWatchIds: [], cancelledRunIds: [], clearedBindingSessionIds: [], cancelledRuns: [] };
    }
    return this.store.transaction(() => {
      const now = nowIso();
      const pausedWatchIds: string[] = [];
      const cancelledRunIds: string[] = [];
      const clearedBindingSessionIds: string[] = [];
      const cancelledRuns: Array<{ runId: string; taskId: string | null; sessionId: string | null; queueItemId: string | null }> = [];

      const cancelAssistantRunRow = (
        row: { id: string; taskId: string | null; sessionId: string | null; queueItemId: string | null },
        reason: string,
        eventMessage: string,
      ) => {
        if (cancelledRunIds.includes(row.id)) return;
        this.store.run(
          `UPDATE execution_runs SET status='cancelled', reason=?,
            ended_at=?, updated_at=? WHERE id=? AND status IN ('pending','queued')`,
          reason, now, now, row.id,
        );
        this.store.run(
          `UPDATE execution_outbox SET state='cancelled', last_error=?,
            updated_at=? WHERE run_id=? AND state IN ('pending','dispatching','retry_wait')`,
          reason, now, row.id,
        );
        if (row.taskId) {
          const info = this.store.run(
            `UPDATE project_tasks SET status='cancelled', active_run_id=NULL,
              revision=revision+1, updated_at=?
             WHERE id=? AND active_run_id=?`,
            now, row.taskId, row.id,
          );
          if (Number(info.changes) > 0) {
            this.store.run(
              `INSERT INTO project_task_events(id, task_id, kind, message, metadata_json, created_at)
               VALUES (?, ?, 'cancelled', ?, ?, ?)`,
              randomUUID(), row.taskId, eventMessage, JSON.stringify({ runId: row.id, reason }), now,
            );
          }
        }
        cancelledRunIds.push(row.id);
        cancelledRuns.push({
          runId: row.id,
          taskId: row.taskId,
          sessionId: row.sessionId,
          queueItemId: row.queueItemId,
        });
      };

      if (revokedWorkspaceIds.length > 0) {
        const placeholders = revokedWorkspaceIds.map(() => '?').join(',');
        // 1. 暂停绑定被撤销项目的守望/周期计划。
        const watchRows = this.store.all<{ id: string }>(
          `SELECT id FROM assistant_watches WHERE enabled=1 AND workspace_id IN (${placeholders})`,
          ...revokedWorkspaceIds,
        );
        for (const row of watchRows) {
          this.store.run(
            'UPDATE assistant_watches SET enabled=0, next_due_at=NULL, revision=revision+1, updated_at=? WHERE id=?',
            now, row.id,
          );
          pausedWatchIds.push(row.id);
        }
        // 2. 仅取消属于个人助手/守望的待执行排队任务，严禁误伤 trigger IN ('task','review') 的普通项目任务。
        const runRows = this.store.all<{
          id: string; taskId: string | null; sessionId: string | null; queueItemId: string | null;
        }>(
          `SELECT id, task_id AS taskId, session_id AS sessionId, queue_item_id AS queueItemId
           FROM execution_runs
           WHERE workspace_id IN (${placeholders})
             AND trigger IN ('assistant','watch')
             AND status IN ('pending','queued')`,
          ...revokedWorkspaceIds,
        );
        for (const row of runRows) {
          cancelAssistantRunRow(row, 'workspace_authorization_revoked', '项目授权已撤销，已取消助手排队任务');
        }
        // 3. 清理绑定被撤销项目的助手话题外部原生会话恢复句柄，防止恢复越权上下文。
        const topicRows = this.store.all<{ sessionId: string }>(
          `SELECT session_id AS sessionId FROM assistant_topics WHERE workspace_id IN (${placeholders})`,
          ...revokedWorkspaceIds,
        );
        for (const row of topicRows) {
          this.store.run('DELETE FROM session_harness_bindings WHERE session_id=?', row.sessionId);
          clearedBindingSessionIds.push(row.sessionId);
        }
      }

      if (permissionDowngraded) {
        // 降级只读时仅清理助手待执行的标准写入类排队任务，不影响普通项目任务。
        const queuedRows = this.store.all<{
          id: string; taskId: string | null; sessionId: string | null; queueItemId: string | null;
        }>(
          `SELECT id, task_id AS taskId, session_id AS sessionId, queue_item_id AS queueItemId
           FROM execution_runs
           WHERE trigger='assistant' AND status IN ('pending','queued')`,
        );
        for (const row of queuedRows) {
          cancelAssistantRunRow(row, 'permission_downgraded_read_only', '助手权限已降级为只读，已取消助手排队任务');
        }
      }

      return { pausedWatchIds, cancelledRunIds, clearedBindingSessionIds, cancelledRuns };
    });
  }

  /** 确保个人助手全局唯一主对话存在并返回。 */
  ensureHomeTopic(): AssistantTopic {
    const existing = this.store.get<TopicRow>(`${TOPIC_SELECT} WHERE t.topic_kind='home' LIMIT 1`);
    if (existing) return mapTopic(existing);
    return this.store.transaction(() => {
      const again = this.store.get<TopicRow>(`${TOPIC_SELECT} WHERE t.topic_kind='home' LIMIT 1`);
      if (again) return mapTopic(again);
      const profile = this.getProfile();
      const now = nowIso();
      const sessionId = `assistant-home-${randomUUID()}`;
      this.store.run(
        `INSERT INTO sessions(
          id, workspace_id, title, title_auto, scene, permission_mode, active_harness, active_model,
          active_provider, active_model_source, updated_at
        ) VALUES (?, ?, '主对话', 0, 'assistant', ?, ?, ?, ?, ?, ?)`,
        sessionId,
        PERSONAL_WORKSPACE_ID,
        profile.permissionCap,
        profile.defaultHarnessId,
        profile.defaultModelId,
        profile.defaultProviderId,
        profile.defaultModelSource,
        now,
      );
      this.store.run(
        `INSERT INTO assistant_topics(session_id, topic_kind, workspace_id, created_at, updated_at)
         VALUES (?, 'home', NULL, ?, ?)`,
        sessionId, now, now,
      );
      return this.getTopic(sessionId)!;
    });
  }

  listTopics(): AssistantTopic[] {
    this.ensureHomeTopic();
    const rows = this.store.all<TopicRow>(
      `${TOPIC_SELECT} ORDER BY (t.topic_kind='home') DESC, t.updated_at DESC`,
    );
    return rows.map(mapTopic);
  }

  getTopic(sessionId: string): AssistantTopic | null {
    const row = this.store.get<TopicRow>(`${TOPIC_SELECT} WHERE t.session_id=? LIMIT 1`, sessionId);
    return row ? mapTopic(row) : null;
  }

  createTopic(title = '新话题', workspaceId?: string | null): AssistantTopic {
    if (workspaceId && !this.isWorkspaceAuthorized(workspaceId)) {
      throw new ApiError(40301, '只能为已授权项目创建绑定话题');
    }
    const profile = this.getProfile();
    const now = nowIso();
    const sessionId = `assistant-topic-${randomUUID()}`;
    return this.store.transaction(() => {
      this.store.run(
        `INSERT INTO sessions(
          id, workspace_id, title, title_auto, scene, permission_mode, active_harness, active_model,
          active_provider, active_model_source, updated_at
        ) VALUES (?, ?, ?, 0, 'assistant', ?, ?, ?, ?, ?, ?)`,
        sessionId,
        PERSONAL_WORKSPACE_ID,
        title.trim() || '新话题',
        profile.permissionCap,
        profile.defaultHarnessId,
        profile.defaultModelId,
        profile.defaultProviderId,
        profile.defaultModelSource,
        now,
      );
      this.store.run(
        `INSERT INTO assistant_topics(session_id, topic_kind, workspace_id, created_at, updated_at)
         VALUES (?, 'extra', ?, ?, ?)`,
        sessionId, workspaceId ?? null, now, now,
      );
      return this.getTopic(sessionId)!;
    });
  }

  /** 为话题设置待生效的下一轮底座（不中断当前正在执行的轮次）。 */
  queueTopicEngine(sessionId: string, engine: AssistantEngineSpec): AssistantTopic {
    const topic = this.getTopic(sessionId);
    if (!topic) throw new ApiError(40401, '助手话题不存在');
    const now = nowIso();
    this.store.run(
      'UPDATE assistant_topics SET queued_harness_json=?, updated_at=? WHERE session_id=?',
      JSON.stringify(engine), now, sessionId,
    );
    return this.getTopic(sessionId)!;
  }

  /** 在安全轮次边界把待生效底座推进为本话题当前覆盖底座。 */
  promoteQueuedTopicEngine(sessionId: string): AssistantTopic | null {
    const topic = this.getTopic(sessionId);
    if (!topic || !topic.queuedEngine) return topic;
    const next = topic.queuedEngine;
    const now = nowIso();
    this.store.run(
      `UPDATE assistant_topics SET
        override_harness_id=?, override_provider_id=?, override_model_id=?, override_model_source=?,
        queued_harness_json=NULL, updated_at=?
       WHERE session_id=?`,
      next.harnessId, next.providerId, next.modelId, next.modelSource, now, sessionId,
    );
    return this.getTopic(sessionId);
  }

  /** 恢复助手默认底座：清除本话题覆盖与待生效队列。 */
  clearTopicEngine(sessionId: string): AssistantTopic {
    const topic = this.getTopic(sessionId);
    if (!topic) throw new ApiError(40401, '助手话题不存在');
    const now = nowIso();
    this.store.run(
      `UPDATE assistant_topics SET
        override_harness_id=NULL, override_provider_id=NULL, override_model_id=NULL,
        override_model_source=NULL, queued_harness_json=NULL, updated_at=?
       WHERE session_id=?`,
      now, sessionId,
    );
    return this.getTopic(sessionId)!;
  }

  listMemories(filters: { scope?: string; query?: string; includeExpired?: boolean } = {}): AssistantMemory[] {
    const profile = this.getProfile();
    const allowedScopes = ['personal', ...profile.authorizedWorkspaceIds];
    const conditions: string[] = [];
    const params: SQLInputValue[] = [];
    if (filters.scope) {
      // P1-01：撤权项目记忆隐藏（保留记录，重新授权即可恢复）。
      if (!allowedScopes.includes(filters.scope)) return [];
      conditions.push('scope=?');
      params.push(filters.scope);
    } else {
      const placeholders = allowedScopes.map(() => '?').join(',');
      conditions.push(`scope IN (${placeholders})`);
      params.push(...allowedScopes);
    }
    if (!filters.includeExpired) {
      conditions.push('(expires_at IS NULL OR expires_at > ?)');
      params.push(nowIso());
    }
    const fts = filters.query ? buildFtsQuery(filters.query) : '';
    if (fts) {
      conditions.push('id IN (SELECT memory_id FROM assistant_memories_fts WHERE assistant_memories_fts MATCH ?)');
      params.push(fts);
    }
    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    return this.store.all<MemoryRow>(
      `${MEMORY_SELECT} ${where} ORDER BY pinned DESC, (kind='rule') DESC, updated_at DESC`,
      ...params,
    ).map(mapMemory);
  }

  /**
   * 严格的跨空间记忆检索（P1-2）：
   * 始终读取 scope='personal' 个人记忆；仅当显式传入已授权 workspaceId 时叠加该项目记忆，
   * 严禁根据自由文本猜测或泄露未授权项目记忆。
   */
  searchMemoriesForContext(input: {
    workspaceId?: string | null;
    query?: string;
    limit?: number;
  }): AssistantMemory[] {
    const profile = this.getProfile();
    const scopes = ['personal'];
    if (input.workspaceId && this.isWorkspaceAuthorized(input.workspaceId, profile)) {
      scopes.push(input.workspaceId);
    }
    const placeholders = scopes.map(() => '?').join(',');
    const limit = Math.max(1, Math.min(100, input.limit ?? 30));
    const now = nowIso();
    const fts = input.query ? buildFtsQuery(input.query) : '';
    if (fts) {
      const matched = this.store.all<MemoryRow>(
        `${MEMORY_SELECT}
         WHERE scope IN (${placeholders}) AND (expires_at IS NULL OR expires_at > ?)
           AND (pinned=1 OR kind='rule' OR id IN (SELECT memory_id FROM assistant_memories_fts WHERE assistant_memories_fts MATCH ?))
         ORDER BY (kind='rule') DESC, pinned DESC, confidence DESC, updated_at DESC
         LIMIT ?`,
        ...scopes, now, fts, limit,
      );
      return matched.map(mapMemory);
    }
    return this.store.all<MemoryRow>(
      `${MEMORY_SELECT}
       WHERE scope IN (${placeholders}) AND (expires_at IS NULL OR expires_at > ?)
       ORDER BY (kind='rule') DESC, pinned DESC, confidence DESC, updated_at DESC
       LIMIT ?`,
      ...scopes, now, limit,
    ).map(mapMemory);
  }

  createMemory(raw: AssistantMemoryCreate): AssistantMemory {
    const input = assistantMemoryCreateSchema.parse(raw);
    if (containsSecret(`${input.title}\n${input.content}`)) {
      throw new ApiError(40001, '检测到疑似密钥、Token 或私钥内容，已拒绝写入长期记忆');
    }
    if (input.scope !== 'personal' && !this.isWorkspaceAuthorized(input.scope)) {
      throw new ApiError(40301, '不能为未授权项目写入记忆');
    }
    const id = `amem-${randomUUID()}`;
    const now = nowIso();
    this.store.run(
      `INSERT INTO assistant_memories(
        id, kind, scope, title, content, pinned, source_topic_id, source_turn_id,
        confidence, expires_at, revision, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
      id, input.kind, input.scope, input.title, input.content, input.pinned ? 1 : 0,
      input.sourceTopicId ?? null, input.sourceTurnId ?? null,
      input.confidence, input.expiresAt ?? null, now, now,
    );
    return mapMemory(this.store.get<MemoryRow>(`${MEMORY_SELECT} WHERE id=?`, id)!);
  }

  updateMemory(id: string, raw: AssistantMemoryPatch): AssistantMemory {
    const input = assistantMemoryPatchSchema.parse(raw);
    return this.store.transaction(() => {
      const profile = this.getProfile();
      const existing = this.store.get<MemoryRow>(`${MEMORY_SELECT} WHERE id=?`, id);
      if (!existing) throw new ApiError(40401, '记忆条目不存在');
      // P1-01：同时核验源 scope 与目标 scope，禁止改写已撤权项目记忆（防洗白为 personal）。
      if (existing.scope !== 'personal' && !this.isWorkspaceAuthorized(existing.scope, profile)) {
        throw new ApiError(40301, '该记忆所属项目授权已被撤销，请重新授权后再编辑');
      }
      // P1-02：强制 expectedRevision 乐观锁校验。
      if (existing.revision !== input.expectedRevision) {
        throw new ApiError(40901, '该记忆已被并发更新，请刷新后重试');
      }
      const nextTitle = input.title ?? existing.title;
      const nextContent = input.content ?? existing.content;
      if (containsSecret(`${nextTitle}\n${nextContent}`)) {
        throw new ApiError(40001, '检测到疑似密钥、Token 或私钥内容，已拒绝写入长期记忆');
      }
      const nextScope = input.scope ?? existing.scope;
      if (nextScope !== 'personal' && !this.isWorkspaceAuthorized(nextScope, profile)) {
        throw new ApiError(40301, '不能将记忆转移至未授权项目');
      }
      const now = nowIso();
      const info = this.store.run(
        `UPDATE assistant_memories SET
          kind=?, scope=?, title=?, content=?, pinned=?, expires_at=?,
          revision=revision+1, updated_at=?
         WHERE id=? AND revision=?`,
        input.kind ?? existing.kind,
        nextScope,
        nextTitle,
        nextContent,
        input.pinned !== undefined ? (input.pinned ? 1 : 0) : existing.pinned,
        input.expiresAt !== undefined ? input.expiresAt : existing.expiresAt,
        now, id, existing.revision,
      );
      if (Number(info.changes) !== 1) {
        throw new ApiError(40901, '该记忆已被并发更新，请刷新后重试');
      }
      return mapMemory(this.store.get<MemoryRow>(`${MEMORY_SELECT} WHERE id=?`, id)!);
    });
  }

  deleteMemory(id: string): { id: string } {
    return this.store.transaction(() => {
      const existing = this.store.get<MemoryRow>(`${MEMORY_SELECT} WHERE id=?`, id);
      if (!existing) throw new ApiError(40401, '记忆条目不存在');
      if (existing.scope !== 'personal' && !this.isWorkspaceAuthorized(existing.scope)) {
        throw new ApiError(40301, '该记忆所属项目授权已被撤销，请重新授权后再操作');
      }
      this.store.run('DELETE FROM assistant_memories WHERE id=?', id);
      return { id };
    });
  }

  touchMemoryUsage(ids: string[]): void {
    if (!ids.length) return;
    const usedAt = nowIso();
    const placeholders = ids.map(() => '?').join(',');
    this.store.run(
      `UPDATE assistant_memories SET last_used_at=? WHERE id IN (${placeholders})`,
      usedAt, ...ids,
    );
  }

  listWatches(): AssistantWatch[] {
    return this.store.all<WatchRow>(
      `${WATCH_SELECT} ORDER BY enabled DESC, updated_at DESC`,
    ).map(mapWatch);
  }

  getWatch(id: string): AssistantWatch | null {
    const row = this.store.get<WatchRow>(`${WATCH_SELECT} WHERE id=? LIMIT 1`, id);
    return row ? mapWatch(row) : null;
  }

  /** 查询已到期的启用守望/周期计划。 */
  dueWatches(atIso: string): AssistantWatch[] {
    return this.store.all<WatchRow>(
      `${WATCH_SELECT} WHERE enabled=1 AND next_due_at IS NOT NULL AND next_due_at <= ?
       ORDER BY next_due_at ASC, id ASC`,
      atIso,
    ).map(mapWatch);
  }

  /** 查询所有启用守望中最早的下次到期时间。 */
  nextWatchDueAt(): string | null {
    const row = this.store.get<{ nextDueAt: string | null }>(
      `SELECT MIN(
         CASE WHEN cooldown_until IS NOT NULL AND cooldown_until > next_due_at THEN cooldown_until ELSE next_due_at END
       ) AS nextDueAt
       FROM assistant_watches WHERE enabled=1 AND next_due_at IS NOT NULL`,
    );
    return row?.nextDueAt ?? null;
  }

  /**
   * 按版本与游标 CAS 校准单一守望的下次到期时间；并发更新或计划已暂停时返回 false，
   * 绝不覆盖用户刚做的修改。
   */
  healWatchNextDueAt(watchId: string, input: {
    expectedRevision: number;
    expectedCursorGeneration: number;
    nextDueAt: string | null;
    nowDate?: Date;
  }): boolean {
    const now = (input.nowDate ?? new Date()).toISOString();
    const info = this.store.run(
      `UPDATE assistant_watches SET next_due_at=?, updated_at=?
       WHERE id=? AND revision=? AND cursor_generation=? AND enabled=1`,
      input.nextDueAt, now, watchId, input.expectedRevision, input.expectedCursorGeneration,
    );
    return Number(info.changes) === 1;
  }

  /** 检查未命中、跳过或停用后推进守望状态，必要时幂等记录 skipped 运行，并同事务标记 occurrence 业务状态已结算（保留待到账用量状态）。 */
  advanceWatchAfterCheck(watchId: string, input: {
    expectedRevision: number;
    requireEnabled?: boolean;
    nextDueAt: string | null;
    enabled?: boolean;
    lastResult: Record<string, unknown>;
    newCondition?: Record<string, unknown>;
    nowDate?: Date;
    occurrenceKey?: string;
    scheduledFor?: string;
    waiveUsage?: boolean;
    skipRun?: { occurrenceKey: string; scheduledFor: string; reason: string };
  }): AssistantWatch {
    return this.store.transaction(() => {
      const existing = this.getWatch(watchId);
      if (!existing) throw new ApiError(40401, '守望或计划不存在');
      if (existing.revision !== input.expectedRevision) {
        throw new ApiError(40901, '该守望或计划已变更，请刷新后重试');
      }
      if (input.requireEnabled && !existing.enabled) {
        throw new ApiError(40901, '该守望或计划已暂停，放弃写回旧检查结果');
      }
      const now = (input.nowDate ?? new Date()).toISOString();
      // P1-05：单次计划或无后续槽位时统一收敛为停用终态。
      const isOnceEnded = existing.rule.scheduleType === 'once' || !input.nextDueAt;
      const nextEnabled = isOnceEnded ? false : (input.enabled !== undefined ? input.enabled : existing.enabled);
      const nextCondition = input.newCondition ?? existing.watchCondition;
      if (input.skipRun) {
        this.store.run(
          `INSERT OR IGNORE INTO execution_runs(
            id, task_id, watch_id, scheduled_for, trigger, job_kind, idempotency_key,
            assignment_revision, config_snapshot_json, workspace_id, session_id,
            status, reason, evidence_refs_json, notify_state, started_at, ended_at, created_at, updated_at
          ) VALUES (?, NULL, ?, ?, 'watch', 'watch_check', ?, ?, ?, ?, ?, 'skipped', ?, '[]', 'silent', ?, ?, ?, ?)`,
          `run-watch-skip-${randomUUID()}`,
          existing.id,
          input.skipRun.scheduledFor,
          input.skipRun.occurrenceKey,
          existing.revision,
          JSON.stringify({ checkMode: existing.checkMode, stopPolicy: existing.stopPolicy }),
          existing.workspaceId ?? PERSONAL_WORKSPACE_ID,
          existing.originTopicId,
          input.skipRun.reason,
          now, now, now, now,
        );
      }
      const info = this.store.run(
        `UPDATE assistant_watches SET
          enabled=?, next_due_at=?, watch_condition_json=?, last_result_json=?,
          consecutive_failures=CASE WHEN ? THEN 0 ELSE consecutive_failures END,
          cooldown_until=CASE WHEN ? THEN NULL ELSE cooldown_until END,
          revision=revision+1, updated_at=?
         WHERE id=? AND revision=? ${input.requireEnabled ? 'AND enabled=1' : ''}`,
        nextEnabled ? 1 : 0,
        nextEnabled ? input.nextDueAt : null,
        JSON.stringify(nextCondition),
        JSON.stringify({
          ...input.lastResult,
          ...(input.scheduledFor ? { scheduledFor: input.scheduledFor } : {}),
        }),
        input.skipRun ? 0 : 1,
        input.skipRun ? 0 : 1,
        now, existing.id, existing.revision,
      );
      if (Number(info.changes) !== 1) {
        throw new ApiError(40901, '该守望或计划已变更，放弃写回旧检查结果');
      }
      const occKey = input.occurrenceKey ?? input.skipRun?.occurrenceKey;
      if (occKey) {
        // J07/P1-1：业务结算后清空大载荷 outcome_json / usage_json，但严格保留待到账的 usage_state 与运行时轮次绑定；
        // 仅未执行探针即跳过/停用（skipRun 或 waiveUsage=true）时豁免 pending 用量预占。
        const shouldWaive = input.waiveUsage === true || Boolean(input.skipRun);
        if (shouldWaive) {
          this.store.run(
            `UPDATE assistant_watch_occurrences
             SET phase='settled',
                 usage_state=CASE WHEN usage_state='pending' THEN 'waived' ELSE usage_state END,
                 outcome_json=NULL, usage_json=NULL, last_error=NULL, updated_at=?
             WHERE occurrence_key=?`,
            now, occKey,
          );
        } else {
          this.store.run(
            `UPDATE assistant_watch_occurrences
             SET phase='settled', outcome_json=NULL, usage_json=NULL, last_error=NULL, updated_at=?
             WHERE occurrence_key=?`,
            now, occKey,
          );
        }
      }
      return this.getWatch(existing.id)!;
    });
  }

  /** 原子记录一次守望/检查失败（并发重检版本、启用态与存在性；waiveUsage=true 时同事务原子豁免 pending 预占）。 */
  recordFailedWatchRunAtomic(watchId: string, input: {
    expectedRevision: number;
    occurrenceKey: string;
    scheduledFor: string;
    error: string;
    summary?: string;
    evidence?: Record<string, unknown>;
    nextDueAt: string | null;
    nowDate?: Date;
    waiveUsage?: boolean;
    clearRuntimeTurn?: boolean;
  }): { recorded: boolean; stale: boolean; watch: AssistantWatch | null; runId?: string } {
    return this.store.transaction(() => {
      const existing = this.getWatch(watchId);
      if (!existing) return { recorded: false, stale: true, watch: null };
      if (existing.revision !== input.expectedRevision || !existing.enabled) {
        return { recorded: false, stale: true, watch: existing };
      }
      const nowDate = input.nowDate ?? new Date();
      const now = nowDate.toISOString();
      const untilRaw = typeof existing.watchCondition.untilAt === 'string' ? existing.watchCondition.untilAt : '';
      const untilMs = untilRaw ? Date.parse(untilRaw) : NaN;
      const expired = existing.stopPolicy === 'until_at' && Number.isFinite(untilMs)
        && (nowDate.getTime() >= untilMs || (input.nextDueAt ? Date.parse(input.nextDueAt) > untilMs : true));
      const dup = this.store.get<{ id: string }>(
        'SELECT id FROM execution_runs WHERE idempotency_key=? LIMIT 1', input.occurrenceKey,
      );
      const runId = dup?.id ?? `run-watch-fail-${randomUUID()}`;
      if (!dup) {
        this.store.run(
          `INSERT INTO execution_runs(
            id, task_id, watch_id, scheduled_for, trigger, job_kind, idempotency_key,
            assignment_revision, config_snapshot_json, workspace_id, session_id,
            status, reason, evidence_refs_json, notify_state, started_at, ended_at, created_at, updated_at
          ) VALUES (?, NULL, ?, ?, 'watch', 'watch_check', ?, ?, ?, ?, ?, 'failed', ?, ?, 'silent', ?, ?, ?, ?)`,
          runId, existing.id, input.scheduledFor, input.occurrenceKey, existing.revision,
          JSON.stringify({ checkMode: existing.checkMode, stopPolicy: existing.stopPolicy }),
          existing.workspaceId ?? PERSONAL_WORKSPACE_ID, existing.originTopicId,
          input.error, JSON.stringify(input.evidence ? [input.evidence] : []),
          now, now, now, now,
        );
      }
      const lastResult = {
        at: now, status: 'failed', error: input.error,
        summary: input.summary ?? input.error, runId,
        evidence: input.evidence ?? null,
        scheduledFor: input.scheduledFor,
      };
      // 单任务连续失败指数退避（30s 起，上限 30m），仅冷却故障任务本身，绝不阻断其他独立计划。
      const nextFailures = (existing.consecutiveFailures ?? 0) + 1;
      const cooldownMs = Math.min(30 * 60_000, 30_000 * Math.pow(2, Math.min(nextFailures - 1, 6)));
      const cooldownUntilMs = nowDate.getTime() + cooldownMs;
      const cooldownUntilIso = new Date(cooldownUntilMs).toISOString();
      const baseNextDueMs = input.nextDueAt ? Date.parse(input.nextDueAt) : NaN;
      const effectiveNextDueAt = (expired || existing.rule.scheduleType === 'once' || !input.nextDueAt)
        ? null
        : new Date(Math.max(Number.isFinite(baseNextDueMs) ? baseNextDueMs : cooldownUntilMs, cooldownUntilMs)).toISOString();
      const info = this.store.run(
        `UPDATE assistant_watches SET
          enabled=?, next_due_at=?, last_result_json=?,
          consecutive_failures=?, cooldown_until=?, last_failure_at=?,
          revision=revision+1, updated_at=?
         WHERE id=? AND revision=? AND enabled=1`,
        (expired || existing.rule.scheduleType === 'once' || !input.nextDueAt) ? 0 : 1,
        effectiveNextDueAt,
        JSON.stringify({ ...lastResult, consecutiveFailures: nextFailures, cooldownUntil: cooldownUntilIso }),
        nextFailures,
        cooldownUntilIso,
        now,
        now, existing.id, existing.revision,
      );
      if (Number(info.changes) !== 1) return { recorded: false, stale: true, watch: this.getWatch(watchId) };
      // J07/M05/N02：结算后清空大载荷 outcome_json / usage_json；确证启动前未执行时原子豁免并可选清空未启动轮次绑定。
      if (input.waiveUsage) {
        this.store.run(
          `UPDATE assistant_watch_occurrences
           SET phase='settled',
               usage_state=CASE WHEN usage_state='pending' THEN 'waived' ELSE usage_state END,
               runtime_turn_id=CASE WHEN ? THEN NULL ELSE runtime_turn_id END,
               outcome_json=NULL, usage_json=NULL, last_error=NULL, updated_at=?
           WHERE occurrence_key=?`,
          input.clearRuntimeTurn ? 1 : 0, now, input.occurrenceKey,
        );
      } else {
        this.store.run(
          `UPDATE assistant_watch_occurrences SET phase='settled', outcome_json=NULL, usage_json=NULL, last_error=NULL, updated_at=? WHERE occurrence_key=?`,
          now, input.occurrenceKey,
        );
      }
      return { recorded: true, stale: false, watch: this.getWatch(watchId), runId };
    });
  }

  /** 读取指定计划时点的持久化执行状态记录。 */
  getWatchOccurrence(occurrenceKey: string): {
    occurrenceKey: string;
    watchId: string;
    watchRevision: number;
    scheduledFor: string;
    phase: 'claimed' | 'evaluated' | 'usage_recorded' | 'settled' | 'abandoned';
    usageState: 'pending' | 'recorded' | 'waived';
    usageDay: string | null;
    usageTimezone: string | null;
    probeAttempts: number;
    observedAt: string | null;
    outcome: Record<string, unknown> | null;
    usage: Record<string, unknown> | null;
    runtimeSessionId: string | null;
    runtimeTurnId: string | null;
    lastError: string | null;
    createdAt: string;
    updatedAt: string;
  } | null {
    const row = this.store.get<{
      occurrenceKey: string;
      watchId: string;
      watchRevision: number;
      scheduledFor: string;
      phase: 'claimed' | 'evaluated' | 'usage_recorded' | 'settled' | 'abandoned';
      usageState: 'pending' | 'recorded' | 'waived';
      usageDay: string | null;
      usageTimezone: string | null;
      probeAttempts: number;
      observedAt: string | null;
      outcomeJson: string | null;
      usageJson: string | null;
      runtimeSessionId: string | null;
      runtimeTurnId: string | null;
      lastError: string | null;
      createdAt: string;
      updatedAt: string;
    }>(
      `SELECT occurrence_key AS occurrenceKey, watch_id AS watchId, watch_revision AS watchRevision,
              scheduled_for AS scheduledFor, phase,
              usage_state AS usageState, usage_day AS usageDay, usage_timezone AS usageTimezone,
              probe_attempts AS probeAttempts,
              observed_at AS observedAt, outcome_json AS outcomeJson, usage_json AS usageJson,
              runtime_session_id AS runtimeSessionId, runtime_turn_id AS runtimeTurnId,
              last_error AS lastError, created_at AS createdAt, updated_at AS updatedAt
       FROM assistant_watch_occurrences WHERE occurrence_key=? LIMIT 1`,
      occurrenceKey,
    );
    if (!row) return null;
    return {
      occurrenceKey: row.occurrenceKey,
      watchId: row.watchId,
      watchRevision: row.watchRevision,
      scheduledFor: row.scheduledFor,
      phase: row.phase,
      usageState: row.usageState ?? 'pending',
      usageDay: row.usageDay ?? null,
      usageTimezone: row.usageTimezone ?? null,
      probeAttempts: row.probeAttempts,
      observedAt: row.observedAt,
      outcome: row.outcomeJson ? safeJson<Record<string, unknown> | null>(row.outcomeJson, null) : null,
      usage: row.usageJson ? safeJson<Record<string, unknown> | null>(row.usageJson, null) : null,
      runtimeSessionId: row.runtimeSessionId ?? null,
      runtimeTurnId: row.runtimeTurnId ?? null,
      lastError: row.lastError,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }

  /** P1-1/P1-2：按运行时会话与轮次定位守望槽位（不限业务 phase、不依赖守望仍存在）。 */
  findWatchOccurrenceByRuntimeTurn(sessionId: string, turnId: string): {
    occurrenceKey: string;
    usageState: 'pending' | 'recorded' | 'waived';
    usageDay: string | null;
    usageTimezone: string | null;
    observedAt: string | null;
    createdAt: string;
  } | null {
    const row = this.store.get<{
      occurrenceKey: string;
      usageState: 'pending' | 'recorded' | 'waived';
      usageDay: string | null;
      usageTimezone: string | null;
      observedAt: string | null;
      createdAt: string;
    }>(
      `SELECT occurrence_key AS occurrenceKey, usage_state AS usageState,
              usage_day AS usageDay, usage_timezone AS usageTimezone,
              observed_at AS observedAt, created_at AS createdAt
       FROM assistant_watch_occurrences
       WHERE runtime_turn_id=? AND (runtime_session_id IS NULL OR runtime_session_id=?)
       ORDER BY updated_at DESC LIMIT 1`,
      turnId, sessionId,
    );
    return row ?? null;
  }

  /** P1-2：查询已有用量记录的 kind（兜底流式多 revision 更新）。 */
  findExistingUsageTurnKind(sessionId: string, turnId: string): 'chat' | 'watch' | 'proactive' | 'memory_upkeep' | null {
    const row = this.store.get<{ kind: 'chat' | 'watch' | 'proactive' | 'memory_upkeep' }>(
      'SELECT kind FROM assistant_usage_turns WHERE session_id=? AND turn_id=? LIMIT 1',
      sessionId, turnId,
    );
    return row?.kind ?? null;
  }

  /** P1-1/P1-2：原子写入真实运行时用量并抵扣对应守望槽位的待记账预占（零窗口、不双计、不丢账）。 */
  recordRuntimeTaskUsageAtomic(input: {
    sessionId: string;
    turnId: string;
    kind: 'chat' | 'watch' | 'proactive' | 'memory_upkeep';
    usage: {
      inputTokens?: number;
      outputTokens?: number;
      calls?: number;
      durationMs?: number;
      costUsd?: number | null;
    };
    revision?: number;
  }, nowDate = new Date()): void {
    this.store.transaction(() => {
      const occ = input.kind === 'watch'
        ? this.findWatchOccurrenceByRuntimeTurn(input.sessionId, input.turnId)
        : null;
      const profileTz = this.getProfile().timezone;
      const usageDayOverride = occ
        ? (() => {
            const tz = occ.usageTimezone || profileTz;
            const day = occ.usageDay || localDay(new Date(occ.observedAt ?? occ.createdAt), tz);
            return { day, timezone: tz };
          })()
        : undefined;
      this.recordUsageTurn({
        sessionId: input.sessionId,
        turnId: input.turnId,
        kind: input.kind,
        usage: input.usage,
        revision: input.revision,
        ...(usageDayOverride ? { usageDayOverride } : {}),
      }, nowDate);
      if (occ) {
        // P1-2：用量事件只更新 usage_state，严禁推进业务 phase（避免结果未落盘重启后卡死在旧时点）。
        this.store.run(
          `UPDATE assistant_watch_occurrences
           SET usage_state='recorded', updated_at=?
           WHERE occurrence_key=?`,
          nowDate.toISOString(), occ.occurrenceKey,
        );
      }
    });
  }

  /** O05：在事务内校正抢先落库的早到用量快照统计日与时区，并同步标记 usage_state='recorded'（保留最新用量修订）。 */
  private syncEarlyRecordedUsageForOccurrence(
    occurrenceKey: string,
    sessionId: string | null | undefined,
    turnId: string | null | undefined,
    nowIso: string,
  ): void {
    if (!sessionId || !turnId) return;
    const occ = this.store.get<{ usageDay: string | null; usageTimezone: string | null; usageState: string }>(
      `SELECT usage_day AS usageDay, usage_timezone AS usageTimezone, usage_state AS usageState
       FROM assistant_watch_occurrences WHERE occurrence_key=? LIMIT 1`,
      occurrenceKey,
    );
    if (!occ) return;
    const existingUsage = this.store.get<{ usageDay: string; usageTimezone: string }>(
      'SELECT usage_day AS usageDay, usage_timezone AS usageTimezone FROM assistant_usage_turns WHERE session_id=? AND turn_id=? LIMIT 1',
      sessionId, turnId,
    );
    if (!existingUsage) return;
    if (occ.usageDay && occ.usageTimezone && (existingUsage.usageDay !== occ.usageDay || existingUsage.usageTimezone !== occ.usageTimezone)) {
      this.store.run(
        `UPDATE assistant_usage_turns SET usage_day=?, usage_timezone=?, updated_at=?
         WHERE session_id=? AND turn_id=?`,
        occ.usageDay, occ.usageTimezone, nowIso, sessionId, turnId,
      );
    }
    if (occ.usageState === 'pending') {
      this.store.run(
        `UPDATE assistant_watch_occurrences SET usage_state='recorded', updated_at=? WHERE occurrence_key=?`,
        nowIso, occurrenceKey,
      );
    }
  }

  /** K04/N02/O05：持久绑定守望计划时点与真实运行时会话/轮次，并在同事务内校正任何抢先落库的早到首帧统计日。 */
  bindWatchOccurrenceRuntimeTurn(
    occurrenceKey: string,
    sessionId: string | null,
    turnId: string,
    nowDate = new Date(),
  ): void {
    this.store.transaction(() => {
      const now = nowDate.toISOString();
      this.store.run(
        `UPDATE assistant_watch_occurrences
         SET runtime_session_id=coalesce(?, runtime_session_id),
             runtime_turn_id=coalesce(?, runtime_turn_id),
             updated_at=?
         WHERE occurrence_key=?`,
        sessionId, turnId, now, occurrenceKey,
      );
      this.syncEarlyRecordedUsageForOccurrence(occurrenceKey, sessionId, turnId, now);
    });
  }

  /** N04/O03：检查当日是否存在已明确标为启动前未执行模型但豁免尚未落库的待恢复记录。 */
  hasPendingWaivableWatchOccurrence(day: string, fallbackTimezone: string): boolean {
    const rows = this.store.all<{
      usageDay: string | null;
      usageTimezone: string | null;
      observedAt: string | null;
      createdAt: string;
    }>(
      `SELECT usage_day AS usageDay, usage_timezone AS usageTimezone,
              observed_at AS observedAt, created_at AS createdAt
       FROM assistant_watch_occurrences
       WHERE phase='evaluated'
         AND usage_state='pending'
         AND outcome_json IS NOT NULL
         AND json_valid(outcome_json)
         AND json_extract(outcome_json, '$.noModelExecution') = 1
         AND (runtime_turn_id IS NULL OR json_extract(outcome_json, '$.prestartFailed') = 1)`,
    );
    for (const row of rows) {
      const tz = row.usageTimezone || fallbackTimezone;
      const rowDay = row.usageDay || localDay(new Date(row.observedAt ?? row.createdAt), tz);
      if (rowDay === day) return true;
    }
    return false;
  }

  /** K04：判断指定运行轮次是否归属于某个守望检查槽位（用于 watchCheckSessions 反注册后的延迟用量识别）。 */
  isWatchOccurrenceRuntimeTurn(sessionId: string, turnId: string): boolean {
    const row = this.store.get<{ n: number }>(
      `SELECT 1 AS n FROM assistant_watch_occurrences
       WHERE runtime_turn_id=? AND (runtime_session_id IS NULL OR runtime_session_id=?)
       LIMIT 1`,
      turnId, sessionId,
    );
    return Boolean(row);
  }

  /** P05：读取指定运行时轮次当前已入账的用量统计日（未入账返回 null）。 */
  getRecordedWatchUsageDay(sessionId: string | null | undefined, turnId: string | null | undefined): string | null {
    if (!turnId) return null;
    if (sessionId) {
      const row = this.store.get<{ usageDay: string }>(
        'SELECT usage_day AS usageDay FROM assistant_usage_turns WHERE session_id=? AND turn_id=? LIMIT 1',
        sessionId, turnId,
      );
      if (row) return row.usageDay;
    }
    const row = this.store.get<{ usageDay: string }>(
      'SELECT usage_day AS usageDay FROM assistant_usage_turns WHERE turn_id=? LIMIT 1',
      turnId,
    );
    return row?.usageDay ?? null;
  }

  /** Q03：持久化独立的守望记账恢复证据（不随守望改名/暂停/删除丢失）。 */
  upsertWatchRecoveryEvidence(input: {
    occurrenceKey: string;
    watchId: string;
    watchRevision: number;
    scheduledFor: string;
    observedAt: string;
    usageDay: string;
    usageTimezone: string;
    usageTrackedByRuntime: boolean;
    noModelExecution: boolean;
    prestartFailed: boolean;
    runtimeSessionId?: string | null;
    runtimeTurnId?: string | null;
    outcome: Record<string, unknown>;
    usage?: Record<string, unknown> | null;
  }, nowDate = new Date()): void {
    const now = nowDate.toISOString();
    this.store.run(
      `INSERT INTO assistant_watch_recovery_evidence(
        occurrence_key, watch_id, watch_revision, scheduled_for, observed_at,
        usage_day, usage_timezone, usage_tracked_by_runtime, no_model_execution, prestart_failed,
        runtime_session_id, runtime_turn_id, outcome_json, usage_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(occurrence_key) DO UPDATE SET
        observed_at=excluded.observed_at,
        usage_day=coalesce(assistant_watch_recovery_evidence.usage_day, excluded.usage_day),
        usage_timezone=coalesce(assistant_watch_recovery_evidence.usage_timezone, excluded.usage_timezone),
        usage_tracked_by_runtime=excluded.usage_tracked_by_runtime,
        no_model_execution=excluded.no_model_execution,
        prestart_failed=excluded.prestart_failed,
        runtime_session_id=coalesce(excluded.runtime_session_id, assistant_watch_recovery_evidence.runtime_session_id),
        runtime_turn_id=coalesce(excluded.runtime_turn_id, assistant_watch_recovery_evidence.runtime_turn_id),
        outcome_json=excluded.outcome_json,
        usage_json=excluded.usage_json,
        updated_at=excluded.updated_at`,
      input.occurrenceKey,
      input.watchId,
      input.watchRevision,
      input.scheduledFor,
      input.observedAt,
      input.usageDay,
      input.usageTimezone,
      input.usageTrackedByRuntime ? 1 : 0,
      input.noModelExecution ? 1 : 0,
      input.prestartFailed ? 1 : 0,
      input.runtimeSessionId ?? null,
      input.runtimeTurnId ?? null,
      JSON.stringify(input.outcome),
      input.usage ? JSON.stringify(input.usage) : null,
      now,
      now,
    );
  }

  /** Q03：按 occurrenceKey 读取独立守望恢复证据。 */
  getWatchRecoveryEvidence(occurrenceKey: string): {
    occurrenceKey: string;
    watchId: string;
    watchRevision: number;
    scheduledFor: string;
    observedAt: string;
    usageDay: string;
    usageTimezone: string;
    usageTrackedByRuntime: boolean;
    noModelExecution: boolean;
    prestartFailed: boolean;
    runtimeSessionId: string | null;
    runtimeTurnId: string | null;
    outcome: Record<string, unknown>;
    usage: Record<string, unknown> | null;
  } | null {
    const row = this.store.get<{
      occurrenceKey: string;
      watchId: string;
      watchRevision: number;
      scheduledFor: string;
      observedAt: string;
      usageDay: string;
      usageTimezone: string;
      usageTrackedByRuntime: number;
      noModelExecution: number;
      prestartFailed: number;
      runtimeSessionId: string | null;
      runtimeTurnId: string | null;
      outcomeJson: string;
      usageJson: string | null;
    }>(
      `SELECT occurrence_key AS occurrenceKey, watch_id AS watchId, watch_revision AS watchRevision,
              scheduled_for AS scheduledFor, observed_at AS observedAt,
              usage_day AS usageDay, usage_timezone AS usageTimezone,
              usage_tracked_by_runtime AS usageTrackedByRuntime,
              no_model_execution AS noModelExecution, prestart_failed AS prestartFailed,
              runtime_session_id AS runtimeSessionId, runtime_turn_id AS runtimeTurnId,
              outcome_json AS outcomeJson, usage_json AS usageJson
       FROM assistant_watch_recovery_evidence WHERE occurrence_key=? LIMIT 1`,
      occurrenceKey,
    );
    if (!row) return null;
    return {
      occurrenceKey: row.occurrenceKey,
      watchId: row.watchId,
      watchRevision: row.watchRevision,
      scheduledFor: row.scheduledFor,
      observedAt: row.observedAt,
      usageDay: row.usageDay,
      usageTimezone: row.usageTimezone,
      usageTrackedByRuntime: row.usageTrackedByRuntime === 1,
      noModelExecution: row.noModelExecution === 1,
      prestartFailed: row.prestartFailed === 1,
      runtimeSessionId: row.runtimeSessionId ?? null,
      runtimeTurnId: row.runtimeTurnId ?? null,
      outcome: safeJson<Record<string, unknown>>(row.outcomeJson, {}),
      usage: row.usageJson ? safeJson<Record<string, unknown> | null>(row.usageJson, null) : null,
    };
  }

  /** Q03：列出全部（或指定守望）待恢复的独立证据记录。 */
  listWatchRecoveryEvidence(watchId?: string): Array<NonNullable<ReturnType<PersonalAssistantRepository['getWatchRecoveryEvidence']>>> {
    const keys = watchId
      ? this.store.all<{ occurrenceKey: string }>(
          'SELECT occurrence_key AS occurrenceKey FROM assistant_watch_recovery_evidence WHERE watch_id=? ORDER BY created_at ASC',
          watchId,
        )
      : this.store.all<{ occurrenceKey: string }>(
          'SELECT occurrence_key AS occurrenceKey FROM assistant_watch_recovery_evidence ORDER BY created_at ASC',
        );
    const out: Array<NonNullable<ReturnType<PersonalAssistantRepository['getWatchRecoveryEvidence']>>> = [];
    for (const k of keys) {
      const item = this.getWatchRecoveryEvidence(k.occurrenceKey);
      if (item) out.push(item);
    }
    return out;
  }

  /** Q03：仅在对应槽位真正完成豁免/补绑/结算/放弃后删除独立恢复证据。 */
  deleteWatchRecoveryEvidence(occurrenceKey: string): void {
    this.store.run('DELETE FROM assistant_watch_recovery_evidence WHERE occurrence_key=?', occurrenceKey);
  }

  /** Q03：检查独立证据表中是否存在待豁免的预检未执行记录，或正误占 day 额度的跨午夜早到快照。 */
  hasPendingReconcilableRecoveryEvidence(day: string, fallbackTimezone: string): boolean {
    const rows = this.listWatchRecoveryEvidence();
    for (const ev of rows) {
      const tz = ev.usageTimezone || fallbackTimezone;
      const evDay = ev.usageDay || localDay(new Date(ev.observedAt), tz);
      if (isProvenPrestartNoModelOutcome(ev.outcome, ev.runtimeTurnId) && evDay === day) {
        return true;
      }
      if (ev.usageTrackedByRuntime && ev.runtimeTurnId && evDay !== day) {
        const recordedDay = this.getRecordedWatchUsageDay(ev.runtimeSessionId, ev.runtimeTurnId);
        if (recordedDay === day) return true;
      }
    }
    return false;
  }

  /** K04：判断指定守望槽位（及其关联运行时轮次）是否已有持久化用量记录。 */
  hasRecordedWatchUsage(
    occurrenceKey: string,
    runtimeSessionId?: string | null,
    runtimeTurnId?: string | null,
  ): boolean {
    const byKey = this.store.get<{ n: number }>(
      'SELECT 1 AS n FROM assistant_usage_turns WHERE turn_id=? LIMIT 1',
      occurrenceKey,
    );
    if (byKey) return true;
    if (runtimeTurnId) {
      if (runtimeSessionId) {
        const bySessionTurn = this.store.get<{ n: number }>(
          'SELECT 1 AS n FROM assistant_usage_turns WHERE session_id=? AND turn_id=? LIMIT 1',
          runtimeSessionId, runtimeTurnId,
        );
        if (bySessionTurn) return true;
      }
      const byTurn = this.store.get<{ n: number }>(
        'SELECT 1 AS n FROM assistant_usage_turns WHERE turn_id=? LIMIT 1',
        runtimeTurnId,
      );
      if (byTurn) return true;
    }
    return false;
  }

  /** K05/K08：查询所有尚未结算或放弃的守望执行记录，联表携带守望最新状态。 */
  listPendingWatchOccurrences(): Array<{
    occurrenceKey: string;
    watchId: string;
    watchRevision: number;
    scheduledFor: string;
    phase: 'claimed' | 'evaluated' | 'usage_recorded';
    usageState: 'pending' | 'recorded' | 'waived';
    usageDay: string | null;
    usageTimezone: string | null;
    observedAt: string | null;
    outcome: Record<string, unknown> | null;
    usage: Record<string, unknown> | null;
    runtimeSessionId: string | null;
    runtimeTurnId: string | null;
    createdAt: string;
    watchExists: boolean;
    currentRevision: number | null;
    currentEnabled: boolean;
    currentNextDueAt: string | null;
    currentCursorGeneration: number | null;
    originTopicId: string | null;
  }> {
    const rows = this.store.all<{
      occurrenceKey: string;
      watchId: string;
      watchRevision: number;
      scheduledFor: string;
      phase: 'claimed' | 'evaluated' | 'usage_recorded';
      usageState: 'pending' | 'recorded' | 'waived';
      usageDay: string | null;
      usageTimezone: string | null;
      observedAt: string | null;
      outcomeJson: string | null;
      usageJson: string | null;
      runtimeSessionId: string | null;
      runtimeTurnId: string | null;
      createdAt: string;
      currentWatchId: string | null;
      currentRevision: number | null;
      currentEnabled: number | null;
      currentNextDueAt: string | null;
      currentCursorGeneration: number | null;
      originTopicId: string | null;
    }>(
      `SELECT o.occurrence_key AS occurrenceKey, o.watch_id AS watchId, o.watch_revision AS watchRevision,
              o.scheduled_for AS scheduledFor, o.phase,
              o.usage_state AS usageState, o.usage_day AS usageDay, o.usage_timezone AS usageTimezone,
              o.observed_at AS observedAt,
              o.outcome_json AS outcomeJson, o.usage_json AS usageJson,
              o.runtime_session_id AS runtimeSessionId, o.runtime_turn_id AS runtimeTurnId,
              o.created_at AS createdAt,
              w.id AS currentWatchId, w.revision AS currentRevision, w.enabled AS currentEnabled,
              w.next_due_at AS currentNextDueAt, w.cursor_generation AS currentCursorGeneration,
              w.origin_topic_id AS originTopicId
       FROM assistant_watch_occurrences o
       LEFT JOIN assistant_watches w ON w.id = o.watch_id
       WHERE o.phase IN ('claimed', 'evaluated', 'usage_recorded')
       ORDER BY o.created_at ASC`,
    );
    return rows.map(r => ({
      occurrenceKey: r.occurrenceKey,
      watchId: r.watchId,
      watchRevision: r.watchRevision,
      scheduledFor: r.scheduledFor,
      phase: r.phase,
      usageState: r.usageState ?? 'pending',
      usageDay: r.usageDay ?? null,
      usageTimezone: r.usageTimezone ?? null,
      observedAt: r.observedAt,
      outcome: r.outcomeJson ? safeJson<Record<string, unknown> | null>(r.outcomeJson, null) : null,
      usage: r.usageJson ? safeJson<Record<string, unknown> | null>(r.usageJson, null) : null,
      runtimeSessionId: r.runtimeSessionId ?? null,
      runtimeTurnId: r.runtimeTurnId ?? null,
      createdAt: r.createdAt,
      watchExists: Boolean(r.currentWatchId),
      currentRevision: r.currentRevision,
      currentEnabled: Boolean(r.currentEnabled),
      currentNextDueAt: r.currentNextDueAt,
      currentCursorGeneration: r.currentCursorGeneration,
      originTopicId: r.originTopicId,
    }));
  }

  /** 解析仍存在于 sessions 表中的合法记账会话 ID（守望被删或原话题缺失时回退助手主话题）。 */
  resolveValidUsageSessionId(preferredTopicId?: string | null): string {
    if (preferredTopicId) {
      const exists = this.store.get<{ id: string }>('SELECT id FROM sessions WHERE id=? LIMIT 1', preferredTopicId);
      if (exists) return exists.id;
    }
    return this.ensureHomeTopic().sessionId;
  }

  /** 从守望槽位载荷提取规范化用量与冻结统计日/时区。 */
  extractOccurrenceUsage(
    occ: {
      observedAt: string | null;
      createdAt: string;
      usage: Record<string, unknown> | null;
      outcome: Record<string, unknown> | null;
    },
    fallbackTimezone?: string,
  ): {
    usage: { inputTokens: number; outputTokens: number; calls: number; durationMs: number; costUsd?: number | null };
    usageDay: string;
    usageTimezone: string;
    observedDate: Date;
    usageTrackedByRuntime: boolean;
  } {
    const profileTz = fallbackTimezone || this.getProfile().timezone;
    const obsAt = occ.observedAt ?? occ.createdAt;
    const observedDate = new Date(obsAt);
    const outcomeUsage = occ.outcome && typeof occ.outcome.usage === 'object' && occ.outcome.usage
      ? occ.outcome.usage as Record<string, unknown> : null;
    const rawUsage = occ.usage ?? outcomeUsage ?? null;
    const usageTimezone = (rawUsage && typeof rawUsage._usageTimezone === 'string' && rawUsage._usageTimezone)
      ? rawUsage._usageTimezone : profileTz;
    const usageDay = (rawUsage && typeof rawUsage._usageDay === 'string' && rawUsage._usageDay)
      ? rawUsage._usageDay : localDay(observedDate, usageTimezone);
    const numOr = (val: unknown, def: number) => (typeof val === 'number' && Number.isFinite(val) ? val : def);
    const costRaw = rawUsage?.costUsd;
    const usage = {
      calls: numOr(rawUsage?.calls, 1),
      inputTokens: numOr(rawUsage?.inputTokens, 0),
      outputTokens: numOr(rawUsage?.outputTokens, 0),
      durationMs: numOr(rawUsage?.durationMs, 0),
      ...(typeof costRaw === 'number' && Number.isFinite(costRaw) ? { costUsd: costRaw } : {}),
    };
    const usageTrackedByRuntime = Boolean(occ.outcome && occ.outcome.usageTrackedByRuntime === true);
    return { usage, usageDay, usageTimezone, observedDate, usageTrackedByRuntime };
  }

  /** K08/P1-1/O03：将已过期/被修改/被删除守望的旧槽位置为 abandoned 并清空大载荷（可选清除未启动的轮次绑定）。 */
  abandonWatchOccurrence(
    occurrenceKey: string,
    reason: string,
    nowDate = new Date(),
    usageState?: 'recorded' | 'waived',
    clearRuntimeTurn = false,
  ): void {
    if (usageState) {
      this.store.run(
        `UPDATE assistant_watch_occurrences
         SET phase='abandoned', usage_state=?, outcome_json=NULL, usage_json=NULL,
             runtime_turn_id=CASE WHEN ? THEN NULL ELSE runtime_turn_id END,
             last_error=?, updated_at=?
         WHERE occurrence_key=? AND phase <> 'settled'`,
        usageState,
        clearRuntimeTurn ? 1 : 0,
        reason.slice(0, 500),
        nowDate.toISOString(),
        occurrenceKey,
      );
      return;
    }
    this.store.run(
      `UPDATE assistant_watch_occurrences
       SET phase='abandoned', outcome_json=NULL, usage_json=NULL,
           runtime_turn_id=CASE WHEN ? THEN NULL ELSE runtime_turn_id END,
           last_error=?, updated_at=?
       WHERE occurrence_key=? AND phase <> 'settled'`,
      clearRuntimeTurn ? 1 : 0,
      reason.slice(0, 500),
      nowDate.toISOString(),
      occurrenceKey,
    );
  }

  /** 原子领取守望计划时点（phase='claimed', usage_state='pending'）；若已领取则绝不重复覆盖。 */
  claimWatchOccurrence(input: {
    occurrenceKey: string;
    watchId: string;
    watchRevision: number;
    scheduledFor: string;
  }, nowDate = new Date()): { record: NonNullable<ReturnType<PersonalAssistantRepository['getWatchOccurrence']>>; claimed: boolean } {
    return this.store.transaction(() => {
      const now = nowDate.toISOString();
      const tz = this.getProfile().timezone;
      const day = localDay(nowDate, tz);
      const inserted = this.store.run(
        `INSERT OR IGNORE INTO assistant_watch_occurrences(
          occurrence_key, watch_id, watch_revision, scheduled_for, phase,
          usage_state, usage_day, usage_timezone,
          probe_attempts, created_at, updated_at
        ) VALUES (?, ?, ?, ?, 'claimed', 'pending', ?, ?, 1, ?, ?)`,
        input.occurrenceKey, input.watchId, input.watchRevision, input.scheduledFor, day, tz, now, now,
      );
      return {
        record: this.getWatchOccurrence(input.occurrenceKey)!,
        claimed: Number(inserted.changes) === 1,
      };
    });
  }

  /** O05：持久化守望探针或完整检查的观察结果（phase='evaluated'），并在同事务内补绑及校正早到用量统计日。 */
  saveWatchOccurrenceEvaluated(
    occurrenceKey: string,
    input: {
      observedAt: string;
      outcome: Record<string, unknown>;
      usage?: Record<string, unknown> | null;
      runtimeSessionId?: string | null;
      runtimeTurnId?: string | null;
    },
    nowDate = new Date(),
  ): void {
    this.store.transaction(() => {
      const now = nowDate.toISOString();
      const usageTz = (input.usage && typeof input.usage._usageTimezone === 'string' && input.usage._usageTimezone)
        ? input.usage._usageTimezone : null;
      const usageDay = (input.usage && typeof input.usage._usageDay === 'string' && input.usage._usageDay)
        ? input.usage._usageDay : null;
      this.store.run(
        `UPDATE assistant_watch_occurrences
         SET phase=CASE WHEN phase IN ('settled','abandoned') THEN phase ELSE 'evaluated' END,
             observed_at=?, outcome_json=?, usage_json=?,
             usage_day=coalesce(usage_day, ?),
             usage_timezone=coalesce(usage_timezone, ?),
             runtime_session_id=coalesce(?, runtime_session_id),
             runtime_turn_id=coalesce(?, runtime_turn_id),
             last_error=NULL, updated_at=?
         WHERE occurrence_key=?`,
        input.observedAt,
        JSON.stringify(input.outcome),
        input.usage ? JSON.stringify(input.usage) : null,
        usageDay,
        usageTz,
        input.runtimeSessionId ?? null,
        input.runtimeTurnId ?? null,
        now,
        occurrenceKey,
      );
      let effectiveSessionId = input.runtimeSessionId ?? null;
      let effectiveTurnId = input.runtimeTurnId ?? null;
      if (!effectiveSessionId || !effectiveTurnId) {
        const latest = this.store.get<{ runtimeSessionId: string | null; runtimeTurnId: string | null }>(
          'SELECT runtime_session_id AS runtimeSessionId, runtime_turn_id AS runtimeTurnId FROM assistant_watch_occurrences WHERE occurrence_key=? LIMIT 1',
          occurrenceKey,
        );
        effectiveSessionId ??= latest?.runtimeSessionId ?? null;
        effectiveTurnId ??= latest?.runtimeTurnId ?? null;
      }
      this.syncEarlyRecordedUsageForOccurrence(occurrenceKey, effectiveSessionId, effectiveTurnId, now);
    });
  }

  /** 标记该计划时点的用量已持久化落库（仅更新 usage_state='recorded'，不改变业务 phase）。 */
  markWatchOccurrenceUsageRecorded(occurrenceKey: string, nowDate = new Date()): void {
    this.store.run(
      `UPDATE assistant_watch_occurrences
       SET usage_state='recorded', last_error=NULL, updated_at=?
       WHERE occurrence_key=?`,
      nowDate.toISOString(),
      occurrenceKey,
    );
  }

  /** P1-1/N02：标记未实际消耗模型/探针的守望槽位豁免用量预占（usage_state='waived'；prestartFailed 时同步清除未启动的轮次绑定）。 */
  markWatchOccurrenceUsageWaived(occurrenceKey: string, nowDate = new Date(), clearRuntimeTurn = false): void {
    this.store.run(
      `UPDATE assistant_watch_occurrences
       SET usage_state=CASE WHEN usage_state='pending' THEN 'waived' ELSE usage_state END,
           runtime_turn_id=CASE WHEN ? THEN NULL ELSE runtime_turn_id END,
           updated_at=?
       WHERE occurrence_key=?`,
      clearRuntimeTurn ? 1 : 0,
      nowDate.toISOString(),
      occurrenceKey,
    );
  }

  /** 标记该计划时点已最终结算完毕（phase='settled'），精简大载荷并严格保留待到账的 usage_state。 */
  markWatchOccurrenceSettled(occurrenceKey: string, nowDate = new Date()): void {
    this.store.run(
      `UPDATE assistant_watch_occurrences
       SET phase='settled', outcome_json=NULL, usage_json=NULL, last_error=NULL, updated_at=?
       WHERE occurrence_key=?`,
      nowDate.toISOString(),
      occurrenceKey,
    );
  }

  /** J07/P1-1/P1-2：有界清理超期或超单守望上限的已结算且用量已落定记录，严禁清理任何待记账（usage_state='pending'）记录。 */
  pruneSettledWatchOccurrences(
    nowDate = new Date(),
    options?: { retainDays?: number; maxSettledPerWatch?: number },
  ): number {
    const retainDays = Math.max(1, options?.retainDays ?? 14);
    const maxPerWatch = Math.max(1, options?.maxSettledPerWatch ?? 50);
    const cutoffIso = new Date(nowDate.getTime() - retainDays * 24 * 60 * 60_000).toISOString();
    return this.store.transaction(() => {
      const watches = this.store.all<{ id: string; nextDueAt: string | null; cursorGeneration: number }>(
        'SELECT id, next_due_at AS nextDueAt, cursor_generation AS cursorGeneration FROM assistant_watches',
      );
      const protectedKeys = new Set<string>();
      for (const w of watches) {
        if (w.nextDueAt) protectedKeys.add(`watch:${w.id}:${w.nextDueAt}:gen${w.cursorGeneration}`);
      }
      const rows = this.store.all<{ occurrenceKey: string; watchId: string; updatedAt: string }>(
        `SELECT occurrence_key AS occurrenceKey, watch_id AS watchId, updated_at AS updatedAt
         FROM assistant_watch_occurrences
         WHERE phase IN ('settled', 'abandoned') AND usage_state IN ('recorded', 'waived')
         ORDER BY watch_id ASC, updated_at DESC, occurrence_key DESC`,
      );
      let deleted = 0;
      const seenByWatch = new Map<string, number>();
      for (const row of rows) {
        if (protectedKeys.has(row.occurrenceKey)) continue;
        const count = (seenByWatch.get(row.watchId) ?? 0) + 1;
        seenByWatch.set(row.watchId, count);
        if (row.updatedAt < cutoffIso || count > maxPerWatch) {
          const info = this.store.run(
            `DELETE FROM assistant_watch_occurrences
             WHERE occurrence_key=? AND phase IN ('settled','abandoned') AND usage_state IN ('recorded','waived')`,
            row.occurrenceKey,
          );
          deleted += Number(info.changes);
        }
      }
      return deleted;
    });
  }

  /** 记录守望状态机持久化或恢复期间的可诊断错误。 */
  recordWatchOccurrenceError(occurrenceKey: string, errorMessage: string, nowDate = new Date()): void {
    this.store.run(
      `UPDATE assistant_watch_occurrences SET last_error=?, updated_at=? WHERE occurrence_key=?`,
      errorMessage.slice(0, 500),
      nowDate.toISOString(),
      occurrenceKey,
    );
  }

  /**
   * P1-02 安全有界记忆整理：
   * - 清理已过期记忆；
   * - 仅对 (scope, kind, title, 规范化正文) 完全等价的重复组去重，保留优先级最高的一条，
   *   绝不删除 pinned=1 固定记录，绝不删除同标题不同内容的记忆。
   */
  runMemoryUpkeepAtomic(
    nowDate = new Date(),
    options?: { maxBatch?: number; nextAt?: string | null },
  ): { expiredDeleted: number; deduplicated: number } {
    return this.store.transaction(() => {
      const now = nowDate.toISOString();
      const maxBatch = Math.max(1, Math.min(500, options?.maxBatch ?? 200));
      const expiredIds = this.store.all<{ id: string }>(
        'SELECT id FROM assistant_memories WHERE expires_at IS NOT NULL AND expires_at <= ? ORDER BY expires_at ASC LIMIT ?',
        now, maxBatch,
      );
      let expiredDeleted = 0;
      for (const row of expiredIds) {
        expiredDeleted += Number(this.store.run('DELETE FROM assistant_memories WHERE id=?', row.id).changes);
      }
      const dupGroups = this.store.all<{ scope: string; kind: string; title: string; cnt: number }>(
        `SELECT scope, kind, title, COUNT(*) AS cnt FROM assistant_memories
         GROUP BY scope, kind, title HAVING COUNT(*) > 1 LIMIT ?`,
        maxBatch,
      );
      let deduplicated = 0;
      for (const group of dupGroups) {
        const rows = this.store.all<{ id: string; content: string; pinned: number }>(
          `SELECT id, content, pinned FROM assistant_memories WHERE scope=? AND kind=? AND title=?
           ORDER BY pinned DESC, confidence DESC, updated_at DESC, id DESC`,
          group.scope, group.kind, group.title,
        );
        const keptByContent = new Map<string, string>();
        for (const row of rows) {
          const normContent = normalizeMemoryContent(row.content);
          if (!keptByContent.has(normContent)) {
            keptByContent.set(normContent, row.id);
            continue;
          }
          // 用户显式固定的记忆绝不自动删除。
          if (row.pinned === 1) continue;
          if (deduplicated >= maxBatch) break;
          deduplicated += Number(this.store.run('DELETE FROM assistant_memories WHERE id=? AND pinned=0', row.id).changes);
        }
        if (deduplicated >= maxBatch) break;
      }
      this.ensureProfileRow();
      if (options && 'nextAt' in options) {
        this.store.run(
          `UPDATE assistant_profile SET last_memory_upkeep_at=?, next_memory_upkeep_at=?, updated_at=? WHERE id='default'`,
          now, options.nextAt ?? null, now,
        );
      } else {
        this.store.run(
          `UPDATE assistant_profile SET last_memory_upkeep_at=?, updated_at=? WHERE id='default'`,
          now, now,
        );
      }
      return { expiredDeleted, deduplicated };
    });
  }

  /** 幂等创建守望/周期计划（R03：同键必须核验规范化条件与项目授权，冲突抛 40901，禁止泄露旧守望）。 */
  createWatchIdempotent(raw: AssistantWatchCreate, nowDate = new Date()): { watch: AssistantWatch; duplicate: boolean } {
    const input = assistantWatchCreateSchema.parse(raw);
    if (input.workspaceId && !this.isWorkspaceAuthorized(input.workspaceId)) {
      throw new ApiError(40301, '不能为未授权项目创建守望或计划');
    }
    const requestFp = computeWatchCreateFingerprint({
      kind: input.kind,
      title: input.title,
      prompt: input.prompt,
      workspaceId: input.workspaceId ?? null,
      originTopicId: input.originTopicId ?? null,
      rule: input.rule,
      timezone: input.timezone,
      stopPolicy: input.stopPolicy,
      watchCondition: input.watchCondition,
      checkMode: input.checkMode,
      notifyPolicy: input.notifyPolicy,
      catchUpPolicy: input.catchUpPolicy,
    });
    return this.store.transaction(() => {
      if (input.idempotencyKey) {
        const existing = this.store.get<WatchRow>(
          `${WATCH_SELECT} WHERE idempotency_key=? LIMIT 1`, input.idempotencyKey,
        );
        if (existing) {
          const mapped = mapWatch(existing);
          // T07/F06：同时核验不可变创建指纹与现行归属/现行条件，改绑至其他项目或修改条件后严禁带回新对象。
          const storedFp = existing.requestFingerprint ?? computeWatchCreateFingerprint({
            kind: mapped.kind,
            title: mapped.title,
            prompt: mapped.prompt,
            workspaceId: mapped.workspaceId ?? null,
            originTopicId: mapped.originTopicId ?? null,
            rule: mapped.rule,
            timezone: mapped.timezone,
            stopPolicy: mapped.stopPolicy,
            watchCondition: mapped.watchCondition,
            checkMode: mapped.checkMode,
            notifyPolicy: mapped.notifyPolicy,
            catchUpPolicy: mapped.catchUpPolicy,
          });
          if (storedFp !== requestFp) {
            throw new ApiError(40901, '相同请求键已被不同条件的守望或计划占用，请使用新的请求键');
          }
          if ((mapped.workspaceId ?? null) !== (input.workspaceId ?? null)) {
            throw new ApiError(40901, '该请求键对应的守望已改绑至其他项目，请使用新的请求键');
          }
          if ((mapped.originTopicId ?? null) !== (input.originTopicId ?? null)) {
            throw new ApiError(40901, '该请求键对应的守望归属其他话题，请使用新的请求键');
          }
          const currentFp = computeWatchCreateFingerprint({
            kind: mapped.kind,
            title: mapped.title,
            prompt: mapped.prompt,
            workspaceId: mapped.workspaceId ?? null,
            originTopicId: mapped.originTopicId ?? null,
            rule: mapped.rule,
            timezone: mapped.timezone,
            stopPolicy: mapped.stopPolicy,
            watchCondition: mapped.watchCondition,
            checkMode: mapped.checkMode,
            notifyPolicy: mapped.notifyPolicy,
            catchUpPolicy: mapped.catchUpPolicy,
          });
          if (currentFp !== requestFp) {
            throw new ApiError(40901, '该请求键对应的守望条件已被修改，请使用新的请求键');
          }
          if (!existing.requestFingerprint) {
            this.store.run('UPDATE assistant_watches SET request_fingerprint=? WHERE id=?', storedFp, mapped.id);
          }
          if (mapped.workspaceId && !this.isWorkspaceAuthorized(mapped.workspaceId)) {
            throw new ApiError(40301, '该守望关联的项目授权已撤销');
          }
          return { watch: mapped, duplicate: true };
        }
      }
      const id = `watch-${randomUUID()}`;
      const now = nowDate.toISOString();
      const nextDueAt = input.enabled ? nextScheduleDue(input.rule, input.timezone, nowDate) : null;
      if (input.enabled && input.rule.scheduleType === 'once' && !nextDueAt) {
        throw new ApiError(40001, '单次提醒时间已过，请重新选择未来时间');
      }
      this.store.run(
        `INSERT INTO assistant_watches(
          id, kind, title, prompt, workspace_id, origin_topic_id, rule_json, timezone,
          stop_policy, watch_condition_json, check_mode, notify_policy, catch_up_policy,
          enabled, next_due_at, cursor_generation, request_fingerprint, idempotency_key, revision, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, 1, ?, ?)`,
        id, input.kind, input.title, input.prompt, input.workspaceId ?? null, input.originTopicId ?? null,
        JSON.stringify(input.rule), input.timezone, input.stopPolicy, JSON.stringify(input.watchCondition),
        input.checkMode, input.notifyPolicy, input.catchUpPolicy, input.enabled ? 1 : 0, nextDueAt,
        requestFp, input.idempotencyKey ?? null, now, now,
      );
      return { watch: this.getWatch(id)!, duplicate: false };
    });
  }

  updateWatch(
    id: string,
    raw: AssistantWatchPatch,
    nowDate = new Date(),
    options?: { deferAbandonOccurrenceKeys?: ReadonlySet<string> },
  ): AssistantWatch {
    const input = assistantWatchPatchSchema.parse(raw);
    return this.store.transaction(() => {
      const existing = this.getWatch(id);
      if (!existing) throw new ApiError(40401, '守望或计划不存在');
      if (input.expectedRevision !== undefined && existing.revision !== input.expectedRevision) {
        throw new ApiError(40901, '该守望或计划已变更，请刷新后重试');
      }
      const nextWorkspaceId = input.workspaceId !== undefined ? input.workspaceId : existing.workspaceId;
      if (nextWorkspaceId && !this.isWorkspaceAuthorized(nextWorkspaceId)) {
        throw new ApiError(40301, '目标项目未获授权');
      }
      const nextRule = input.rule ?? existing.rule;
      const nextTz = input.timezone ?? existing.timezone;
      const nextEnabled = input.enabled ?? existing.enabled;
      const nextDueAt = nextEnabled ? nextScheduleDue(nextRule, nextTz, nowDate) : null;
      if (nextEnabled && nextRule.scheduleType === 'once' && !nextDueAt && (input.rule !== undefined || input.enabled === true || input.timezone !== undefined)) {
        throw new ApiError(40001, '单次提醒时间已过，请重新选择未来时间');
      }
      const now = nowDate.toISOString();
      const nextRevision = existing.revision + 1;
      this.store.run(
        `UPDATE assistant_watches SET
          title=?, prompt=?, workspace_id=?, rule_json=?, timezone=?,
          stop_policy=?, watch_condition_json=?, check_mode=?, notify_policy=?, catch_up_policy=?,
          enabled=?, next_due_at=?, revision=revision+1, updated_at=?
         WHERE id=? AND revision=?`,
        input.title ?? existing.title,
        input.prompt ?? existing.prompt,
        nextWorkspaceId,
        JSON.stringify(nextRule),
        nextTz,
        input.stopPolicy ?? existing.stopPolicy,
        JSON.stringify(input.watchCondition ?? existing.watchCondition),
        input.checkMode ?? existing.checkMode,
        input.notifyPolicy ?? existing.notifyPolicy,
        input.catchUpPolicy ?? existing.catchUpPolicy,
        nextEnabled ? 1 : 0,
        nextDueAt,
        now, id, existing.revision,
      );
      // K08/P1-1/P1-2：守望配置已更新，按独立 usage_state 与真实轮次绑定分类收口旧版本记录（兼容历史 usage_recorded）。
      const staleEvaluated = this.store.all<{
        occurrenceKey: string;
        usageState: 'pending' | 'recorded' | 'waived';
        observedAt: string | null;
        createdAt: string;
        outcomeJson: string | null;
        usageJson: string | null;
        runtimeSessionId: string | null;
        runtimeTurnId: string | null;
      }>(
        `SELECT occurrence_key AS occurrenceKey, usage_state AS usageState,
                observed_at AS observedAt, created_at AS createdAt,
                outcome_json AS outcomeJson, usage_json AS usageJson,
                runtime_session_id AS runtimeSessionId, runtime_turn_id AS runtimeTurnId
         FROM assistant_watch_occurrences
         WHERE watch_id=? AND watch_revision < ? AND phase IN ('evaluated','usage_recorded')`,
        id, nextRevision,
      );
      const profileTz = this.getProfile().timezone;
      const usageSessionId = this.resolveValidUsageSessionId(existing.originTopicId);
      for (const row of staleEvaluated) {
        // P04/P05：内存持有未落盘记账证据的槽位严禁在此处提前置 abandoned，交由服务层后台统一恢复。
        if (options?.deferAbandonOccurrenceKeys?.has(row.occurrenceKey)) continue;
        if (row.usageState === 'waived') {
          this.abandonWatchOccurrence(row.occurrenceKey, 'watch_updated', nowDate, 'waived');
          continue;
        }
        const alreadyRecorded = row.usageState === 'recorded'
          || this.hasRecordedWatchUsage(row.occurrenceKey, row.runtimeSessionId, row.runtimeTurnId);
        if (alreadyRecorded) {
          this.abandonWatchOccurrence(row.occurrenceKey, 'watch_updated', nowDate, 'recorded');
          continue;
        }
        const parsedOutcome = row.outcomeJson ? safeJson<Record<string, unknown> | null>(row.outcomeJson, null) : null;
        const parsedUsage = row.usageJson ? safeJson<Record<string, unknown> | null>(row.usageJson, null) : null;
        const extracted = this.extractOccurrenceUsage(
          { observedAt: row.observedAt, createdAt: row.createdAt, usage: parsedUsage, outcome: parsedOutcome },
          profileTz,
        );
        // O03：先核实是否正面确证启动前未执行模型，再回退到保留未知轮次预占；豁免写失败保留证据等待恢复。
        if (isProvenPrestartNoModelOutcome(parsedOutcome, row.runtimeTurnId)) {
          try {
            this.abandonWatchOccurrence(row.occurrenceKey, 'watch_updated', nowDate, 'waived', Boolean(row.runtimeTurnId));
          } catch (error) {
            this.recordWatchOccurrenceError(
              row.occurrenceKey,
              error instanceof Error ? error.message : String(error),
              nowDate,
            );
          }
          continue;
        }
        if (row.runtimeTurnId) {
          // 真实运行时轮次已启动但 task_usage 尚未到账：清空业务载荷，保留 pending 与轮次绑定等待原子抵扣（不伪造假账）。
          this.abandonWatchOccurrence(row.occurrenceKey, 'watch_updated', nowDate);
          continue;
        }
        try {
          this.recordUsageTurn({
            sessionId: usageSessionId,
            turnId: row.occurrenceKey,
            kind: 'watch',
            usage: extracted.usage,
            usageDayOverride: { day: extracted.usageDay, timezone: extracted.usageTimezone },
          }, extracted.observedDate);
          this.abandonWatchOccurrence(row.occurrenceKey, 'watch_updated', nowDate, 'recorded');
        } catch (error) {
          this.recordWatchOccurrenceError(
            row.occurrenceKey,
            error instanceof Error ? error.message : String(error),
            nowDate,
          );
        }
      }
      return this.getWatch(id)!;
    });
  }

  deleteWatch(
    id: string,
    nowDate = new Date(),
    options?: { deferAbandonOccurrenceKeys?: ReadonlySet<string> },
  ): { id: string } {
    return this.store.transaction(() => {
      const existing = this.getWatch(id);
      if (!existing) throw new ApiError(40401, '守望或计划不存在');
      // K05/P1-2：删除守望前检查全部 usage_state='pending' 的记录（含已 settled/abandoned 的延迟记账轮次）；
      // 运行时延迟轮次严禁删除，普通探针尽力补账（失败保留），确保额度不退回且迟到 task_usage 不丢失。
      const pendingRows = this.store.all<{
        occurrenceKey: string;
        phase: 'claimed' | 'evaluated' | 'usage_recorded' | 'settled' | 'abandoned';
        observedAt: string | null;
        createdAt: string;
        outcomeJson: string | null;
        usageJson: string | null;
        runtimeSessionId: string | null;
        runtimeTurnId: string | null;
      }>(
        `SELECT occurrence_key AS occurrenceKey, phase, observed_at AS observedAt, created_at AS createdAt,
                outcome_json AS outcomeJson, usage_json AS usageJson,
                runtime_session_id AS runtimeSessionId, runtime_turn_id AS runtimeTurnId
         FROM assistant_watch_occurrences
         WHERE watch_id=? AND usage_state='pending'`,
        id,
      );
      const profileTz = this.getProfile().timezone;
      const usageSessionId = this.resolveValidUsageSessionId(existing.originTopicId);
      for (const row of pendingRows) {
        // P04/P05：内存持有未落盘记账证据的槽位严禁删除或置 abandoned，保留记录供后续统一恢复。
        if (options?.deferAbandonOccurrenceKeys?.has(row.occurrenceKey)) continue;
        const alreadyRecorded = this.hasRecordedWatchUsage(row.occurrenceKey, row.runtimeSessionId, row.runtimeTurnId);
        if (alreadyRecorded) {
          this.store.run('DELETE FROM assistant_watch_occurrences WHERE occurrence_key=?', row.occurrenceKey);
          continue;
        }
        const parsedOutcome = row.outcomeJson ? safeJson<Record<string, unknown> | null>(row.outcomeJson, null) : null;
        const parsedUsage = row.usageJson ? safeJson<Record<string, unknown> | null>(row.usageJson, null) : null;
        const extracted = this.extractOccurrenceUsage(
          { observedAt: row.observedAt, createdAt: row.createdAt, usage: parsedUsage, outcome: parsedOutcome },
          profileTz,
        );
        // O03：先核实是否正面确证启动前未执行模型，再回退到保留未知轮次预占；豁免写失败时保留证据等待恢复。
        if (row.phase === 'evaluated' && isProvenPrestartNoModelOutcome(parsedOutcome, row.runtimeTurnId)) {
          try {
            this.markWatchOccurrenceUsageWaived(row.occurrenceKey, nowDate, Boolean(row.runtimeTurnId));
            this.store.run('DELETE FROM assistant_watch_occurrences WHERE occurrence_key=?', row.occurrenceKey);
          } catch (error) {
            this.recordWatchOccurrenceError(
              row.occurrenceKey,
              error instanceof Error ? error.message : String(error),
              nowDate,
            );
          }
          continue;
        }
        if (row.runtimeTurnId) {
          // 绑定了真实运行时轮次且用量未到账：严禁删除，保留 usage_state='pending' 与轮次关联等待迟到事件原子抵扣。
          if (row.phase !== 'settled' && row.phase !== 'abandoned') {
            this.abandonWatchOccurrence(row.occurrenceKey, 'watch_deleted', nowDate);
          }
          continue;
        }
        if (row.phase === 'evaluated') {
          try {
            this.recordUsageTurn({
              sessionId: usageSessionId,
              turnId: row.occurrenceKey,
              kind: 'watch',
              usage: extracted.usage,
              usageDayOverride: { day: extracted.usageDay, timezone: extracted.usageTimezone },
            }, extracted.observedDate);
            this.store.run('DELETE FROM assistant_watch_occurrences WHERE occurrence_key=?', row.occurrenceKey);
          } catch (error) {
            this.recordWatchOccurrenceError(
              row.occurrenceKey,
              error instanceof Error ? error.message : String(error),
              nowDate,
            );
          }
        }
        // phase='claimed' 且尚未入账时保留记录，避免执行中/崩溃后删除守望退回额度；由 reconcileStaleWatchOccurrences 统一收口。
      }
      this.store.run(
        `DELETE FROM assistant_watch_occurrences
         WHERE watch_id=? AND phase IN ('settled','abandoned','usage_recorded') AND usage_state IN ('recorded','waived')`,
        id,
      );
      const info = this.store.run('DELETE FROM assistant_watches WHERE id=?', id);
      if (Number(info.changes) === 0) throw new ApiError(40401, '守望或计划不存在');
      return { id };
    });
  }

  /**
   * 条件守望命中原子事务（P1-1 + 硬约束 2）：
   * 同一事务内按唯一 occurrenceKey 幂等创建 execution_runs(watch_id)、
   * 写入通知 execution_outbox(run_id 外键约束满足)、推进基线游标与 cursor_generation，
   * 并在 stop_policy === 'once_on_trigger' 时原子置 enabled=0。
   */
  triggerWatchAtomic(watchId: string, input: {
    occurrenceKey: string;
    expectedRevision?: number;
    scheduledFor?: string;
    summary: string;
    evidence?: Record<string, unknown>;
    newCondition?: Record<string, unknown>;
    notifyPayload?: Record<string, unknown>;
  }, nowDate = new Date()): AssistantWatchTriggerResult {
    return this.store.transaction(() => {
      const isScheduled = input.expectedRevision !== undefined;
      const watch = this.getWatch(watchId);
      if (!watch) {
        if (isScheduled) {
          return {
            watch: null as unknown as AssistantWatch,
            triggered: false,
            duplicate: false,
            stale: true,
            stopped: true,
            reason: 'watch_deleted',
          };
        }
        throw new ApiError(40401, '守望或计划不存在');
      }
      const now = nowDate.toISOString();
      // 并发安全重检：异步检查期间若被编辑、暂停、截止过期或撤销授权，绝不落库或发通知。
      if (isScheduled && watch.revision !== input.expectedRevision) {
        return {
          watch,
          triggered: false,
          duplicate: false,
          stale: true,
          stopped: !watch.enabled,
          reason: 'watch_revision_changed',
        };
      }
      if (isScheduled && !watch.enabled) {
        return {
          watch,
          triggered: false,
          duplicate: false,
          stale: true,
          stopped: true,
          reason: 'watch_paused',
        };
      }
      // P1-06：异步检查结束落通知前重检全局主动开关，暂停后绝不再发出通知。
      if (isScheduled && !this.getProfile().proactiveEnabled) {
        return {
          watch,
          triggered: false,
          duplicate: false,
          stale: true,
          stopped: false,
          reason: 'proactive_disabled',
        };
      }
      const currentUntilRaw = typeof watch.watchCondition.untilAt === 'string' ? watch.watchCondition.untilAt : '';
      const currentUntilMs = currentUntilRaw ? Date.parse(currentUntilRaw) : NaN;
      if (isScheduled && watch.stopPolicy === 'until_at' && Number.isFinite(currentUntilMs) && nowDate.getTime() >= currentUntilMs) {
        this.store.run(
          'UPDATE assistant_watches SET enabled=0, next_due_at=NULL, revision=revision+1, updated_at=? WHERE id=? AND revision=?',
          now, watch.id, watch.revision,
        );
        return {
          watch: this.getWatch(watch.id)!,
          triggered: false,
          duplicate: false,
          stale: true,
          stopped: true,
          reason: 'watch_expired',
        };
      }
      // 授权实时重检。
      if (watch.workspaceId && !this.isWorkspaceAuthorized(watch.workspaceId)) {
        this.store.run(
          'UPDATE assistant_watches SET enabled=0, next_due_at=NULL, revision=revision+1, updated_at=? WHERE id=?',
          now, watch.id,
        );
        if (isScheduled) {
          return {
            watch: this.getWatch(watch.id)!,
            triggered: false,
            duplicate: false,
            stale: true,
            stopped: true,
            reason: 'workspace_authorization_revoked',
          };
        }
        throw new ApiError(40301, '守望关联项目授权已被撤销，已自动暂停');
      }
      // 幂等检查：相同 occurrenceKey 已生成过运行记录或已通知过则直接跳过，不重复通知。
      const dupRun = this.store.get<{ id: string }>(
        'SELECT id FROM execution_runs WHERE idempotency_key=? LIMIT 1', input.occurrenceKey,
      );
      if (dupRun || watch.lastNotifiedOccurrenceKey === input.occurrenceKey) {
        const dupOutbox = dupRun ? this.store.get<{ id: string }>(
          'SELECT id FROM execution_outbox WHERE run_id=? LIMIT 1', dupRun.id,
        ) : undefined;
        return {
          watch,
          triggered: false,
          duplicate: true,
          ...(dupRun ? { runId: dupRun.id } : {}),
          outboxId: dupOutbox?.id,
          stopped: !watch.enabled,
        };
      }
      const runId = `run-watch-${randomUUID()}`;
      const outboxId = `outbox-watch-${randomUUID()}`;
      const wsId = watch.workspaceId ?? PERSONAL_WORKSPACE_ID;
      // 1. 生成必填外键依赖的 execution_runs 记录。
      this.store.run(
        `INSERT INTO execution_runs(
          id, task_id, watch_id, scheduled_for, trigger, job_kind, idempotency_key,
          assignment_revision, config_snapshot_json, workspace_id, session_id,
          status, reason, evidence_refs_json, notify_state, started_at, ended_at, created_at, updated_at
        ) VALUES (?, NULL, ?, ?, 'watch', 'watch_trigger', ?, ?, ?, ?, ?, 'succeeded', ?, ?, 'pending', ?, ?, ?, ?)`,
        runId,
        watch.id,
        input.scheduledFor ?? now,
        input.occurrenceKey,
        watch.revision,
        JSON.stringify({ checkMode: watch.checkMode, stopPolicy: watch.stopPolicy }),
        wsId,
        watch.originTopicId,
        input.summary,
        JSON.stringify(input.evidence ? [input.evidence] : []),
        now, now, now, now,
      );
      // 2. 同事务写入通知 execution_outbox（关联刚创建的 run_id）。
      this.store.run(
        `INSERT INTO execution_outbox(
          id, run_id, request_id, delivery_kind, payload_json, state, attempts, created_at, updated_at
        ) VALUES (?, ?, ?, 'notification', ?, 'pending', 0, ?, ?)`,
        outboxId,
        runId,
        `notify:${input.occurrenceKey}`,
        JSON.stringify({
          watchId: watch.id,
          topicId: watch.originTopicId,
          title: watch.title,
          summary: input.summary,
          evidence: input.evidence ?? null,
          ...(input.notifyPayload ?? {}),
          // R02：强制锁定为运行记录创建时的项目来源，禁止外部载荷覆盖，投递端不读可变守望配置。
          workspaceId: wsId,
        }),
        now, now,
      );
      // 3. 同事务推进游标并在 once_on_trigger 或 until_at 到期时原子停用守望。
      const nextCondition = input.newCondition ?? watch.watchCondition;
      const untilAtRaw = typeof nextCondition.untilAt === 'string' ? nextCondition.untilAt : null;
      const untilAtMs = untilAtRaw ? Date.parse(untilAtRaw) : NaN;
      const candidateNextDue = nextScheduleDue(watch.rule, watch.timezone, nowDate);
      const reachedUntilAt = watch.stopPolicy === 'until_at' && Number.isFinite(untilAtMs)
        && (nowDate.getTime() >= untilAtMs || (candidateNextDue ? Date.parse(candidateNextDue) > untilAtMs : true));
      // P1-05：单次提醒或无后续槽位时统一收敛为停用终态。
      const isOnceEnded = watch.rule.scheduleType === 'once' || !candidateNextDue;
      const shouldStop = watch.stopPolicy === 'once_on_trigger' || reachedUntilAt || isOnceEnded;
      const nextEnabled = shouldStop ? false : watch.enabled;
      const nextDueAt = nextEnabled ? candidateNextDue : null;
      const lastResult = {
        at: now, summary: input.summary, runId, outboxId, evidence: input.evidence ?? null,
        ...(input.scheduledFor ? { scheduledFor: input.scheduledFor } : {}),
      };
      const info = this.store.run(
        `UPDATE assistant_watches SET
          enabled=?, next_due_at=?, watch_condition_json=?, cursor_generation=cursor_generation+1,
          consecutive_failures=0, cooldown_until=NULL, last_notified_occurrence_key=?,
          last_result_json=?, revision=revision+1, updated_at=?
         WHERE id=? AND revision=? ${isScheduled ? 'AND enabled=1' : ''}`,
        nextEnabled ? 1 : 0,
        nextDueAt,
        JSON.stringify(nextCondition),
        input.occurrenceKey,
        JSON.stringify(lastResult),
        now, watch.id, watch.revision,
      );
      if (Number(info.changes) !== 1) {
        throw new ApiError(40901, '守望状态在提交期间发生并发变更');
      }
      // J07：结算后清空大载荷 outcome_json / usage_json。
      this.store.run(
        `UPDATE assistant_watch_occurrences SET phase='settled', outcome_json=NULL, usage_json=NULL, last_error=NULL, updated_at=? WHERE occurrence_key=?`,
        now, input.occurrenceKey,
      );
      return {
        watch: this.getWatch(watch.id)!,
        triggered: true,
        duplicate: false,
        runId,
        outboxId,
        stopped: shouldStop,
      };
    });
  }

  /** 批量将已过期的 pending 草案持久落库为 expired（R07：按精确 UTC 毫秒判定，兼容带时区偏移存量行，每个条目 revision 仅加 1 次）。 */
  expireStaleDrafts(nowDate = new Date()): number {
    const nowMs = nowDate.getTime();
    const now = nowDate.toISOString();
    return this.store.transaction(() => {
      const pendingRows = this.store.all<{ id: string; expiresAt: string }>(
        `SELECT id, expires_at AS expiresAt FROM assistant_action_drafts WHERE status='pending'`,
      );
      let updated = 0;
      for (const row of pendingRows) {
        const expiresMs = Date.parse(row.expiresAt);
        if (!Number.isFinite(expiresMs) || expiresMs > nowMs) continue;
        const info = this.store.run(
          `UPDATE assistant_action_drafts SET status='expired', revision=revision+1, resolved_at=?
           WHERE id=? AND status='pending'`,
          now, row.id,
        );
        updated += Number(info.changes);
      }
      return updated;
    });
  }

  listDrafts(topicId?: string, nowDate = new Date()): AssistantActionDraft[] {
    this.expireStaleDrafts(nowDate);
    if (topicId) {
      return this.store.all<DraftRow>(
        `${DRAFT_SELECT} WHERE topic_id=? ORDER BY created_at DESC`, topicId,
      ).map(mapDraft);
    }
    return this.store.all<DraftRow>(`${DRAFT_SELECT} ORDER BY created_at DESC`).map(mapDraft);
  }

  getDraft(id: string): AssistantActionDraft | null {
    const row = this.store.get<DraftRow>(`${DRAFT_SELECT} WHERE id=? LIMIT 1`, id);
    return row ? mapDraft(row) : null;
  }

  getDraftByIdempotencyKey(idempotencyKey: string): AssistantActionDraft | null {
    const row = this.store.get<DraftRow>(`${DRAFT_SELECT} WHERE idempotency_key=? LIMIT 1`, idempotencyKey);
    return row ? mapDraft(row) : null;
  }

  /**
   * T06/F03：版本化草案指纹核验与安全升级（同时兼容 64880c9 v1 与 e6deadd 无前缀指纹及 NULL 老行）。
   * - 已是 v2: 指纹 → 精确对比；
   * - NULL 老行 → 用当前记录重算 v2 并比对，一致则升级存储；
   * - 无前缀历史指纹 → 先验证当前记录仍能还原 64880c9 v1 或 e6deadd 旧算法（拦截确认后被覆写参数的记录），
   *   再验证完整 v2 等价性（含明确的 e6deadd 标题型直连旧行空描述过渡），通过后升级为 v2。
   */
  private verifyAndUpgradeDraftFingerprint(
    existing: DraftRow,
    mapped: AssistantActionDraft,
    requestV2: string,
    directExecute: boolean,
    conflictMessage: string,
    incoming?: {
      topicId: string | null;
      draftKind: 'watch' | 'periodic' | 'project_task';
      workspaceId: string | null;
      title: string;
      summary: string;
      payload: Record<string, unknown>;
    },
  ): void {
    const stored = existing.requestFingerprint;
    if (stored && stored.startsWith('v2:')) {
      if (stored !== requestV2) throw new ApiError(40901, conflictMessage);
      return;
    }
    const storedV2 = computeAssistantDraftFingerprint({
      topicId: mapped.topicId,
      draftKind: mapped.draftKind,
      workspaceId: mapped.workspaceId,
      title: mapped.title,
      summary: mapped.summary,
      payload: mapped.payload,
      directExecute,
    });
    let matchedLegacyV1 = false;
    let matchedLegacyE6 = false;
    if (stored) {
      const storedV1 = computeAssistantDraftFingerprintV1({
        topicId: mapped.topicId,
        draftKind: mapped.draftKind,
        workspaceId: mapped.workspaceId,
        title: mapped.title,
        payload: mapped.payload,
        directExecute,
      });
      const storedE6 = computeAssistantDraftFingerprintE6deadd({
        topicId: mapped.topicId,
        draftKind: mapped.draftKind,
        workspaceId: mapped.workspaceId,
        title: mapped.title,
        summary: mapped.summary,
        payload: mapped.payload,
        directExecute,
      });
      matchedLegacyV1 = storedV1 === stored;
      matchedLegacyE6 = storedE6 === stored;
      if (!matchedLegacyV1 && !matchedLegacyE6) {
        throw new ApiError(40901, conflictMessage);
      }
    }
    if (storedV2 !== requestV2) {
      // F03/G04：仅兼容语义可证明等价的标题型旧记录（64880c9/e6deadd/NULL）；若旧摘要为独立正文，严禁误判等价。
      const isEquivalentLegacyTitleTransition = Boolean(
        incoming
        && (matchedLegacyV1 || matchedLegacyE6 || !stored)
        && mapped.draftKind === 'project_task'
        && incoming.draftKind === 'project_task'
        && (mapped.topicId ?? null) === incoming.topicId
        && (mapped.workspaceId ?? null) === incoming.workspaceId
        && mapped.title === incoming.title
        && isLegacyTitleCompatibleSummary(mapped.summary, mapped.title)
        && (typeof mapped.payload.description !== 'string' || mapped.payload.description.trim() === '')
        && incoming.payload.description === incoming.title
        && stableJson({ ...mapped.payload, description: incoming.title }) === stableJson(incoming.payload),
      );
      if (!isEquivalentLegacyTitleTransition) {
        throw new ApiError(40901, conflictMessage);
      }
    }
    this.store.run('UPDATE assistant_action_drafts SET request_fingerprint=? WHERE id=?', requestV2, mapped.id);
  }

  /** 按 idempotencyKey + 语义指纹幂等创建持久化待确认草案（P0-03/R04/R07/T06：兼容旧版 v1 非空指纹与 NULL 老行）。 */
  createDraft(raw: AssistantDraftCreate): { draft: AssistantActionDraft; duplicate: boolean } {
    const input = assistantDraftCreateSchema.parse(raw);
    const normalizedSummary = truncateSummary(input.summary);
    const fingerprint = computeAssistantDraftFingerprint({
      topicId: input.topicId ?? null,
      draftKind: input.draftKind,
      workspaceId: input.workspaceId ?? null,
      title: input.title,
      summary: normalizedSummary,
      payload: input.payload,
      directExecute: input.payload.directExecute === true,
    });
    return this.store.transaction(() => {
      const existing = this.store.get<DraftRow>(
        `${DRAFT_SELECT} WHERE idempotency_key=? LIMIT 1`, input.idempotencyKey,
      );
      if (existing) {
        const mapped = mapDraft(existing);
        this.verifyAndUpgradeDraftFingerprint(
          existing,
          mapped,
          fingerprint,
          input.payload.directExecute === true,
          '相同请求键已被不同内容的请求占用，请使用新的请求键',
          {
            topicId: input.topicId ?? null,
            draftKind: input.draftKind,
            workspaceId: input.workspaceId ?? null,
            title: input.title,
            summary: normalizedSummary,
            payload: input.payload,
          },
        );
        return { draft: mapped, duplicate: true };
      }
      const id = `draft-${randomUUID()}`;
      const now = nowIso();
      let expiresAt = new Date(Date.now() + 24 * 60 * 60_000).toISOString();
      if (input.expiresAt !== undefined) {
        const parsedMs = Date.parse(input.expiresAt);
        if (!Number.isFinite(parsedMs)) {
          throw new ApiError(40001, '无效的草案过期时间');
        }
        expiresAt = new Date(parsedMs).toISOString();
      }
      this.store.run(
        `INSERT INTO assistant_action_drafts(
          id, topic_id, origin_message_id, workspace_id, draft_kind, title, summary,
          payload_json, request_fingerprint, status, revision, idempotency_key, expires_at, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', 1, ?, ?, ?)`,
        id,
        input.topicId ?? null,
        input.originMessageId ?? null,
        input.workspaceId ?? null,
        input.draftKind,
        input.title,
        normalizedSummary,
        JSON.stringify(input.payload),
        fingerprint,
        input.idempotencyKey,
        expiresAt,
        now,
      );
      return { draft: this.getDraft(id)!, duplicate: false };
    });
  }

  /**
   * 持久化确认卡单事务幂等闭环（P1-1 / P1-07 / P1-08）：
   * - 过期草案先在独立事务中持久置为 expired，再抛出业务错误（绝不回滚回 pending）；
   * - 确认前实时校验 budget_exceeded_action === 'block_new' 预算门禁；
   * - 在同一事务内核验 status/revision 与最新授权，创建唯一实体。
   */
  confirmDraftAtomic(draftId: string, input: AssistantDraftConfirm = {}, nowDate = new Date()): AssistantDraftConfirmResult {
    // P1-08：先独立检查并持久化过期状态，确保后续抛出 40901 时不会被事务回滚回 pending。
    const precheck = this.getDraft(draftId);
    if (!precheck) throw new ApiError(40401, '待确认草案不存在');
    if (precheck.status === 'pending' && Date.parse(precheck.expiresAt) <= nowDate.getTime()) {
      this.store.run(
        `UPDATE assistant_action_drafts SET status='expired', revision=revision+1, resolved_at=?
         WHERE id=? AND status='pending'`,
        nowDate.toISOString(), precheck.id,
      );
      throw new ApiError(40901, '该草案已过期，请重新发起');
    }
    return this.store.transaction(() => {
      const draft = this.getDraft(draftId);
      if (!draft) throw new ApiError(40401, '待确认草案不存在');
      // 幂等分支：已确认过的草案直接返回既有结果，不重复创建实体。
      if (draft.status === 'confirmed') {
        return {
          draft,
          duplicate: true,
          watch: draft.resultEntityKind === 'watch' && draft.resultEntityId
            ? (this.getWatch(draft.resultEntityId) ?? undefined) : undefined,
          taskId: draft.resultEntityKind === 'project_task' ? (draft.resultEntityId ?? undefined) : undefined,
          runId: draft.executionRunId ?? undefined,
          outboxId: draft.outboxId ?? undefined,
        };
      }
      if (draft.status === 'cancelled') {
        // I01：等价旧待确认卡被并发/重放收敛后，再次双击确认直接幂等返回既有唯一结果。
        const supersededById = typeof draft.payload._supersededByDraftId === 'string'
          ? draft.payload._supersededByDraftId : null;
        if (supersededById) {
          const winner = this.getDraft(supersededById);
          if (winner && winner.status === 'confirmed') {
            return {
              draft: winner,
              duplicate: true,
              taskId: winner.resultEntityKind === 'project_task' ? (winner.resultEntityId ?? undefined) : undefined,
              runId: winner.executionRunId ?? undefined,
              outboxId: winner.outboxId ?? undefined,
            };
          }
        }
        throw new ApiError(40901, '该草案已被取消，无法确认');
      }
      if (draft.status === 'expired') {
        throw new ApiError(40901, '该草案已过期，请重新发起');
      }
      if (input.expectedRevision !== undefined && draft.revision !== input.expectedRevision) {
        throw new ApiError(40901, '该草案状态已变更，请刷新后重试');
      }

      const profile = this.getProfile();
      const targetWorkspaceId = input.workspaceId !== undefined ? input.workspaceId : draft.workspaceId;
      let cachedAllWsIds: string[] | null = null;
      const getAllWsIds = () => {
        if (cachedAllWsIds === null) {
          cachedAllWsIds = this.store.all<{ id: string }>('SELECT id FROM workspaces').map(r => r.id);
        }
        return cachedAllWsIds;
      };
      // Q04：若旧卡被中间版本 cd3ff56 误标为 explicit 但密码学命中历史自动键 SHA-256 摘要，恢复按自动键查重收敛。
      const isDraftMisclassifiedAuto = draft.draftKind === 'project_task'
        && draft.payload._idempotencyKeySource === 'explicit'
        && matchesAnyHistoricalAutoKeyDigest(draft, [draft.workspaceId ?? null, targetWorkspaceId ?? null], getAllWsIds);
      // K01/K03：确认前先基于不可变原字段与自动键摘要解析三态原始项目，严禁把过滤后的 NULL 或用户改选值写入 _originWorkspaceId。
      const draftOrigin = resolveDraftOriginWorkspace(
        draft,
        [draft.workspaceId ?? null, targetWorkspaceId ?? null],
        getAllWsIds,
        isDraftMisclassifiedAuto,
      );
      // M01：originWsPatch 一律由经过自动键核实的 draftOrigin 派生，禁止照抄可能被旧版污染的 _originWorkspaceId。
      const originWsPatch: Record<string, unknown> = draftOrigin.kind === 'known'
        ? { _originWorkspaceId: draftOrigin.workspaceId }
        : draftOrigin.kind === 'unspecified'
          ? { _originWorkspaceId: null }
          : {};
      // I02/N05/Q04：不可变原始请求元数据优先保留确认前快照与键来源标记，严禁 payloadOverride 覆盖幂等判等字段。
      const keySource = isDraftMisclassifiedAuto ? 'auto' : draft.payload._idempotencyKeySource;
      const originMeta: Record<string, unknown> = {
        ...originWsPatch,
        ...(keySource === 'explicit' || keySource === 'auto' ? { _idempotencyKeySource: keySource } : {}),
        _originDescription: Object.prototype.hasOwnProperty.call(draft.payload, '_originDescription')
          ? (typeof draft.payload._originDescription === 'string' ? draft.payload._originDescription : '')
          : resolveEffectiveProjectTaskDescription(draft.payload, draft.summary, draft.title),
        _originRawDescription: Object.prototype.hasOwnProperty.call(draft.payload, '_originRawDescription')
          ? (typeof draft.payload._originRawDescription === 'string' ? draft.payload._originRawDescription : '')
          : (typeof draft.payload.description === 'string' ? draft.payload.description : ''),
        _originHarnessId: Object.prototype.hasOwnProperty.call(draft.payload, '_originHarnessId')
          ? (draft.payload._originHarnessId ?? null)
          : (draft.payload.harnessId ?? null),
        _originProviderId: Object.prototype.hasOwnProperty.call(draft.payload, '_originProviderId')
          ? (draft.payload._originProviderId ?? null)
          : (draft.payload.providerId ?? null),
        _originModelId: Object.prototype.hasOwnProperty.call(draft.payload, '_originModelId')
          ? (draft.payload._originModelId ?? null)
          : (draft.payload.modelId ?? null),
        _originModelSource: Object.prototype.hasOwnProperty.call(draft.payload, '_originModelSource')
          ? (draft.payload._originModelSource ?? null)
          : (draft.payload.modelSource ?? null),
        _originReasoning: Object.prototype.hasOwnProperty.call(draft.payload, '_originReasoning')
          ? (draft.payload._originReasoning ?? null)
          : (draft.payload.reasoning ?? null),
      };
      const mergedPayload: Record<string, unknown> = {
        ...draft.payload,
        ...(input.payloadOverride ?? {}),
        ...originMeta,
      };
      const now = nowDate.toISOString();

      if (draft.draftKind === 'project_task') {
        // K01/K03/Q04：基于统一三态原始项目与等价正文构造精确兄弟候选键，互认 e6deadd 空正文与 b35cd2f 标题正文双格式，严禁跨目标误合并。
        const draftCore = extractProjectTaskOriginCore(draft, isDraftMisclassifiedAuto);
        const parsedKey = draftCore.parsedKey;
        if (parsedKey) {
          let treatAsLegacyExplicit = false;
          // M01/O06/P06/Q04：历史草案的 _originWorkspaceId 与自动键矛盾时，先用单一权威分类核验是否为证据充分的旧版显式键。
          if (
            Object.prototype.hasOwnProperty.call(draft.payload, '_originWorkspaceId')
            && draftOrigin.kind === 'unknown'
          ) {
            const draftRow = this.store.get<DraftRow>(`${DRAFT_SELECT} WHERE id=? LIMIT 1`, draft.id);
            const classified = classifyLegacyProjectTaskKeySource(draft, draftRow, {
              extraCandidateWsIds: [draft.workspaceId ?? null, targetWorkspaceId ?? null],
              getAllWsIds,
            });
            if (classified === 'explicit') {
              const escapeLike = (val: string) => val.replaceAll(/[\\%_]/g, '\\$&');
              const sameTurnConfirmedRows = this.store.all<DraftRow>(
                `${DRAFT_SELECT}
                 WHERE draft_kind='project_task'
                   AND status='confirmed'
                   AND topic_id IS ?
                   AND id <> ?
                   AND idempotency_key LIKE ? ESCAPE '\\'`,
                draft.topicId ?? null,
                draft.id,
                `proj:${escapeLike(parsedKey.turnId)}:%`,
              );
              // P06/Q04：仅拦截同话题同轮次同核心语义字段且无法证明为不同项目的非显式键已确认兄弟卡；
              // 跨项目（原项目与执行项目均不同）或无关不同标题/正文的旧任务绝不互相阻断。
              const draftOriginWs = normalizeOptionalText(draft.payload._originWorkspaceId);
              const effectiveTargetWs = normalizeOptionalText(targetWorkspaceId ?? draft.workspaceId);
              const hasConflictingSameCoreSibling = sameTurnConfirmedRows.some(r => {
                const other = mapDraft(r);
                if (other.title !== draft.title) return false;
                const coreB = extractProjectTaskOriginCore(other);
                const sameCore = draftCore.harnessId === coreB.harnessId
                  && draftCore.providerId === coreB.providerId
                  && draftCore.modelId === coreB.modelId
                  && draftCore.modelSource === coreB.modelSource
                  && draftCore.reasoning === coreB.reasoning
              && stableJson(draftCore.acceptanceCriteria ?? []) === stableJson(coreB.acceptanceCriteria ?? [])
                  && draftCore.effectiveDescription === coreB.effectiveDescription;
                if (!sameCore) return false;
                const otherSource = classifyLegacyProjectTaskKeySource(other, r, {
                  extraCandidateWsIds: [other.workspaceId ?? null, draft.workspaceId ?? null, targetWorkspaceId ?? null],
                  getAllWsIds,
                });
                // R02：已能证明是独立显式键的兄弟记录不误判冲突；模糊记录仍拦截防重复执行。
                if (otherSource === 'explicit') return false;
                if (otherSource === 'ambiguous') return true;
                const otherOrigin = resolveDraftOriginWorkspace(
                  other,
                  [other.workspaceId ?? null, draftOriginWs, effectiveTargetWs],
                  getAllWsIds,
                );
                const otherTargetWs = normalizeOptionalText(other.workspaceId);
                if (
                  draftOriginWs !== null
                  && otherOrigin.kind === 'known'
                  && otherOrigin.workspaceId !== draftOriginWs
                  && otherTargetWs !== effectiveTargetWs
                ) {
                  return false;
                }
                return true;
              });
              if (!hasConflictingSameCoreSibling) {
                treatAsLegacyExplicit = true;
                mergedPayload._idempotencyKeySource = 'explicit';
              } else {
                throw new ApiError(40901, '历史任务草案的原始目标项目与请求键矛盾且存在同语义已确认记录，请人工核对后再操作');
              }
            } else {
              throw new ApiError(40901, '历史任务草案的原始目标项目与请求键矛盾且无法唯一核实，请人工核对后再操作');
            }
          }
          if (!treatAsLegacyExplicit) {
          const candidateKeys = new Set<string>([
            `proj:${parsedKey.turnId}:req:${parsedKey.digest}`,
            `proj:${parsedKey.turnId}:confirm:${parsedKey.digest}`,
            `proj:${parsedKey.turnId}:direct:${parsedKey.digest}`,
          ]);
          const wsForLookup: Array<string | null> = draftOrigin.kind === 'known'
            ? [draftOrigin.workspaceId]
            : draftOrigin.kind === 'unspecified'
              ? [null]
              : [...new Set<string | null>([
                  draft.workspaceId ?? null,
                  targetWorkspaceId ?? null,
                  null,
                ])];
          for (const wsCandidate of wsForLookup) {
            const equivalentsForWs = enumerateProjectTaskEquivalentDigests(draftCore, wsCandidate, {
              allowEmptyLegacyDescription: draftCore.allowEmptyLegacyDesc,
              allowLegacyEmptyProviderModel: true,
            });
            for (const entry of equivalentsForWs) {
              for (const m of ['req', 'confirm', 'direct'] as const) {
                candidateKeys.add(`proj:${parsedKey.turnId}:${m}:${entry.digest}`);
              }
            }
          }
          const siblingRows: DraftRow[] = [];
          const seenSiblingIds = new Set<string>();
          for (const key of candidateKeys) {
            const sibRow = this.store.get<DraftRow>(
              `${DRAFT_SELECT} WHERE draft_kind='project_task' AND idempotency_key=? LIMIT 1`,
              key,
            );
            if (sibRow && !seenSiblingIds.has(sibRow.id)) {
              seenSiblingIds.add(sibRow.id);
              siblingRows.push(sibRow);
            }
          }
          // N01：当原始项目已删除（unknown）时，按同话题与同轮次前缀补查历史自动键记录，避免漏掉另一张基于已删项目生成的等价卡。
          if (draftOrigin.kind === 'unknown') {
            const escapeLike = (val: string) => val.replaceAll(/[\\%_]/g, '\\$&');
            const prefixRows = this.store.all<DraftRow>(
              `${DRAFT_SELECT}
               WHERE draft_kind='project_task'
                 AND topic_id IS ?
                 AND idempotency_key LIKE ? ESCAPE '\\'`,
              draft.topicId ?? null,
              `proj:${escapeLike(parsedKey.turnId)}:%`,
            );
            for (const prefixRow of prefixRows) {
              if (!seenSiblingIds.has(prefixRow.id)) {
                seenSiblingIds.add(prefixRow.id);
                siblingRows.push(prefixRow);
              }
            }
          }
          const misclassifiedSibIds = new Set<string>();
          const sameCoreSiblings = siblingRows.map(mapDraft).filter(other => {
            if ((draft.topicId ?? null) !== (other.topicId ?? null)) return false;
            if (draft.title !== other.title) return false;
            const otherMisclassified = other.payload._idempotencyKeySource === 'explicit'
              && matchesAnyHistoricalAutoKeyDigest(other, [draft.workspaceId ?? null, targetWorkspaceId ?? null], getAllWsIds);
            if (otherMisclassified) misclassifiedSibIds.add(other.id);
            const coreB = extractProjectTaskOriginCore(other, otherMisclassified);
            if (!coreB.parsedKey || coreB.parsedKey.turnId !== parsedKey.turnId) return false;
            return (
              draftCore.harnessId === coreB.harnessId
              && draftCore.providerId === coreB.providerId
              && draftCore.modelId === coreB.modelId
              && draftCore.modelSource === coreB.modelSource
              && draftCore.reasoning === coreB.reasoning
              && stableJson(draftCore.acceptanceCriteria ?? []) === stableJson(coreB.acceptanceCriteria ?? [])
              && draftCore.effectiveDescription === coreB.effectiveDescription
            );
          });
          // O01：汇总同核心兄弟卡曾核实的历史原项目 ID，按自动键摘要重新反证，严禁无证据盲合一边已知一边未知。
          const expandedCandidateWsIds = new Set<string | null>([
            draft.workspaceId ?? null,
            targetWorkspaceId ?? null,
          ]);
          for (const sib of sameCoreSiblings) {
            if (Object.prototype.hasOwnProperty.call(sib.payload, '_originWorkspaceId')) {
              const stored = normalizeOptionalText(sib.payload._originWorkspaceId);
              if (stored) expandedCandidateWsIds.add(stored);
            }
            if (sib.workspaceId) expandedCandidateWsIds.add(sib.workspaceId);
          }
          const expandedCandidates = [...expandedCandidateWsIds];
          let effectiveDraftOrigin: OriginWorkspaceState = draftOrigin;
          if (draftOrigin.kind === 'unknown' && expandedCandidates.length > 0) {
            const reResolved = resolveDraftOriginWorkspace(draft, expandedCandidates, getAllWsIds, isDraftMisclassifiedAuto);
            if (reResolved.kind !== 'unknown') {
              effectiveDraftOrigin = reResolved;
              if (effectiveDraftOrigin.kind === 'known') {
                mergedPayload._originWorkspaceId = effectiveDraftOrigin.workspaceId;
              } else if (effectiveDraftOrigin.kind === 'unspecified') {
                mergedPayload._originWorkspaceId = null;
              }
            }
          }
          // M01/N01/O01：若本卡与某条同核心字段已确认历史记录双方均无法唯一核实原始目标项目，阻止自动重复执行并提示人工核对。
          for (const sib of sameCoreSiblings) {
            if (sib.status !== 'confirmed' || sib.resultEntityKind !== 'project_task' || !sib.resultEntityId) continue;
            const sibOrigin = resolveDraftOriginWorkspace(sib, expandedCandidates, getAllWsIds, misclassifiedSibIds.has(sib.id));
            if (effectiveDraftOrigin.kind === 'unknown' && sibOrigin.kind === 'unknown') {
              throw new ApiError(40901, '检测到无法唯一核实原始目标项目的历史已执行记录，已阻止自动重复执行，请人工核对');
            }
          }
          const equivalents = sameCoreSiblings.filter(other => areProjectTaskDraftsEquivalent(
            draft,
            other,
            expandedCandidates,
            getAllWsIds,
            effectiveDraftOrigin,
            isDraftMisclassifiedAuto,
            misclassifiedSibIds.has(other.id),
          ));
          const confirmedEquivalents = equivalents.filter(s => s.status === 'confirmed' && s.resultEntityKind === 'project_task' && s.resultEntityId);
          const distinctTaskIds = [...new Set(confirmedEquivalents.map(s => s.resultEntityId!))];
          if (distinctTaskIds.length > 1) {
            throw new ApiError(40901, '检测到多份重复历史任务记录，请转人工核对后再操作');
          }
          if (distinctTaskIds.length === 1) {
            const winner = confirmedEquivalents.find(s => s.resultEntityId === distinctTaskIds[0])!;
            for (const sib of equivalents) {
              if (sib.status === 'pending') {
                const supersededPayload = {
                  ...sib.payload,
                  _supersededByDraftId: winner.id,
                  _supersededTaskId: winner.resultEntityId,
                };
                this.store.run(
                  `UPDATE assistant_action_drafts SET status='cancelled', payload_json=?, revision=revision+1, resolved_at=?
                   WHERE id=? AND status='pending'`,
                  JSON.stringify(supersededPayload), now, sib.id,
                );
              }
            }
            return {
              draft: winner,
              duplicate: true,
              taskId: winner.resultEntityId ?? undefined,
              runId: winner.executionRunId ?? undefined,
              outboxId: winner.outboxId ?? undefined,
            };
          }
          }
        }
        // 多授权项目严禁默认盲猜首个项目。
        if (!targetWorkspaceId) {
          throw new ApiError(40001, '请先显式选定目标项目工作空间');
        }
        if (!this.isWorkspaceAuthorized(targetWorkspaceId, profile)) {
          throw new ApiError(40301, '目标项目授权已被撤销或未获授权');
        }
        if (profile.permissionCap === 'read_only') {
          throw new ApiError(40301, '当前助手权限上限为只读保护，无法启动项目写入任务');
        }
        return this.insertProjectTaskEntities(draft, targetWorkspaceId, mergedPayload, profile, now);
      }

      // 守望 / 周期计划草案确认分支。
      if (targetWorkspaceId && !this.isWorkspaceAuthorized(targetWorkspaceId, profile)) {
        throw new ApiError(40301, '目标项目授权已被撤销或未获授权');
      }
      const rule = (mergedPayload.rule as ScheduleRule | undefined) ?? { scheduleType: 'daily', time: '09:00' };
      const { watch } = this.createWatchIdempotent({
        kind: draft.draftKind === 'watch' ? 'watch' : 'periodic',
        title: draft.title,
        prompt: typeof mergedPayload.prompt === 'string' ? mergedPayload.prompt : draft.title,
        workspaceId: targetWorkspaceId ?? null,
        originTopicId: draft.topicId ?? null,
        rule,
        timezone: typeof mergedPayload.timezone === 'string' ? mergedPayload.timezone : profile.timezone,
        stopPolicy: mergedPayload.stopPolicy === 'once_on_trigger' || mergedPayload.stopPolicy === 'until_at'
          ? mergedPayload.stopPolicy : 'manual',
        watchCondition: typeof mergedPayload.watchCondition === 'object' && mergedPayload.watchCondition
          ? mergedPayload.watchCondition as Record<string, unknown> : {},
        checkMode: mergedPayload.checkMode === 'full_turn' ? 'full_turn' : 'lightweight_probe',
        notifyPolicy: mergedPayload.notifyPolicy === 'always' ? 'always' : 'on_anomaly',
        catchUpPolicy: mergedPayload.catchUpPolicy === 'skip' ? 'skip' : 'latest',
        enabled: true,
        idempotencyKey: draft.idempotencyKey,
      }, nowDate);
      this.store.run(
        `UPDATE assistant_action_drafts SET
          status='confirmed', workspace_id=?, payload_json=?,
          result_entity_kind='watch', result_entity_id=?,
          revision=revision+1, resolved_at=?
         WHERE id=? AND status='pending'`,
        targetWorkspaceId ?? null, JSON.stringify(mergedPayload), watch.id, now, draft.id,
      );
      return {
        draft: this.getDraft(draft.id)!,
        duplicate: false,
        watch,
      };
    });
  }

  /** 在当前事务内写入唯一 project_task（autoStart=false 时仅建 todo 任务卡，不生成 run/outbox）并推进草案为 confirmed。 */
  private insertProjectTaskEntities(
    draft: AssistantActionDraft,
    targetWorkspaceId: string,
    mergedPayload: Record<string, unknown>,
    profile: AssistantProfile,
    now: string,
  ): AssistantDraftConfirmResult {
    const taskId = `task-${randomUUID()}`;
    const shouldAutoStart = mergedPayload.autoStart !== false;
    const description = resolveEffectiveProjectTaskDescription(mergedPayload, draft.summary, draft.title);
    const harnessId = typeof mergedPayload.harnessId === 'string' && mergedPayload.harnessId.trim()
      ? mergedPayload.harnessId.trim() : profile.defaultHarnessId;
    const modelId = typeof mergedPayload.modelId === 'string' ? mergedPayload.modelId : profile.defaultModelId;
    const providerId = typeof mergedPayload.providerId === 'string' ? mergedPayload.providerId : profile.defaultProviderId;
    const modelSource = mergedPayload.modelSource === 'default' || mergedPayload.modelSource === 'native'
      || mergedPayload.modelSource === 'creaone'
      ? mergedPayload.modelSource : profile.defaultModelSource;
    const reasoning = mergedPayload.reasoning === 'auto' || mergedPayload.reasoning === 'low'
      || mergedPayload.reasoning === 'medium' || mergedPayload.reasoning === 'high'
      ? mergedPayload.reasoning : profile.defaultReasoning;
    const acceptanceCriteria = normalizeAssistantAcceptanceCriteria(mergedPayload.acceptanceCriteria);
    const acceptanceCriteriaJson = JSON.stringify(acceptanceCriteria);
    // R05：显式 autoStart === false 时仅创建待办任务卡，绝不生成可投递的 run 或 outbox。
    if (!shouldAutoStart) {
      this.store.run(
        `INSERT INTO project_tasks(
          id, workspace_id, title, description, priority, status, assignee_kind, assignee_id,
          active_run_id, linked_session_id, acceptance_criteria_json, source_kind, source_ref,
          dedupe_key, revision, created_at, updated_at
        ) VALUES (?, ?, ?, ?, 'normal', 'todo', 'agent', ?, NULL, NULL, ?, 'assistant', ?, ?, 1, ?, ?)`,
        taskId, targetWorkspaceId, draft.title, description,
        harnessId, acceptanceCriteriaJson, draft.id, draft.idempotencyKey, now, now,
      );
      this.store.run(
        `INSERT INTO project_task_events(id, task_id, kind, message, metadata_json, created_at)
         VALUES (?, ?, 'created', ?, ?, ?)`,
        randomUUID(), taskId, `个人助手已创建待办任务（待手动启动，目标 Agent：${harnessId}）`,
        JSON.stringify({ draftId: draft.id, originTopicId: draft.topicId, autoStart: false }), now,
      );
      this.store.run(
        `UPDATE assistant_action_drafts SET
          status='confirmed', workspace_id=?, payload_json=?,
          result_entity_kind='project_task', result_entity_id=?,
          execution_run_id=NULL, outbox_id=NULL,
          revision=revision+1, resolved_at=?
         WHERE id=? AND status='pending'`,
        targetWorkspaceId, JSON.stringify(mergedPayload), taskId, now, draft.id,
      );
      return {
        draft: this.getDraft(draft.id)!,
        duplicate: false,
        taskId,
      };
    }
    const runId = `run-${randomUUID()}`;
    const outboxId = `outbox-${randomUUID()}`;
    this.store.run(
      `INSERT INTO project_tasks(
        id, workspace_id, title, description, priority, status, assignee_kind, assignee_id,
        active_run_id, linked_session_id, acceptance_criteria_json, source_kind, source_ref,
        dedupe_key, revision, created_at, updated_at
      ) VALUES (?, ?, ?, ?, 'normal', 'queued', 'agent', ?, ?, NULL, ?, 'assistant', ?, ?, 1, ?, ?)`,
      taskId, targetWorkspaceId, draft.title, description,
      harnessId, runId, acceptanceCriteriaJson, draft.id, draft.idempotencyKey, now, now,
    );
    this.store.run(
      `INSERT INTO project_task_events(id, task_id, kind, message, metadata_json, created_at)
       VALUES (?, ?, 'created', ?, ?, ?)`,
      randomUUID(), taskId, `个人助手已交办任务给 Agent（${harnessId}）`,
      JSON.stringify({ draftId: draft.id, originTopicId: draft.topicId, runId }), now,
    );
    this.store.run(
      `INSERT INTO execution_runs(
        id, task_id, watch_id, trigger, job_kind, idempotency_key,
        assignment_revision, config_snapshot_json, workspace_id, session_id,
        status, notify_state, created_at, updated_at
      ) VALUES (?, ?, NULL, 'assistant', 'general', ?, 1, ?, ?, NULL, 'pending', 'pending', ?, ?)`,
      runId, taskId, draft.idempotencyKey,
      JSON.stringify({
        approvedByDraftId: draft.id,
        skipDuplicatePermissionGate: true,
        originTopicId: draft.topicId,
        workspaceId: targetWorkspaceId,
        permissionCap: profile.permissionCap,
        harnessId,
        modelId,
        providerId,
        modelSource,
        reasoning,
      }),
      targetWorkspaceId, now, now,
    );
    this.store.run(
      `INSERT INTO execution_outbox(
        id, run_id, request_id, delivery_kind, payload_json, state, attempts, created_at, updated_at
      ) VALUES (?, ?, ?, 'execution', ?, 'pending', 0, ?, ?)`,
      outboxId, runId, `exec:${draft.idempotencyKey}`,
      JSON.stringify({
        taskId,
        runId,
        workspaceId: targetWorkspaceId,
        prompt: description || draft.title,
        harnessId,
        modelId: modelId || undefined,
        providerId: providerId || undefined,
        modelSource,
        reasoning,
        skipDuplicatePermissionGate: true,
        originTopicId: draft.topicId,
      }),
      now, now,
    );
    this.store.run(
      `UPDATE assistant_action_drafts SET
        status='confirmed', workspace_id=?, payload_json=?,
        result_entity_kind='project_task', result_entity_id=?,
        execution_run_id=?, outbox_id=?,
        revision=revision+1, resolved_at=?
       WHERE id=? AND status='pending'`,
      targetWorkspaceId, JSON.stringify(mergedPayload), taskId, runId, outboxId, now, draft.id,
    );
    return {
      draft: this.getDraft(draft.id)!,
      duplicate: false,
      taskId,
      runId,
      outboxId,
    };
  }

  /**
   * P0-03 直接执行单事务闭环：
   * 创建记录与确认执行严格共用同一写事务；禁止复用待确认草案或语义冲突的请求键。
   */
  createProjectTaskDirectAtomic(raw: AssistantProjectTaskCreate, nowDate = new Date()): AssistantDraftConfirmResult {
    const input = assistantProjectTaskCreateSchema.parse(raw);
    const payload: Record<string, unknown> = {
      description: input.description,
      autoStart: input.autoStart,
      directExecute: true,
      ...(input.acceptanceCriteria.length ? { acceptanceCriteria: input.acceptanceCriteria } : {}),
      ...(input.harnessId ? { harnessId: input.harnessId } : {}),
      ...(input.providerId ? { providerId: input.providerId } : {}),
      ...(input.modelId ? { modelId: input.modelId } : {}),
      ...(input.modelSource ? { modelSource: input.modelSource } : {}),
      ...(input.reasoning ? { reasoning: input.reasoning } : {}),
    };
    const normalizedSummary = truncateSummary(input.description || input.title);
    const fingerprint = computeAssistantDraftFingerprint({
      topicId: input.topicId ?? null,
      draftKind: 'project_task',
      workspaceId: input.workspaceId,
      title: input.title,
      summary: normalizedSummary,
      payload,
      directExecute: true,
    });
    return this.store.transaction(() => {
      const existing = this.store.get<DraftRow>(
        `${DRAFT_SELECT} WHERE idempotency_key=? LIMIT 1`, input.idempotencyKey,
      );
      if (existing) {
        const mapped = mapDraft(existing);
        if (mapped.payload.directExecute !== true) {
          throw new ApiError(40901, '该请求键对应待确认草案，不能通过直接执行接口推进，请由确认入口操作');
        }
        this.verifyAndUpgradeDraftFingerprint(
          existing,
          mapped,
          fingerprint,
          true,
          '相同请求键已被不同内容的任务请求占用，请使用新的请求键',
          {
            topicId: input.topicId ?? null,
            draftKind: 'project_task',
            workspaceId: input.workspaceId,
            title: input.title,
            summary: normalizedSummary,
            payload,
          },
        );
        if (mapped.status === 'confirmed') {
          return {
            draft: mapped,
            duplicate: true,
            taskId: mapped.resultEntityKind === 'project_task' ? (mapped.resultEntityId ?? undefined) : undefined,
            runId: mapped.executionRunId ?? undefined,
            outboxId: mapped.outboxId ?? undefined,
          };
        }
        throw new ApiError(40901, `该请求键已处于「${mapped.status}」状态，无法直接执行`);
      }

      const profile = this.getProfile();
      if (!this.isWorkspaceAuthorized(input.workspaceId, profile)) {
        throw new ApiError(40301, '目标项目未获授权，请先在授权范围中启用');
      }
      if (profile.permissionCap === 'read_only') {
        throw new ApiError(40301, '当前权限上限为只读保护，无法启动项目写入任务');
      }
      const id = `draft-${randomUUID()}`;
      const now = nowDate.toISOString();
      const expiresAt = new Date(nowDate.getTime() + 24 * 60 * 60_000).toISOString();
      this.store.run(
        `INSERT INTO assistant_action_drafts(
          id, topic_id, origin_message_id, workspace_id, draft_kind, title, summary,
          payload_json, request_fingerprint, status, revision, idempotency_key, expires_at, created_at
        ) VALUES (?, ?, NULL, ?, 'project_task', ?, ?, ?, ?, 'pending', 1, ?, ?, ?)`,
        id,
        input.topicId ?? null,
        input.workspaceId,
        input.title,
        normalizedSummary,
        JSON.stringify(payload),
        fingerprint,
        input.idempotencyKey,
        expiresAt,
        now,
      );
      const created = this.getDraft(id)!;
      return this.insertProjectTaskEntities(created, input.workspaceId, payload, profile, now);
    });
  }

  cancelDraft(draftId: string, expectedRevision?: number): AssistantActionDraft {
    return this.store.transaction(() => {
      const draft = this.getDraft(draftId);
      if (!draft) throw new ApiError(40401, '待确认草案不存在');
      if (draft.status === 'cancelled') return draft;
      if (draft.status !== 'pending') throw new ApiError(40901, '仅待确认草案可以取消');
      if (expectedRevision !== undefined && draft.revision !== expectedRevision) {
        throw new ApiError(40901, '草案状态已变更，请刷新后重试');
      }
      this.store.run(
        `UPDATE assistant_action_drafts SET status='cancelled', revision=revision+1, resolved_at=? WHERE id=?`,
        nowIso(), draftId,
      );
      return this.getDraft(draftId)!;
    });
  }

  /** 记录单轮助手用量（用于日预算与主动频率上限统计，支持传入时钟与原检查统计日归属）。 */
  recordUsageTurn(input: {
    sessionId: string;
    turnId: string;
    kind?: 'chat' | 'watch' | 'proactive' | 'memory_upkeep';
    usage: {
      inputTokens?: number;
      outputTokens?: number;
      calls?: number;
      durationMs?: number;
      costUsd?: number | null;
    };
    revision?: number;
    /** J05：守望补账时锁定原检查发生时的统计日与时区，避免跨午夜污染次日额度。 */
    usageDayOverride?: { day: string; timezone: string };
  }, nowDate = new Date()): void {
    const profile = this.getProfile();
    const tz = input.usageDayOverride?.timezone || profile.timezone;
    const day = input.usageDayOverride?.day || localDay(nowDate, tz);
    if (input.usageDayOverride) {
      // N02：显式指定统计日归属时（守望冻结日）冲突更新必须同步校正 usage_day/usage_timezone。
      this.store.run(
        `INSERT INTO assistant_usage_turns(session_id, turn_id, kind, usage_day, usage_timezone, usage_json, revision, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(session_id, turn_id) DO UPDATE SET
           usage_day=excluded.usage_day,
           usage_timezone=excluded.usage_timezone,
           usage_json=excluded.usage_json,
           revision=excluded.revision,
           updated_at=excluded.updated_at
         WHERE excluded.revision >= assistant_usage_turns.revision`,
        input.sessionId, input.turnId, input.kind ?? 'chat', day, tz,
        JSON.stringify(input.usage), input.revision ?? 1, nowDate.toISOString(),
      );
      return;
    }
    this.store.run(
      `INSERT INTO assistant_usage_turns(session_id, turn_id, kind, usage_day, usage_timezone, usage_json, revision, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(session_id, turn_id) DO UPDATE SET
         usage_json=excluded.usage_json, revision=excluded.revision, updated_at=excluded.updated_at
       WHERE excluded.revision >= assistant_usage_turns.revision`,
      input.sessionId, input.turnId, input.kind ?? 'chat', day, tz,
      JSON.stringify(input.usage), input.revision ?? 1, nowDate.toISOString(),
    );
  }

  /**
   * I01/I02/I08/H02/H07：工具入口单事务查重、等价核验、旧库多候选收敛与创建。
   * - 幂等判等严格基于不可变的原始请求（_originWorkspaceId / _originDescription / _origin*），与当前授权态和确认覆写彻底解耦；
   * - 默认键收集 primaryKey + 全部 legacyKeys 候选并统一核验，唯一已确认结果时收敛等价旧待确认卡并复用，多份冲突直接报 40901；
   * - 准确区分 autoStart=false 仅建待办（status='created'，无 runId）与已启动执行（status='started'，含 runId）。
   */
  resolveOrCreateProjectTaskFromToolAtomic(
    input: {
      topicId: string;
      explicitWorkspaceId: string | null;
      title: string;
      effectiveDescription: string;
      rawDescription: string;
      isDirect: boolean;
      explicitIdempotencyKey?: string;
      primaryKey: string;
      legacyKeys: Array<{ key: string; descriptionValue: string; directFlag: boolean }>;
      summaryForDraft: string;
      acceptanceCriteria?: string[];
      harnessId?: string;
      providerId?: string;
      modelId?: string;
      modelSource?: 'default' | 'native' | 'creaone';
      reasoning?: 'auto' | 'low' | 'medium' | 'high';
    },
    nowDate = new Date(),
  ): {
    status: 'started' | 'created' | 'awaiting_confirmation' | 'cancelled' | 'expired';
    duplicate: boolean;
    draft: AssistantActionDraft;
    taskId?: string;
    runId?: string;
    outboxId?: string;
  } {
    const normalizedWorkspaceId = normalizeOptionalText(input.explicitWorkspaceId);
    const normalizedHarnessId = normalizeOptionalText(input.harnessId);
    const normalizedProviderId = normalizeOptionalText(input.providerId);
    const normalizedModelId = normalizeOptionalText(input.modelId);
    const normalizedModelSource = normalizeOptionalText(input.modelSource) as 'default' | 'native' | 'creaone' | null;
    const normalizedReasoning = normalizeOptionalText(input.reasoning) as 'auto' | 'low' | 'medium' | 'high' | null;
    const enginePayload: Record<string, unknown> = {
      description: input.effectiveDescription,
      ...(input.acceptanceCriteria?.length
        ? { acceptanceCriteria: normalizeAssistantAcceptanceCriteria(input.acceptanceCriteria) }
        : {}),
      ...(normalizedHarnessId ? { harnessId: normalizedHarnessId } : {}),
      ...(normalizedProviderId ? { providerId: normalizedProviderId } : {}),
      ...(normalizedModelId ? { modelId: normalizedModelId } : {}),
      ...(normalizedModelSource ? { modelSource: normalizedModelSource } : {}),
      ...(normalizedReasoning ? { reasoning: normalizedReasoning } : {}),
    };
    const originWsId = normalizedWorkspaceId;
    const originMeta: Record<string, unknown> = {
      _idempotencyKeySource: input.explicitIdempotencyKey ? 'explicit' : 'auto',
      _originWorkspaceId: originWsId,
      _originDescription: input.effectiveDescription,
      _originRawDescription: input.rawDescription,
      _originHarnessId: normalizedHarnessId,
      _originProviderId: normalizedProviderId,
      _originModelId: normalizedModelId,
      _originModelSource: normalizedModelSource,
      _originReasoning: normalizedReasoning,
    };
    const toResultByStatus = (mapped: AssistantActionDraft): {
      status: 'started' | 'created' | 'awaiting_confirmation' | 'cancelled' | 'expired';
      duplicate: true;
      draft: AssistantActionDraft;
      taskId?: string;
      runId?: string;
      outboxId?: string;
    } => {
      if (mapped.status === 'confirmed') {
        if (mapped.resultEntityKind === 'project_task' && mapped.resultEntityId) {
          if (mapped.executionRunId) {
            return {
              status: 'started',
              duplicate: true,
              draft: mapped,
              taskId: mapped.resultEntityId,
              runId: mapped.executionRunId,
              outboxId: mapped.outboxId ?? undefined,
            };
          }
          // I08：仅建待办（autoStart=false）时检查任务是否后来已被手动启动；未启动返回 'created' 且不伪造 runId。
          const latestRun = this.store.get<{ id: string }>(
            'SELECT id FROM execution_runs WHERE task_id=? ORDER BY created_at DESC LIMIT 1',
            mapped.resultEntityId,
          );
          if (latestRun) {
            const latestOutbox = this.store.get<{ id: string }>(
              `SELECT id FROM execution_outbox WHERE run_id=? AND delivery_kind='execution' ORDER BY created_at DESC LIMIT 1`,
              latestRun.id,
            );
            return {
              status: 'started',
              duplicate: true,
              draft: mapped,
              taskId: mapped.resultEntityId,
              runId: latestRun.id,
              outboxId: latestOutbox?.id,
            };
          }
          return {
            status: 'created',
            duplicate: true,
            draft: mapped,
            taskId: mapped.resultEntityId,
          };
        }
        return {
          status: 'started',
          duplicate: true,
          draft: mapped,
          taskId: mapped.resultEntityKind === 'project_task' ? (mapped.resultEntityId ?? undefined) : undefined,
          runId: mapped.executionRunId ?? undefined,
          outboxId: mapped.outboxId ?? undefined,
        };
      }
      if (mapped.status === 'cancelled') return { status: 'cancelled', duplicate: true, draft: mapped };
      if (mapped.status === 'expired') return { status: 'expired', duplicate: true, draft: mapped };
      return { status: 'awaiting_confirmation', duplicate: true, draft: mapped };
    };

    // 先独立检查候选键是否已存在 pending 但过期，确保持久置为 expired 不被后续事务回滚。
    const keysToCheck = input.explicitIdempotencyKey
      ? [input.explicitIdempotencyKey]
      : [input.primaryKey, ...input.legacyKeys.map(k => k.key)];
    for (const candidateKey of keysToCheck) {
      const pre = this.getDraftByIdempotencyKey(candidateKey);
      if (pre && pre.status === 'pending' && Date.parse(pre.expiresAt) <= nowDate.getTime()) {
        this.store.run(
          `UPDATE assistant_action_drafts SET status='expired', revision=revision+1, resolved_at=?
           WHERE id=? AND status='pending'`,
          nowDate.toISOString(), pre.id,
        );
      }
    }

    return this.store.transaction(() => {
      const profile = this.getProfile();
      // 仅用于数据库外键/显示列；幂等判等与指纹一律使用不可变的 originWsId，绝不随当前授权态漂移。
      const visibleDraftWsId = originWsId && this.isWorkspaceAuthorized(originWsId, profile)
        ? originWsId
        : null;
      const getOriginField = (rec: AssistantActionDraft, originKey: string, fallbackKey: string): string | null => {
        if (Object.prototype.hasOwnProperty.call(rec.payload, originKey)) {
          return normalizeOptionalText(rec.payload[originKey]);
        }
        return normalizeOptionalText(rec.payload[fallbackKey]);
      };
      const matchesCoreFields = (rec: AssistantActionDraft) => (
        rec.draftKind === 'project_task'
        && (rec.topicId ?? null) === input.topicId
        && rec.title === input.title
        && getOriginField(rec, '_originHarnessId', 'harnessId') === normalizedHarnessId
        && getOriginField(rec, '_originProviderId', 'providerId') === normalizedProviderId
        && getOriginField(rec, '_originModelId', 'modelId') === normalizedModelId
        && getOriginField(rec, '_originModelSource', 'modelSource') === normalizedModelSource
        && getOriginField(rec, '_originReasoning', 'reasoning') === normalizedReasoning
      );
      let cachedAllWsIds: string[] | null = null;
      const getAllWsIds = () => {
        if (cachedAllWsIds === null) {
          cachedAllWsIds = this.store.all<{ id: string }>('SELECT id FROM workspaces').map(r => r.id);
        }
        return cachedAllWsIds;
      };
      const originWorkspaceMatches = (rec: AssistantActionDraft, recRow?: DraftRow | null) => {
        // P03/N05：只有真正属于显式键（或非自动键格式）的记录才直接按 _originWorkspaceId 比对；
        // 已知或可证为 auto 的自动键记录绝不能绕过自动键摘要核验。
        const classified = classifyLegacyProjectTaskKeySource(rec, recRow, {
          extraCandidateWsIds: [originWsId, rec.workspaceId ?? null],
          getAllWsIds,
        });
        if (classified === 'explicit') {
          if (Object.prototype.hasOwnProperty.call(rec.payload, '_originWorkspaceId')) {
            return normalizeOptionalText(rec.payload._originWorkspaceId) === originWsId;
          }
          if ((rec.workspaceId ?? null) === originWsId) return true;
          return rec.status === 'confirmed' && rec.payload.directExecute !== true && originWsId === null;
        }
        const allowMisclassified = rec.payload._idempotencyKeySource === 'explicit' && classified === 'auto';
        const resolved = resolveDraftOriginWorkspace(rec, [originWsId, rec.workspaceId ?? null], getAllWsIds, allowMisclassified);
        if (originWsId === null) return resolved.kind === 'unspecified';
        return resolved.kind === 'known' && resolved.workspaceId === originWsId;
      };
      const effectiveDescMatches = (rec: AssistantActionDraft, allowEmptyLegacy: boolean) => {
        if (Object.prototype.hasOwnProperty.call(rec.payload, '_originDescription')) {
          return String(rec.payload._originDescription ?? '').trim() === input.effectiveDescription;
        }
        const storedDesc = typeof rec.payload.description === 'string' ? rec.payload.description.trim() : '';
        if (storedDesc === input.effectiveDescription) return true;
        if (allowEmptyLegacy && storedDesc === '' && isLegacyTitleCompatibleSummary(rec.summary, rec.title)) {
          return true;
        }
        const storedEffective = resolveEffectiveProjectTaskDescription(rec.payload, rec.summary, rec.title);
        return storedEffective === input.effectiveDescription;
      };

      const assertMatchOrThrow = (rec: AssistantActionDraft, allowEmptyLegacy: boolean, recRow?: DraftRow | null) => {
        if (!matchesCoreFields(rec) || !originWorkspaceMatches(rec, recRow) || !effectiveDescMatches(rec, allowEmptyLegacy)) {
          throw new ApiError(40901, '相同请求键已被不同内容的任务请求占用，请使用新的请求键');
        }
      };

      if (input.explicitIdempotencyKey) {
        const existingRow = this.store.get<DraftRow>(
          `${DRAFT_SELECT} WHERE idempotency_key=? LIMIT 1`, input.explicitIdempotencyKey,
        );
        if (existingRow) {
          const mapped = mapDraft(existingRow);
          if (mapped.status === 'confirmed' || mapped.status === 'cancelled' || mapped.status === 'expired') {
            assertMatchOrThrow(mapped, input.rawDescription.trim() === '', existingRow);
            return toResultByStatus(mapped);
          }
          // pending：核验原始语义与指纹，避免显式键被不同正文/不同项目覆盖复用。
          assertMatchOrThrow(mapped, input.rawDescription.trim() === '', existingRow);
          const hasOriginWs = Object.prototype.hasOwnProperty.call(mapped.payload, '_originWorkspaceId');
          const keyClassified = classifyLegacyProjectTaskKeySource(mapped, existingRow, {
            extraCandidateWsIds: [originWsId, mapped.workspaceId ?? null],
            getAllWsIds,
          });
          // P03：旧版自动键重放时仍按记录真实所属 workspaceId（如过滤后的 null）校验指纹，避免因传入原未授权 wsA 而误报 40901。
          const fpWorkspaceId = hasOriginWs ? originWsId : (mapped.workspaceId ?? null);
          const normalizedSummary = truncateSummary(mapped.summary);
          const reqFp = computeAssistantDraftFingerprint({
            topicId: input.topicId,
            draftKind: 'project_task',
            workspaceId: fpWorkspaceId,
            title: input.title,
            summary: normalizedSummary,
            payload: keyClassified === 'auto' ? mapped.payload : enginePayload,
            directExecute: false,
          });
          if (keyClassified === 'auto') {
            // 自动键重放保持原语义与原指纹校验，严禁降级为 explicit 或因模型字段 ''/null 写法差异报错。
            if (existingRow.requestFingerprint && existingRow.requestFingerprint.startsWith('v2:')) {
              const expectedFp = hasOriginWs
                ? computeAssistantDraftFingerprint({
                    topicId: input.topicId,
                    draftKind: 'project_task',
                    workspaceId: originWsId,
                    title: input.title,
                    summary: normalizedSummary,
                    payload: enginePayload,
                    directExecute: mapped.payload.directExecute === true,
                  })
                : computeAssistantDraftFingerprint({
                    topicId: mapped.topicId,
                    draftKind: mapped.draftKind,
                    workspaceId: mapped.workspaceId,
                    title: mapped.title,
                    summary: normalizedSummary,
                    payload: mapped.payload,
                    directExecute: mapped.payload.directExecute === true,
                  });
              const matchesCleanLegacy = !hasOriginWs && mapped.payload._idempotencyKeySource === 'explicit'
                && existingRow.requestFingerprint === computeAssistantDraftFingerprint({
                  topicId: mapped.topicId,
                  draftKind: mapped.draftKind,
                  workspaceId: mapped.workspaceId,
                  title: mapped.title,
                  summary: normalizedSummary,
                  payload: Object.fromEntries(
                    Object.entries(mapped.payload).filter(([k]) => k !== '_idempotencyKeySource'),
                  ),
                  directExecute: mapped.payload.directExecute === true,
                });
              if (existingRow.requestFingerprint !== expectedFp && !matchesCleanLegacy) {
                throw new ApiError(40901, '相同请求键已被不同内容的请求占用，请使用新的请求键');
              }
            }
            // Q04：仅针对密码学正面证明被中间版本 cd3ff56 误标为 explicit 的旧自动键自愈恢复为 auto。
            if (mapped.payload._idempotencyKeySource === 'explicit') {
              const healedPayload = { ...mapped.payload, _idempotencyKeySource: 'auto' };
              this.store.run(
                'UPDATE assistant_action_drafts SET payload_json=? WHERE id=?',
                JSON.stringify(healedPayload), mapped.id,
              );
              mapped.payload = healedPayload;
            }
            return toResultByStatus(mapped);
          }
          if (!hasOriginWs) {
            this.verifyAndUpgradeDraftFingerprint(
              existingRow,
              mapped,
              reqFp,
              false,
              '相同请求键已被不同内容的请求占用，请使用新的请求键',
              {
                topicId: input.topicId,
                draftKind: 'project_task',
                workspaceId: fpWorkspaceId,
                title: input.title,
                summary: normalizedSummary,
                payload: enginePayload,
              },
            );
          } else if (existingRow.requestFingerprint && existingRow.requestFingerprint.startsWith('v2:') && existingRow.requestFingerprint !== reqFp) {
            throw new ApiError(40901, '相同请求键已被不同内容的请求占用，请使用新的请求键');
          }
          // P03/O06：严禁把已知 auto 或可证为历史自动键的记录降级改写为 explicit；
          // 仅对无标记且通过全部自动键排除与指纹校验的旧版显式键补齐 _idempotencyKeySource='explicit'。
          if (mapped.payload._idempotencyKeySource === undefined && keyClassified === 'explicit') {
            const patchedPayload = { ...mapped.payload, _idempotencyKeySource: 'explicit' };
            this.store.run(
              'UPDATE assistant_action_drafts SET payload_json=? WHERE id=?',
              JSON.stringify(patchedPayload), mapped.id,
            );
            mapped.payload = patchedPayload;
          }
          return toResultByStatus(mapped);
        }
      } else {
        // I01：默认键模式收集 primaryKey + 全部 legacyKeys 候选并全量核验，绝不首条命中就提前返回！
        const candidates: Array<{ row: DraftRow; mapped: AssistantActionDraft; allowEmpty: boolean; isLegacy: boolean; directFlag: boolean }> = [];
        const seenIds = new Set<string>();
        const primaryRow = this.store.get<DraftRow>(
          `${DRAFT_SELECT} WHERE idempotency_key=? LIMIT 1`, input.primaryKey,
        );
        if (primaryRow && !seenIds.has(primaryRow.id)) {
          seenIds.add(primaryRow.id);
          candidates.push({
            row: primaryRow,
            mapped: mapDraft(primaryRow),
            allowEmpty: input.rawDescription.trim() === '',
            isLegacy: false,
            directFlag: false,
          });
        }
        for (const legacy of input.legacyKeys) {
          const legacyRow = this.store.get<DraftRow>(
            `${DRAFT_SELECT} WHERE idempotency_key=? LIMIT 1`, legacy.key,
          );
          if (!legacyRow || seenIds.has(legacyRow.id)) continue;
          seenIds.add(legacyRow.id);
          candidates.push({
            row: legacyRow,
            mapped: mapDraft(legacyRow),
            // L02：只要当前有效正文等价于标题，即允许匹配历史空正文旧键（不同正文严格拒绝）。
            allowEmpty: legacy.descriptionValue.trim() === '' && input.effectiveDescription === input.title.trim(),
            isLegacy: true,
            directFlag: legacy.directFlag,
          });
        }
        if (candidates.length > 0) {
          // 1. 全量核验所有候选语义等价，任一冲突立即抛 40901。
          for (const c of candidates) {
            assertMatchOrThrow(c.mapped, c.allowEmpty);
            if (c.isLegacy && c.mapped.status === 'pending' && c.row.requestFingerprint && !c.row.requestFingerprint.startsWith('v2:')) {
              const reqFp = computeAssistantDraftFingerprint({
                topicId: input.topicId,
                draftKind: 'project_task',
                workspaceId: c.mapped.workspaceId,
                title: input.title,
                summary: truncateSummary(c.mapped.summary),
                payload: enginePayload,
                directExecute: c.directFlag,
              });
              try {
                this.verifyAndUpgradeDraftFingerprint(
                  c.row,
                  c.mapped,
                  reqFp,
                  c.directFlag,
                  '相同请求键已被不同内容的任务请求占用，请使用新的请求键',
                  {
                    topicId: input.topicId,
                    draftKind: 'project_task',
                    workspaceId: c.mapped.workspaceId,
                    title: input.title,
                    summary: truncateSummary(c.mapped.summary),
                    payload: enginePayload,
                  },
                );
              } catch {
                throw new ApiError(40901, '相同请求键已被不同内容的任务请求占用，请使用新的请求键');
              }
            }
          }
          // 2. 收集全部已确认结果并按 resultEntityId 去重。
          const confirmed = candidates
            .map(c => c.mapped)
            .filter(m => m.status === 'confirmed');
          const taskIds = [...new Set(
            confirmed
              .filter(m => m.resultEntityKind === 'project_task' && m.resultEntityId)
              .map(m => m.resultEntityId!),
          )];
          if (taskIds.length > 1) {
            throw new ApiError(40901, '检测到多份重复历史任务记录，请转人工核对后再操作');
          }
          const now = nowDate.toISOString();
          if (confirmed.length > 0) {
            const winner = taskIds.length === 1
              ? confirmed.find(m => m.resultEntityId === taskIds[0])!
              : confirmed[0];
            // 将等价旧待确认卡在同一事务内收敛为 cancelled，彻底阻止二次点击触发重复执行。
            for (const c of candidates) {
              if (c.mapped.id !== winner.id && c.mapped.status === 'pending') {
                const supersededPayload = {
                  ...c.mapped.payload,
                  _supersededByDraftId: winner.id,
                  ...(winner.resultEntityId ? { _supersededTaskId: winner.resultEntityId } : {}),
                };
                this.store.run(
                  `UPDATE assistant_action_drafts SET status='cancelled', payload_json=?, revision=revision+1, resolved_at=?
                   WHERE id=? AND status='pending'`,
                  JSON.stringify(supersededPayload), now, c.mapped.id,
                );
              }
            }
            return toResultByStatus(winner);
          }
          const pendings = candidates.map(c => c.mapped).filter(m => m.status === 'pending');
          if (pendings.length > 0) {
            const chosen = pendings[0];
            for (const extra of pendings.slice(1)) {
              const supersededPayload = { ...extra.payload, _supersededByDraftId: chosen.id };
              this.store.run(
                `UPDATE assistant_action_drafts SET status='cancelled', payload_json=?, revision=revision+1, resolved_at=?
                 WHERE id=? AND status='pending'`,
                JSON.stringify(supersededPayload), now, extra.id,
              );
            }
            return toResultByStatus(chosen);
          }
          const cancelled = candidates.map(c => c.mapped).find(m => m.status === 'cancelled');
          if (cancelled) return toResultByStatus(cancelled);
          return toResultByStatus(candidates[0].mapped);
        }
      }

      const idempotencyKey = input.explicitIdempotencyKey ?? input.primaryKey;
      const now = nowDate.toISOString();
      const expiresAt = new Date(nowDate.getTime() + 24 * 60 * 60_000).toISOString();
      if (!input.isDirect || !originWsId) {
        const normalizedSummary = truncateSummary(input.summaryForDraft);
        const fingerprint = computeAssistantDraftFingerprint({
          topicId: input.topicId,
          draftKind: 'project_task',
          workspaceId: originWsId,
          title: input.title,
          summary: normalizedSummary,
          payload: enginePayload,
          directExecute: false,
        });
        const draftPayload: Record<string, unknown> = { ...enginePayload, ...originMeta };
        const id = `draft-${randomUUID()}`;
        this.store.run(
          `INSERT INTO assistant_action_drafts(
            id, topic_id, origin_message_id, workspace_id, draft_kind, title, summary,
            payload_json, request_fingerprint, status, revision, idempotency_key, expires_at, created_at
          ) VALUES (?, ?, NULL, ?, 'project_task', ?, ?, ?, ?, 'pending', 1, ?, ?, ?)`,
          id, input.topicId, visibleDraftWsId, input.title, normalizedSummary,
          JSON.stringify(draftPayload), fingerprint, idempotencyKey, expiresAt, now,
        );
        return { status: 'awaiting_confirmation', duplicate: false, draft: this.getDraft(id)! };
      }

      // 直接执行路径：同事务复核授权与权限上限并写入唯一任务实体（保存不可变 _origin*）。
      if (!this.isWorkspaceAuthorized(originWsId, profile)) {
        throw new ApiError(40301, '目标项目未获授权，请先在授权范围中启用');
      }
      if (profile.permissionCap === 'read_only') {
        throw new ApiError(40301, '当前权限上限为只读保护，无法启动项目写入任务');
      }
      const directPayload: Record<string, unknown> = {
        ...enginePayload,
        autoStart: true,
        directExecute: true,
        ...originMeta,
      };
      const normalizedSummary = truncateSummary(input.effectiveDescription || input.title);
      const fingerprint = computeAssistantDraftFingerprint({
        topicId: input.topicId,
        draftKind: 'project_task',
        workspaceId: originWsId,
        title: input.title,
        summary: normalizedSummary,
        payload: { ...enginePayload, autoStart: true, directExecute: true },
        directExecute: true,
      });
      const id = `draft-${randomUUID()}`;
      this.store.run(
        `INSERT INTO assistant_action_drafts(
          id, topic_id, origin_message_id, workspace_id, draft_kind, title, summary,
          payload_json, request_fingerprint, status, revision, idempotency_key, expires_at, created_at
        ) VALUES (?, ?, NULL, ?, 'project_task', ?, ?, ?, ?, 'pending', 1, ?, ?, ?)`,
        id, input.topicId, originWsId, input.title, normalizedSummary,
        JSON.stringify(directPayload), fingerprint, idempotencyKey, expiresAt, now,
      );
      const created = this.getDraft(id)!;
      const inserted = this.insertProjectTaskEntities(
        created,
        originWsId,
        directPayload,
        profile,
        now,
      );
      return { status: 'started', ...inserted };
    });
  }

  /** 计算指定日期的个人助手预算与主动频率汇总。 */
  getDailyUsageSummary(date = new Date()): AssistantUsageSummary {
    const profile = this.getProfile();
    const day = localDay(date, profile.timezone);
    const rows = this.store.all<{ sessionId: string; turnId: string; kind: string; usageJson: string }>(
      'SELECT session_id AS sessionId, turn_id AS turnId, kind, usage_json AS usageJson FROM assistant_usage_turns WHERE usage_day=?',
      day,
    );
    let inputTokens = 0;
    let outputTokens = 0;
    let calls = 0;
    let durationMs = 0;
    let costKnown = true;
    let costTotal = 0;
    let mergedCostSummary = emptyMultiCurrencyCostSummary();
    let hasCostSummary = false;
    let proactiveRuns = 0;
    let memoryUpkeepRuns = 0;
    const recordedTurnIds = new Set<string>();
    const recordedSessionTurns = new Set<string>();

    for (const row of rows) {
      recordedTurnIds.add(row.turnId);
      recordedSessionTurns.add(`${row.sessionId}:${row.turnId}`);
      if (row.kind === 'watch' || row.kind === 'proactive') proactiveRuns++;
      if (row.kind === 'memory_upkeep') memoryUpkeepRuns++;
      const u = safeJson<{
        inputTokens?: number; outputTokens?: number; calls?: number; durationMs?: number;
        costUsd?: number | null; costSummary?: MultiCurrencyCostSummary;
      }>(row.usageJson, {});
      inputTokens += Number(u.inputTokens ?? 0);
      outputTokens += Number(u.outputTokens ?? 0);
      calls += Number(u.calls ?? 1);
      durationMs += Number(u.durationMs ?? 0);
      if (u.costSummary && typeof u.costSummary === 'object') {
        mergedCostSummary = mergeMultiCurrencyCostSummaries(mergedCostSummary, u.costSummary);
        hasCostSummary = true;
      }
      if (typeof u.costUsd === 'number' && Number.isFinite(u.costUsd)) costTotal += u.costUsd;
      // R10：缺价与是否设置每日成本上限无关，只要任一调用缺乏有限数字成本即标记成本不完整。
      else costKnown = false;
    }

    // J04/K04/P1-1：按独立的 usage_state='pending' 统计所有待记账预占（无论业务 phase 是否已 settled/abandoned）；
    // 若对应计划时点或关联的运行时轮次（sessionId+turnId / turnId）已实际落账，立即抵扣预占，绝不双计。
    const pendingOccs = this.store.all<{
      occurrenceKey: string;
      phase: string;
      usageDay: string | null;
      usageTimezone: string | null;
      observedAt: string | null;
      usageJson: string | null;
      runtimeSessionId: string | null;
      runtimeTurnId: string | null;
      createdAt: string;
    }>(
      `SELECT occurrence_key AS occurrenceKey, phase,
              usage_day AS usageDay, usage_timezone AS usageTimezone,
              observed_at AS observedAt,
              usage_json AS usageJson, runtime_session_id AS runtimeSessionId,
              runtime_turn_id AS runtimeTurnId, created_at AS createdAt
       FROM assistant_watch_occurrences
       WHERE usage_state = 'pending'`,
    );
    for (const occ of pendingOccs) {
      if (recordedTurnIds.has(occ.occurrenceKey)) continue;
      if (occ.runtimeSessionId && occ.runtimeTurnId && recordedSessionTurns.has(`${occ.runtimeSessionId}:${occ.runtimeTurnId}`)) {
        continue;
      }
      if (occ.runtimeTurnId && recordedTurnIds.has(occ.runtimeTurnId)) continue;
      const u = occ.usageJson
        ? safeJson<{
            inputTokens?: number;
            outputTokens?: number;
            calls?: number;
            durationMs?: number;
            costUsd?: number | null;
            _usageDay?: string;
            _usageTimezone?: string;
          }>(occ.usageJson, {})
        : null;
      const occTz = occ.usageTimezone
        || ((u && typeof u._usageTimezone === 'string' && u._usageTimezone) ? u._usageTimezone : profile.timezone);
      const occDay = occ.usageDay
        || ((u && typeof u._usageDay === 'string' && u._usageDay)
          ? u._usageDay
          : localDay(new Date(occ.observedAt ?? occ.createdAt), occTz));
      if (occDay !== day) continue;
      proactiveRuns += 1;
      if (u) {
        inputTokens += Number(u.inputTokens ?? 0);
        outputTokens += Number(u.outputTokens ?? 0);
        calls += Number(u.calls ?? 1);
        durationMs += Number(u.durationMs ?? 0);
        if (typeof u.costUsd === 'number' && Number.isFinite(u.costUsd)) costTotal += u.costUsd;
        else costKnown = false;
      } else {
        calls += 1;
        // 待到账预占尚无真实成本明细，标记成本统计未完成（不得误显 $0）。
        costKnown = false;
      }
    }

    const totalTokens = inputTokens + outputTokens;
    const costIncomplete = !costKnown;
    return {
      day,
      timezone: profile.timezone,
      inputTokens,
      outputTokens,
      totalTokens,
      calls,
      durationMs,
      costUsd: costKnown ? Number(costTotal.toFixed(4)) : null,
      knownCostUsd: Number(costTotal.toFixed(4)),
      costIncomplete,
      ...(hasCostSummary ? { costSummary: mergedCostSummary } : {}),
      proactiveRuns,
      memoryUpkeepRuns,
    };
  }
}
