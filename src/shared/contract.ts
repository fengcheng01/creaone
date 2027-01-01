import { z } from 'zod';
import {
  COMPUTER_USE_LIMITS, desktopActionKinds, desktopCapabilities, desktopModes, desktopRoles, desktopTaskActionCategories,
  type ComputerUseConfig, type ComputerUseStage, type ComputerUseToolName,
  type ComputerUseVisionStatus, type DesktopCapability, type DesktopErrorCode,
  type DesktopExecutionTrace, type DesktopFailureReason, type DesktopMode, type DesktopTaskScope,
  type DesktopWindowIdentity,
} from '../../common/computer-use.ts';
import { normalizeShortcut } from './shortcuts.ts';
import type { DagWorkflowRun } from './workflow-dag.ts';
import {
  FALLBACK_CONTEXT_WINDOW,
  MAX_CONTEXT_WINDOW_TOKENS,
  type ContextWindowSource,
  type ContextWindowResolution,
  type ModelConnectionMetadata,
  type ModelSpecIdentity,
  type RoutingCapacityConfidence,
  type RoutingMemberCapabilities,
  type UnifiedModelCapabilities,
} from '../../common/model-specs.ts';
import type {
  ModelPricingRecord,
  MultiCurrencyCostSummary,
  RawProviderPricingMetadata,
} from '../../common/model-pricing.ts';

export * from './shortcuts.ts';
export {
  MODEL_SPEC_LIBRARY_VERSION, OFFICIAL_MODEL_SPECS, OFFICIAL_MODEL_SPECS_VERIFIED_AT,
  MAX_CONTEXT_WINDOW_TOKENS, FALLBACK_CONTEXT_WINDOW,
} from '../../common/model-specs.ts';
export type {
  ContextBudgetMode, ContextWindowResolution, ContextWindowSource, FieldResolution,
  ModelConnectionMetadata, ModelSpecConfidence, ModelSpecFieldSource, ModelSpecIdentity,
  ModelSpecOverrideRecord, OfficialModelSpec, ResolveContextWindowInput, RoutingCapacityConfidence,
  RoutingMemberCapabilities, UnifiedModelCapabilities,
} from '../../common/model-specs.ts';
export type {
  BillingMode, ConvertedCostEstimate, CurrencyCostTotals, ExchangeRateRef, ModelPricingRecord,
  MultiCurrencyCostSummary, PricingSource, PricingTier, RawProviderPricingMetadata,
  RequestCostBreakdown, RequestCostStatus,
} from '../../common/model-pricing.ts';
export type {
  ModelsDevCatalogDocument, ModelsDevCatalogEntry, ModelsDevMatchConfidence, ModelsDevMatchResult,
} from '../../common/models-dev-match.ts';

export const VERSION = '2.0.20';
export const DEFAULT_TITLE = '新会话';
export const PERSONAL_WORKSPACE_ID = 'personal';
export const DEFAULT_CONTEXT_WINDOW = FALLBACK_CONTEXT_WINDOW;

const label = z.string().trim().min(1).max(256);
const content = z.string().min(1).max(1_000_000);
const id = z.string().min(1).max(256);
const scene = z.string().trim().regex(/^[a-z0-9][a-z0-9_-]{0,47}$/u);
export const RightTab = z.enum(['overview', 'diff', 'files', 'table', 'review', 'browser', 'orchestration']);
const kind = z.enum(['coding', 'personal']);
const apiType = z.enum(['openai', 'anthropic', 'openai-compatible']);
export const agentModelProtocolSchema = z.enum(['anthropic-messages', 'openai-responses', 'openai-chat-completions']);
export type AgentModelProtocol = z.infer<typeof agentModelProtocolSchema>;
export const agentModelAuthModeSchema = z.enum(['x-api-key', 'bearer']);
export type AgentModelAuthMode = z.infer<typeof agentModelAuthModeSchema>;
export const orchestrationModelSourceSchema = z.enum(['inherit', 'native', 'creaone']);
export type OrchestrationModelSource = z.infer<typeof orchestrationModelSourceSchema>;
/** 思考等级：auto 跟随模型默认；low/medium/high 映射到 provider 的推理强度 */
export const reasoningLevelSchema = z.enum(['auto', 'low', 'medium', 'high']);
export type ReasoningLevel = z.infer<typeof reasoningLevelSchema>;
export type ExplicitReasoningLevel = Exclude<ReasoningLevel, 'auto'>;
export const modelReasoningConfigSchema = z.object({
  levels: z.array(z.enum(['low', 'medium', 'high'])).min(1).max(3)
    .refine(levels => new Set(levels).size === levels.length, '思考档位不能重复'),
});
export const modelReasoningUpdateSchema = z.object({
  modelId: label,
  levels: z.array(z.enum(['low', 'medium', 'high'])).max(3)
    .refine(levels => new Set(levels).size === levels.length, '思考档位不能重复'),
});
export type ModelReasoningConfig = z.infer<typeof modelReasoningConfigSchema>;
export type ModelReasoningConfigMap = Record<string, ModelReasoningConfig>;
const decision = z.enum(['allow_once', 'allow_session', 'reject']);
const risk = z.enum(['L1', 'L2', 'L3']);
const transport = z.enum(['stdio', 'streamable-http', 'sse']);
const apiKey = z.string().trim().max(16384).regex(/^[\x20-\x7e\xa0-\xff]*$/u).optional();
const modelIds = z.array(label).min(1).max(128);
const baseUrl = z.url().refine(value => {
  const url = new URL(value);
  return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password && !url.search && !url.hash;
}, '请输入无凭证的 HTTP 或 HTTPS 地址');
const mcpUrl = z.url().refine(value => {
  const url = new URL(value);
  return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password && !url.hash;
});
const mcpFields = z.object({
  command: z.string().trim().min(1).max(4096).refine(value => !value.includes('\0')).optional(),
  args: z.array(z.string().max(16384).refine(value => !value.includes('\0'))).max(128).optional(),
  env: z.record(z.string().regex(/^[^=\x00]+$/u), z.string().max(16384).refine(value => !value.includes('\0'))).optional(),
  url: mcpUrl.optional(),
  headers: z.record(z.string().regex(/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/u), z.string().max(16384)
    .regex(/^[\t\x20-\x7e\xa0-\xff]*$/u)).optional(),
});
const provider = z.object({
  id: id.optional(), name: label, apiType, baseUrl, apiKey,
  models: modelIds, isDefault: z.boolean().optional(), isUtility: z.boolean().optional(),
  reasoningModels: z.record(label, modelReasoningConfigSchema)
    .refine(value => Object.keys(value).length <= 128, '推理配置的模型数量超过上限').optional(),
});
const mcp = mcpFields.extend({ id: id.optional(), name: label, transport, riskLevel: risk.optional(), enabled: z.boolean().optional() })
  .refine(input => input.transport === 'stdio' ? Boolean(input.command) : Boolean(input.url));
export const mcpUpsertSchema = mcp.safeExtend({ testConnection: z.boolean().optional() });
const fileName = z.string().min(1).max(255).optional();
const columns = z.array(label).min(1).max(256).refine(values => new Set(values).size === values.length);
const tableCell = z.union([z.string().max(32_767), z.number(), z.boolean(), z.null()]);
const reviewFields = { title: label, summary: z.string().max(100_000) };
const reviewItem = z.object({ level: label, text: z.string().trim().min(1).max(16_000), done: z.boolean() });
export const tableRowSchema = z.record(z.string(), tableCell);
export const tableRowLimit = 1_000;
export const tablePreviewSchema = z.object({
  title: label, columns, rows: z.array(tableRowSchema).max(tableRowLimit),
  chart: z.object({
    type: z.enum(['bar', 'line', 'horizontalBar', 'donut']),
    labelKey: label,
    valueKey: label,
    unit: label.optional()
  }).optional(),
}).refine(({ columns, chart }) => !chart || (columns.includes(chart.labelKey) && columns.includes(chart.valueKey)));
const checklistItem = reviewItem.extend({ id, level: z.enum(['高危', '中危', '边界', '测试']) });
export const reviewChecklistSchema = z.object({
  ...reviewFields,
  items: z.array(checklistItem).max(500)
    .refine(items => new Set(items.map(item => item.id)).size === items.length),
});
export const zipBytesLimit = 20 * 1024 * 1024;
export const teamBundleBytesLimit = 4 * 1024 * 1024;
const extensionId = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/u);
const skillMatchTerm = z.string().trim().min(1).max(64);
/** Skill 自动匹配规则：分句后按“强触发词 / 触发词 / 动作+对象 / 排除语境”判定，规则由插件清单或团队包声明。 */
export const skillMatchSchema = z.object({
  /** 高确定性专属触发词；即使整句命中 contextExclude，只要同分句出现强触发词（且无否定与 exclude）仍可触发。 */
  strongTriggers: z.array(skillMatchTerm).max(64).optional(),
  /** 单独出现即可说明任务适用的强特征词（如“设计系统”“accessibility”）。 */
  triggers: z.array(skillMatchTerm).max(64).optional(),
  /** 需要与 targets 同时出现才表示在操作界面对象的动作词。 */
  actions: z.array(skillMatchTerm).max(96).optional(),
  /** 动作作用的对象词（页面、组件、dashboard 等）。 */
  targets: z.array(skillMatchTerm).max(128).optional(),
  /** 同分句出现即视为业务/接口等非本技能语境的排除词。 */
  exclude: z.array(skillMatchTerm).max(128).optional(),
  /** 整句语境排除词；整句出现时抑制泛用 triggers 与 actions+targets，防止跨分句误触发。 */
  contextExclude: z.array(skillMatchTerm).max(128).optional(),
  /** 任何场景下都作为候选（默认仅在与绑定场景一致的会话中候选）。 */
  anyScene: z.boolean().optional(),
}).strict();
export type SkillMatchRules = z.infer<typeof skillMatchSchema>;
const extensionSkill = z.object({
  id: id.optional(), name: label, scene, description: z.string().max(4096).default(''), contentMd: content,
  match: skillMatchSchema.optional(),
});
const manifestSkill = extensionSkill.omit({ contentMd: true }).extend({
  contentMd: content.optional(), path: z.string().min(1).max(4096).optional(),
}).refine(input => (input.contentMd === undefined) !== (input.path === undefined), '技能须提供内容或相对路径');
const pluginMetadata = z.object({ id: extensionId, name: label, version: label, description: z.string().max(4096).default('') });
export const pluginManifestSchema = pluginMetadata.extend({
  skills: z.array(manifestSkill).max(128).default([]),
  mcpServers: z.array(mcp).max(128).default([]),
});
export const teamBundleSchema = z.object({
  teamName: label,
  modelPresets: z.array(provider.omit({ id: true, apiKey: true })).max(128).default([]),
  plugins: z.array(pluginMetadata).max(128).default([]),
  skills: z.array(extensionSkill.extend({ pluginId: extensionId.optional() })).max(256).default([]),
  mcpTemplates: z.array(mcp).max(128).default([]),
});

export function isLoopbackUrl(value: string) {
  return ['127.0.0.1', 'localhost', '[::1]'].includes(new URL(value).hostname);
}

export function isHttpUrl(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  try {
    const url = new URL(value);
    return (url.protocol === 'http:' || url.protocol === 'https:') && !url.username && !url.password;
  } catch {
    return false;
  }
}

export const httpUrl = z.string().trim().max(8192).refine(isHttpUrl, '请输入 HTTP 或 HTTPS 地址');
const browserMode = z.enum(['work', 'ephemeral']);
const browserAction = z.enum(['click', 'type', 'press', 'select', 'scroll', 'back', 'reload', 'fill_form', 'wait']);
const browserFormFieldKind = z.enum(['type', 'select', 'check', 'uncheck']);
export const browserFormFieldSchema = z.object({
  targetId: id,
  kind: browserFormFieldKind,
  text: z.string().max(32_768).optional(),
  clear: z.boolean().optional(),
}).strict().refine(input => {
  if (input.kind === 'type' || input.kind === 'select') return input.text !== undefined;
  return input.text === undefined && input.clear === undefined;
}, '批量表单字段参数与操作类型不匹配');
export const browserWaitSchema = z.object({
  text: z.string().trim().min(1).max(200).optional(),
  /** 等待页面加载提示或骨架文案消失。 */
  textGone: z.string().trim().min(1).max(200).optional(),
  /** 等待指定 CSS 选择器出现在主文档或同源 iframe。 */
  selector: z.string().trim().min(1).max(256).optional(),
  urlContains: z.string().trim().min(1).max(512).optional(),
  urlChanged: z.boolean().optional(),
  /** 等待 DOM 静默稳定毫秒数。 */
  stableMs: z.number().int().min(50).max(5_000).optional(),
  timeoutMs: z.number().int().min(100).max(15_000).optional(),
}).strict().refine(
  input => input.text !== undefined
    || input.textGone !== undefined
    || input.selector !== undefined
    || input.urlContains !== undefined
    || input.urlChanged === true
    || input.stableMs !== undefined,
  '等待条件至少需要指定 text、textGone、selector、urlContains、urlChanged 或 stableMs',
);
const handoffAction = z.enum(['resume', 'cancel']);
export const browserOpenSchema = z.object({
  mode: browserMode.optional(),
  url: httpUrl,
  /** 可选：打开后等待动态内容满足条件。 */
  waitFor: browserWaitSchema.optional(),
  /** 打开后自动等待页面与异步表格稳定的上限毫秒数（默认 2500）。 */
  waitMs: z.number().int().min(0).max(15_000).optional(),
}).strict();
export const browserObserveSchema = z.object({
  mode: browserMode.optional(),
  /** 是否采集截图（默认 false，优先使用 DOM 与可访问性语义）。 */
  includeScreenshot: z.boolean().optional(),
  /** 可选：限定只观察某个 frameId 的元素。 */
  frameId: z.string().trim().min(1).max(256).optional(),
  /** 可选：按名称或角色关键词筛选相关控件，精简上下文。 */
  query: z.string().trim().min(1).max(120).optional(),
  /** 可选：限定返回的控件角色列表。 */
  roles: z.array(z.string().trim().min(1).max(64)).min(1).max(16).optional(),
  /** 可选：仅返回可交互控件（默认 true，过滤 row/gridcell/columnheader 噪音）。 */
  interactiveOnly: z.boolean().optional(),
  /** 可选：返回元素上限（默认 80，最大 150）。 */
  maxElements: z.number().int().min(1).max(150).optional(),
}).strict();
export const browserScreenshotSchema = z.object({
  mode: browserMode.optional(),
  /** 是否截取整页（仅限当前隔离工作浏览器页面，不采集无关桌面窗口）。 */
  fullPage: z.boolean().optional(),
  /** 截图用途简述，用于审批与审计展示。 */
  label: z.string().trim().min(1).max(120).optional(),
}).strict();
export const browserReadSchema = z.object({
  snapshotId: id.optional(),
  offset: z.number().int().min(0).max(1_000_000).optional(),
  maxChars: z.number().int().min(500).max(16_000).optional(),
  query: z.string().trim().min(1).max(200).optional(),
  matchOffset: z.number().int().min(0).max(200_000).optional(),
  includeValues: z.boolean().optional(),
  /** 可选：限定读取指定 frameId 的内容。 */
  frameId: z.string().trim().min(1).max(256).optional(),
  /** 可选：读取前等待页面加载骨架收敛。 */
  waitUntilStable: z.boolean().optional(),
  /** 可选：读取前先等待特定状态条件成立。 */
  waitFor: browserWaitSchema.optional(),
  /** 可选：仅返回指定下标的结构化表格数据。 */
  tableIndex: z.number().int().min(0).max(100).optional(),
  /** 可选：自动翻页或滚动虚拟表格容器并合并全部页行数据。 */
  paginate: z.boolean().optional(),
  /** 可选：自动分页上限（默认 10，最大 20）。 */
  maxPages: z.number().int().min(1).max(20).optional(),
  /** 可选：返回格式；tables_only 仅返回结构化表格与摘要，避免重复占 Token。 */
  format: z.enum(['full', 'tables_only', 'compact']).optional(),
}).strict().refine(input => (input.offset ?? 0) === 0 || input.snapshotId !== undefined,
  '继续读取正文需要提供第一次读取返回的 snapshotId')
  .refine(input => input.matchOffset === undefined || input.query !== undefined,
    '分页查看匹配项需要同时提供 query');
export const browserScrollToSchema = z.object({
  snapshotId: id,
  offset: z.number().int().min(0).max(1_000_000),
}).strict();
export const browserActSchema = z.object({
  observationId: id, action: browserAction, targetId: id.optional(),
  text: z.string().max(32_768).optional(), key: z.string().min(1).max(32).optional(),
  deltaX: z.number().min(-100_000).max(100_000).optional(),
  deltaY: z.number().min(-100_000).max(100_000).optional(),
  /** 批量填表字段列表（仅 action='fill_form' 使用），逐项写入并回读校验。 */
  fields: z.array(browserFormFieldSchema).min(1).max(20).optional(),
  /** 动作发出后可选的等待条件（上限 15 秒）。 */
  waitFor: browserWaitSchema.optional(),
  /** 动作发出且无异常后顺带采集一次最新观察，减少工具往返。 */
  observeAfter: z.boolean().optional(),
  /** 显式重试：上一个相同动作已发出或结果未知时，重新观察并确认未生效后才能带上。 */
  retry: z.boolean().optional(),
}).strict().refine(input => {
  if (input.action === 'fill_form') {
    if (!input.fields?.length) return false;
    if (input.targetId !== undefined || input.text !== undefined || input.key !== undefined
      || input.deltaX !== undefined || input.deltaY !== undefined) {
      return false;
    }
    const seen = new Set(input.fields.map(field => field.targetId));
    return seen.size === input.fields.length;
  }
  if (input.fields !== undefined) return false;
  if (input.action === 'wait') return input.waitFor !== undefined;
  if (input.action === 'click') return input.targetId !== undefined;
  if (input.action === 'type' || input.action === 'select') return input.targetId !== undefined && input.text !== undefined;
  if (input.action === 'press') return input.key !== undefined;
  return input.action !== 'scroll' || input.deltaY !== undefined || input.deltaX !== undefined;
});
export const browserVisibilitySchema = z.object({ visible: z.boolean() }).strict();
export const browserHandoffSchema = z.object({ reason: label }).strict();
export const browserResolveSchema = z.object({ action: handoffAction }).strict();

// ---- Computer Use（desktop_*）：有限 schema，宿主在执行前独立验证，不信任模型声明 ----
const desktopCapability = z.enum(desktopCapabilities);
const desktopMode = z.enum(desktopModes);
const desktopRole = z.enum(desktopRoles);
/** 目标引用：宿主签发的不透明标识，本身不是授权。 */
const desktopTargetRef = z.string().regex(/^[a-f0-9]{32}$/u);
const desktopTaskAction = z.enum(desktopTaskActionCategories);
/** 首次绑定或扩大范围时申请的能力与任务范围；是否生效由用户在确认卡上决定。 */
export const desktopScopeSchema = z.object({
  capabilities: z.array(desktopCapability).min(1).max(desktopCapabilities.length).optional(),
  mode: desktopMode.optional(),
  /** 本次任务目标简述，供首次授权卡展示并随绑定冻结。 */
  taskSummary: z.string().trim().min(1).max(200).optional(),
  /** 本次任务需要允许的常规动作类别集合（高后果动作永不进入该集合）。 */
  allowedActions: z.array(desktopTaskAction).min(1).max(desktopTaskActionCategories.length).optional(),
}).strict();
const desktopBindingFields = { windowBindingId: id.optional(), targetRef: desktopTargetRef.optional() };
export const desktopListTargetsSchema = z.object({
  appId: z.string().trim().min(1).max(256).optional(),
  /** 按应用名、appId 或窗口标题关键词过滤，命中时直接返回对应窗口与 targetRef。 */
  query: z.string().trim().min(1).max(120).optional(),
}).strict();
export const desktopObserveSchema = z.object({
  ...desktopBindingFields,
  mode: z.enum(['full', 'delta']).optional(),
  baseObservationId: id.optional(),
  /** 确实需要输入框、未提交草稿等字段值时显式为 true；redactions 列出本次排除的类别。 */
  includeValues: z.boolean().optional(),
  /** 可选：仅保留可交互控件或按关键词/角色过滤，精简返回上下文。 */
  interactiveOnly: z.boolean().optional(),
  query: z.string().trim().min(1).max(120).optional(),
  roles: z.array(desktopRole).min(1).max(16).optional(),
  scope: desktopScopeSchema.optional(),
}).strict();
export const desktopSelectorSchema = z.object({
  elementId: id.optional(), role: desktopRole.optional(),
  name: z.string().trim().min(1).max(256).optional(),
  nameContains: z.string().trim().min(1).max(256).optional(),
  value: z.string().trim().min(1).max(256).optional(),
}).strict();
export const desktopFindSchema = z.object({
  windowBindingId: id.optional(), observationId: id.optional(),
  elementId: id.optional(), role: desktopRole.optional(),
  name: z.string().trim().min(1).max(256).optional(),
  nameContains: z.string().trim().min(1).max(256).optional(),
  value: z.string().trim().min(1).max(256).optional(),
}).strict().refine(
  input => ['elementId', 'role', 'name', 'nameContains', 'value'].some(key => input[key as keyof typeof input] !== undefined),
  '查找控件至少需要 elementId、role、name、nameContains 或 value 之一');
export const desktopReadSchema = z.object({
  ...desktopBindingFields,
  mode: z.enum(['table', 'list', 'tree', 'text']),
  /** 读取的容器控件；缺省取当前观察里第一个支持该模式的容器。 */
  elementId: id.optional(),
  snapshotId: id.optional(),
  /** 表格、列表、树跨页读取的续读游标。 */
  cursor: z.string().min(1).max(1024).optional(),
  offset: z.number().int().min(0).max(1_000_000).optional(),
  maxChars: z.number().int().min(100).max(COMPUTER_USE_LIMITS.read.maxChars).optional(),
  maxRows: z.number().int().min(1).max(COMPUTER_USE_LIMITS.read.maxRows).optional(),
  maxPages: z.number().int().min(1).max(COMPUTER_USE_LIMITS.read.maxPages).optional(),
  query: z.string().trim().min(1).max(200).optional(),
  /** 从第几个匹配开始返回；把上一次返回的 nextMatchOffset 传回来即可继续取下一批。 */
  matchOffset: z.number().int().min(0).max(200_000).optional(),
  /** 只有用户已授权跨页且显式为 true 时才允许受控滚动翻页。 */
  allowPaginate: z.boolean().optional(),
  /** 首次绑定或申请跨页等能力；是否生效由用户在强确认卡上决定。 */
  scope: desktopScopeSchema.optional(),
}).strict().refine(input => (input.offset ?? 0) === 0 || input.snapshotId !== undefined,
  '继续读取正文需要提供第一次读取返回的 snapshotId')
  .refine(input => input.query === undefined || input.mode === 'text', '关键词查找仅支持 text 模式')
  .refine(input => input.matchOffset === undefined || input.query !== undefined, 'matchOffset 仅用于 query 关键词查找');
export const desktopWaitSchema = z.object({
  exists: desktopSelectorSchema.optional(), gone: desktopSelectorSchema.optional(),
  elementId: id.optional(),
  textContains: z.string().trim().min(1).max(256).optional(),
  valueEquals: z.string().max(256).optional(),
  enabled: z.boolean().optional(), checked: z.boolean().optional(),
  timeoutMs: z.number().int().min(100).max(COMPUTER_USE_LIMITS.waitMs.max).optional(),
}).strict().refine(
  input => [input.exists, input.gone, input.textContains, input.valueEquals, input.enabled, input.checked]
    .some(value => value !== undefined),
  '等待条件至少需要指定 exists、gone、textContains、valueEquals、enabled 或 checked')
  .refine(input => [input.textContains, input.valueEquals, input.enabled, input.checked].every(value => value === undefined) ||
    input.elementId !== undefined, 'textContains、valueEquals、enabled、checked 需要同时指定 elementId');
export const desktopWaitToolSchema = z.object({
  windowBindingId: id.optional(), observationId: id.optional(), condition: desktopWaitSchema,
}).strict();
export const desktopActionStepSchema = z.object({
  actionId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/u),
  kind: z.enum(desktopActionKinds),
  elementId: id.optional(),
  /** set_value 的输入内容。 */
  value: z.string().max(4096).optional(),
  /** 语义输入后是否直接提交确认（如浏览器地址栏/搜索框导航，避免中文输入法干扰与切 drive 模式）。 */
  submit: z.boolean().optional(),
  /** select 的选项显示名称。 */
  option: z.string().min(1).max(512).optional(),
  /** press 的按键名（需要真实键鼠模式）。 */
  key: z.string().min(1).max(64).optional(),
  /** click_point 相对目标窗口左上角的坐标（需要真实键鼠模式）。 */
  point: z.object({ x: z.number(), y: z.number() }).strict().optional(),
  scroll: z.object({
    direction: z.enum(['down', 'up', 'left', 'right']), amount: z.enum(['line', 'page']).optional(),
  }).strict().optional(),
  /** 模型只能提升风险，不能把宿主判为有后果的动作降为可逆。 */
  risk: z.enum(['reversible', 'impactful']).optional(),
  /** 预期效果的简短说明，用于审批卡；不得包含敏感原文。 */
  purpose: z.string().trim().min(1).max(200),
  /** 派发前必须已成立的前置条件（不是动作执行后的期望结果）；不成立时本步及其后步骤都不派发。如需校验动作后结果，请改用顶层 waitFor。 */
  expect: z.object({
    elementId: id.optional(), enabled: z.boolean().optional(), checked: z.boolean().optional(),
    textContains: z.string().max(256).optional(), valueEquals: z.string().max(256).optional(),
  }).strict().optional(),
}).strict().refine(step => {
  if (step.kind === 'click_point') return step.point !== undefined && step.elementId === undefined;
  if (step.kind === 'press') return step.key !== undefined && step.elementId === undefined;
  if (step.elementId === undefined) return false;
  if (step.kind === 'set_value') return step.value !== undefined;
  if (step.submit !== undefined) return false;
  if (step.kind === 'select') return step.option !== undefined;
  return step.value === undefined && step.option === undefined && step.key === undefined && step.point === undefined;
}, '动作参数与类型不匹配：语义动作需要 elementId，set_value 需要 value，select 需要 option');
export const desktopActSchema = z.object({
  windowBindingId: id, observationId: id,
  action: desktopActionStepSchema.optional(),
  /** 低风险微批：全部步骤必须是宿主判定的可逆动作、同一稳定目标。 */
  steps: z.array(desktopActionStepSchema).min(2).max(COMPUTER_USE_LIMITS.batchSteps).optional(),
  waitFor: desktopWaitSchema.optional(),
  observeAfter: z.boolean().optional(),
  /** 上一个相同动作结果未知时，重新观察并确认未生效后才能显式重试。 */
  retry: z.boolean().optional(),
}).strict().refine(input => (input.action === undefined) !== (input.steps === undefined),
  'action 与 steps 必须且只能提供一个')
  .refine(input => {
    const ids = (input.steps ?? (input.action ? [input.action] : [])).map(step => step.actionId);
    return new Set(ids).size === ids.length;
  }, '批次内的 actionId 不能重复');
export const desktopStatusSchema = z.object({ windowBindingId: id.optional() }).strict();
export const desktopStopSchema = z.object({
  windowBindingId: id.optional(), reason: z.string().trim().max(200).optional(),
}).strict();
export const desktopHandoffSchema = z.object({ windowBindingId: id, reason: label }).strict();
export const desktopScreenshotSchema = z.object({
  windowBindingId: id,
  /** 目标窗口内的局部区域（窗口逻辑坐标）；缺省为整个授权窗口。 */
  roi: z.object({
    x: z.number().min(0), y: z.number().min(0), width: z.number().positive(), height: z.number().positive(),
  }).strict().optional(),
}).strict();
export const desktopLocateSchema = z.object({
  windowBindingId: id, screenshotId: id, description: z.string().trim().min(1).max(500),
}).strict();

const desktopM1Capabilities = ['read', 'act'] as const;
const desktopM2Capabilities = ['read', 'act', 'paginate'] as const;
const desktopM1TaskActions = ['read', 'form_edit', 'navigate', 'save'] as const;
const desktopSemanticModes = ['dry-run', 'background'] as const;
const desktopSemanticActionKinds = ['click', 'set_value', 'select', 'toggle', 'scroll', 'focus'] as const;

/** 按实际开放阶段生成 scope schema，避免模型申请当前阶段未开放的能力或模式。 */
export function desktopScopeSchemaForStage(stage: ComputerUseStage) {
  if (stage === 'm3') return desktopScopeSchema;
  const caps = stage === 'm2' ? desktopM2Capabilities : desktopM1Capabilities;
  const actions = stage === 'm2' ? desktopTaskActionCategories : desktopM1TaskActions;
  return z.object({
    capabilities: z.array(z.enum(caps)).min(1).max(caps.length).optional(),
    mode: z.enum(desktopSemanticModes).optional(),
    taskSummary: z.string().trim().min(1).max(200).optional(),
    allowedActions: z.array(z.enum(actions)).min(1).max(actions.length).optional(),
  }).strict();
}

/** 按实际开放阶段生成 desktop_observe schema：M1 仅开放完整观察，M2/M3 开放 delta 增量观察。 */
export function desktopObserveSchemaForStage(stage: ComputerUseStage) {
  if (stage === 'm3') return desktopObserveSchema;
  const scope = desktopScopeSchemaForStage(stage);
  if (stage === 'm1') {
    return z.object({
      ...desktopBindingFields,
      includeValues: z.boolean().optional(),
      scope: scope.optional(),
    }).strict();
  }
  return z.object({
    ...desktopBindingFields,
    mode: z.enum(['full', 'delta']).optional(),
    baseObservationId: id.optional(),
    includeValues: z.boolean().optional(),
    interactiveOnly: z.boolean().optional(),
    query: z.string().trim().min(1).max(120).optional(),
    roles: z.array(desktopRole).min(1).max(16).optional(),
    scope: scope.optional(),
  }).strict();
}

/** 按实际开放阶段生成 desktop_read schema：M1 移除跨页参数，M2/M3 开放受控翻页。 */
export function desktopReadSchemaForStage(stage: ComputerUseStage) {
  if (stage === 'm3') return desktopReadSchema;
  const scope = desktopScopeSchemaForStage(stage);
  if (stage === 'm1') {
    return z.object({
      ...desktopBindingFields,
      mode: z.enum(['table', 'list', 'tree', 'text']),
      elementId: id.optional(),
      snapshotId: id.optional(),
      offset: z.number().int().min(0).max(1_000_000).optional(),
      maxChars: z.number().int().min(100).max(COMPUTER_USE_LIMITS.read.maxChars).optional(),
      maxRows: z.number().int().min(1).max(COMPUTER_USE_LIMITS.read.maxRows).optional(),
      query: z.string().trim().min(1).max(200).optional(),
      matchOffset: z.number().int().min(0).max(200_000).optional(),
      scope: scope.optional(),
    }).strict().refine(input => (input.offset ?? 0) === 0 || input.snapshotId !== undefined,
      '继续读取正文需要提供第一次读取返回的 snapshotId')
      .refine(input => input.query === undefined || input.mode === 'text', '关键词查找仅支持 text 模式')
      .refine(input => input.matchOffset === undefined || input.query !== undefined, 'matchOffset 仅用于 query 关键词查找');
  }
  return z.object({
    ...desktopBindingFields,
    mode: z.enum(['table', 'list', 'tree', 'text']),
    elementId: id.optional(),
    snapshotId: id.optional(),
    cursor: z.string().min(1).max(1024).optional(),
    offset: z.number().int().min(0).max(1_000_000).optional(),
    maxChars: z.number().int().min(100).max(COMPUTER_USE_LIMITS.read.maxChars).optional(),
    maxRows: z.number().int().min(1).max(COMPUTER_USE_LIMITS.read.maxRows).optional(),
    maxPages: z.number().int().min(1).max(COMPUTER_USE_LIMITS.read.maxPages).optional(),
    query: z.string().trim().min(1).max(200).optional(),
    matchOffset: z.number().int().min(0).max(200_000).optional(),
    allowPaginate: z.boolean().optional(),
    scope: scope.optional(),
  }).strict().refine(input => (input.offset ?? 0) === 0 || input.snapshotId !== undefined,
    '继续读取正文需要提供第一次读取返回的 snapshotId')
    .refine(input => input.query === undefined || input.mode === 'text', '关键词查找仅支持 text 模式')
    .refine(input => input.matchOffset === undefined || input.query !== undefined, 'matchOffset 仅用于 query 关键词查找');
}

/** 按实际开放阶段生成动作步骤 schema：M1/M2 移除 press 与 click_point 等真实键鼠字段。 */
export function desktopActionStepSchemaForStage(stage: ComputerUseStage) {
  if (stage === 'm3') return desktopActionStepSchema;
  return z.object({
    actionId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/u),
    kind: z.enum(desktopSemanticActionKinds),
    elementId: id,
    value: z.string().max(4096).optional(),
    submit: z.boolean().optional(),
    option: z.string().min(1).max(512).optional(),
    scroll: z.object({
      direction: z.enum(['down', 'up', 'left', 'right']), amount: z.enum(['line', 'page']).optional(),
    }).strict().optional(),
    risk: z.enum(['reversible', 'impactful']).optional(),
    purpose: z.string().trim().min(1).max(200),
    expect: z.object({
      elementId: id.optional(), enabled: z.boolean().optional(), checked: z.boolean().optional(),
      textContains: z.string().max(256).optional(), valueEquals: z.string().max(256).optional(),
    }).strict().optional(),
  }).strict().refine(step => {
    if (step.kind === 'set_value') return step.value !== undefined;
    if (step.submit !== undefined) return false;
    if (step.kind === 'select') return step.option !== undefined;
    return step.value === undefined && step.option === undefined;
  }, '动作参数与类型不匹配：set_value 需要 value，select 需要 option');
}

/** 按实际开放阶段生成 desktop_act schema：M1 仅开放单步 action，M2/M3 开放低风险微批 steps。 */
export function desktopActSchemaForStage(stage: ComputerUseStage) {
  if (stage === 'm3') return desktopActSchema;
  const stepSchema = desktopActionStepSchemaForStage(stage);
  if (stage === 'm1') {
    return z.object({
      windowBindingId: id, observationId: id,
      action: stepSchema,
      waitFor: desktopWaitSchema.optional(),
      observeAfter: z.boolean().optional(),
      retry: z.boolean().optional(),
    }).strict();
  }
  return z.object({
    windowBindingId: id, observationId: id,
    action: stepSchema.optional(),
    steps: z.array(stepSchema).min(2).max(COMPUTER_USE_LIMITS.batchSteps).optional(),
    waitFor: desktopWaitSchema.optional(),
    observeAfter: z.boolean().optional(),
    retry: z.boolean().optional(),
  }).strict().refine(input => (input.action === undefined) !== (input.steps === undefined),
    'action 与 steps 必须且只能提供一个')
    .refine(input => {
      const ids = (input.steps ?? (input.action ? [input.action] : [])).map(step => step.actionId);
      return new Set(ids).size === ids.length;
    }, '批次内的 actionId 不能重复');
}
export const updateConfigSchema = z.object({ feedUrl: httpUrl, autoCheckOnStartup: z.boolean() });
export const updatePatchSchema = updateConfigSchema.partial().strict();
export const updateCheckSchema = updateConfigSchema.pick({ feedUrl: true }).partial().strict();
/** 全局唤起快捷键（Electron Accelerator），空字符串表示关闭；能否注册成功由桌面宿主最终判定。 */
export const globalShortcutSchema = z.string().trim().max(64)
  .regex(/^(?:[A-Za-z0-9]+(?:\+[A-Za-z0-9]+)*)?$/u, '快捷键格式无效');
const trayLowMemorySchema = z.object({
  enabled: z.boolean(),
  delaySeconds: z.number().int().min(60).max(3600),
}).strict();
const appShortcutValueSchema = z.string().trim().max(64).refine(value => {
  if (!value) return true;
  return normalizeShortcut(value) !== null;
}, '快捷键格式或组合无效');
export const appShortcutsSchema = z.object({
  searchSessions: appShortcutValueSchema,
  findMessages: appShortcutValueSchema,
  newSession: appShortcutValueSchema,
  guideTurn: appShortcutValueSchema,
}).strict();
export const appShortcutsPatchSchema = appShortcutsSchema.partial().strict();
export const desktopConfigSchema = z.object({
  globalShortcut: globalShortcutSchema,
  trayLowMemory: trayLowMemorySchema.optional(),
  appShortcuts: appShortcutsSchema.optional(),
}).strict();
export const desktopConfigPatchSchema = z.object({
  globalShortcut: globalShortcutSchema.optional(),
  trayLowMemory: trayLowMemorySchema.optional(),
  appShortcuts: appShortcutsPatchSchema.optional(),
}).strict();

export const displayCurrencySchema = z.enum(['USD', 'CNY']);
export type DisplayCurrency = z.infer<typeof displayCurrencySchema>;
export const exchangeRateModeSchema = z.enum(['auto', 'manual']);
export type ExchangeRateMode = z.infer<typeof exchangeRateModeSchema>;

export const costDisplayConfigSchema = z.object({
  /** 全局费用显示币种：默认 USD（$），可选 CNY（¥）。 */
  displayCurrency: displayCurrencySchema,
  /** 汇率来源模式：auto=自动在线参考汇率（含本地缓存），manual=用户手动覆盖。 */
  exchangeRateMode: exchangeRateModeSchema,
  /** 用户手动覆盖的 USD → CNY 汇率（仅在 manual 模式或显式覆盖时生效）。 */
  manualUsdToCnyRate: z.number().finite().positive().max(1000).nullable().optional(),
}).strict();
export type CostDisplayConfig = z.infer<typeof costDisplayConfigSchema>;

export const costDisplayConfigPatchSchema = z.object({
  displayCurrency: displayCurrencySchema.optional(),
  exchangeRateMode: exchangeRateModeSchema.optional(),
  manualUsdToCnyRate: z.number().finite().positive().max(1000).nullable().optional(),
}).strict();
export type CostDisplayConfigPatch = z.infer<typeof costDisplayConfigPatchSchema>;

export const DEFAULT_COST_DISPLAY_CONFIG: CostDisplayConfig = {
  displayCurrency: 'USD',
  exchangeRateMode: 'auto',
  manualUsdToCnyRate: null,
};

export interface ExchangeRateStatus {
  mode: ExchangeRateMode;
  /** 当前生效汇率来源：manual | live | cached | stale_cache | unavailable */
  source: 'manual' | 'live' | 'cached' | 'stale_cache' | 'unavailable';
  /** 汇率数据更新时间 ISO（无可用汇率时为 null）。 */
  updatedAt: string | null;
  /** 汇率生效日期 YYYY-MM-DD（无可用汇率时为 null）。 */
  effectiveDate: string | null;
  /** 是否超出正常 TTL 但仍在宽限期内。 */
  stale: boolean;
  /** 当前是否无可用汇率（不得伪造换算值）。 */
  unavailable: boolean;
  /** 最近一次拉取错误（脱敏简短提示）。 */
  lastError?: string | null;
  /** 当前生效的双向汇率清单（如 USD->CNY 与 CNY->USD）。 */
  rates: import('../../common/model-pricing.ts').ExchangeRateRef[];
}

export interface CostDisplaySettingsPayload {
  config: CostDisplayConfig;
  exchangeRateStatus: ExchangeRateStatus;
}
const sceneFields = z.object({
  label, shortLabel: label.optional(), description: z.string().trim().max(4096).optional(),
  toolsBadge: z.string().trim().max(4096).optional(), instruction: content.trim().min(1),
  defaultRightTab: RightTab.optional(),
}).strict();
export const sceneCreateSchema = sceneFields.extend({ id: scene.optional() });
export const sceneUpdateSchema = sceneFields.partial();
export const permissionModeSchema = z.enum(['standard', 'workspace', 'full']);
export const defaultPermissionModeSchema = z.enum(['standard', 'workspace', 'full']);
export const defaultHarnessIdSchema = z.string().trim().max(128)
  .regex(/^[^\p{Cc}]*$/u, '默认 Agent 标识不能包含控制字符');
const agentConfigFields = {
  defaultPermissionMode: defaultPermissionModeSchema,
  defaultHarnessId: defaultHarnessIdSchema,
  backgroundSummaryEnabled: z.boolean(),
  fastshAccelerationEnabled: z.boolean(),
  /** 外部引擎原生压缩后，按来源白名单把任务缺项补到交接末尾；默认关闭，按新计划生效。 */
  taskStateRecoveryEnabled: z.boolean(),
};
// 保留普通对象读取，旧版本写入的预算与步数字段会被忽略，不再影响执行。
export const agentConfigSchema = z.object({
  ...agentConfigFields,
  defaultPermissionMode: defaultPermissionModeSchema.default('standard'),
  defaultHarnessId: defaultHarnessIdSchema.default(''),
  backgroundSummaryEnabled: z.boolean().default(false),
  fastshAccelerationEnabled: z.boolean().default(true),
  taskStateRecoveryEnabled: z.boolean().default(false),
});
export const agentConfigPatchSchema = z.strictObject(agentConfigFields).partial()
  .refine(config => Object.values(config).some(value => value !== undefined), '至少提供一项配置');
export const DEFAULT_AGENT_CONFIG: Readonly<AgentRuntimeConfig> = {
  defaultPermissionMode: 'standard',
  defaultHarnessId: '',
  backgroundSummaryEnabled: false,
  fastshAccelerationEnabled: true,
  taskStateRecoveryEnabled: false,
};
export const emptyBodySchema = z.object({}).strict();
export const projectActionIdSchema = z.enum(['compile', 'test_class', 'npm_ci', 'npm_build', 'npm_test']);
export const projectActionStatusSchema = z.enum([
  'passed', 'failed', 'no_tests', 'dependencies_missing', 'env_error', 'rejected', 'approval_timeout', 'timed_out', 'aborted',
]);
export const projectActionInputSchema = z.object({ actionId: projectActionIdSchema }).strict();
const installPath = z.string().regex(/^[^\p{Cc}]*$/u, '安装路径不能包含控制字符');
const modulePath = installPath.refine(path => path === '' || (
  !/^[\\/!+?-]/u.test(path) && !/[,:]/u.test(path) && !path.split(/[\\/]/u).includes('..')
), '模块目录必须是安全的单个项目相对路径');
const testClass = z.string().regex(/^(?:[A-Za-z_][A-Za-z0-9_$.#*,-]{0,255})?$/u, '固定测试类格式无效');
const timeoutSec = z.number().int().min(15).max(600);
const projectActionsFields = { jdkHome: installPath, mavenHome: installPath, modulePath };
export const saveWorkspaceProjectActionsSchema = z.strictObject({
  ...projectActionsFields, trusted: z.boolean(), modulePath: modulePath.optional(),
  testClass: testClass.optional(), timeoutSec: timeoutSec.optional(),
});
export const checkWorkspaceProjectActionsSchema = z.strictObject({ ...projectActionsFields, modulePath: installPath }).partial();
const workspaceProjectActionsSchema = z.object({
  ...projectActionsFields, workspaceId: z.string(), trusted: z.boolean(), testClass, timeoutSec, updatedAt: z.string(),
});
const projectActionPresetSummarySchema = z.object({
  id: projectActionIdSchema, label, description: z.string(), commandPreview: z.string(), enabled: z.boolean(),
});
const detectedProjectToolsSchema = z.object({ jdkHome: z.string().nullable(), mavenHome: z.string().nullable() });
export const workspaceProjectActionsResponseSchema = z.object({
  config: workspaceProjectActionsSchema, presets: z.array(projectActionPresetSummarySchema), detected: detectedProjectToolsSchema,
});
export const projectActionEnvironmentCheckSchema = z.object({
  ok: z.boolean(), jdkVersion: z.string().nullable(), mavenVersion: z.string().nullable(),
  normalizedJdkHome: z.string().nullable(), normalizedMavenHome: z.string().nullable(), errors: z.array(z.string()),
});
const testCount = z.number().int().nonnegative();
const projectActionTestStatsSchema = z.object({ run: testCount, failures: testCount, errors: testCount, skipped: testCount });
export const projectActionResultSchema = z.object({
  kind: z.literal('project_action_result'), actionId: projectActionIdSchema, actionLabel: z.string(),
  status: projectActionStatusSchema, commandPreview: z.string(), workingDir: z.string(), jdkHome: z.string(),
  jdkVersion: z.string().nullable(), exitCode: z.number().int().nullable(), durationMs: testCount, truncated: z.boolean(),
  summary: z.string(), logExcerpt: z.string(), testStats: projectActionTestStatsSchema.optional(), executedAt: z.string(),
});

export type ProjectActionId = z.infer<typeof projectActionIdSchema>;
export type ProjectActionStatus = z.infer<typeof projectActionStatusSchema>;
export type WorkspaceProjectActionsConfig = z.infer<typeof workspaceProjectActionsSchema>;
export type SaveWorkspaceProjectActionsInput = z.infer<typeof saveWorkspaceProjectActionsSchema>;
export type ProjectActionPresetSummary = z.infer<typeof projectActionPresetSummarySchema>;
export type ProjectActionEnvironmentCheck = z.infer<typeof projectActionEnvironmentCheckSchema>;
export type WorkspaceProjectActionsResponse = z.infer<typeof workspaceProjectActionsResponseSchema>;
export type ProjectActionTestStats = z.infer<typeof projectActionTestStatsSchema>;
export type ProjectActionResult = z.infer<typeof projectActionResultSchema>;

export const NATIVE_HARNESS = 'creaone-native';
export type HarnessId = 'creaone-native' | 'claude-code' | 'codex' | 'pi' | 'deepseek-harness' | 'opencode' | 'mimo-code' | 'antigravity' | 'qoder' | 'qoder-cn' | (string & {});
export type HandoffMode = 'resume' | 'full_handoff' | 'delta_handoff' | 'none';

export interface SessionHandoffOption {
  harnessId: HarnessId;
  mode: HandoffMode;
}

export const externalSessionHarnessSchema = z.enum(['claude-code', 'codex']);
export type ExternalSessionHarness = z.infer<typeof externalSessionHarnessSchema>;
export const externalSessionRefSchema = z.strictObject({
  harnessId: externalSessionHarnessSchema,
  profileKey: z.string().regex(/^[a-f0-9]{32,64}$/u),
  externalId: z.string().trim().min(1).max(256).regex(/^[^\0\r\n]+$/u),
});
export type ExternalSessionRef = z.infer<typeof externalSessionRefSchema>;

export interface ExternalSessionSummary {
  harnessId: ExternalSessionHarness;
  profileKey: string;
  externalId: string;
  title: string;
  cwd: string;
  cwdAvailable: boolean;
  branch?: string;
  model?: string;
  source?: string;
  createdAt?: string;
  updatedAt: string;
  active: boolean | null;
  importedSessionId?: string;
}

export interface ExternalSessionMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  turnKey?: string;
  createdAt?: string;
}

/** 收尾核对时同时保留可见消息与不应进入聊天的引擎内部消息。 */
export interface ExternalSessionCapturedMessage extends ExternalSessionMessage {
  internal?: boolean;
  sourcePosition?: number;
}

export interface ExternalSessionPreview extends ExternalSessionSummary {
  profileLabel: string;
  sourceRevision: string;
  messages: ExternalSessionMessage[];
  nextCursor?: string;
  canResume: boolean;
  resumeReason?: string;
  matchedWorkspaceId?: string;
  warnings: string[];
}

export interface ExternalSessionImportResult {
  session: Session;
  workspace: Workspace;
  importedMessages: number;
  totalImported: number;
  truncated: boolean;
  nextCursor?: string;
  resumeBound: boolean;
  createdSession: boolean;
  createdWorkspace: boolean;
  warnings: string[];
}

export interface HarnessCapabilities {
  canBeMaster: boolean;
  canInjectMcp: boolean;
  supportsResume: boolean;
  supportsApprovals: boolean;
  supportsStreaming: boolean;
  supportsOfficeAndBrowser: boolean;
  /** 当前引擎能否安全地把用户新指令送入正在执行的轮次；不支持时必须明确走下一轮队列。 */
  supportsSteering?: boolean;
  /** 已确认该引擎有写入工具不经过 CreaOne 审批：不能承担写入型 Worker，也不得标为通过写入约束。 */
  writesBypassApproval?: boolean;
  /** 为 false 表示该引擎暂不承担写入型 Worker（受限预设只约束引擎自带的写入工具，不是沙箱）；主对话与只读角色不受影响。 */
  supportsWriteWorker?: boolean;
  /** 仅当五维只读保障均已实现并通过验证时显式声明；缺省一律按 false（Fail-Closed）处理。 */
  enforcedReadOnly?: boolean;
}

export interface HarnessModelOption {
  id: string;
  label: string;
  contextWindow?: number;
  isDefault?: boolean;
  /** 模型明确支持且已验证的显式思考等级（不含 auto）；缺省或空数组表示不支持。 */
  supportedReasoningLevels?: ExplicitReasoningLevel[];
}

export type HarnessProbeStatus =
  | 'ready'
  | 'not_installed'
  | 'path_invalid'
  | 'launch_failed'
  | 'handshake_failed'
  | 'auth_or_model_failed'
  | 'bypasses_approval';

export type HarnessInstallChannel = 'npm' | 'bun' | 'brew' | 'winget' | 'native' | 'unknown';

export interface HarnessInfo {
  id: HarnessId;
  name: string;
  available: boolean;
  authenticated: boolean;
  /** 引擎自身的原生认证结果，不包含共享模型连接带来的“已就绪”覆盖。 */
  nativeAuthenticated?: boolean;
  /** 结构化探测状态，严格区分未安装、路径失效、启动失败、握手失败、未登录与审批绕过。 */
  probeStatus?: HarnessProbeStatus;
  version: string | null;
  executablePath: string | null;
  configuredPath: string;
  defaultModel: string;
  sharedConnectionId?: string;
  sharedModelId?: string;
  reason: string | null;
  models: HarnessModelOption[];
  capabilities: HarnessCapabilities;
  checkedAt: string;
  kind?: 'builtin' | 'acp';
  command?: string;
  args?: string[];
  presetId?: string;
  envKeys?: string[];
  /** 引擎实际使用的原生协议（OMP 原生 RPC 或兼容 ACP）。 */
  protocol?: 'omp-rpc' | 'omp-acp';
  /** OMP 原生 RPC 协商后的协议版本；仅原生协议探测成功后填充。 */
  protocolVersion?: number;
  /** 高级设置中的协议偏好（自动/仅原生 RPC/兼容 ACP）；仅 OMP 使用。 */
  protocolPreference?: 'auto' | 'rpc' | 'acp';
  /** 原生协议不可用时展示的兼容提示，绝不静默替换 Agent 或模型。 */
  compatibilityNotice?: string;
}

/** 任务执行生命周期阶段，供服务端裁决、前端展示与脱敏诊断共用。 */
export type TurnLifecyclePhase =
  | 'queued'
  | 'dispatched'
  | 'confirmed_started'
  | 'running'
  | 'waiting_approval'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'outcome_unknown';

/** 轮次异常的统一分类，用于可操作提示、重试边界与历史归类。 */
export type TurnErrorCategory =
  | 'auth'
  | 'quota'
  | 'budget_exhausted'
  | 'rate_limited'
  | 'insufficient_balance'
  | 'network'
  | 'model'
  | 'api'
  | 'process'
  | 'empty_result'
  | 'outcome_unknown'
  | 'context_overflow'
  | 'unknown';

/** 异常轮次的恢复建议：原地重试原消息、先核对/续接会话，或先修复配置。 */
export type TurnRecoveryMode = 'retry_original' | 'resume_or_inspect' | 'fix_config';

/** 单轮脱敏结构化诊断记录（绝不含密钥、用户正文、文件内容或工具敏感参数）。 */
export interface TurnDiagnosticRecord {
  diagnosticId: string;
  recordedAt: string;
  sessionId: string;
  turnId: string;
  attempt: number;
  harnessId: HarnessId;
  engineVersion?: string;
  lifecyclePhase: TurnLifecyclePhase;
  queuedAt?: string;
  dispatchedAt?: string;
  confirmedStartedAt?: string;
  firstOutputAt?: string;
  endedAt?: string;
  durationMs?: number;
  confirmedStarted: boolean;
  effectiveTextLength: number;
  effectiveReasoningLength: number;
  toolCallCount: number;
  toolResultCount: number;
  sideEffectToolCount: number;
  activeBackgroundTaskCount: number;
  eventCounts: Record<string, number>;
  subtype?: string;
  stopReason?: string;
  numTurns?: number;
  isError?: boolean;
  errorCategory?: TurnErrorCategory;
  errorSummary?: string;
  exitCode?: number | null;
  signal?: string | null;
  snapshotFilled: boolean;
  resultFallbackUsed: boolean;
  lateEventsDropped: number;
  autoRetried: boolean;
  settlementReason: string;
  /** 脱敏上下文投递统计（不含原文、密钥或隐私数据）。 */
  contextDelivery?: ContextDeliveryDiagnosticSummary;
}

/** 脱敏上下文投递统计摘要（仅含大小、短哈希、比例、原因与复用状态）。 */
export interface ContextDeliveryDiagnosticSummary {
  nativeSessionReuse: 'created' | 'resumed' | 'delta_resumed' | 'fallback_new' | 'switched';
  reinjectReason: string;
  nativeCompactionCount: number;
  creaoneModelRequests: number;
  totalCandidateBytes: number;
  totalCandidateChars: number;
  deliveredBytes: number;
  deliveredChars: number;
  skippedBytes: number;
  skippedChars: number;
  newOrChangedRatio: number;
  duplicateSkippedRatio: number;
  blocks: Array<{
    key: string;
    chars: number;
    bytes: number;
    digest: string;
    status: 'delivered' | 'skipped';
    reason: string;
  }>;
}

/** 引擎更新/安装脱敏结构化诊断记录。 */
export interface HarnessUpdateDiagnosticRecord {
  diagnosticId: string;
  recordedAt: string;
  harnessId: HarnessId;
  action: 'install' | 'upgrade';
  channel: HarnessInstallChannel;
  detectedPath?: string;
  realPath?: string;
  npmPrefix?: string;
  conflictPaths?: string[];
  fromVersion?: string | null;
  targetVersion?: string | null;
  actualVersion?: string | null;
  binaryValid?: boolean;
  binaryFormat?: string;
  postinstallRan?: boolean;
  rolledBack?: boolean;
  succeeded: boolean;
  failureStage?: string;
  errorSummary?: string;
}

/** 导出的脱敏运行时诊断报告。 */
export interface RuntimeDiagnosticsReport {
  generatedAt: string;
  appVersion: string;
  platform: string;
  arch: string;
  retentionDays: number;
  turns: TurnDiagnosticRecord[];
  harnessUpdates: HarnessUpdateDiagnosticRecord[];
}

/** 检查只读取版本，升级需单独点击，执行渠道由运行时决定。 */
export interface HarnessUpgradeInfo {
  id: HarnessId;
  name: string;
  currentVersion: string | null;
  latestVersion: string | null;
  hasUpdate: boolean;
  packageName: string | null;
  upgradeCommand: string | null;
  status: 'latest' | 'update-available' | 'unknown' | 'manual' | 'missing';
  canUpgrade: boolean;
  note?: string;
  /** 识别到的实际安装渠道。 */
  channel?: HarnessInstallChannel;
  /** 检测到的多份冲突安装入口（去重后的不同实体）。 */
  conflictPaths?: string[];
  /** true 表示当前入口因占位文件或损坏二进制无法运行，需按原渠道修复而非普通升级。 */
  repairRequired?: boolean;
}

/** Magpie 路由模型条目（接口组 14） */
export interface MagpieModelItem {
  id: string;
  displayName: string;
  label: string;
  ownedBy: string;
  isRoutingGroup: boolean;
  routingKind?: 'model' | 'auto' | 'group';
  contextWindow?: number;
  maxInputTokens?: number;
  maxOutputTokens?: number;
  theoreticalMaxContextWindow?: number;
  routingCapacityConfidence?: RoutingCapacityConfidence;
}

/** Magpie 本地网关探测响应（接口组 14） */
export interface MagpieStatusData {
  online: boolean;
  /** 本机发现 Magpie 应用或 CLI；显式地址配置单独由 configured 表示。 */
  installed: boolean;
  /** 用户通过 CREAONE_MAGPIE_URL 显式配置了非默认地址。 */
  configured: boolean;
  baseUrl: string;
  dashboardUrl: string;
  error: string | null;
  models: MagpieModelItem[];
  /** 最近一次已完成探测的时间；后台复检期间仍表示上次完成时间。 */
  checkedAt: string;
  /** 当前内容来自过期缓存，界面应标为“上次结果”。 */
  stale: boolean;
  /** 已有一个后台或手动复检请求正在执行。 */
  refreshing: boolean;
}

export type ProcessMemoryGroup = 'main' | 'renderer' | 'gpu' | 'utility' | 'other' | 'external';

export interface ProcessMemorySummary {
  count: number;
  workingSetBytes: number;
}

export interface ProcessMemoryEntry {
  pid: number;
  group: ProcessMemoryGroup;
  label: string;
  workingSetBytes: number;
}

export interface ExternalProcessSummary extends ProcessMemorySummary {
  name: string;
}

export interface ProcessMemoryDiagnostic {
  sampledAt: string;
  platform: string;
  appVersion: string;
  /** 各进程工作集直接相加，未扣除共享内存。 */
  total: ProcessMemorySummary;
  electron: ProcessMemorySummary;
  groups: Record<ProcessMemoryGroup, ProcessMemorySummary>;
  externalByName: ExternalProcessSummary[];
  processes: ProcessMemoryEntry[];
  warning?: string;
}

export interface HarnessInstallResult {
  installed: boolean;
  command: string;
  output: string;
  executablePath?: string | null;
}

export interface HarnessInstallResponse {
  result: HarnessInstallResult;
  harness: HarnessInfo;
}

const acpName = z.string().trim().min(1).max(200);
const acpCommand = z.string().trim().min(1).max(4096).regex(/^[^\0\r\n]+$/u);
const acpArgs = z.array(z.string().max(4096).regex(/^[^\0]*$/u)).max(128);
const acpEnv = z.record(z.string().regex(/^[a-z_][a-z0-9_]*$/iu), z.string().max(32_768).regex(/^[^\0]*$/u));
const harnessDefaultModel = z.string().trim().max(256);
export const acpHarnessIdSchema = z.string().regex(/^acp-[a-z0-9][a-z0-9-]{1,40}$/u);
export const sessionModelSourceSchema = z.enum(['default', 'native', 'creaone']);

export const updateHarnessConfigSchema = z.strictObject({
  executablePath: z.string().trim().max(4096).optional(),
  defaultModel: harnessDefaultModel.optional(),
  sharedConnectionId: z.union([id, z.literal('')]).optional(),
  sharedModelId: z.union([label, z.literal('')]).optional(),
  name: acpName.optional(),
  command: acpCommand.optional(),
  args: acpArgs.optional(),
  env: acpEnv.optional(),
  /** 仅用于高级诊断/回退：OMP 协议模式，默认 auto（原生 RPC，握手失败时安全回退 ACP）。 */
  protocol: z.enum(['auto', 'rpc', 'acp']).optional(),
});
export const createAcpHarnessSchema = z.strictObject({
  id: acpHarnessIdSchema.optional(),
  name: acpName,
  command: acpCommand,
  args: acpArgs.optional(),
  env: acpEnv.optional(),
  defaultModel: harnessDefaultModel.optional(),
  presetId: z.enum(['deepseek-harness', 'opencode', 'mimo-code', 'antigravity', 'qoder', 'qoder-cn', 'gemini-cli', 'zcode', 'omp', 'custom']).optional(),
});
export interface AcpHarnessPreset {
  id: NonNullable<CreateAcpHarnessInput['presetId']>;
  name: string;
  description: string;
  command: string;
  args: string[];
  defaultModel: string;
}
export type CreateAcpHarnessInput = z.infer<typeof createAcpHarnessSchema>;
export type DeleteAcpHarnessResult = { deleted: true; id: string };
export const switchSessionHarnessSchema = z.strictObject({
  harnessId: id, modelId: label.optional(), providerId: id.optional(),
  modelSource: sessionModelSourceSchema.optional(),
});
export const fileConflictConfirmationFileSchema = z.strictObject({
  filePath: z.string().min(1).max(4096),
  currentSha256: z.string().regex(/^(?:[a-f0-9]{64})?$/u),
  currentMode: z.number().int().min(0).max(0o777).nullable(),
  incomingSha256: z.string().regex(/^(?:[a-f0-9]{64})?$/u),
  incomingMode: z.number().int().min(0).max(0o777).nullable(),
});
export const fileConflictConfirmationSchema = z.strictObject({
  files: z.array(fileConflictConfirmationFileSchema).min(1).max(500),
});
export type FileConflictConfirmation = z.infer<typeof fileConflictConfirmationSchema>;
export const revertSnapshotSchema = z.strictObject({
  force: z.boolean().optional(),
  confirmation: fileConflictConfirmationSchema.optional(),
});
export const revertCheckpointSchema = z.strictObject({
  filePath: z.string().min(1).max(4096).optional(),
  force: z.boolean().optional(),
  confirmation: fileConflictConfirmationSchema.optional(),
});
export type UpdateHarnessConfigInput = z.infer<typeof updateHarnessConfigSchema>;
/** 宿主内部保存的一键安装入口；不通过设置接口写入，手动 executablePath 始终优先。 */
export type HarnessRuntimeConfig = UpdateHarnessConfigInput & { installedExecutablePath?: string };
export type SwitchSessionHarnessInput = z.infer<typeof switchSessionHarnessSchema>;
export type RevertCheckpointInput = z.infer<typeof revertCheckpointSchema>;
export type SwitchSessionHarnessResult = { session: Session; switched: boolean; fromHarness: HarnessId; toHarness: HarnessId };
export type RevertSkippedReason = 'unowned' | 'unverified' | 'changed' | 'conflict';
export type RevertSkippedDetail =
  | 'content_changed'
  | 'permission_changed'
  | 'write_chain_changed'
  | 'missing_after_digest'
  | 'legacy_snapshot_lacks_permission'
  | 'legacy_snapshot_lacks_evidence'
  | 'verification_failed';
export type RevertCheckpointResult = {
  reverted: boolean;
  checkpointId: string;
  filePath?: string;
  revertedFiles: string[];
  skippedFiles?: RevertSkippedFile[];
  partial?: boolean;
};

export interface FileConflictSide {
  state: 'file' | 'missing';
  size: number;
  binary: boolean;
  sha256: string;
  /** 实际落盘权限；缺失文件为 null。确认强制覆盖时与内容指纹一起绑定。 */
  mode: number | null;
  /** 仅文本且大小受控时给出首段内容。 */
  textPreview?: string;
  truncated?: boolean;
}

export interface FileConflictPreview {
  filePath: string;
  current: FileConflictSide;
  incoming: FileConflictSide;
  additions: number;
  deletions: number;
  diffText: string;
  diffTruncated: boolean;
  reason?: string;
}

export interface RevertSkippedFile {
  filePath: string;
  reason: RevertSkippedReason;
  detail?: RevertSkippedDetail;
  /** 外部修改冲突在决定强制覆盖前展示的比较内容。 */
  conflict?: FileConflictPreview;
}

/** 40901 强制覆盖确认的结构化载荷，不包含目标根路径或用户主目录。 */
export interface FileConflictPreviewData {
  kind: 'rollback' | 'worktree_merge';
  currentLabel: string;
  incomingLabel: string;
  files: FileConflictPreview[];
}

export interface GitCheckpointFile {
  filePath: string;
  isNew: boolean;
  isDeleted: boolean;
  additions: number;
  deletions: number;
  diffText: string;
  reverted: boolean;
  /**
   * 本轮对文件的归属证明。旧检查点没有该字段，回滚时按缺少证据处理。
   * unowned 表示执行期间出现但没有被任何工具声明的改动；unverified 表示只有路径声明、没有写后摘要；
   * changed 表示归属记录的写后摘要与当前检查点不一致。
   */
  ownership?: 'confirmed' | 'unowned' | 'unverified' | 'changed';
  ownershipDetail?: RevertSkippedDetail;
  /** 写入前的精确工作区权限；旧记录和外部引擎只声明路径时不猜细粒度权限。 */
  modeBefore?: number | null;
  /** 最后一笔已确认写入后的权限，用于识别检查点生成后的单独 chmod。 */
  modeAfter?: number | null;
}

export interface GitCheckpoint {
  id: string;
  sessionId: string;
  turnId: string;
  harnessId: HarnessId;
  beforeTree: string;
  afterTree: string;
  reverted: boolean;
  createdAt: string;
  files: GitCheckpointFile[];
}

export type HarnessSwitchedPayload = {
  sessionId: string; fromHarness: HarnessId; toHarness: HarnessId; modelId: string; providerId?: string; handoffMode: HandoffMode;
  /** 关联用户选择与目标 Agent 真正接收输入后写出的结果事件。 */
  handoffId?: string;
  /** 同一引擎的命令、参数或账号身份已变化，下一条消息需要发给新的接收方。 */
  receiverChanged?: true;
};
export type HarnessHandoffOutcome = 'resumed' | 'new_thread' | 'switched';
export type HarnessHandoffResultPayload = Turn & {
  fromHarness: HarnessId; toHarness: HarnessId; modelId: string; providerId?: string;
  handoffMode: HandoffMode;
  /**
   * 只在目标 Agent 确认收到第一条输入后写入。resume/delta/full 是计划，
   * 最终结果必须以实际续接或回退后的线程为准。
   */
  outcome: HarnessHandoffOutcome;
  contextInjected: boolean;
  fallbackReason?: HandoffFallbackReason;
  receiverChanged?: true;
  /** 新事件优先用 handoffId 关联；selectionEventId 兼容升级前没有 handoffId 的选择事件。 */
  handoffId?: string;
  selectionEventId?: string;
};
export type HandoffFallbackReason = 'resume_failed' | 'context_window';
export type CheckpointCreatedPayload = Turn & { checkpoint: GitCheckpoint };

export const agentTaskModeSchema = z.enum(['read_only', 'workspace_write']);
export type AgentTaskMode = z.infer<typeof agentTaskModeSchema>;
export type AgentTaskStatus = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled' | 'merged' | 'discarded';

export interface AgentTaskRecord {
  id: string;
  sessionId: string;
  parentTurnId: string;
  masterHarness: HarnessId;
  workerHarness: HarnessId;
  role: string;
  taskPrompt: string;
  mode: AgentTaskMode;
  modelId: string;
  /** 派单时冻结的脱敏模型来源与连接展示身份（不含 API Key 或 relay token）。 */
  modelSource?: 'native' | 'creaone';
  sharedConnectionId?: string;
  providerName?: string;
  connectionName?: string;
  status: AgentTaskStatus;
  worktreePath: string | null;
  worktreeBranch: string | null;
  summary: string | null;
  errorMessage: string | null;
  files: GitCheckpointFile[];
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  mergedAt: string | null;
  /** 试改送审后登记的候选身份；原草稿仍留在工作树里，不被移动、提交或推送。 */
  draft?: AgentTaskDraft;
  /** 派单时声明并规范化的文件/目录范围（仓库相对路径）。只是意图声明，不是沙箱。 */
  fileScope?: string[];
  /** 真实 Diff 中超出声明 fileScope 的规范化路径；非空时默认阻断采纳合入。 */
  outOfScopeFiles?: string[];
  /** 该 Worker 累计报告的 Token 与调用次数。 */
  usage?: AgentTaskUsageSummary;
  /** 实际挂起等待人工审批的次数；自动放行不计数。 */
  approvalCount?: number;
  /** 区分用户明确拒绝导致的终态，防止通过降级改派或主 Agent 自行执行规避拒绝。 */
  denialReason?: 'user_denied';
  /** 第五轮 P1-3：正式输出超出内联阈值时分块落盘的文件引用与 SHA-256 校验信息。 */
  outputRef?: {
    path: string;
    totalChars: number;
    totalBytes: number;
    digest: string;
  };
}

export interface AgentTaskUsageSummary {
  inputTokens?: number;
  outputTokens?: number;
  cachedInputTokens?: number;
  calls?: number;
}

/** 普通聊天自主协同的三态开关。 */
export const collaborationModeSchema = z.enum(['auto', 'single', 'parallel']);
export type CollaborationMode = z.infer<typeof collaborationModeSchema>;

/** 试改送审后登记的候选身份。 */
export interface AgentTaskDraft {
  /** 送审时冻结的候选内容（Git tree）；采纳合并只认这份内容，试改再变化就需要重新送审。 */
  candidateTree: string;
  /** 依据的预览摘要；同一份预览重复提交不会生成新的候选。 */
  previewDigest: string;
  submittedAt: string;
  /** 用户选择排除的试改文件：不进入候选。 */
  excludeFiles: string[];
  /** 候选相对工作树当前内容的完整差异（自动排除、用户排除与换回原版本的文件），采纳合并时原样重放。 */
  overrides: Array<{ path: string; entry: { mode: string; hash: string } | null }>;
  /** 候选中属于试改的文件数（新增与修改）。 */
  trialFiles: number;
}

export interface DraftPreviewFile {
  filePath: string;
  additions: number;
  deletions: number;
  /** agent：与 Agent 原候选一致；trial：试改新增；trial-modified：试改修改了 Agent 原有或基线文件。 */
  origin: 'agent' | 'trial' | 'trial-modified';
  /** 试改文件可以排除出候选：新增的移出候选，修改过的换回 Agent 原版本；Agent 原有内容不可排除。 */
  excludable: boolean;
}
export interface DraftPreview {
  taskId: string;
  role: string;
  worktreeBranch: string | null;
  /** 候选将要合入的位置：主工作区所在仓库、当前分支与提交。预览后分支或提交变化需要重新预览。 */
  target: { repoRoot: string; branch: string | null; head: string | null };
  files: DraftPreviewFile[];
  additions: number;
  deletions: number;
  /** 试改（新增与修改）的文件数与增删行数。 */
  trial: { files: number; additions: number; deletions: number };
  /** 自动排除的试改文件及原因（疑似密钥等）：不进入候选，但仍留在工作树里。 */
  excluded: Array<{ filePath: string; reason: string }>;
  /** 无法送审的原因；为空时可以送审。 */
  blockers: string[];
  /** 送审前需要用户知道的提示，例如候选将换回 Agent 原始内容。 */
  note?: string;
  canSubmit: boolean;
  previewDigest: string;
  previewedAt: string;
}
export const draftSubmitSchema = z.strictObject({
  confirmed: z.literal(true),
  previewDigest: label,
  excludeFiles: z.array(label).max(200).optional(),
});
export type DraftSubmitInput = z.infer<typeof draftSubmitSchema>;
export interface DraftSubmitResult {
  task: AgentTaskRecord;
  candidateTree: string;
  previewDigest: string;
  /** 同一份预览已经送审过：没有生成新的候选。 */
  reused: boolean;
}
export type TaskDraftSubmittedPayload = DraftSubmitResult & { sessionId: string; taskId: string };

export const mergeTaskSchema = z.strictObject({
  force: z.boolean().optional(),
  confirmation: fileConflictConfirmationSchema.optional(),
});
export type MergeTaskInput = z.infer<typeof mergeTaskSchema>;
export interface MergeFileState {
  path: string;
  state: 'file' | 'missing';
  size?: number;
  sha256?: string;
  mode?: number;
}
export type MergeTaskResult = {
  merged: true; task: AgentTaskRecord; mergedFiles: string[];
  /** 真正写入主工作区的预期状态，供编排器在暂停恢复和交付前核对，不能从当前文件反推。 */
  mergedFileStates: MergeFileState[];
  checkpointId?: string;
};
export type DiscardTaskResult = { discarded: true; task: AgentTaskRecord };
export type CancelTaskResult = { cancelled: boolean; task: AgentTaskRecord };

export type TaskDispatchedPayload = Turn & { task: AgentTaskRecord };
export type TaskProgressPayload = Turn & {
  startedAt?: string;
  taskId: string; workerHarness: HarnessId; role: string; status: AgentTaskStatus; message: string; toolName?: string;
  /** Worker 最近上报的用量摘要，随节流后的进度事件更新。 */
  usage?: AgentTaskUsageSummary;
};
/** list_agents 返回的引擎条目：自主协同下额外标注本轮是否可派单以及能否承担写入型 Worker。 */
export interface OrchestratorAgentOption {
  id: HarnessId;
  name: string;
  available: boolean;
  authenticated: boolean;
  defaultModel: string;
  capabilities: HarnessCapabilities;
  /** 按本轮冻结的引擎策略是否允许自主协同派单。 */
  enabledForAutonomous?: boolean;
  /** 既能承担写入型 Worker，又不绕过 CreaOne 审批。 */
  canWriteWorker?: boolean;
}
export type TaskCompletedPayload = TaskDispatchedPayload;
export type WorktreeReadyPayload = Turn & {
  taskId: string; workerHarness: HarnessId; role: string; worktreeBranch: string;
  filesCount: number; additions: number; deletions: number;
};
export type TaskMergedPayload = Omit<MergeTaskResult, 'merged'> & { sessionId: string; taskId: string };
export type TaskOutOfScopePayload = Turn & { taskId: string; workerHarness: HarnessId; role: string; files: string[] };
export type TaskDiscardedPayload = { sessionId: string; taskId: string; task: AgentTaskRecord };

export const orchestrationRoleIdSchema = z.enum(['planner', 'frontend', 'backend', 'reviewer']);
export type OrchestrationRoleId = z.infer<typeof orchestrationRoleIdSchema>;
export const workflowRunModeSchema = z.enum(['full', 'frontend_only', 'backend_only', 'review_only']);
export type WorkflowRunMode = z.infer<typeof workflowRunModeSchema>;
export const workflowImplementationModeSchema = z.enum(['standard', 'unified']);
export type WorkflowImplementationMode = z.infer<typeof workflowImplementationModeSchema>;
export const activeWorkflowStatuses = ['planning', 'awaiting_approval', 'implementing', 'reviewing', 'fixing'] as const;
export type WorkflowRunStatus = typeof activeWorkflowStatuses[number] | 'completed' | 'halted' | 'failed' | 'cancelled';
export type WorkflowHaltReason =
  'contract_conflict' | 'repeated_error' | 'max_rounds_exceeded' | 'merge_conflict' | 'user_rejected' | 'revision_limit' | 'route_blocked' |
  'review_workspace_changed' | 'review_not_passed' | 'plan_changed' | 'model_route_changed' | 'budget_exhausted';

export const workflowModelBindingSchema = z.strictObject({
  source: z.enum(['native', 'creaone']),
  modelId: z.string().trim().max(256),
  connectionId: id.optional(),
  connectionRevision: label.optional(),
  protocol: agentModelProtocolSchema.optional(),
  upstreamProtocol: agentModelProtocolSchema.optional(),
  baseUrl: baseUrl.optional(),
  authMode: agentModelAuthModeSchema.optional(),
  providerId: id.optional(),
  providerName: label.optional(),
  connectionName: label.optional(),
});
export type WorkflowModelBinding = z.infer<typeof workflowModelBindingSchema>;

const orchestrationRoleConfigSchema = z.strictObject({
  harnessId: z.string().trim().min(1).max(128), modelId: harnessDefaultModel, extraPrompt: z.string().max(4000),
  modelSource: orchestrationModelSourceSchema.optional(),
  sharedConnectionId: z.union([id, z.literal('')]).optional(),
  /** 仅由运行计划快照写入，记录已解析的实际模型来源和连接版本。 */
  modelBinding: workflowModelBindingSchema.optional(),
  reasoning: reasoningLevelSchema.optional(),
});
export type OrchestrationRoleConfig = z.infer<typeof orchestrationRoleConfigSchema>;

/** 引擎池选择策略：自动使用全部已就绪引擎，或严格按手动列表（允许为空）。 */
export const autonomousHarnessPolicySchema = z.enum(['auto_all', 'manual']);
export type AutonomousHarnessPolicy = z.infer<typeof autonomousHarnessPolicySchema>;
export const autonomousCollaborationConfigSchema = z.strictObject({
  defaultMode: collaborationModeSchema.default('auto'),
  /** 显式区分「自动使用全部已就绪引擎」与「手动选择（允许为空，空时降级为单 Agent）」。 */
  harnessPolicy: autonomousHarnessPolicySchema.default('auto_all'),
  /** 仅在 harnessPolicy === 'manual' 时生效；空数组表示未选择任何引擎，不会反向启用全部引擎。 */
  enabledHarnesses: z.array(z.string().trim().min(1).max(128)).max(16).default([]),
  /** 仅作用于普通聊天自主协同的最大并发数（Worker 与内置子代理共用），不影响固定编排与自由 DAG。 */
  maxConcurrency: z.number().int().min(1).max(4).default(4),
  /** 编码工作区写入任务默认启用独立 Worktree。 */
  preferWorktreeForWrites: z.boolean().default(true),
});
export type AutonomousCollaborationConfig = z.infer<typeof autonomousCollaborationConfigSchema>;
/**
 * 轮次级冻结快照：在消息受理/入队瞬间持久化，运行期间修改设置不影响本轮与已排队任务。
 * 由服务端生成，不从客户端请求体读取。
 */
export const autonomousTurnSnapshotSchema = z.strictObject({
  mode: collaborationModeSchema,
  harnessPolicy: autonomousHarnessPolicySchema,
  enabledHarnesses: z.array(z.string().trim().min(1).max(128)).max(16),
  maxConcurrency: z.number().int().min(1).max(4),
  preferWorktreeForWrites: z.boolean(),
  frozenAt: z.string().min(1),
});
export type AutonomousTurnSnapshot = z.infer<typeof autonomousTurnSnapshotSchema>;

export const orchestrationProfileSchema = z.strictObject({
  presetId: z.string().trim().min(1).max(128),
  implementationMode: workflowImplementationModeSchema.optional(),
  roles: z.record(orchestrationRoleIdSchema, orchestrationRoleConfigSchema),
  requirePlanApproval: z.boolean(),
  useWorktreeForParallel: z.boolean(),
  /** 旧版历史字段：只保留旧记录读写兼容，不再限制或决定审测轮次。 */
  maxReviewRounds: z.number().int().optional(),
  haltOnContractConflict: z.boolean(),
  haltOnRepeatedError: z.boolean(),
  injectIntoMasterPrompt: z.boolean(),
  /** 普通聊天自主协同配置；旧数据缺省时由服务端填充默认值。 */
  autonomous: autonomousCollaborationConfigSchema.optional(),
});
export type OrchestrationProfile = z.infer<typeof orchestrationProfileSchema>;
export const orchestrationProfilePatchSchema = orchestrationProfileSchema.partial().extend({
  roles: z.partialRecord(orchestrationRoleIdSchema, orchestrationRoleConfigSchema.omit({ modelBinding: true }).partial()).optional(),
  // 嵌套配置允许只改一部分字段，服务端与已保存值合并。
  autonomous: autonomousCollaborationConfigSchema.partial().optional(),
});
export type OrchestrationProfilePatch = z.infer<typeof orchestrationProfilePatchSchema>;
export interface OrchestrationPreset {
  id: string;
  name: string;
  description: string;
  implementationMode?: WorkflowImplementationMode;
  roles: Record<OrchestrationRoleId, {
    harnessId: HarnessId; modelId?: string; modelSource?: OrchestrationModelSource; sharedConnectionId?: string;
  }>;
}

export const workflowGraphNodeTypeSchema = z.enum(['role', 'gate', 'merge']);
export const workflowGraphPermissionSchema = z.enum(['read_only', 'worktree_write', 'approval', 'checkpoint']);
export const workflowGraphEdgeKindSchema = z.enum(['normal', 'loop']);
export type WorkflowGraphNodeType = z.infer<typeof workflowGraphNodeTypeSchema>;
export type WorkflowGraphPermission = z.infer<typeof workflowGraphPermissionSchema>;
export type WorkflowGraphEdgeKind = z.infer<typeof workflowGraphEdgeKindSchema>;

export const workflowGraphNodeSchema = z.strictObject({
  id: z.string().min(1), type: workflowGraphNodeTypeSchema,
  role: orchestrationRoleIdSchema.or(z.enum(['custom', 'gate', 'merge', 'delivery'])),
  title: z.string(), icon: z.string(), x: z.number(), y: z.number(),
  harnessId: orchestrationRoleConfigSchema.shape.harnessId, modelId: harnessDefaultModel,
  modelSource: orchestrationRoleConfigSchema.shape.modelSource,
  sharedConnectionId: orchestrationRoleConfigSchema.shape.sharedConnectionId,
  permission: workflowGraphPermissionSchema, worktreeGroup: z.boolean().optional(),
  prompt: orchestrationRoleConfigSchema.shape.extraPrompt.optional(), requireApproval: z.boolean().optional(),
  reasoning: reasoningLevelSchema.optional(),
  invariant: z.string().optional(),
  onFail: z.literal('block').or(z.templateLiteral(['loop-to:', z.string().min(1)])).optional(),
  /** 旧版历史字段：保留旧图事实，不再写入新规则或限制执行。 */
  maxRounds: orchestrationProfileSchema.shape.maxReviewRounds.optional(),
});
export type WorkflowGraphNode = z.infer<typeof workflowGraphNodeSchema>;

export const workflowGraphEdgeSchema = z.strictObject({
  id: z.string().min(1), from: z.string().min(1), to: z.string().min(1), kind: workflowGraphEdgeKindSchema, label: z.string(),
});
export type WorkflowGraphEdge = z.infer<typeof workflowGraphEdgeSchema>;

export const workflowGraphRecordSchema = z.strictObject({
  execution: z.strictObject({
    /** 旧版遗留字段：只保留历史读写兼容，不再作为修订次数上限。 */
    maxRevisions: z.number().int().min(0).max(5).optional(),
    implementationMode: workflowImplementationModeSchema.optional(),
  }).optional(),
  id: z.string().min(1), name: z.string().trim().min(1).max(120), description: z.string().max(500),
  builtin: z.boolean(), presetId: z.string().optional(), updatedAt: z.string(),
  nodes: z.array(workflowGraphNodeSchema).min(1).max(32), edges: z.array(workflowGraphEdgeSchema),
});
export type WorkflowGraphRecord = z.infer<typeof workflowGraphRecordSchema>;

export const workflowGraphsStateSchema = z.strictObject({
  activeGraphId: z.string().min(1), graphs: z.array(workflowGraphRecordSchema),
});
export type WorkflowGraphsState = z.infer<typeof workflowGraphsStateSchema>;

export const createWorkflowGraphSchema = workflowGraphRecordSchema.pick({ execution: true, name: true, description: true, nodes: true, edges: true })
  .partial({ description: true, nodes: true, edges: true }).extend({
    sourceGraphId: workflowGraphRecordSchema.shape.id.optional(), activate: z.boolean().optional(),
  });
export const updateWorkflowGraphSchema = createWorkflowGraphSchema.omit({ sourceGraphId: true }).partial();
export type CreateWorkflowGraphInput = z.infer<typeof createWorkflowGraphSchema>;
export type UpdateWorkflowGraphInput = z.infer<typeof updateWorkflowGraphSchema>;

export interface OrchestrationPreflightRole {
  role: OrchestrationRoleId;
  harnessId: HarnessId;
  modelId: string;
  modelSource?: 'native' | 'creaone';
  sharedConnectionId?: string;
  providerName?: string;
  connectionName?: string;
  protocol?: AgentModelProtocol;
  verificationState?: 'ready' | 'native_unverified' | 'blocked';
  warning?: string | null;
  available: boolean;
  authenticated: boolean;
  name: string;
  reason: string | null;
}
export interface OrchestrationPreflightResult {
  ok: boolean;
  resolvedRoles: Record<OrchestrationRoleId, OrchestrationPreflightRole>;
  missing: Array<{ role: OrchestrationRoleId; harnessId: HarnessId; name: string; reason: string }>;
}

export const orchestrationPreflightSchema = z.strictObject({
  mode: workflowRunModeSchema.optional(),
  roleOverrides: z.partialRecord(orchestrationRoleIdSchema,
    orchestrationRoleConfigSchema.pick({ harnessId: true, modelId: true, modelSource: true, sharedConnectionId: true }).partial()).optional(),
});
export type OrchestrationPreflightInput = z.infer<typeof orchestrationPreflightSchema>;
export const attachmentIdPattern = /^[a-f0-9]{24}$/u;
export const maxAttachmentFileBytes = 20 * 1024 * 1024;
export const maxMessageAttachments = 12;
const attachmentId = z.string().regex(attachmentIdPattern);
const attachmentPath = z.string().min(1).max(4096).refine(path => Boolean(path.trim()) && !path.includes('\0'));
export const attachmentInputSchema = z.union([
  z.strictObject({ kind: z.literal('image'), id: attachmentId }),
  z.strictObject({ kind: z.literal('file'), id: attachmentId }),
  z.strictObject({ kind: z.literal('file'), path: attachmentPath }),
]);
export type AttachmentKind = 'image' | 'file';
export type AttachmentInput = z.infer<typeof attachmentInputSchema>;
export const attachmentCheckSchema = z.strictObject({
  attachments: z.array(attachmentInputSchema).max(maxMessageAttachments),
  harnessId: z.string().trim().min(1).max(128).optional(),
});
export interface AttachmentCheckResult {
  available: AttachmentInput[];
  unavailable: AttachmentInput[];
}

export interface AttachmentMeta {
  id: string;
  kind: AttachmentKind;
  name: string;
  mime: string;
  size: number;
  width?: number;
  height?: number;
  path?: string;
}

export interface DraftAttachment extends AttachmentMeta {
  previewUrl?: string;
  status: 'ready' | 'uploading' | 'failed';
  error?: string;
}

export const workflowStartSchema = orchestrationPreflightSchema.extend({
  prompt: z.string().trim().min(1).max(24_000), fallbackUnavailableToNative: z.boolean().optional(),
  attachments: z.array(attachmentInputSchema).max(maxMessageAttachments).optional(),
});
export type WorkflowStartInput = z.infer<typeof workflowStartSchema>;
export const workflowApproveSchema = z.strictObject({
  decision: z.enum(['approve', 'revise', 'reject']), feedback: z.string().trim().max(8000).optional(),
  /** 仅在本次计划批准后有效；绑定当前运行与实际 Worktree，不随重启恢复继承。 */
  validationActions: z.array(projectActionIdSchema).max(5)
    .refine(actions => new Set(actions).size === actions.length, '验证动作不能重复').optional(),
});
export type WorkflowApproveInput = z.infer<typeof workflowApproveSchema>;
/** 单独重跑某阶段的覆盖设置（支持显式跨来源/跨厂商切换引擎、模型、连接与思考等级） */
export const workflowRetryStageSchema = z.strictObject({
  harnessId: id.optional(),
  modelId: z.string().trim().max(256).optional(),
  modelSource: orchestrationModelSourceSchema.optional(),
  sharedConnectionId: z.union([id, z.literal('')]).optional(),
  reasoning: reasoningLevelSchema.optional(),
  confirmRouteChange: z.boolean().optional(),
});
export type WorkflowRetryStageInput = z.infer<typeof workflowRetryStageSchema>;
/** 单独重跑某阶段的结果：运行保持重跑前的终态与失败原因；retryError 是这次重跑自身的失败原因，成功时为 null。 */
export interface WorkflowRetryStageResult {
  run: WorkflowRun;
  retryError: string | null;
}
/** 旧客户端兼容字段：继续流水线时忽略，不再提高或设置审测轮次上限。 */
export const workflowContinueSchema = z.strictObject({
  extraRounds: z.number().int().min(0).max(10).optional(),
});
export type WorkflowContinueInput = z.infer<typeof workflowContinueSchema>;

export type WorkflowReviewIssueImpact = 'style' | 'behavior' | 'contract' | 'unknown';
export interface WorkflowReviewIssue {
  sourceNodeId?: string;
  sourceTitle?: string;
  id: string;
  severity: 'blocker' | 'major' | 'minor';
  owner: 'frontend' | 'backend' | 'contract';
  /** 问题影响面；旧记录缺失时按未知处理，沿真实实现依赖保守扩大返工范围。 */
  impact?: WorkflowReviewIssueImpact;
  file?: string;
  /** 问题所在行号（从 1 开始）；审测没有给出时缺省。 */
  line?: number;
  /** 审测引用的代码、日志或测试输出片段，用来核对问题是否属实。 */
  evidence?: string;
  summary: string;
  suggestion?: string;
}
export interface WorkflowReviewRound {
  round: number;
  /** 生成该结论时的计划版本；规划更新后旧审测不得继续作为交付依据。 */
  planVersion?: number;
  passed: boolean;
  summary: string;
  issues: WorkflowReviewIssue[];
  /** 审测对未完成必要角色的明确复核结论；没有逐项结论时不得直接交付。 */
  roleReviews?: Array<{
    role: 'frontend' | 'backend';
    decision: 'change_required' | 'no_change_required';
    reason: string;
  }>;
  rawOutput?: string;
  workspaceFingerprint?: WorkflowWorkspaceFingerprint;
  /** 本轮审测前后工作区稳定性核验；无法确认时不得进入可交付结论。 */
  workspaceVerification?: WorkflowWorkspaceVerification;
  finishedAt: string;
}
/** 被同一逻辑轮次的手动重跑或实现变更替代的审测尝试。 */
export interface WorkflowReviewAttempt extends WorkflowReviewRound {
  attempt: number;
  archivedAt: string;
  reason: string;
}
export interface WorkflowStageReviewResult {
  passed: boolean;
  summary: string;
  issues: WorkflowReviewIssue[];
}
export interface WorkflowValidationResult {
  actionId: ProjectActionId;
  status: ProjectActionStatus;
  summary: string;
  exitCode?: number | null;
  /** 验证命令启动前的完整工作区内容摘要，用来绑定实际被测内容。 */
  testedContentDigest?: string;
  /** Worker 结束写文件时的工作区内容摘要；与测试摘要不一致时结论立即过期。 */
  finalContentDigest?: string;
  /**
   * 两个摘要覆盖的范围：workspace 是整个主工作区，可与审测记录的工作区摘要对应到交付内容；
   * worktree 是隔离工作树，changed-files 只覆盖本次改动文件。旧记录没有此字段，不做跨阶段对应。
   */
  contentScope?: 'workspace' | 'worktree' | 'changed-files';
  /** 实际执行的命令预览与解析到的测试统计；命令本身已脱敏。 */
  commandPreview?: string;
  testStats?: { run: number; failures: number; errors: number; skipped: number };
  executedAt: string;
  recordedAt: string;
  callId?: string;
}
export interface WorkflowWorkspaceFingerprint {
  digest: string;
  files: number;
  bytes: number;
}
export interface WorkflowWorkspaceVerification {
  status: 'consistent' | 'changed' | 'unverified';
  scope: 'workspace' | 'git-baseline' | 'changed-files' | 'none';
  files: number;
  bytes: number;
  reason?: string;
}
export type WorkflowRecoveryAction = 'plan' | 'approval' | 'implement' | 'fix' | 'review' | 'settle';
export type WorkflowRecoveryDecision = 'reused' | 'rerun' | 'approval';
export type WorkflowRecoveryOutcome = 'completed' | 'halted' | 'failed' | 'cancelled' | 'interrupted';
export interface WorkflowRecoveryCheck {
  id: string;
  kind: 'plan' | 'approval' | 'implement' | 'fix' | 'review';
  label: string;
  decision: WorkflowRecoveryDecision;
  detail: string;
}
/** 一次恢复操作的持久化决策记录，供运行抽屉和导出核对复用、重跑与重新审批的原因。 */
export interface WorkflowRecoveryRecord {
  id: string;
  startedAt: string;
  finishedAt?: string;
  sourcePhase: string;
  sourcePhaseLabel: string;
  action: WorkflowRecoveryAction;
  actionLabel: string;
  summary: string;
  warnings: string[];
  checks: WorkflowRecoveryCheck[];
  outcome?: WorkflowRecoveryOutcome;
}
export interface WorkflowFileFingerprint {
  filePath: string;
  state: 'file' | 'missing';
  size?: number;
  sha256?: string;
}
export type WorkflowTraceLane = 'input' | 'model' | 'tool';
export type WorkflowOperationKind = 'install' | 'build' | 'test' | 'other' | 'unknown';
export type WorkflowApprovalOutcome = 'auto_allow' | 'auto_deny' | 'guided' | 'manual_allow' | 'manual_reject';
export interface WorkflowApprovalAudit {
  applicant: string;
  workerTaskId: string;
  toolName: string;
  outcome: WorkflowApprovalOutcome;
  reason: string;
  riskLevel?: 'L2' | 'L3';
}
export interface WorkflowTraceEntry {
  id: string;
  lane: WorkflowTraceLane;
  title: string;
  status: 'running' | 'ok' | 'error';
  startedAt: string;
  finishedAt?: string;
  durationMs: number;
  payload?: string;
  /** Worker 根据真实工具参数保存的操作类型；历史记录或信息不足时缺省为未知。 */
  operationKind?: WorkflowOperationKind;
  /** 失败工具的脱敏摘要，供界面直接展示，不包含原始参数或完整日志。 */
  errorSummary?: string;
  /** 仅审批决策写入；用于运行汇总，不包含命令正文或凭据。 */
  approvalAudit?: WorkflowApprovalAudit;
}
export interface WorkflowStageFileDiff {
  filePath: string;
  additions: number;
  deletions: number;
  diffText?: string;
}
export interface WorkflowStageReuseDependency {
  stageId: string;
  productDigest: string;
}
/**
 * 可核对的阶段复用依据。摘要只包含任务输入、计划/契约版本和上游产物版本，
 * 不保存新的正文副本。旧阶段缺少该字段时不得被当成已验证结果跳过。
 */
export interface WorkflowStageReuseEvidence {
  version: 1;
  inputDigest: string;
  /** 恢复时可由当前计划、角色要求和附件重新计算的输入摘要；旧记录缺此项时保守重跑。 */
  inputContextDigest?: string;
  contractDigest: string;
  upstream: WorkflowStageReuseDependency[];
  productDigest: string;
  capturedAt: string;
}
export interface WorkflowStageHandoff {
  task: string;
  contract: string;
  writeScope: string;
  verificationCommands: string[];
}
export type WorkflowFailureCategory =
  'model_mismatch' | 'auth' | 'connection_missing' | 'protocol_incompatible' | 'route_changed' |
  'budget_exhausted' | 'rate_limited' | 'insufficient_balance' | 'other';
export interface WorkflowStageRecord {
  lastActivityAt?: string;
  /** 所属执行尝试；取消与恢复按该标识隔离旧尝试留下的阶段。 */
  attemptId?: string;
  trigger?: string;
  reviewPassed?: boolean;
  reviewInvalidated?: boolean;
  /** 生成该审测阶段结果时实际核验的工作区范围。 */
  reviewWorkspaceVerification?: WorkflowWorkspaceVerification;
  /** 本阶段真实执行过的项目验证动作；交付门禁只采信当前候选阶段中的最新结果。 */
  validationResults?: WorkflowValidationResult[];
  id: string;
  phase: 'planning' | 'implementing' | 'reviewing' | 'fixing';
  role: OrchestrationRoleId;
  round: number;
  harnessId: HarnessId;
  modelId: string;
  /** 阶段实际使用的脱敏模型来源与厂商/连接展示身份（不含 API Key 或 relay token）。 */
  modelSource?: 'native' | 'creaone';
  sharedConnectionId?: string;
  providerName?: string;
  connectionName?: string;
  protocol?: AgentModelProtocol;
  failureCategory?: WorkflowFailureCategory;
  taskId?: string;
  status: 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';
  summary: string;
  /** 阶段进入调度队列的真实时间，用于拆分等待并发名额与实际执行耗时。 */
  queuedAt?: string;
  startedAt?: string;
  finishedAt?: string;
  nodeId?: string;
  output?: string;
  traces?: WorkflowTraceEntry[];
  files?: WorkflowStageFileDiff[];
  changeApplied?: boolean;
  /** 改动来源阶段终态：即使阶段失败、暂停或取消，仍记录真实已落盘或保留的工作树改动证据。 */
  changeSource?: 'completed' | 'failed' | 'paused' | 'cancelled';
  fileFingerprints?: WorkflowFileFingerprint[];
  /** 本次派发实际接收的任务、契约、修改范围与获批验证命令。 */
  handoff?: WorkflowStageHandoff;
  /** 完成时冻结的输入与产物版本；恢复复用和定向返工共同核对这份依据。 */
  reuseEvidence?: WorkflowStageReuseEvidence;
  /** 被更新的上游、契约或返工结果替代后，旧尝试仍保留但不得再复用或放行。 */
  invalidatedAt?: string;
  invalidatedReason?: string;
  invalidatedByRound?: number;
  /** 试改送审时间：晚于它的审测与验证才对应当前候选。 */
  draftSubmittedAt?: string;
  reviewResult?: WorkflowStageReviewResult;
  reviewWorkspaceFingerprint?: WorkflowWorkspaceFingerprint;
}
export interface WorkflowAttachmentRef {
  source: 'uploaded' | 'workspace';
  kind: 'image' | 'file';
  name: string;
  mime: string;
  size: number;
  sha256: string;
  /** 上传附件的会话内标识；工作区附件使用 path。 */
  id?: string;
  path?: string;
}
export interface WorkflowRun {
  id: string;
  sessionId: string;
  workspaceId: string;
  turnId: string;
  mode: WorkflowRunMode;
  prompt: string;
  status: WorkflowRunStatus;
  currentPhase: string;
  round: number;
  maxRounds: number;
  profileSnapshot: OrchestrationProfile;
  specMd: string;
  tasksMd: string;
  reviews: WorkflowReviewRound[];
  /** 被重跑或作废的历史审测尝试，不参与当前交付判断，但保留给诊断与导出。 */
  reviewAttempts?: WorkflowReviewAttempt[];
  /** 每次重新生成或修改规划都会递增。 */
  planVersion?: number;
  /** 当前计划的批准凭证；规划内容变化后由后端清除。 */
  planApproval?: WorkflowPlanApproval | null;
  stages: WorkflowStageRecord[];
  finalReportMd: string;
  haltReason: WorkflowHaltReason | null;
  checkpointIds: string[];
  errorMessage: string | null;
  /** 创建运行时固化的附件引用；恢复、继续和重跑都重新核对同一内容。 */
  attachments?: WorkflowAttachmentRef[];
  createdAt: string;
  updatedAt: string;
  graphSnapshot?: WorkflowGraphRecord;
  activeEdgeIds?: string[];
  loopTriggered?: boolean;
  /** Worktree 合并是独立的后端状态，不能由节点就绪数或首个 Checkpoint 推断。 */
  mergeState?: 'idle' | 'merging' | 'completed' | 'conflict' | 'failed';
  mergeCompleted?: number;
  mergeTotal?: number;
  /** 由真实合并事件记录，供节点详情独立展示合并耗时，不与 Worker 执行时间相加。 */
  mergeStartedAt?: string;
  mergeFinishedAt?: string;
  /** 由审批门禁事件记录；没有数据的历史运行保持缺省。 */
  approvalWaitStartedAt?: string;
  approvalWaitFinishedAt?: string;
  recoveryRecords?: WorkflowRecoveryRecord[];
  /** 每次持久化更新递增；实时增量据此发现断档并回源完整快照。 */
  revision?: number;
}

export interface WorkflowPlanApproval {
  version: number;
  digest: string;
  approvedAt: string;
  /** 批准计划时选定的必需验收动作；执行授权仍只绑定当前执行实例，不随恢复继承。 */
  validationActions?: ProjectActionId[];
}

export type PreviewResource =
  | { kind: 'attachment'; attachmentId: string }
  | { kind: 'deliverable'; path: string; revision: string }
  | { kind: 'external_deliverable'; grantId: string; revision: string };

export interface PreviewTicketResult {
  url: string;
  expiresAt: string;
}

export const previewTicketsSchema = z.strictObject({
  resources: z.array(z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('attachment'), attachmentId: z.string().min(1).max(128) }),
    z.strictObject({ kind: z.literal('deliverable'), path: z.string().min(1).max(4096), revision: z.string().min(1).max(512) }),
    z.strictObject({ kind: z.literal('external_deliverable'), grantId: z.string().min(1).max(256), revision: z.string().min(1).max(512) }),
  ])).min(1).max(64),
});

/** 设置或清除单模型上下文窗口覆盖（tokens=0 清空恢复自动解析） */
export const setModelContextWindowSchema = z.strictObject({
  providerId: id, modelId: label, tokens: z.number().int().min(0).max(MAX_CONTEXT_WINDOW_TOKENS),
});

/** 更新单模型统一规格覆盖、锁定、自定义名称或隐藏状态 */
export const updateModelSpecSchema = z.strictObject({
  modelId: label,
  connectionId: id.optional(),
  reset: z.boolean().optional(),
  totalContextWindow: z.number().int().min(0).max(MAX_CONTEXT_WINDOW_TOKENS).nullable().optional(),
  maxInputTokens: z.number().int().min(0).max(MAX_CONTEXT_WINDOW_TOKENS).nullable().optional(),
  maxOutputTokens: z.number().int().min(0).max(MAX_CONTEXT_WINDOW_TOKENS).nullable().optional(),
  supportsVision: z.boolean().nullable().optional(),
  supportsTools: z.boolean().nullable().optional(),
  supportsStructuredOutput: z.boolean().nullable().optional(),
  supportsReasoning: z.boolean().nullable().optional(),
  reasoningLevels: z.array(z.enum(['low', 'medium', 'high'])).max(3).nullable().optional(),
  lockedFields: z.array(z.string().min(1).max(64)).max(32).optional(),
  hidden: z.boolean().optional(),
  customName: z.string().trim().max(128).nullable().optional(),
});

const pricingTierSchema = z.strictObject({
  minInputTokens: z.number().int().min(0).max(MAX_CONTEXT_WINDOW_TOKENS),
  maxInputTokens: z.number().int().min(0).max(MAX_CONTEXT_WINDOW_TOKENS).nullable().optional(),
  inputPerMillion: z.number().finite().min(0).max(1_000_000),
  outputPerMillion: z.number().finite().min(0).max(1_000_000),
  cacheReadPerMillion: z.number().finite().min(0).max(1_000_000).optional(),
  cacheWritePerMillion: z.number().finite().min(0).max(1_000_000).optional(),
  cacheWriteIncludedInInput: z.boolean().optional(),
});

/** 更新单模型价格配置（reset=true 恢复自动识别） */
export const updateModelPricingSchema = z.strictObject({
  modelId: label,
  connectionId: id.optional(),
  reset: z.boolean().optional(),
  currency: z.string().trim().min(1).max(16).optional(),
  billingMode: z.enum(['payg', 'free', 'subscription', 'prepaid', 'unknown']).optional(),
  inputPerMillion: z.number().finite().min(0).max(1_000_000).nullable().optional(),
  outputPerMillion: z.number().finite().min(0).max(1_000_000).nullable().optional(),
  cacheReadPerMillion: z.number().finite().min(0).max(1_000_000).nullable().optional(),
  cacheWritePerMillion: z.number().finite().min(0).max(1_000_000).nullable().optional(),
  cacheWriteIncludedInInput: z.boolean().optional(),
  tiers: z.array(pricingTierSchema).max(16).nullable().optional(),
  effectiveFrom: z.string().trim().max(64).optional(),
  locked: z.boolean().optional(),
  note: z.string().trim().max(256).optional(),
});

/** 确认并事务应用模型同步差异 */
export const applyModelSyncSchema = z.strictObject({
  addModelIds: z.array(label).max(500).default([]),
  restoreHiddenIds: z.array(label).max(500).default([]),
  markUnavailableIds: z.array(label).max(500).default([]),
  removeModelIds: z.array(label).max(500).default([]),
  applySpecUpdates: z.boolean().default(true),
  expectedEpoch: z.number().int().min(0).optional(),
  discoveredModels: z.array(z.object({
    id: label,
    displayName: z.string().max(256).optional(),
    metadata: z.record(z.string(), z.unknown()).optional(),
  })).max(2000).optional(),
});

export type UpdateModelSpecInput = z.infer<typeof updateModelSpecSchema>;
export type UpdateModelPricingInput = z.infer<typeof updateModelPricingSchema>;
export type ApplyModelSyncInput = z.infer<typeof applyModelSyncSchema>;

export const utilityModelTargetSchema = z.strictObject({
  providerId: id,
  modelId: label,
  connectionId: id.optional(),
});

/** 电脑操作能力的全局配置；默认关闭，关闭时不注册工具、不启动 helper、不采集屏幕。 */
export const computerUseConfigSchema = z.object({
  enabled: z.boolean(),
  configVersion: z.union([z.literal(1), z.literal(2)]).optional(),
  stagePolicy: z.enum(['adaptive', 'legacy']).optional(),
  stage: z.enum(['m1', 'm2', 'm3']),
  migratedFromStage: z.enum(['m1', 'm2', 'm3']).optional(),
  visionModel: utilityModelTargetSchema.nullable(),
  sessionImageProjection: z.boolean(),
  externalImageProjection: z.boolean(),
  visionServiceAllowed: z.boolean(),
}).strict();
export const computerUseConfigPatchSchema = computerUseConfigSchema.partial().strict()
  .refine(patch => Object.values(patch).some(value => value !== undefined), '至少提供一项配置');
export const computerUseStopSchema = z.object({ sessionId: id.optional() }).strict();
export const computerUseRefreshPermissionsSchema = z.object({
  restartHelper: z.boolean().optional(),
  sessionId: id.optional(),
}).strict();
export const computerUseHandoffResolveSchema = z.object({ action: handoffAction }).strict();

const movePath = z.string().min(1).max(4096);
const moveDigest = z.string().regex(/^[a-f0-9]{64}$/u);
/** 可按任务加载的工具组：都是 CreaOne 自己提供的可选插件；编码基础属于核心能力，不在此列。 */
export const toolGroupIds = ['work-browser', 'office-suite', 'review-triage-kit'] as const;
export const toolGroupIdSchema = z.enum(toolGroupIds);
export type ToolGroupId = z.infer<typeof toolGroupIdSchema>;

/** 普通消息输入；停止当前轮并发送复用同一组字段，再在运行时收窄为纯文本。 */
const messageInput = z.object({
  content: z.string().max(1_000_000), scene: scene.optional(), permissionMode: permissionModeSchema.optional(),
  /** 只用于拒绝与界面所示绑定不一致的请求，不参与授权。 */
  expectedBot: z.object({
    sessionId: id, botId: id, permissionCap: z.enum(['read_only', 'standard']),
  }).optional(),
  /** 回复引用的稳定消息 ID；仅允许引用同一会话内的可读消息。 */
  replyToMessageId: id.optional(),
  /** 用户显式要求开启新逻辑任务时传入；未传入时按持久化锚点决定是否继承原任务预算。 */
  newTask: z.boolean().optional(),
  /** 显式续接指定逻辑任务 ID（例如从编排或暂停任务恢复）。 */
  logicalTaskId: id.optional(),
  providerId: id.optional(), modelId: label.optional(), harnessId: id.optional(),
  modelSource: sessionModelSourceSchema.optional(),
  skillIds: z.array(id).max(64).optional(),
  /** 本次任务按需加载的工具组，只对这一轮生效；不改变全局插件开关，也不放宽审批。 */
  toolGroups: z.array(toolGroupIdSchema).max(toolGroupIds.length).optional(),
  reasoning: reasoningLevelSchema.optional(),
  /** 本条消息的协同模式；缺省时用设置中的默认模式。服务端在受理/入队瞬间冻结为 autonomousSnapshot。 */
  collaborationMode: collaborationModeSchema.optional(),
  attachments: z.array(attachmentInputSchema).max(maxMessageAttachments).optional(),
  /** @deprecated Use attachments. */
  attachedFiles: z.array(attachmentPath).max(32).optional(),
});
export interface MessageReplyReference {
  messageId: string;
  role: Role;
  excerpt: string;
  createdAt?: string;
}
export const schemas = {
  versionStorage: z.strictObject({
    keep: z.number().int().min(0).max(1000).optional(),
    days: z.number().int().min(0).max(3650).optional(),
    scope: z.enum(['session', 'all']).default('session'),
    quotaBytes: z.number().int().min(0).max(1024 ** 4).optional(),
    selection: z.array(z.strictObject({
      sessionId: id,
      path: z.string().min(1).max(4096),
    })).max(1000).optional(),
    schedule: z.strictObject({
      enabled: z.boolean(),
      intervalHours: z.number().int().min(1).max(720),
      mode: z.enum(['interval', 'daily']).optional(),
      dailyTime: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/u).optional(),
      timeZone: z.string().trim().min(1).max(100).optional(),
      quotaOnly: z.boolean(),
      notify: z.boolean(),
    }).optional(),
    runTrigger: z.enum(['manual', 'schedule', 'retry']).optional(),
    scheduledFor: z.string().max(64).optional(),
    action: z.enum(['preview', 'save', 'clean', 'schedule', 'run']).default('preview'),
    plan: z.string().regex(/^[a-f0-9]{64}$/u).optional(),
  }),
  versionReminderRecord: z.strictObject({
    signature: z.string().regex(/^[a-f0-9]{64}$/u),
    channel: z.enum(['in-app', 'system']),
  }),
  storageDelete: z.strictObject({
    area: z.enum(['attachments', 'exports']),
    path: z.string().min(1).max(4096),
    expectedBytes: z.number().int().min(0).max(1024 ** 4),
    expectedModifiedAt: z.string().max(64),
  }),
  storageDeleteBatch: z.strictObject({
    items: z.array(z.strictObject({
      area: z.enum(['attachments', 'exports']),
      path: z.string().min(1).max(4096),
      expectedBytes: z.number().int().min(0).max(1024 ** 4),
      expectedModifiedAt: z.string().max(64),
    })).min(1).max(100),
  }),
  storageRetention: z.strictObject({
    action: z.enum(['preview', 'save', 'run']).default('preview'),
    policy: z.strictObject({
      attachments: z.strictObject({
        enabled: z.boolean(),
        maxAgeDays: z.number().int().min(0).max(3650),
        maxBytes: z.number().int().min(0).max(1024 ** 4),
      }),
      exports: z.strictObject({
        enabled: z.boolean(),
        maxAgeDays: z.number().int().min(0).max(3650),
        maxBytes: z.number().int().min(0).max(1024 ** 4),
      }),
      autoEnabled: z.boolean(),
      intervalHours: z.number().int().min(1).max(720),
      totalMaxBytes: z.number().int().min(0).max(1024 ** 4).default(0),
    }).optional(),
    plan: z.string().regex(/^[a-f0-9]{64}$/u).optional(),
    trigger: z.enum(['manual', 'schedule', 'retry']).optional(),
  }),
  versionMove: z.union([
    z.strictObject({
      path: movePath, destination: movePath.optional(),
      action: z.enum(['search', 'check', 'link', 'unlink']),
      digest: moveDigest.optional(),
    }),
    z.strictObject({ action: z.literal('scan'), paths: z.array(movePath).min(1).max(20) }),
    z.strictObject({ action: z.literal('linkBatch'), links: z.array(z.strictObject({
      path: movePath, destination: movePath, plan: moveDigest,
    })).min(1).max(20) }),
  ]),
  versionFile: z.strictObject({
    path: z.string().min(1).max(4096), version: id, base: id.optional(),
    sheet: z.string().min(1).max(128).optional(),
    page: z.number().int().min(0).max(10_000).optional(),
    pageSize: z.number().int().min(1).max(100).optional(),
  }),
  versionCopyDiff: z.strictObject({
    path: z.string().min(1).max(4096), version: id, base: id.optional(),
    currentHash: z.string().regex(/^[a-f0-9]{64}$/u),
    versionHash: z.string().regex(/^[a-f0-9]{64}$/u),
    sheet: z.string().min(1).max(128).optional(),
    query: z.string().max(200).optional(),
    fields: z.array(z.enum(['address', 'before', 'after'])).max(3).optional(),
    kinds: z.array(z.enum(['changed', 'added', 'removed'])).max(3).optional(),
  }),
  createVersion: z.strictObject({
    path: z.string().min(1).max(4096), version: id, destination: z.string().trim().min(1).max(4096).optional(),
    versionHash: z.string().regex(/^[0-9a-f]{64}$/u),
  }),
  restoreVersion: z.strictObject({
    path: z.string().min(1).max(4096), version: id,
    currentHash: z.string().regex(/^[0-9a-f]{64}$/u), versionHash: z.string().regex(/^[0-9a-f]{64}$/u),
  }),
  recoverWrite: z.strictObject({
    decision: z.enum(['apply', 'keep']),
    observedHash: z.string().regex(/^(?:[0-9a-f]{64})?$/u).nullable(),
  }),
  reviewEdit: z.discriminatedUnion('op', [
    z.object({ op: z.literal('set'), checklistId: id, itemId: id, done: z.boolean() }),
    z.object({ op: z.literal('add'), checklistId: id.nullable(), ...checklistItem.pick({ text: true, level: true }).shape }),
  ]),
  workspace: z.object({ name: label, kind, rootPath: z.string().min(1).optional() }),
  workspaceOrder: z.strictObject({
    ids: z.array(id).min(1).max(1000).refine(
      ids => new Set(ids).size === ids.length,
      '工作空间排序不能包含重复项',
    ),
  }),
  session: z.object({
    workspaceId: id, scene: scene.optional(), title: label.optional(),
    permissionMode: permissionModeSchema.optional(), harnessId: id.optional(),
  }),
  externalSessionPreview: externalSessionRefSchema.extend({
    cursor: z.string().max(4096).optional(),
    limit: z.number().int().min(1).max(100).optional(),
  }),
  externalSessionImport: externalSessionRefSchema.extend({
    workspaceId: id.optional(),
    createWorkspace: z.boolean().optional(),
    mode: z.enum(['resume', 'history']),
  }),
  sessionUpdate: z.object({ scene: scene.optional(), title: z.string().trim().min(1).max(80).optional(),
    permissionMode: permissionModeSchema.optional(), preferWorkBrowser: z.boolean().optional(),
    pinned: z.boolean().optional(), agentKeepAlive: z.boolean().optional() })
    .refine(input => input.scene !== undefined || input.title !== undefined || input.permissionMode !== undefined ||
      input.preferWorkBrowser !== undefined || input.pinned !== undefined || input.agentKeepAlive !== undefined,
    '至少提供一个待更新字段'),
  compact: z.object({ providerId: id.optional(), modelId: label.optional() }),
  queueEdit: z.discriminatedUnion('op', [
    z.object({ op: z.literal('supplement'), id, turnId: id }),
    z.object({ op: z.literal('requeue'), id }),
    z.object({ op: z.literal('edit'), id, content: z.string().trim().min(1).max(1_000_000) }),
    z.object({ op: z.literal('remove'), id }),
    z.object({ op: z.literal('move'), id, direction: z.enum(['up', 'down']) }),
    z.object({ op: z.literal('pause') }),
    z.object({ op: z.literal('resume') }),
  ]).and(z.object({ revision: z.number().int().nonnegative() })),
  message: messageInput.refine(
    input => Boolean(input.content.trim() || input.attachments?.length || input.attachedFiles?.length),
    '消息内容与附件不能同时为空'),
  guidance: z.strictObject({
    turnId: id,
    content: z.string().trim().min(1).max(1_000_000),
    scene: scene.optional(), permissionMode: permissionModeSchema.optional(),
    providerId: id.optional(), modelId: label.optional(), harnessId: id.optional(),
    modelSource: sessionModelSourceSchema.optional(),
    reasoning: reasoningLevelSchema.optional(),
    /** 新版客户端提供：断线重试复用同一标识，并按标识查询操作进度。 */
    requestId: id.optional(),
    /** 显式拒绝降级：未送达时返回操作记录，而不是静默加入下一轮队列。 */
    fallback: z.literal('reject').optional(),
  }),
  /** 停止当前轮并发送：目标轮次与队列版本都匹配才登记，同一次请求最多提交一条用户消息。 */
  stopAndSend: z.strictObject({
    requestId: id, expectedTurnId: id,
    expectedQueueRevision: z.number().int().nonnegative(),
    input: messageInput,
  }),
  turnInputResolve: z.strictObject({
    revision: z.number().int().positive(),
    action: z.enum(['cancel', 'retry', 'requeue', 'acknowledge']),
  }),
  /** 只停止；带上预期轮次时拒绝迟到的停止请求。 */
  sessionAbort: z.strictObject({ turnId: id.optional() }),
  handoffConfirm: z.discriminatedUnion('kind', [
    z.strictObject({
      harnessId: id, kind: z.literal('attachment'),
      sourceSeq: z.number().int().positive(),
      attachmentId: z.string().trim().min(1).max(320),
    }),
    z.strictObject({ harnessId: id, kind: z.literal('excerpt'), sourceSeq: z.number().int().positive(), excerpt: z.string().trim().min(1).max(4000) }),
    z.strictObject({
      harnessId: id, kind: z.literal('code'),
      sourceSeq: z.number().int().positive(),
      referenceId: z.string().trim().min(1).max(320),
    }),
    // 送达未知（paused）交接项由用户明确重选：回 pending 随下一条消息注入一次。
    z.strictObject({ harnessId: id, kind: z.literal('reselect'), id }),
  ]),
  handoffCancel: z.strictObject({ harnessId: id, id }),
  attachmentUpload: z.object({
    fileName: z.string().min(1).max(255),
    mime: z.string().max(256),
    size: z.number().int().min(0).max(maxAttachmentFileBytes),
    base64Data: z.string().max(Math.ceil(maxAttachmentFileBytes / 3) * 4),
  }),
  approval: z.object({ decision, reason: z.string().max(4096).optional() }),
  revert: revertSnapshotSchema,
  provider,
  utilityModel: utilityModelTargetSchema,
  modelReasoning: modelReasoningUpdateSchema,
  modelTest: z.object({ modelId: label.optional() }),
  modelDiscover: z.object({ providerId: id.optional(), apiType: apiType.optional(), baseUrl: baseUrl.optional(), apiKey })
    .refine(input => Boolean(input.providerId || (input.apiType && input.baseUrl))),
  magpieSync: z.object({ models: modelIds, isDefault: z.boolean().optional(), isUtility: z.boolean().optional(), baseUrl: baseUrl.optional() }),
  plugin: z.object({ enabled: z.boolean() }),
  pluginInstall: z.object({
    fileName: z.string().min(5).max(255).regex(/\.zip$/iu),
    base64Data: z.string().min(1).max(Math.ceil(zipBytesLimit / 3) * 4),
  }),
  teamBundleSync: z.object({ url: mcpUrl.optional(), bundleJson: z.string().min(1).max(teamBundleBytesLimit).optional() }),
  exportTableRows: z.strictObject({ eventId: id, indices: z.array(z.number().int().nonnegative()).max(1_000).refine(v => new Set(v).size === v.length) }),
  exportExcel: z.object({ title: label, columns, rows: z.array(z.record(z.string(), z.unknown())).max(50_000), fileName }),
  exportWord: z.object({ ...reviewFields, items: z.array(reviewItem).max(500), fileName }),
  skill: z.object({ id: id.optional(), name: label, scene, contentMd: content }),
  skillScan: z.object({ workspaceId: id.optional() }),
  skillUpdate: z.object({ enabled: z.boolean().optional(), scene: scene.optional(), always: z.boolean().optional() })
    .refine(input => input.enabled !== undefined || input.scene !== undefined || input.always !== undefined),
  mcp,
  mcpToggle: z.object({ enabled: z.boolean() }),
  memory: z.object({ scope: z.enum(['user', 'project']), workspaceId: id.optional(), title: label, content, pinned: z.boolean().optional() }),
  memoryPatch: z.object({ title: label.optional(), content: content.optional(), enabled: z.boolean().optional(),
    pinned: z.boolean().optional() }).strict().refine(patch => Object.keys(patch).length > 0, '至少提供一项修改'),
  promptPolish: z.object({
    draft: z.string().min(1).max(12_000).refine(t => !t.includes('\0') && Boolean(t.trim())),
    sessionId: z.string().trim().min(1).max(200).optional(),
    workspaceId: z.string().trim().min(1).max(200).optional(),
    harnessId: z.string().trim().min(1).max(100).optional(),
    providerId: z.string().trim().min(1).max(200).optional(),
    modelId: z.string().trim().min(1).max(256).optional(),
    modelSource: sessionModelSourceSchema.optional(),
    /** 仅作历史字段兼容保留，后端绝不单独信任该布尔值 */
    confirmSessionFallback: z.boolean().optional(),
    /** 绑定具体会话、供应商/共享连接、模型 ID 与连接版本的显式确认信息 */
    confirmedFallback: z.object({
      providerId: z.string().trim().min(1).max(200),
      modelId: z.string().trim().min(1).max(256),
      connectionId: z.string().trim().min(1).max(200).optional(),
      connectionRevision: z.string().trim().min(1).max(128),
      confirmationKey: z.string().trim().min(1).max(256),
    }).optional(),
    previousTurn: z.object({
      user: z.string().max(2_048).refine(t => !t.includes('\0')).optional(),
      assistant: z.string().max(4_096).refine(t => !t.includes('\0')).optional(),
    }).optional(),
    attachments: z.array(z.string().trim().min(1).max(255).refine(n => !/[\\/\r\n\0]/u.test(n))).max(32).default([]),
    files: z.array(z.string().trim().min(1).max(1_024).refine(p => !/[\r\n\0]/u.test(p))).max(32).default([]),
  }),
};
export const promptPolishSchema = schemas.promptPolish;
export type MemoryPatch = z.input<typeof schemas.memoryPatch>;

export type SceneType = z.infer<typeof scene>;
export type Scene = SceneType;
export type RightTabType = z.infer<typeof RightTab>;
export type SceneCreateInput = z.infer<typeof sceneCreateSchema>;
export type SceneUpdateInput = z.infer<typeof sceneUpdateSchema>;
export type AgentRuntimeConfig = z.infer<typeof agentConfigSchema>;
export type PermissionMode = z.infer<typeof permissionModeSchema>;
export type DefaultPermissionMode = z.infer<typeof defaultPermissionModeSchema>;

export interface SceneConfig {
  id: SceneType;
  label: string;
  shortLabel: string;
  description: string;
  toolsBadge: string;
  instruction: string;
  defaultRightTab: RightTabType;
  isBuiltin: boolean;
  updatedAt: string;
}

export const DEFAULT_SCENES: readonly Readonly<SceneConfig>[] = [
  {
    id: 'coding', label: '编码工作', shortLabel: '编码',
    description: '项目代码阅读、最小改动修复、自动写前快照与单测验证',
    toolsBadge: '按需挂载: 文件快照 · Shell (UTF-8) · 本地编码工具',
    instruction: '先理解现有设计与调用链，以最小兼容改动完成需求并补齐必要边界验证。简单单文件改动直接实施，复杂任务先简洁规划；不得默认提交、推送、发布或做无关重构，验证结论必须基于真实运行结果。',
    defaultRightTab: 'diff', isBuiltin: true, updatedAt: '',
  },
  {
    id: 'triage', label: '问题排查', shortLabel: '排查',
    description: '依据日志与真实证据定位根因，区分已验证事实与假设',
    toolsBadge: '按需挂载: 日志检索 · 分段读取 · 只读诊断命令',
    instruction: '以真实日志、运行状态、版本与复现数据为依据，明确区分已验证事实与待验证假设。优先使用低成本只读检查定位根因后再决定修复方案；禁止反复执行无进展命令。',
    defaultRightTab: 'browser', isBuiltin: true, updatedAt: '',
  },
  {
    id: 'review', label: '需求评审', shortLabel: '评审',
    description: '需求范围核对、边界异常扫描与结构化评审清单输出',
    toolsBadge: '按需挂载: 需求文档解析 · 代码影响面检索 · 结构化评审',
    instruction: '核查需求范围、接口契约、边界场景、数据一致性、交互逻辑与可验收标准。问题按严重程度排序并附具体证据与改进方向；未经用户授权不得直接修改代码。',
    defaultRightTab: 'review', isBuiltin: true, updatedAt: '',
  },
  {
    id: 'office', label: '办公文档与数据', shortLabel: '办公',
    description: 'Word 保真排版、PPT 制作美化、Excel 公式与数据分析',
    toolsBadge: '按需挂载: DOCX 保真排版 · PPTX / XLSX 专用工具 · 报告导出',
    instruction: '先区分任务类型：新建文档、完全保真排版、内容润色、数据分析与图表、基于模板制作报告或演示文稿。仅在用户明确允许时才改动文字或数据内容。已有文档优先调用专用结构检查、原地保真修订（默认另存新文件不覆盖原件）与保真/布局验收工具，禁止退化为临时脚本反复重建；缺少真实渲染器时必须如实标明视觉排版尚未验收。',
    defaultRightTab: 'table', isBuiltin: true, updatedAt: '',
  },
];
export type WorkspaceKind = z.infer<typeof kind>;
export type ApiType = z.infer<typeof apiType>;
export type Decision = z.infer<typeof decision>;
export type ApprovalResolutionReason = 'user_rejected' | 'timeout' | 'cancelled';
export type ResolveApprovalResult = { approvalId: string; decision: Decision; reason?: ApprovalResolutionReason };
export type Input<K extends keyof typeof schemas> = z.infer<(typeof schemas)[K]>;
/**
 * 普通消息输入。`autonomousSnapshot` 由运行时在受理或入队瞬间冻结并随队列/操作记录持久化，
 * 不来自客户端请求体（readBody 解析后会剥离未知字段）。
 */
export type MessageInput = Input<'message'> & { autonomousSnapshot?: AutonomousTurnSnapshot };
export type Risk = z.infer<typeof risk>;
export type ToolExecutionTrace = {
  backend: 'fastsh' | 'native' | 'desktop';
  durationMs?: number;
  commandCount?: number;
  fallbackReason?: string;
  failedCount?: number;
  skippedCount?: number;
  computerUse?: DesktopExecutionTrace;
};
export type Role = 'user' | 'assistant' | 'tool' | 'system';

/** 可选的首屏，仅供展示。页数、索引和图表以最终响应为准。 */
export type ArtifactPreview = { text: string; rows?: never } | { rows: TablePreviewPayload['rows']; text?: never };

export interface ApiResponse<T> {
  code: number;
  message: string;
  data: T;
  /** 轮次输入与提示词润色等接口的稳定原因码，界面据此给出可执行的下一步；其他接口省略。 */
  reason?: TurnInputReasonCode | PromptPolishReasonCode;
}

export interface Workspace {
  id: string;
  name: string;
  kind: WorkspaceKind;
  rootPath: string | null;
  lastOpenedAt: string;
}

export interface Session {
  id: string;
  workspaceId: string;
  workspaceName: string;
  workspaceKind: WorkspaceKind;
  scene: Scene;
  permissionMode: PermissionMode;
  title: string;
  updatedAt: string;
  stats: SessionStats;
  summaryText?: string | null;
  /** 用户选择的提示偏好，不是工具权限。 */
  preferWorkBrowser?: boolean;
  /** 是否置顶到侧边栏顶部。 */
  pinned?: boolean;
  /** 置顶时间戳（ISO 8601），取消置顶时为空。 */
  pinnedAt?: string | null;
  /** 显式要求可恢复的外部 Agent 连接保持常驻；与侧边栏置顶语义独立。 */
  agentKeepAlive?: boolean;
  compactedBeforeSeq?: number;
  activeHarness?: HarnessId;
  activeModel?: string;
  activeProvider?: string;
  activeModelSource?: z.infer<typeof sessionModelSourceSchema>;
  /** 由持久个人助手话题表投影；客户端只读，不能据此提升权限。 */
  assistantTopicKind?: 'home' | 'extra';
  assistantWorkspaceId?: string | null;
}

export interface HarnessContextStats {
  lastContextTokens: number;
  contextWindow: number;
  contextWindowSource?: ContextWindowSource;
  tokensPerSec: number;
  contextEstimated?: boolean;
  windowModelId?: string;
  /** 最近一次真实上报的上下文占用及其原生线程归因；旧记录缺省时按 unknown 处理。 */
  contextUsage?: ContextUsageObservation;
  rateEstimated?: boolean;
  throughput?: SessionThroughputStats;
}

export type ContextUsageState = 'effective' | 'stale' | 'unknown';

/**
 * 原生上下文的占用快照。tokens 与压缩代次在适配器实际上报时冻结，
 * 后续切换模型只重新比较目标窗口，不能把压缩前的读数当成新代次的占用。
 */
export interface ContextUsageObservation {
  tokens: number;
  state: ContextUsageState;
  externalSessionId: string;
  harnessId: HarnessId;
  modelId: string;
  modelSource: Session['activeModelSource'] & string;
  routeId: string;
  compactionEpoch: number;
  observedAt: string;
}

export type ModelMetricSource = 'provider' | 'relay' | 'adapter' | 'mixed' | 'turn-average';
export type ModelMetricPhase = 'waiting' | 'decoding' | 'tool' | 'stopped' | 'complete';

/** 单次模型请求（或一次工具轮次内多个请求的加权汇总）的解码性能。 */
export interface ModelThroughputStats {
  tokensPerSec?: number;
  ttftMs?: number;
  outputTokens?: number;
  decodeMs?: number;
  requestCount?: number;
  estimated?: boolean;
  source?: ModelMetricSource;
  phase?: ModelMetricPhase;
}

export interface TurnAverageStats {
  tokensPerSec?: number;
  outputTokens?: number;
  elapsedMs?: number;
  estimated?: boolean;
}

/** 模型解码速度与整轮墙钟平均分开保存，避免把等待工具或审批算进模型 TPS。 */
export interface SessionThroughputStats {
  model?: ModelThroughputStats;
  turnAverage?: TurnAverageStats;
  phase?: ModelMetricPhase;
}

export type UsageCacheCoverage = 'unknown' | 'complete' | 'partial';

export type CacheMetricsSource =
  | 'provider'
  | 'relay'
  | 'claude-code'
  | 'codex'
  | 'acp'
  | 'pi'
  | 'omp'
  | 'mixed';

/** 结构化缓存用量明细：严格区分总输入、已上报分母、缓存读取、缓存创建与普通输入。 */
export interface CacheUsageBreakdown {
  coverage: UsageCacheCoverage;
  totalInputTokens: number;
  /** 明确上报了缓存字段的请求对应的总输入 Token（命中率分母；未知部分绝不计入）。 */
  reportedInputTokens: number;
  /** 未上报缓存字段的请求对应的总输入 Token。 */
  unreportedInputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  uncachedInputTokens: number;
  /** 是否至少有一次请求明确上报了缓存创建/写入字段。 */
  cacheCreationReported?: boolean;
  /** 已知部分的命中率（0-100 整数）；unknown 或 reportedInputTokens === 0 时为 null。 */
  hitRate: number | null;
  reportedRequests: number;
  unreportedRequests: number;
  source?: CacheMetricsSource;
}

/** 单轮 Token 用量明细：reasoningTokens 仅在供应商明确上报时填充，绝不虚构或与单次上下文混淆。 */
export interface TurnTelemetryTokens {
  inputTokens: number;
  uncachedInputTokens?: number;
  cachedInputTokens: number;
  cacheCreationInputTokens?: number;
  cache?: CacheUsageBreakdown;
  outputTokens: number;
  reasoningTokens: number | null;
  totalTokens: number;
  /** 本轮末次请求的单次上下文占用估算/上报值，与会话累计 totalTokens 严格区分。 */
  lastContextTokens: number;
  estimated: boolean;
}

/** 单轮性能可观测性汇总：区分准备、首字等待、生成、工具、审批等待与验证耗时。 */
export interface TurnTelemetrySummary {
  taskTier: 'light' | 'standard' | 'complex';
  officeIntent?: 'create' | 'format_only' | 'polish' | 'data_analysis' | 'template';
  /** 从消息进入排队到真正开始执行的等待；直接发送为 0，旧记录缺省。 */
  queueWaitMs?: number;
  /** 取得本轮模型请求名额前的调度等待；仅在运行时有可靠起点时记录。 */
  providerWaitMs?: number;
  /** 从用户发送/入队到本轮首个有效模型输出（正文、思考或工具参数）的端到端时间。 */
  firstTokenLatencyMs?: number | null;
  /** 排队等待加实际运行墙钟时间。 */
  totalElapsedMs: number;
  setupMs: number;
  /** 准备耗时的可追溯分项；属于 setupMs 的子集，旧记录或外部引擎未处理的阶段缺省。 */
  skillMatchMs?: number;
  memoryQueryMs?: number;
  toolBuildMs?: number;
  contextAssemblyMs?: number;
  /** 各阶段按互斥墙钟时间计量。旧会话没有新增字段，不能按 0 解读。 */
  modelRequestMs?: number;
  retryMs?: number;
  handoffMs?: number;
  approvals?: number;
  /** 只统计明确已派发或已核实的界面动作，包含受控翻页。 */
  desktopActions?: number;
  desktopScreenshots?: number;
  approvalWaitMs: number;
  toolDurationMs: number;
  validationMs: number;
  /** 实际运行墙钟中未被上述互斥阶段归类的等待，不含排队时间。 */
  unclassifiedMs?: number;
  modelRequests: number;
  /** false 表示外部引擎没有报告请求级指标；旧记录缺省。 */
  modelRequestsReported?: boolean;
  toolCalls: number;
  toolFailures: number;
  retries: number;
  progressInterventions: number;
  /** 仅观察、未干预的上下文输入暴涨步数；不计入 progressInterventions。旧记录缺省，不能按 0 解读。 */
  contextGrowthObservations?: number;
  ttftMs: number | null;
  modelDecodeMs: number | null;
  tokens: TurnTelemetryTokens;
  /** S2：同步压缩跳过与窗口裁剪只读观测计数（不影响默认控制流）。 */
  compactionObservation?: {
    syncSkippedPendingBackground: number;
    duplicateSummaryRequests: number;
    historyTrimmedMessages: number;
    historyTrimmedTokens: number;
    mandatoryBudgetExceeded: number;
  };
}

export interface SessionStats extends HarnessContextStats {
  contextInputLimit?: number;
  otherContexts?: Record<string, HarnessContextStats>;
  usageEstimated?: boolean;
  cacheReported?: boolean;
  cacheCreationInputTokens?: number;
  cache?: CacheUsageBreakdown;
  /** 本会话累计费用汇总（来自单一 TaskBudgetLedger，按币种分桶）。 */
  sessionCostSummary?: MultiCurrencyCostSummary;
  /** 最近/当前轮次费用汇总（流式暂估时 provisional=true）。 */
  turnCostSummary?: MultiCurrencyCostSummary;
  rounds: number;
  steps: number;
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  totalTokens: number;
  cacheHitRate: number;
  lastTurnTelemetry?: TurnTelemetrySummary;
}

export type ToolMcpSource = 'native' | 'bridge' | 'external' | 'computer_use' | 'work_browser';

/** 工具调用对应的结构化 MCP 来源元数据（避免前端仅靠工具名猜测）。 */
export interface ToolMcpMeta {
  source: ToolMcpSource;
  serverId?: string;
  serverName: string;
  toolName: string;
}

export interface TurnMcpCapabilityTotal {
  serverId?: string;
  serverName: string;
  source?: ToolMcpSource;
  totalCount: number;
  tools: { name: string; count: number }[];
}

export interface TurnSkillToolCapabilityTotal {
  name: string;
  count: number;
}

export interface DeferredTurnCapabilitiesSummary {
  mcps: TurnMcpCapabilityTotal[];
  engineSkills: TurnSkillToolCapabilityTotal[];
  /** 已计入上述汇总的 MCP / 外部引擎 Skill 调用 callId；用于运行中轮次在快照后增量合并新调用且避免展开分页重复计数。 */
  coveredCallIds?: string[];
}

export interface DeferredTurnActivitySummary {
  totalSteps: number;
  failedSteps: number;
  totalEvents: number;
  /** 该延后轮次全量 tool_call 事件聚合出的 MCP 与外部引擎 Skill 调用总量。 */
  capabilities?: DeferredTurnCapabilitiesSummary;
}

export interface TurnActivityPage {
  events: HistoryEvent[];
  offset: number;
  limit: number;
  total: number;
  hasMore: boolean;
}

export interface HistoryPage {
  events: HistoryEvent[];
  before: number | null;
  // 只在最新页提供工作面板依赖的早期事件，不作为对话消息渲染。
  context: HistoryEvent[];
  /** 首屏延后加载的工具活动汇总（键为 turnId）；原始记录完整保留，按需通过 turn-activity 分页加载。 */
  deferredActivityTurns?: Record<string, DeferredTurnActivitySummary>;
}

export interface HistoryEvent {
  id: string;
  sessionId: string;
  seq: number;
  role: Role;
  type: string;
  payload: Record<string, unknown>;
  createdAt: string;
}

export interface Snapshot {
  id: string;
  turnId: string;
  filePath: string;
  isNew: boolean;
  beforeHash: string;
  afterHash: string;
  additions: number;
  deletions: number;
  diffText: string;
  reverted: boolean;
  createdAt: string;
}

export interface ModelProvider {
  id: string;
  name: string;
  apiType: ApiType;
  baseUrl: string;
  models: string[];
  /** 仅 OpenAI Compatible 使用：逐模型声明已验证支持的 reasoning_effort 档位。 */
  reasoningModels: ModelReasoningConfigMap;
  isDefault: boolean;
  isUtility: boolean;
  keyCipher: string | null;
}

export const agentModelConnectionSchema = z.strictObject({
  providerId: id,
  name: label,
  protocol: agentModelProtocolSchema,
  baseUrl,
  authMode: agentModelAuthModeSchema,
});
export const agentModelConnectionTestSchema = z.strictObject({ modelId: label });
export type AgentModelConnectionInput = z.infer<typeof agentModelConnectionSchema>;
export interface AgentModelConnection extends AgentModelConnectionInput {
  id: string;
  revision: string;
}
export interface PublicAgentModelConnection extends AgentModelConnection {
  providerName: string;
  models: string[];
  /** 已隐藏的模型 ID（普通新选择入口排除，已绑定任务保留）。 */
  hiddenModels?: string[];
  hasApiKey: boolean;
  supportedHarnesses: HarnessId[];
  /** 由「模型服务」中的供应商自动派生，不需要用户另外配置协议连接。 */
  automatic?: boolean;
  /** 上游实际协议；与 protocol 不同时由 CreaOne 本机转发器完成协议转换。 */
  upstreamProtocol?: AgentModelProtocol;
}

export type PublicModelProvider = Omit<ModelProvider, 'keyCipher'> & {
  hasApiKey: boolean;
  maskedKey: string;
  /** 已隐藏的模型 ID（普通新选择入口排除，已绑定任务保留）。 */
  hiddenModels?: string[];
};

// ---------------- 模型验真 ----------------
/** 「测试连接」依次验证的三个阶段；前一阶段未通过时不再发送后续请求，记为 skipped。 */
export const modelCheckPhases = ['reachable', 'streaming', 'toolCalling'] as const;
export type ModelCheckPhase = typeof modelCheckPhases[number];
export type ModelCheckVerdict = 'passed' | 'failed' | 'skipped';
/** 未通过原因的稳定类别：界面与排障据此区分，不使用供应商原始报文。 */
export type ModelCheckErrorKind =
  | 'auth' | 'model_not_found' | 'rate_limited' | 'protocol_incompatible' | 'invalid_response'
  | 'timeout' | 'network' | 'server_error' | 'unknown';
export interface ModelCheckPhaseResult {
  verdict: ModelCheckVerdict;
  latencyMs?: number;
  /** 未通过时的类别与可读原因；原因中不含供应商原始报文、密钥与项目内容。 */
  error?: { kind: ModelCheckErrorKind; message: string };
}
export interface ModelCheckTarget {
  kind: 'provider' | 'agent_connection';
  id: string;
  /** 实际发请求所用的协议。 */
  protocol: AgentModelProtocol;
  /** 经本机转发器转换时的上游协议。 */
  upstreamProtocol?: AgentModelProtocol;
  modelId: string;
  /** 去掉查询串与凭证的接口地址。 */
  endpoint: string;
}
export interface ModelCheckClient {
  harness: HarnessId;
  /** unverified：这条链路可供该 Agent 使用，但客户端本身未在本次测试中验证；
   *  unavailable：该 Agent 在当前版本不经这条链路使用模型。 */
  status: 'unverified' | 'unavailable';
}
export type ModelCheckPhases = Record<ModelCheckPhase, ModelCheckPhaseResult>;
export interface ModelCheckOutcome {
  phases: ModelCheckPhases;
  latencyMs: number;
  /** 文本回复的简短预览，已抹掉密钥。 */
  replyPreview?: string;
}
/** 「测试连接」的结果只对 target 这一份身份有效：同名模型换了连接、协议或地址都不能沿用。 */
export interface ModelCheckReport extends ModelCheckOutcome {
  target: ModelCheckTarget;
  checkedAt: string;
  /** 上游链路通过不代表这些客户端已通过，分别标记。 */
  clients: ModelCheckClient[];
}

// ---------------- 视觉能力检测 ----------------
export type {
  VerifiedVisionCapability, VisionSupportResolution, VisionSupportSource,
} from '../../common/model-specs.ts';

/** 视觉能力主动检测的细粒度结果类别；非确定性错误绝不视作不支持视觉。 */
export type VisionCheckStatus =
  | 'supported'
  | 'unsupported'
  | 'unknown'
  | 'unverified_protocol'
  | 'auth_failed'
  | 'rate_limited'
  | 'model_not_found'
  | 'timeout'
  | 'network_error'
  | 'server_error'
  | 'invalid_response';

/** 合成测试图的识别校验摘要（不含任何屏幕截图、本地文件或密钥）。 */
export interface VisionCheckChallengeSummary {
  expectedColor: string;
  expectedShape: string;
  expectedNumber: string;
  matchedColor: boolean;
  matchedShape: boolean;
  matchedNumber: boolean;
}

/** 单次视觉能力主动检测报告：只对 target 这一份身份有效。 */
export interface VisionCheckReport {
  target: ModelCheckTarget;
  status: VisionCheckStatus;
  support: 'supported' | 'unsupported' | 'unknown';
  /** 是否已作为确定结果持久化到连接级缓存（仅 supported/unsupported 为 true）。 */
  persisted: boolean;
  message: string;
  latencyMs: number;
  checkedAt: string;
  /** 脱敏后的模型短回复预览。 */
  replyPreview?: string;
  /** 合成图识别逐项核对结果（发出请求并获得回复时提供）。 */
  challenge?: VisionCheckChallengeSummary;
}

/** 持久化的单模型视觉能力验证记录（不含明文密钥）。 */
export interface StoredVisionCapabilityRecord {
  support: 'supported' | 'unsupported';
  source: 'verified_test' | 'runtime_feedback';
  verifiedAt: string;
  protocol: AgentModelProtocol;
  upstreamProtocol?: AgentModelProtocol;
  endpoint: string;
  detail: string;
}

export interface ModelDiscoverItem {
  id: string;
  displayName: string;
  ownedBy?: string;
  isRoutingGroup?: boolean;
  routingKind?: 'model' | 'auto' | 'group';
  contextWindow?: number;
  maxInputTokens?: number;
  maxOutputTokens?: number;
  theoreticalMaxContextWindow?: number;
  routingCapacityConfidence?: RoutingCapacityConfidence;
  routingMemberCount?: number;
  routingMemberCapabilities?: RoutingMemberCapabilities;
  supportsVision?: boolean;
  inputModalities?: string[];
  outputModalities?: string[];
  supportsTools?: boolean;
  supportsStructuredOutput?: boolean;
  supportsReasoning?: boolean;
  supportedReasoningLevels?: ExplicitReasoningLevel[];
  providerPricing?: RawProviderPricingMetadata;
  metadata?: ModelConnectionMetadata;
}

/** 模型的引用依赖项（用于下架/删除前风险提示）。 */
export interface ModelDependencyItem {
  kind: 'session' | 'utility' | 'computer_use' | 'bot_profile' | 'bot_topic' | 'orchestration_profile' | 'workflow_template' | 'workflow_run' | 'dag_template' | 'dag_run' | 'harness_config';
  id: string;
  label: string;
}

/** 事务内拒绝删除被引用模型的明细。 */
export interface ModelSyncBlockedRemoval {
  modelId: string;
  dependencies: ModelDependencyItem[];
  reason: string;
}

/** 应用模型同步差异的事务结果。 */
export interface ModelSyncApplyResult {
  items: UnifiedModelSpecItem[];
  blockedRemovals: ModelSyncBlockedRemoval[];
}

/** 模型生命周期状态。 */
export interface ModelLifecycleState {
  availability: 'available' | 'unavailable';
  hidden: boolean;
  customName?: string;
  unavailableSince?: string;
  lastSeenAt?: string;
}

/** models.dev 动态规格库状态。 */
export interface ModelsDevCatalogStatus {
  source: string;
  available: boolean;
  version: string | null;
  fetchedAt: string | null;
  providerCount: number;
  modelCount: number;
  stale: boolean;
  refreshing: boolean;
  lastError: string | null;
  nextRetryAt: string | null;
}

/** 单个模型的统一规格 + 价格 + 生命周期 + 依赖数条目。 */
export interface UnifiedModelSpecItem {
  identity: ModelSpecIdentity;
  providerName: string;
  displayName: string;
  capabilities: UnifiedModelCapabilities;
  pricing: ModelPricingRecord;
  lifecycle: ModelLifecycleState;
  dependencies: ModelDependencyItem[];
}

/** 模型同步差异预览项：规格变化。 */
export interface ModelSyncSpecDiff {
  modelId: string;
  fields: Array<{
    field: string;
    label: string;
    before: string;
    after: string;
    locked: boolean;
  }>;
}

/** 供应商模型刷新与差异同步预览结果。 */
export interface ModelSyncPreviewResult {
  providerId: string;
  providerName: string;
  checkedAt: string;
  epoch: number;
  catalogStatus: ModelsDevCatalogStatus;
  added: ModelDiscoverItem[];
  changed: ModelSyncSpecDiff[];
  unavailable: Array<{
    modelId: string;
    customName?: string;
    dependencies: ModelDependencyItem[];
  }>;
  lockedFields: Array<{
    modelId: string;
    fields: string[];
  }>;
  hiddenModels: Array<{
    modelId: string;
    customName?: string;
    reappeared: boolean;
  }>;
  /** 本次只读发现的原始规整条目（供确认写入事务使用）。 */
  discoveredModels: ModelDiscoverItem[];
}

/** 单个模型上下文窗口解析条目（GET / PUT /api/v1/models/context-windows） */
export interface ModelContextWindowItem extends ContextWindowResolution {
  providerId: string;
  modelId: string;
  vision?: import('../../common/model-specs.ts').VisionSupportResolution;
}

/** 获取模型上下文窗口列表响应 */
export interface ListModelContextWindowsResult {
  items: ModelContextWindowItem[];
}

/** 设置或清除模型上下文窗口覆盖请求体（tokens = 0 表示清除覆盖恢复自动） */
export interface SetModelContextWindowInput {
  providerId: string;
  modelId: string;
  tokens: number;
}

export interface UtilityModelTarget {
  providerId: string;
  modelId: string;
  connectionId?: string;
}

export type UtilityModelAvailability =
  | 'ready'
  | 'unconfigured'
  | 'provider_missing'
  | 'model_missing'
  | 'connection_missing'
  | 'connection_unsupported'
  | 'credential_missing'
  | 'credential_unreadable';

export interface UtilityModelCandidate {
  target: UtilityModelTarget;
  providerName: string;
  connectionName?: string;
  kind: 'provider' | 'shared';
  context: ContextWindowResolution;
  vision?: import('../../common/model-specs.ts').VisionSupportResolution;
}

export interface UtilityModelState {
  selection: UtilityModelTarget | null;
  availability: UtilityModelAvailability;
  detail: string;
  providerName?: string;
  modelId?: string;
  candidates: UtilityModelCandidate[];
}

export interface Plugin {
  id: string;
  name: string;
  version: string;
  source: string;
  description: string;
  enabled: boolean;
  status: string;
  lastError: string | null;
}

export interface Skill {
  id: string;
  pluginId: string | null;
  source: string;
  scene: Scene;
  name: string;
  description: string;
  installPath: string | null;
  contentMd: string;
  enabled: boolean;
  /** 显式常驻：在候选场景中每轮加载完整正文；默认 false 表示按需加载。 */
  always: boolean;
  /** 可选的确定性自动匹配规则（插件清单/团队包声明），缺省时仅按技能名称点名匹配。 */
  match?: SkillMatchRules;
}

export type ExtensionsData = { plugins: Plugin[]; skills: Skill[] };
export type ScanSkillsResult = { added: number; updated: number; skills: Skill[] };
export type InstallPluginZipResult = { plugin: Plugin; skillsAdded: number };

export type DiscoveredSkill = Pick<Skill, 'id' | 'scene' | 'name' | 'description' | 'contentMd'> & {
  source: 'discovered' | 'project'; installPath: string;
};

export type McpConnection = z.infer<typeof mcpFields>;
export type McpToolSummary = { name: string; description: string };
export type McpStatus = 'idle' | 'connecting' | 'stale' | 'connected' | 'error';
export interface McpServer {
  id: string;
  pluginId?: string | null;
  name: string;
  transport: z.infer<typeof transport>;
  connectionCipher?: string;
  riskLevel: Risk;
  enabled: boolean;
  status: McpStatus;
  lastSuccessAt?: string;
  lastError: string | null;
  tools: McpToolSummary[];
  updatedAt: string;
}

export type PublicMcpServer = Omit<McpServer, 'connectionCipher'> & Pick<McpConnection, 'command' | 'args' | 'url'>;

export type FastshAccelerationState = 'available' | 'unconfigured' | 'disabled' | 'error' | 'unsupported';
export interface FastshAccelerationStatus {
  supported: boolean;
  enabled: boolean;
  state: FastshAccelerationState;
  serverName?: string;
  reason?: string;
  tools?: string[];
}

export interface Memory {
  id: string;
  scope: 'user' | 'project';
  workspaceId: string | null;
  title: string;
  content: string;
  /** 停用后不再注入上下文，保留条目以便随时恢复。 */
  enabled: boolean;
  /** 常驻记忆：在各自作用域内优先注入，不受更新时间排序影响。 */
  pinned: boolean;
  updatedAt: string;
}

type Turn = { sessionId: string; turnId: string };
/** 工具事件到达时已生成的文本长度。按 JS 字符串偏移切片，兼容无位置的旧事件。 */
type ToolPosition = { textOffset?: number; reasoningOffset?: number };
export type UsageSource = 'main' | 'subagent' | 'worker' | 'compaction' | 'external';
export type TaskBudgetControlMode = 'enforced_pre_request' | 'advisory_stream';
export type TaskBudgetStatus = 'ok' | 'warning' | 'paused';
export type TaskBudgetDimension = 'requests' | 'total_input_tokens' | 'uncached_input_tokens' | 'cost_usd';
export type UsageCompleteness = 'complete' | 'partial' | 'unknown';
export type TaskCostStatus = 'exact' | 'estimated' | 'partial' | 'unknown';

export type CacheInvalidationReason =
  | 'none'
  | 'new_session'
  | 'model_or_route_changed'
  | 'prefix_changed'
  | 'tool_schema_changed'
  | 'context_compacted'
  | 'possible_cache_expiry'
  | 'unobservable_external_prefix'
  | 'unknown';

export type SessionContinuityAction =
  | 'created'
  | 'continued'
  | 'resumed'
  | 'restarted'
  | 'compacted'
  | 'fallback_handoff';

export interface SessionContinuityEvent {
  at: string;
  logicalTaskId: string;
  sessionId?: string;
  role?: string;
  harnessId: string;
  externalSessionId?: string;
  action: SessionContinuityAction;
  reason: string;
  modelSource?: 'native' | 'creaone';
  protocol?: string;
  connectionIdentity?: string;
  skippedContextBlocks?: number;
  deliveredContextBlocks?: number;
  savedContextBytes?: number;
  /** 脱敏投递统计（分块大小、短哈希、重复/新增比例、重新注入原因、原生复用状态与辅助请求数）。 */
  contextDelivery?: ContextDeliveryDiagnosticSummary;
}

export interface TaskBudgetLimit {
  /** 已永久移除任务级 API 生成请求次数硬上限；固定为 null。 */
  maxGenerationRequests?: number | null;
  /** 已永久移除任务级累计输入 Token 硬上限；固定为 null。 */
  maxTotalInputTokens: number | null;
  /** 已永久移除任务级未命中输入 Token 硬上限；固定为 null。 */
  maxUncachedInputTokens: number | null;
  /** 默认 null（不限制费用）；仅保留用户主动设置的费用预算上限。 */
  maxCostUsd?: number | null;
  /** 软预警百分比（0~1），默认 0.75。 */
  warningRatio?: number;
}

export interface TaskBudgetBreakdownItem {
  key: string;
  phase: 'planning' | 'implementing' | 'fixing' | 'reviewing' | 'followup' | 'compaction' | 'failed_attempt' | 'main' | 'other';
  attempt?: number;
  stageId?: string;
  harnessId?: string;
  modelSource?: 'native' | 'creaone';
  providerName?: string;
  modelId?: string;
  agentExecutions: number;
  generationRequests: number;
  inputTokens: number;
  uncachedInputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  outputTokens: number;
  cacheHitRate: number | null;
  /** 该阶段上游实报缓存覆盖度：complete / partial / unknown。 */
  cacheCoverage?: UsageCacheCoverage;
  /** 该阶段实际已上报缓存字段的输入 Token（加权缓存命中率分母）。 */
  reportedInputTokens?: number;
  knownCostUsd: number | null;
  costStatus: TaskCostStatus;
  /** 按币种分桶的费用汇总（不直接跨币种相加）。 */
  costSummary?: MultiCurrencyCostSummary;
  usageCompleteness: UsageCompleteness;
  controlMode: TaskBudgetControlMode;
}

export interface TaskBudgetSnapshot {
  logicalTaskId: string;
  status: TaskBudgetStatus;
  controlMode: TaskBudgetControlMode;
  /** 模型单价是否全部已知且可提供硬费用保证；为 false 时仅保证 Token 硬上限。 */
  hardCostGuaranteed: boolean;
  /** 预算守卫能力标识：exact_known_pricing / estimated_pre_request / advisory_stream。 */
  budgetGuardKind?: 'exact_known_pricing' | 'estimated_pre_request' | 'advisory_stream';
  /** 是否已由用户配置任意一项有效硬上限（为 false 时仅统计与软预警，不暂停）。 */
  limitsConfigured: boolean;
  /** 未配置硬上限时的异常消耗软预警提示（仅提醒，绝不触发任务暂停）。 */
  anomalyWarnings?: string[];
  limits: TaskBudgetLimit;
  used: {
    agentExecutions: number;
    generationRequests: number;
    totalInputTokens: number;
    reportedInputTokens: number;
    uncachedInputTokens: number;
    cacheReadTokens: number;
    cacheCreationTokens: number;
    cacheCoverage: UsageCacheCoverage;
    cacheHitRate: number | null;
    outputTokens: number;
    knownCostUsd: number | null;
    costStatus: TaskCostStatus;
    /** 按币种分桶的费用汇总（来自统一账本冻结快照，不直接跨币种相加）。 */
    costSummary?: MultiCurrencyCostSummary;
    usageCompleteness: UsageCompleteness;
    /** 因上游缺失 usage 而按发送前预估保守计入预算守卫的输入 Token（非真实厂商上报）。 */
    estimatedTokensIncluded?: number;
    /** 崩溃重启后残留、尚未对账的在途预留请求数。 */
    unreconciledInFlightRequests?: number;
  };
  remaining: {
    /** 已取消固定生成请求次数硬上限；不限制时固定为 null。 */
    generationRequests?: number | null;
    /** 未配置硬上限时固定为 null，绝不展示虚假剩余额度。 */
    totalInputTokens: number | null;
    /** 未配置硬上限时固定为 null，绝不展示虚假剩余额度。 */
    uncachedInputTokens: number | null;
    costUsd: number | null;
  };
  warningDimensions: TaskBudgetDimension[];
  pauseDimension?: TaskBudgetDimension;
  pauseReason?: string;
  checkpointId?: string;
  increaseHistory: Array<{
    at: string;
    addedRequests?: number;
    addedInputTokens?: number;
    addedUncachedInputTokens?: number;
    addedCostUsd?: number;
    reason?: string;
  }>;
  updatedAt: string;
}

export interface TaskBudgetDiagnosticsReport {
  generatedAt: string;
  appVersion: string;
  logicalTaskId: string;
  sessionId?: string;
  runId?: string;
  controlMode: TaskBudgetControlMode;
  status: TaskBudgetStatus;
  budget: TaskBudgetSnapshot;
  breakdowns: TaskBudgetBreakdownItem[];
  requests: Array<{
    requestId: string;
    at: string;
    phase?: string;
    stageId?: string;
    harnessId?: string;
    modelSource?: 'native' | 'creaone';
    modelId?: string;
    source: 'relay' | 'adapter' | 'provider' | 'cli' | 'estimated';
    /** 用量包含本地估算而非供应商实报。 */
    usageEstimated?: boolean;
    inputTokens?: number;
    uncachedInputTokens?: number;
    cacheReadTokens?: number;
    cacheCreationTokens?: number;
    outputTokens?: number;
    cacheReported: boolean;
    outcome: 'complete' | 'cancelled' | 'error' | 'blocked';
    retryReason?: string;
    duplicateSuppressed?: boolean;
  }>;
  prefixDiagnostics: Array<{
    requestId: string;
    at: string;
    protocol: string;
    phase?: string;
    modelId?: string;
    connectionIdentity?: string;
    invalidationReason?: CacheInvalidationReason;
    protocolFallback?: string;
    totalBytes: number;
    stablePrefixBytes: number;
    simulatedPrefixRatio: number | null;
    firstDiffSegment: string | null;
    segmentCount: number;
    hasCacheControl: boolean;
  }>;
  continuityEvents?: SessionContinuityEvent[];
  notice: string;
}

export interface UsageTotals {
  calls: number;
  inputTokens: number;
  outputTokens: number;
  partialCalls: number;
}
export interface TaskUsage extends Turn, UsageTotals {
  sources: Partial<Record<UsageSource, UsageTotals>>;
  elapsedMs: number;
  running: boolean;
  /** 已接受停止请求但仍等待底层任务退出。执行耗时会在停止请求时冻结。 */
  stopping?: boolean;
  waiting: boolean;
  /** 旧版本预算字段，仅用于读取已有记录；新任务固定为 0。 */
  tokenLimit: number;
  timeLimitMs: number;
  tokenIncrement: number;
  timeIncrementMs: number;
  revision: number;
  /** 统一逻辑任务账本关联标识（跨阶段、续发、重试、切模型、重启累计）。 */
  logicalTaskId?: string;
  /** Agent 执行次数（区别于真实 API 生成请求次数）。 */
  agentExecutions?: number;
  /** 真实 API 生成请求次数（已去重）。 */
  generationRequests?: number;
  /** 缓存读取 Token（未上报时保持缺省）。 */
  cacheReadTokens?: number;
  /** 缓存创建 Token（未上报时保持缺省）。 */
  cacheCreationTokens?: number;
  /** 未命中缓存的输入 Token。 */
  uncachedInputTokens?: number;
  /** 按真实已上报输入加权计算的缓存命中率（0~100）；未上报时为 null。 */
  cacheHitRate?: number | null;
  /** 用量完整性：complete / partial / unknown。 */
  usageCompleteness?: UsageCompleteness;
  /** 已知费用（USD）；单价未知时为 null，绝不伪造 0。 */
  knownCostUsd?: number | null;
  /** 费用状态：exact（已确认费率）/ estimated（参考单价估算）/ partial（部分可估算）/ unknown（未知）。 */
  costStatus?: TaskCostStatus;
  /** 按币种分桶的费用汇总（来自统一账本冻结快照）。 */
  costSummary?: MultiCurrencyCostSummary;
  /** 预算状态快照（含上限、剩余、预警/暂停原因、控制模式）。 */
  budget?: TaskBudgetSnapshot;
  /** 按规划/实现/返工/审测/续发/失败尝试分组的明细。 */
  breakdowns?: TaskBudgetBreakdownItem[];
}
export type SseTurnMetricsPayload = Turn & { stats: SessionStats };
type SessionCompactedPayload = { sessionId: string; summaryText: string; compactedBeforeSeq: number; stats: SessionStats; auto?: boolean };
export type CompactSessionResult = SessionCompactedPayload & { compactedCount: number };
/** 上下文的衔接方式：同引擎压缩、同会话续接、跨引擎交接。 */
export type ContextTransitionKind = 'compaction' | 'resume' | 'handoff';
/**
 * 上下文状态只随真实事件变化。running 只在 CreaOne 自己执行压缩时出现；
 * 外部引擎内部的压缩没有可靠事件，不会报告进度。
 */
export interface ContextStatusPayload {
  sessionId: string;
  turnId?: string;
  kind: ContextTransitionKind;
  state: 'running' | 'completed' | 'failed';
  harnessId: HarnessId;
  at: string;
  /** 完成或失败说明，例如压缩后的上下文占用、续接回退的原因。 */
  detail?: string;
  stats?: SessionStats;
}
export type TablePreviewPayload = { kind: 'table'; eventId?: string; rowCount?: number } & z.infer<typeof tablePreviewSchema>;
export type ReviewChecklistPayload = { kind: 'review' } & z.infer<typeof reviewChecklistSchema>;
export type SavedReview = ReviewChecklistPayload & { checklistId: string };
export type ArtifactPreviewPayload = Turn & { eventId?: string } & (
  { kind: 'table'; payload: TablePreviewPayload } | { kind: 'review'; payload: ReviewChecklistPayload }
);
export type SubagentEventPayload = Turn & { subagentId: string; role: string };
export interface TeamBundleConfig {
  subscriptionUrl: string;
  lastSyncedAt: string | null;
  teamName: string | null;
}
export interface TeamBundleSyncResult {
  teamName: string;
  modelsMerged: number;
  pluginsMerged: number;
  skillsMerged: number;
  mcpsMerged: number;
  syncedAt: string;
}

export type BrowserMode = z.infer<typeof browserMode>;
export type BrowserActionType = z.infer<typeof browserAction>;
export type BrowserFormField = z.infer<typeof browserFormFieldSchema>;
export type BrowserWaitCondition = z.infer<typeof browserWaitSchema>;
export type BrowserAction = z.infer<typeof browserActSchema>;
export type BrowserHandoffAction = z.infer<typeof handoffAction>;
export type OpenBrowserInput = z.input<typeof browserOpenSchema>;
export type ObserveBrowserInput = z.input<typeof browserObserveSchema>;
export type ReadBrowserInput = z.input<typeof browserReadSchema>;
export type ScrollToBrowserInput = z.input<typeof browserScrollToSchema>;
export type SetBrowserVisibilityInput = z.input<typeof browserVisibilitySchema>;
export type ResolveBrowserHandoffInput = z.input<typeof browserResolveSchema>;

export type ComputerUseConfigInput = z.input<typeof computerUseConfigSchema>;
export type ComputerUseConfigPatchInput = z.input<typeof computerUseConfigPatchSchema>;
export type DesktopScopeInput = z.input<typeof desktopScopeSchema>;
export type ListDesktopTargetsInput = z.input<typeof desktopListTargetsSchema>;
export type ObserveDesktopInput = z.input<typeof desktopObserveSchema>;
export type DesktopSelectorInput = z.input<typeof desktopSelectorSchema>;
export type FindDesktopInput = z.input<typeof desktopFindSchema>;
export type ReadDesktopInput = z.input<typeof desktopReadSchema>;
export type DesktopActionStepInput = z.input<typeof desktopActionStepSchema>;
export type ActDesktopInput = z.input<typeof desktopActSchema>;
export type DesktopWaitConditionInput = z.input<typeof desktopWaitSchema>;
export type WaitDesktopInput = z.input<typeof desktopWaitToolSchema>;
export type DesktopStatusInput = z.input<typeof desktopStatusSchema>;
export type StopDesktopInput = z.input<typeof desktopStopSchema>;
export type HandoffDesktopInput = z.input<typeof desktopHandoffSchema>;
export type ScreenshotDesktopInput = z.input<typeof desktopScreenshotSchema>;
export type LocateDesktopInput = z.input<typeof desktopLocateSchema>;
export { DEFAULT_COMPUTER_USE_CONFIG, migrateComputerUseConfig, sameVisionModelTarget } from '../../common/computer-use.ts';
export type {
  ComputerUseConfig, ComputerUseStage, ComputerUseStagePolicy, ComputerUseToolName, ComputerUseVisionStatus,
  DesktopActionKind, DesktopActionReceipt, DesktopActionReceiptState, DesktopActionRisk, DesktopBox,
  DesktopCapability, DesktopCapabilityKind, DesktopCompleteness, DesktopElementInfo, DesktopElementSelector,
  DesktopErrorCode, DesktopExecutionTrace, DesktopFailureReason, DesktopFindResult, DesktopFrameHandle,
  DesktopMode, DesktopObservation, DesktopObservationDelta, DesktopReadResult, DesktopRedaction, DesktopRole,
  DesktopTarget, DesktopTargetListing, DesktopTruncatedReason, DesktopVisionCandidate, DesktopWaitCondition,
  DesktopWaitResult, DesktopWindow, DesktopWindowIdentity, VisionCapabilitySupport, VisionModelSource,
} from '../../common/computer-use.ts';

export interface BrowserElementInfo {
  targetId: string;
  role: string;
  name: string;
  tag: string;
  disabled?: boolean;
  checked?: boolean;
  selected?: boolean;
  frameId?: string;
  frameName?: string;
  valuePreview?: string;
  box?: { x: number; y: number; width: number; height: number };
}

/**
 * 动作回执：这次动作是否真的发给了页面。
 * - not_dispatched：发出前就被拒绝，页面没有收到任何输入，刷新目标后可以重试；
 * - dispatched：输入事件已被页面接收，效果需要重新观察确认；
 * - unknown：可能已经发出（超时、断线或页面跳转打断了确认），不能直接算失败也不能算成功。
 */
export type BrowserActionReceiptState = 'not_dispatched' | 'dispatched' | 'unknown';
export interface BrowserFormFieldReceipt {
  targetId: string;
  targetName?: string;
  kind: BrowserFormField['kind'];
  status: 'verified' | 'mismatch' | 'not_dispatched' | 'skipped' | 'unknown';
  /** 固定文案错误原因，不含任何表单实际内容。 */
  error?: string;
}

export interface BrowserActionReceipt {
  state: BrowserActionReceiptState;
  action: BrowserActionType;
  /** 目标元素的名称（点击、输入、选择时）。 */
  targetName?: string;
  /** 批量填表时逐项回读校验结果，不含任何表单实际值。 */
  fields?: BrowserFormFieldReceipt[];
  /** 动作后等待条件是否命中及耗时（毫秒）。 */
  waitMatched?: boolean;
  waitElapsedMs?: number;
  /** 目标元素因重绘失效后是否通过唯一语义指纹安全重定位。 */
  relocated?: boolean;
  /** 动作前后主页面 URL 是否发生变更。 */
  urlChanged?: boolean;
  /** 是否已完成导航结果验证（URL 变更或等待条件命中）。 */
  navigationVerified?: boolean;
  /** 未发出或结果未知时的原因；是固定文案，不含页面内容。 */
  error?: string;
  at: string;
}

export interface BrowserSessionState {
  sessionId: string;
  supported: boolean;
  mode: BrowserMode;
  isOpen: boolean;
  isVisible: boolean;
  url: string;
  title: string;
  handoffRequired: boolean;
  handoffReason: string | null;
  lastObservationId: string | null;
  screenshotDataUrl: string | null;
  elements: BrowserElementInfo[];
  error: string | null;
  /** 最近一次动作的回执；没有执行过动作时缺省。 */
  lastAction?: BrowserActionReceipt;
  updatedAt: string;
}

export interface BrowserPageHeading {
  text: string;
  level: number | null;
  offset: number;
}

export interface BrowserPageLink {
  text: string;
  url: string;
  offset: number | null;
}

export interface BrowserPageMatch {
  offset: number;
  length: number;
  snippet: string;
}

export type BrowserPageRedaction = 'formValues' | 'editableText';

export interface BrowserPageFrameInfo {
  frameId: string;
  name: string;
  url: string;
  accessible: boolean;
}

export interface BrowserPageTable {
  index: number;
  frameId?: string;
  frameName?: string;
  caption?: string;
  headers: string[];
  rows: string[][];
  totalRowsHint: number | null;
  visibleStartRow?: number;
  virtualized?: boolean;
  pagination?: string;
  /** 自动分页合并读取时已读取的页数。 */
  pagesRead?: number;
  /** 表格数据完整性：complete 表示已确认总数与末页一致；partial 表示触发上限或中断；unknown 表示无法确认总量。 */
  completeness?: 'complete' | 'partial' | 'unknown';
  /** 是否对虚拟滚动重叠行执行了连续切片去重。 */
  deduped?: boolean;
}

export interface BrowserScreenshotResult {
  url: string;
  title: string;
  fullPage: boolean;
  width: number | null;
  height: number | null;
  mimeType: 'image/jpeg';
  bytes: number;
  capturedAt: string;
  targetVerified: boolean;
}

export interface BrowserScrollContainerInfo {
  frameId?: string;
  name: string;
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
}

export interface BrowserPageContent {
  url: string;
  title: string;
  text: string;
  viewportText: string;
  viewportOffset: number | null;
  snapshotId?: string;
  capturedAt: string;
  includesValues: boolean;
  redactions: BrowserPageRedaction[];
  offset: number;
  totalChars: number;
  nextOffset: number | null;
  sourceTruncated: boolean;
  headings: BrowserPageHeading[];
  links: BrowserPageLink[];
  /** 页面检测到的结构化表格（含原生 table、ARIA grid 与同源 iframe 表格）。 */
  tables?: BrowserPageTable[];
  /** 页面中的子框架列表。 */
  frames?: BrowserPageFrameInfo[];
  /** 采样时页面是否仍存在加载中/骨架屏指示。 */
  loading?: boolean;
  /** 页面内检测到的可滚动容器（如虚拟列表或内嵌表格区域）。 */
  scrollContainers?: BrowserScrollContainerInfo[];
  matches?: BrowserPageMatch[];
  matchCount?: number;
  nextMatchOffset?: number | null;
}

export function emptyBrowserState(sessionId: string, mode: BrowserMode, supported = true): BrowserSessionState {
  return {
    sessionId, supported, mode, isOpen: false, isVisible: false, url: '', title: '', handoffRequired: false,
    handoffReason: null, lastObservationId: null, screenshotDataUrl: null, elements: [],
    error: supported ? null : '当前运行时未接入桌面工作浏览器', updatedAt: new Date().toISOString(),
  };
}

export function withoutObservation(state: BrowserSessionState): BrowserSessionState {
  return { ...state, lastObservationId: null, screenshotDataUrl: null, elements: [] };
}

export interface BrowserHostBridge {
  open(
    sessionId: string,
    mode: BrowserMode,
    url: string,
    options?: { waitFor?: BrowserWaitCondition; waitMs?: number },
  ): Promise<BrowserSessionState>;
  observe(
    sessionId: string,
    mode: BrowserMode,
    options?: {
      includeScreenshot?: boolean;
      frameId?: string;
      query?: string;
      roles?: string[];
      interactiveOnly?: boolean;
      maxElements?: number;
    },
  ): Promise<BrowserSessionState>;
  read(sessionId: string, mode: BrowserMode, options?: {
    snapshotId?: string; offset?: number; maxChars?: number; query?: string; matchOffset?: number;
    includeValues?: boolean; frameId?: string; waitUntilStable?: boolean; tableIndex?: number;
    waitFor?: BrowserWaitCondition; paginate?: boolean; maxPages?: number;
    format?: 'full' | 'tables_only' | 'compact';
  }): Promise<BrowserPageContent>;
  screenshot?(
    sessionId: string,
    mode: BrowserMode,
    options?: { fullPage?: boolean; label?: string },
  ): Promise<BrowserScreenshotResult>;
  scrollTo(sessionId: string, mode: BrowserMode, options: { snapshotId: string; offset: number }): Promise<BrowserSessionState>;
  act(sessionId: string, mode: BrowserMode, action: BrowserAction, signal?: AbortSignal): Promise<BrowserSessionState>;
  setVisibility(sessionId: string, mode: BrowserMode, visible: boolean): Promise<BrowserSessionState>;
  requestHumanHandoff(sessionId: string, mode: BrowserMode): Promise<BrowserSessionState>;
  resolveHandoff(sessionId: string, mode: BrowserMode, action: BrowserHandoffAction): Promise<BrowserSessionState>;
  closePage(sessionId: string, mode: BrowserMode): Promise<BrowserSessionState>;
  clearWorkStorage(): Promise<void>;
  closeSession(sessionId: string): Promise<void>;
  onStateChanged?(listener: (state: BrowserSessionState) => void): () => void;
}

/**
 * 电脑操作宿主桥：由 Electron 主进程提供，负责原生 helper 的启动、版本握手、受限 IPC 与退出。
 * 运行时只通过固定的协议方法名访问 helper，不接触进程、路径或系统原生能力。
 */
export interface DesktopDriverInfo {
  protocolVersion: number;
  helperVersion: string;
  platform: string;
  arch: string;
  /** 每次 helper 重启递增；旧观察与动作全部失效。 */
  driverGeneration: number;
  capabilities: {
    modes: DesktopMode[];
    reads: Array<'table' | 'list' | 'tree' | 'text'>;
    vision: boolean;
    /** 能否可靠区分本组件注入的输入与真实用户输入；不能保证时禁止真实键鼠。 */
    inputGuard: boolean;
  };
}

export interface DesktopHostSigningInfo {
  /** 签名模式：developer-id 为正式发行签名，adhoc 为本地临时签名，unknown 为无法探测。 */
  mode: 'developer-id' | 'adhoc' | 'unknown';
  /** 主应用签名 Identifier（如 com.creaone.workbench）。 */
  appIdentifier: string | null;
  /** helper 签名 Identifier（正式约定为 com.creaone.workbench.desktop-helper）。 */
  helperIdentifier: string | null;
  /** Apple Team Identifier；ad-hoc 或未设置时为 null。 */
  teamId: string | null;
  /** 是否具备跨版本覆盖升级保留系统授权的签名一致性基础。 */
  stableAcrossUpdates: boolean;
}

export interface DesktopHostStatus {
  /** helper 是否随安装包提供并通过清单核验。 */
  available: boolean;
  reason?: DesktopErrorCode;
  detail?: string;
  helperVersion: string | null;
  protocolVersion: number | null;
  arch: string | null;
  running: boolean;
  driverGeneration: number;
  permissions: {
    accessibility: boolean | null;
    screenRecording: boolean | null;
    inputObservation: boolean | null;
  };
  /** 仅 macOS 提供的只读签名诊断信息；Windows / Linux 省略。 */
  signing?: DesktopHostSigningInfo;
}

export type DesktopDriverEvent =
  | { type: 'window_closed'; window: Pick<DesktopWindowIdentity, 'pid' | 'nativeWindowId' | 'windowEpoch'> }
  | { type: 'user_input' }
  | { type: 'emergency_stop' }
  | { type: 'blocked_by_dialog' }
  | { type: 'permission_changed'; permissions: DesktopHostStatus['permissions'] }
  | { type: 'driver_stopped'; reason: 'crashed' | 'exited' | 'shutdown' };

export interface DesktopHostBridge {
  status(): Promise<DesktopHostStatus>;
  /** 按需启动 helper 并完成版本握手；普通对话不调用，关闭能力时不启动。 */
  start(signal?: AbortSignal): Promise<DesktopDriverInfo>;
  /** 请求 helper 释放本组件持有的输入状态并退出。 */
  stop(): Promise<void>;
  /** 发送一条协议请求；helper 崩溃、超时或版本不符时抛出 ApiError。 */
  request<T = unknown>(method: string, params: unknown, options?: { timeoutMs?: number; signal?: AbortSignal }): Promise<T>;
  /** 订阅 helper 主动上报的事件。 */
  onEvent?(listener: (event: DesktopDriverEvent & { driverGeneration: number; at: string }) => void): () => void;
  /** 最近若干行已脱敏截断的 helper 诊断输出，供设置页排障；不含窗口内容。 */
  recentLog?(): string[];
}

export interface DesktopBindingView {
  windowBindingId: string;
  /** 宿主分配并维护的稳定任务标识，不随模型任务描述文案变化。 */
  taskId?: string;
  appName: string;
  title: string;
  appId: string;
  mode: DesktopMode;
  capabilities: DesktopCapability[];
  grantedAt: string;
  expiresAt: string;
  /** turn 仅当前轮次有效；session 当前会话内同一窗口常规操作免重复审批。 */
  grantScope?: 'turn' | 'session';
  /** 当前绑定实际生效的确认策略：window_once 为任务范围一次确认，strict 为逐项确认。 */
  actionGrant?: import('../../common/computer-use.ts').DesktopActionGrantLevel;
  /** 绑定目标分类，用于在界面上明确区分本机浏览器与普通桌面应用。 */
  targetKind?: 'desktop_browser' | 'desktop_app';
  /** 本次授权实际绑定的任务目标与允许动作范围。 */
  taskScope?: DesktopTaskScope;
}

export type DesktopActionPhase = 'idle' | 'observing' | 'reading' | 'dispatching' | 'stopping' | 'handoff' | 'quarantined';

export interface DesktopPublicState {
  sessionId: string;
  /** 运行时是否接入了电脑操作宿主。 */
  supported: boolean;
  enabled: boolean;
  stage: ComputerUseStage;
  binding: DesktopBindingView | null;
  /** 全局租约被其他会话占用。 */
  leaseBusy: boolean;
  handoffRequired: boolean;
  handoffReason: string | null;
  actionPhase: DesktopActionPhase;
  blockingReason: DesktopFailureReason | DesktopErrorCode | 'busy' | 'handoff_pending' | 'not_bound' | null;
  driverGeneration: number;
  /** 宿主运行平台（如 darwin / win32 / linux），供前端按系统差异展示权限引导。 */
  platform?: string;
  /** 当前会话最近一次因缺少系统权限被拦截的权限键；恢复后清除。 */
  missingPermission?: import('../../common/computer-use.ts').DesktopPermissionKey | null;
  /** 宿主缓存的系统权限快照，仅用于状态提示，不代表跳过授权核验。 */
  permissions?: DesktopHostStatus['permissions'] | null;
  /** 视觉能力自动检测状态摘要（只读）。 */
  visionStatus?: Pick<ComputerUseVisionStatus, 'available' | 'source' | 'support' | 'summary'>;
  /** 上一次工具调用的固定文案结果，不含控件内容。 */
  error: string | null;
  updatedAt: string;
}

/** 刷新系统权限结果：支持按需安全重启原生 helper，不要求重启整个 CreaOne 应用。 */
export interface DesktopPermissionRefreshResult {
  view: ComputerUseView;
  permissions: DesktopHostStatus['permissions'];
  restarted: boolean;
  restartNeeded: boolean;
  restartBlockedReason: 'lease_active' | 'quarantined' | 'disabled' | 'host_unavailable' | null;
  /** 需要重启的对象：helper 为原生辅助进程，app 为 CreaOne 主应用；无需重启时为 null。 */
  restartTarget?: 'helper' | 'app' | null;
  /** 本次权限探测结果：失败时不得沿用旧权限快照伪装为已授权。 */
  probeStatus?: 'ok' | 'failed';
  /** 探测失败原因（简短说明）。 */
  probeError?: string | null;
}

/** 电脑操作设置页视图：能力开关、平台、驱动与系统权限状态、运行中的目标及视觉配置。 */
export interface ComputerUseView {
  config: ComputerUseConfig;
  platform: string;
  /** 未接入桌面宿主（例如纯运行时或测试环境）时为 null。 */
  host: DesktopHostStatus | null;
  lease: { sessionId: string; sessionTitle: string; appName: string; title: string; since: string; phase: DesktopActionPhase } | null;
  /** 停机状态未确认时为 true：所有会话的桌面操作都被隔离，直到用户确认恢复。 */
  quarantined: boolean;
  activeBindingCount: number;
  /** Six Clocks 脱敏汇总：只有耗时、次数与失败原因分类。 */
  telemetry: ComputerUseTelemetrySummary;
  /** 当前配置与阶段下会注册的 desktop_* 工具。 */
  tools: ComputerUseToolName[];
  /** 视觉能力自动探测状态（优先当前会话模型与辅助模型，高级设置可覆盖）。 */
  visionStatus?: ComputerUseVisionStatus;
  /** 最近若干行已脱敏的 helper 诊断输出。 */
  helperLog: string[];
  /** 脱敏授权诊断记录：审批触发原因、宿主任务标识、目标身份与授权变化，不含页面内容或截图。 */
  authorizationDiagnostics?: import('../../common/computer-use.ts').DesktopAuthorizationDiagnostic[];
}

/** 设置页自检：只验证安装包内的 helper 能否完成握手、读出系统权限并列出可授权应用数；不读窗口内容、不截图。 */
export interface ComputerUseDiagnostics {
  ok: boolean;
  at: string;
  /** 自检进行到哪一步后结束。 */
  stage: 'assets' | 'start' | 'permissions' | 'targets' | 'done';
  error: string | null;
  reason: DesktopFailureReason | null;
  helperVersion: string | null;
  protocolVersion: number | null;
  platform: string | null;
  arch: string | null;
  driverGeneration: number;
  capabilities: DesktopDriverInfo['capabilities'] | null;
  permissions: DesktopHostStatus['permissions'] | null;
  /** 可授权的应用数量；自检不返回应用名称。 */
  targetCount: number | null;
  /** 各步耗时（毫秒）。 */
  durationMs: { start: number; permissions: number; targets: number };
  /** 自检不读取窗口内容，也不截图：两项恒为 0。 */
  observations: number;
  captures: number;
  helperLog: string[];
}

export interface ComputerUseClockSample {
  samples: number;
  p50: number;
  p95: number;
}

export interface ComputerUseTelemetrySummary {
  categories: Array<{
    category: 'semantic' | 'read' | 'delta' | 'visual' | 'drive';
    wallMs: ComputerUseClockSample;
    observeMs: ComputerUseClockSample;
    transportMs: ComputerUseClockSample;
    inferenceMs: ComputerUseClockSample;
    dispatchMs: ComputerUseClockSample;
    appResponseMs: ComputerUseClockSample;
    feedbackMs: ComputerUseClockSample;
    failures: number;
    staleRefs: number;
    /** 脱敏失败原因码计数，不含窗口标题、控件文本或用户输入。 */
    failureReasons?: Record<string, number>;
  }>;
}

export type UpdateConfig = z.infer<typeof updateConfigSchema>;
export type UpdateConfigPatch = z.input<typeof updatePatchSchema>;
export type CheckUpdateInput = z.input<typeof updateCheckSchema>;
export type DesktopConfig = z.infer<typeof desktopConfigSchema>;
export type DesktopConfigPatch = z.input<typeof desktopConfigPatchSchema>;
export const DEFAULT_GLOBAL_SHORTCUT = 'Alt+Space';
export const DEFAULT_TRAY_LOW_MEMORY = { enabled: false, delaySeconds: 300 } as const;
export const DEFAULT_DESKTOP_CONFIG: Readonly<DesktopConfig> = { globalShortcut: DEFAULT_GLOBAL_SHORTCUT };
export const DEFAULT_UPDATE_CONFIG: Readonly<UpdateConfig> = {
  feedUrl: 'https://github.com/fengcheng01/creaone/releases/latest/download/latest.json',
  autoCheckOnStartup: true,
};

export interface UpdateDownloadAsset {
  fileName: string;
  url: string;
  sha256?: string;
}

/** 应用内下载阶段：下载中、校验 SHA-256、已就绪待安装。 */
export type UpdateDownloadPhase = 'downloading' | 'verifying' | 'ready';

/** 应用内下载进度；总长度未知时 total 为 null。 */
export interface UpdateDownloadProgress {
  phase: UpdateDownloadPhase;
  received: number;
  total: number | null;
}

export interface UpdateDownloadResult {
  ok: boolean;
  /** 下载并校验通过的安装包绝对路径，供随后安装使用。 */
  filePath?: string;
  /** 宿主无法自动安装（如 macOS 无写入权限），需要用户手动打开安装包。 */
  requiresManualInstall?: boolean;
  error?: string;
}

/** 应用内安装阶段：准备安装、解压暂存新版本、重启替换。 */
export type UpdateInstallPhase = 'preparing' | 'staging' | 'restarting';

/** 应用内安装进度；staging 阶段给出已解压字节数与总量，其余阶段为 0 与未知。 */
export interface UpdateInstallProgress {
  phase: UpdateInstallPhase;
  received: number;
  total: number | null;
}

export interface UpdateInstallResult {
  ok: boolean;
  /** 宿主无法自动完成安装（如 macOS 无写入权限），需要用户手动打开安装包。 */
  requiresManualInstall?: boolean;
  /** 已校验的安装包丢失或被改动：不能再次安装，需要重新下载。 */
  downloadRequired?: boolean;
  error?: string;
}

/** macOS 自动回滚对外的原因分类。 */
export type MacUpdateRollbackReason = 'launch_failed' | 'ready_timeout' | 'install_failed';

/** macOS 应用内更新自动回滚后留下的一次性结果；读取后即消费，不跨重启重复提示。 */
export interface MacUpdateRollbackResult {
  status: 'rolled_back';
  reason: MacUpdateRollbackReason;
  /** 尝试升级到的版本；旧版未提供时为空字符串。 */
  version: string;
  /** 已下载并校验过的安装包路径，供用户手动重试。 */
  packagePath: string | null;
  /** 回滚发生时间（ISO 8601）。 */
  at: string;
}

/** 主进程持有的更新任务状态：窗口被托盘释放后，新窗口据此恢复进度与安装入口。 */
export interface UpdateTaskState {
  taskId: string;
  kind: 'download' | 'install';
  version: string;
  phase: UpdateDownloadPhase | UpdateInstallPhase | 'idle';
  received: number;
  total: number | null;
  filePath: string | null;
  error: string | null;
  requiresManualInstall?: boolean;
}

export interface UpdateCheckResult {
  currentVersion: string;
  latestVersion: string;
  hasUpdate: boolean;
  /** 已发现新版本，但因当前 macOS 版本或 CPU 架构不兼容而不提供安装入口。 */
  updateBlockedReason?: string | null;
  /** 更新被阻断的结构化原因，用于区分系统版本与 CPU 架构不兼容。 */
  updateBlockedCode?: 'macos-version' | 'macos-architecture' | null;
  /** 新版本要求的 macOS 版本；仅在不兼容结果中出现。 */
  minimumSystemVersion?: string | null;
  notes: string;
  publishedAt: string | null;
  downloadUrl: string | null;
  /** 当前平台（含芯片架构）对应的安装包记录，应用内下载据此校验 SHA-256。 */
  download: UpdateDownloadAsset | null;
  feedUrl: string;
  checkedAt: string;
  downloads?: Record<string, UpdateDownloadAsset>;
}

export interface WriteRecovery {
  id: string;
  turnId: string;
  filePath: string;
  createdAt: string;
  source: 'file' | 'checkpoint' | 'merge';
  state: 'applied' | 'unchanged' | 'conflict' | 'unavailable';
  beforeHash: string;
  afterHash: string;
  observedHash: string | null;
  canApply: boolean;
  preview?: string;
}

export interface MessageQueueMessageItem {
  id: string;
  kind: 'message';
  /** 本地入队时间；仅用于排队耗时诊断，不参与授权或调度判断。 */
  queuedAt?: string;
  /** 入队瞬间已冻结协同快照；队列文本编辑只改正文，不替换快照。 */
  input: MessageInput;
  targetTurnId?: string;
  /** 仅服务端内部绑定：该队列项对应的执行记录 ID，绝不接受外部客户端传入。 */
  executionRunId?: string;
  /** 仅服务端内部填充的独立执行来源信息，供前端明确展示任务/Bot 来源与跳转入口。 */
  executionSource?: {
    kind: 'task' | 'bot' | 'schedule';
    taskId?: string;
    botId?: string;
    label?: string;
  };
}

export interface MessageQueueWorkflowItem {
  id: string;
  kind: 'workflow';
  workflow: WorkflowStartInput;
}

export interface MessageQueueDagItem {
  id: string;
  kind: 'dag';
  /** 入队前已冻结完整图快照的自由运行；出队只启动这条运行。 */
  runId: string;
  /** 入队时复制到队列，保证队列界面不必额外查询运行即可显示和编辑。 */
  title: string;
  prompt: string;
  attachmentCount: number;
}

export type MessageQueueItem = MessageQueueMessageItem | MessageQueueWorkflowItem | MessageQueueDagItem;

export interface MessageQueue {
  sessionId: string;
  revision: number;
  paused: string | null;
  items: MessageQueueItem[];
}

export interface PendingApprovalTarget {
  approvalId: string;
  sessionId: string;
  workflowId?: string;
  dagRunId?: string;
  dagNodeId?: string;
  label?: string;
}

export interface SessionActivity {
  usage?: Pick<TaskUsage, 'elapsedMs' | 'calls' | 'inputTokens' | 'outputTokens' | 'partialCalls' | 'timeLimitMs' | 'tokenLimit' | 'costSummary' | 'knownCostUsd' | 'costStatus'>;
  workflowStatus?: WorkflowRunStatus;
  round?: number;
  issue?: 'interrupted' | 'writes' | 'steps' | 'access' | 'timeout' | 'network' | 'quota' | 'context' | 'workflow' | 'execution';
  queueCount?: number;
  queueRevision?: number;
  queuePaused?: boolean;
  queuePausedReason?: string;
  queueWorkflowCount?: number;
  recoveryCount: number;
  sessionId: string;
  status: 'pending' | 'running' | 'paused' | 'failed' | 'interrupted' | 'completed' | 'cancelled';
  updatedAt: string;
  workflowId?: string;
  approvalIds: string[];
  /** 精确的待审批目标列表（含普通权限审批与所有并发 DAG 人工确认节点），避免用一个 sessionId 代表全部。 */
  approvalTargets?: PendingApprovalTarget[];
  activeWorkers: number;
}

export type TaskHistoryRange = '24h' | '7d' | '30d';
export type TaskHistoryStatus = 'completed' | 'failed' | 'interrupted' | 'cancelled';
export type TaskHistoryIssue = NonNullable<SessionActivity['issue']>;

export interface TaskHistoryRecord {
  id: string;
  sessionId: string;
  sessionTitle: string;
  workspaceName: string;
  promptExcerpt: string;
  turnId: string;
  status: TaskHistoryStatus;
  updatedAt: string;
  usage?: SessionActivity['usage'];
  workflowId?: string;
  workflowStatus?: WorkflowRunStatus;
  round?: number;
  issue?: SessionActivity['issue'];
}

export interface TaskHistorySummary {
  total: number;
  completed: number;
  failed: number;
  interrupted: number;
  cancelled: number;
  successRate: number | null;
  measured: number;
  calls: number;
  tokens: number;
  partial: boolean;
  medianMs: number | null;
}

export interface TaskHistoryTrendPoint {
  key: string;
  label: string;
  startAt: string;
  endAt: string;
  taskCount: number;
  completed: number;
  failed: number;
  cancelled: number;
  successRate: number | null;
  medianMs: number | null;
  tokens: number;
}

export interface TaskHistory {
  range: TaskHistoryRange;
  from: string;
  generatedAt: string;
  query: string;
  status: TaskHistoryStatus | 'all';
  issue: TaskHistoryIssue | 'all';
  counts: {
    all: number;
    completed: number;
    failed: number;
    interrupted: number;
    cancelled: number;
  };
  summary: TaskHistorySummary;
  trend: TaskHistoryTrendPoint[];
  truncated: boolean;
  /** 加载更早记录时原样传给下一次历史查询，不包含任务正文。 */
  nextBefore?: string;
  records: TaskHistoryRecord[];
}

/** 桌面通知点击后由主进程交给工作台的导航目标，只包含会话与任务标识。 */
export interface TaskNavigationTarget {
  sessionId: string;
  /** 任务卡深链接：定位到任务中心的任务清单并选中该卡。 */
  projectTaskId?: string;
  /** Bot 深链接：定位到“我的 Bot”的指定 Bot。 */
  botId?: string;
  workflowId?: string;
  approvalId?: string;
  dagRunId?: string;
  dagNodeId?: string;
}

/** 后台任务结果通知的本地勿扰时段。 */
export interface TaskNotificationQuietHours {
  enabled: boolean;
  /** 本地时间 HH:mm。 */
  start: string;
  /** 本地时间 HH:mm，允许早于开始时间以表示跨午夜。 */
  end: string;
}

/** 后台任务通知偏好，分别控制成功完成和失败结果。 */
export interface TaskNotificationSettings {
  completed: boolean;
  failed: boolean;
  /** 只静默后台任务结果通知，不影响待审批提醒和手动测试通知。 */
  quietHours?: TaskNotificationQuietHours;
  /** 单独静音后台任务结果通知的会话标识，不影响待审批提醒。 */
  mutedSessionIds?: string[];
}

/** 请求同一人工审批的 Worker。卡片只在完整动作、目录和风险均相同时合并。 */
export interface ApprovalApplicant {
  requestedAt?: string;
  taskId: string;
  role: string;
  cwd: string;
}

export interface PendingApprovalRecord extends Turn {
  budget?: true;
  approvalId: string; callId: string; toolName: string; riskLevel: 'L2' | 'L3';
  title: string; detail: string; commandOrPath: string;
  guardrailReason?: string; allowSession: boolean; sessionGrantLabel?: string;
  /** 普通对话省略；后台 Worker 会列出全部申请者，单 Worker 时也保留其身份与实际目录。 */
  applicants?: ApprovalApplicant[];
}

/** 执行中改方向相关接口的稳定原因码；文案可以调整，原因码保持不变。 */
export const turnInputReasonCodes = [
  'TURN_CHANGED', 'QUEUE_CHANGED', 'GUIDANCE_UNAVAILABLE', 'OPERATION_ACTIVE', 'REQUEST_ID_CONFLICT',
  'SETTLEMENT_BLOCKED', 'ROUTE_CHANGED', 'DELIVERY_UNKNOWN', 'UNSUPPORTED_INPUT', 'RESTART_INTERRUPTED', 'START_FAILED',
] as const;
export type TurnInputReasonCode = (typeof turnInputReasonCodes)[number];

/** 提示词润色接口的稳定原因码。 */
export const promptPolishReasonCodes = [
  'invalid_draft',
  'draft_too_long',
  'draft_contains_credentials',
  'polish_utility_required',
  'polish_fallback_confirmation',
  'polish_invalid_output',
  'polish_timeout',
  'polish_provider_error',
] as const;
export type PromptPolishReasonCode = (typeof promptPolishReasonCodes)[number];

export type PromptPolishRequest = z.infer<typeof promptPolishSchema>;
export type PromptPolishConfirmedFallback = NonNullable<PromptPolishRequest['confirmedFallback']>;
export type PromptPolishRoute = 'utility' | 'session_fallback';

export interface PromptPolishFallbackCandidate {
  providerId: string;
  providerName: string;
  modelId: string;
  connectionId?: string;
  connectionRevision: string;
  confirmationKey: string;
}

export type PromptPolishUsageCompleteness = 'complete' | 'partial' | 'unknown';

export interface PromptPolishUsage {
  inputTokens: number | null;
  outputTokens: number | null;
  cachedInputTokens: number | null;
  firstTokenMs: number | null;
  latencyMs: number;
  usageCompleteness: PromptPolishUsageCompleteness;
}

export interface PromptPolishResult {
  text: string;
  unchanged: boolean;
  route: PromptPolishRoute;
  providerId: string;
  providerName: string;
  modelId: string;
  usage: PromptPolishUsage;
  /** 语义边界存在扩大风险时返回 true，前端应展示原文/润色对比由用户确认替换。 */
  requiresConfirmation?: boolean;
  confirmationReason?: string;
}

/** 仅记录真实发出上游模型请求的记录（未发请求的阻断/拦截/确认不入库）。 */
export type UtilityUsageStatus = 'ok' | 'same' | 'invalid' | 'aborted' | 'timeout' | 'error';

export interface UtilityUsageLogEntry {
  id: string;
  kind: string;
  sessionId: string | null;
  workspaceId: string | null;
  providerId: string;
  modelId: string;
  route: string;
  status: UtilityUsageStatus;
  inputTokens: number | null;
  outputTokens: number | null;
  cachedInputTokens: number | null;
  firstTokenMs: number | null;
  latencyMs: number;
  createdAt: string;
}

export interface UtilityUsageSummary {
  kind: string | null;
  totalCount: number;
  byStatus: Partial<Record<UtilityUsageStatus, number>>;
  totalInputTokens: number;
  totalOutputTokens: number;
  totalCachedInputTokens: number;
  unknownUsageCount: number;
  partialUsageCount: number;
  avgLatencyMs: number;
  lastLatencyMs: number | null;
  recent: UtilityUsageLogEntry[];
}

export type TurnInputOperationKind = 'stop_and_send' | 'guidance';
/**
 * 停止当前轮并发送：stopping → settling → starting → committed，或进入 blocked / cancelled / requeued。
 * 引导：pending → accepted → delivered；本轮结束仍未送达为 missed，无法确认时为 uncertain，引擎拒绝为 rejected。
 * accepted 只表示引擎已受理或排队（如 Pi 的 steer 回执），不等于送达。
 */
export type TurnInputOperationState =
  | 'stopping' | 'settling' | 'starting' | 'committed' | 'blocked' | 'cancelled' | 'requeued'
  | 'pending' | 'accepted' | 'delivered' | 'missed' | 'uncertain' | 'rejected';
/** 停止当前轮并发送尚未了结的状态；同一会话最多存在一条。 */
export const unresolvedStopAndSend: readonly TurnInputOperationState[] = ['stopping', 'settling', 'starting', 'blocked'];
/** 已有结果、用户确认后即可清除的状态。 */
export const settledTurnInputStates: readonly TurnInputOperationState[] =
  ['committed', 'cancelled', 'requeued', 'rejected', 'delivered', 'missed', 'uncertain'];

export interface TurnInputOperation {
  requestId: string;
  sessionId: string;
  kind: TurnInputOperationKind;
  targetTurnId: string;
  state: TurnInputOperationState;
  revision: number;
  /** 尚未提交或仍在核对中的原文，供展示与恢复草稿；已提交或已转入队列后省略。 */
  content?: string;
  /** 引导记录进入本轮的通道；其他操作省略。 */
  channel?: TurnInputGuidanceChannel;
  queueRevision: number;
  newTurnId?: string;
  reasonCode?: TurnInputReasonCode;
  message?: string;
  createdAt: string;
  updatedAt: string;
}

/** step：内置引擎在下一个安全步骤注入；native：引擎提供受限在本轮内的引导通道；none：只能排队。 */
export type TurnInputGuidance = 'step' | 'native' | 'none';
/** 引导记录进入本轮的通道：step 经指令队列在安全步骤注入（队列条即它的进度）；steer 为外部引擎的实时引导。 */
export type TurnInputGuidanceChannel = 'step' | 'steer';

/** 当前活动轮次对执行中改方向的能力，由会话路由按实际连接计算。 */
export interface TurnInputTurnState {
  turnId: string;
  harnessId: HarnessId;
  guidance: TurnInputGuidance;
  guidanceReady: boolean;
  /** 已请求停止；此后不再接收引导，也不能再次登记停止并发送。 */
  stopping: boolean;
}

export interface TurnInputCapabilities {
  sessionId: string;
  turnId: string;
  revision: number;
  guidance: TurnInputGuidance;
  guidanceReady: boolean;
  canStopAndSend: boolean;
  canQueue: boolean;
  reason?: TurnInputReasonCode;
}

export interface TurnInputSnapshot {
  sessionId: string;
  revision: number;
  /** 空闲时为空；未决操作仍会返回。 */
  turn: TurnInputCapabilities | null;
  queueRevision: number;
  queueCount: number;
  queuePaused: string | null;
  operations: TurnInputOperation[];
  /** 优先消息仍在等待的收尾事项；没有等待中的操作时省略。 */
  blocking?: string;
}

export interface TurnInputChangedPayload {
  sessionId: string;
  requestId: string;
  kind: TurnInputOperationKind;
  revision: number;
  state: TurnInputOperationState;
  reasonCode?: TurnInputReasonCode;
}

export interface GuidanceResult {
  sessionId: string;
  turnId: string;
  mode: 'live' | 'queued';
  instruction?: { id: string; content: string };
  queue?: MessageQueue;
  /** 带 requestId 的引导返回真实进度，mode 只表示选择了本轮处理还是普通排队。 */
  operation?: TurnInputOperation;
  /** 命中了同一 requestId 的原记录：本次没有再次发送或入队，operation 是原请求当前的结果。 */
  replayed?: boolean;
}

export interface SessionHandoffAttachment {
  id: string;
  attachmentId?: string;
  seq: number;
  turnId?: string;
  round: number;
  kind: AttachmentKind;
  name: string;
  mime: string;
  size: number;
  sourcePrompt: string;
  /** 来源为编排输入附件时关联的运行与展示名称。 */
  sourceRunId?: string;
  sourceLabel?: string;
}

export interface SessionHandoffExcerpt {
  id: string;
  seq: number;
  turnId?: string;
  round: number;
  role: 'user' | 'assistant';
  content: string;
  fullLength: number;
  /** 内容已按长度上限保留原文切片；省略号仅作界面提示，不进入提交字段。 */
  truncated: boolean;
  /** 纯编排报告直接关联来源运行，不依赖此前是否出现过普通用户消息。 */
  sourceRunId?: string;
  sourceLabel?: string;
}

export interface SessionHandoffCodeReference {
  id: string;
  seq: number;
  turnId?: string;
  round: number;
  role: 'user' | 'assistant';
  /** 来源为编排报告时关联的运行与展示名称。 */
  sourceRunId?: string;
  sourceLabel?: string;
  path: string;
  startLine: number;
  endLine: number;
  reference: string;
  language?: string;
  excerpt: string;
  fullLength: number;
  truncated: boolean;
}

export interface SessionHandoffSelection {
  id: string;
  sessionId: string;
  harnessId: HarnessId;
  kind: 'attachment' | 'excerpt' | 'code';
  sourceSeq: number;
  sourceTurnId?: string;
  round: number;
  label: string;
  preview: string;
  status: 'pending' | 'sending' | 'paused' | 'delivered' | 'cancelled';
  turnId?: string;
  createdAt: string;
  deliveredAt?: string;
}

export interface SessionHandoffCard {
  sessionId: string;
  harnessId: HarnessId;
  attachments: SessionHandoffAttachment[];
  excerpts: SessionHandoffExcerpt[];
  codeReferences: SessionHandoffCodeReference[];
  pending: SessionHandoffSelection[];
}

export type SkillUnavailableReason = 'missing' | 'disabled' | 'plugin-disabled' | 'project-scope';

export interface SkillUnavailableNotice {
  id: string;
  name?: string;
  reason: SkillUnavailableReason;
}

export type LoadedSkillTrigger = 'explicit' | 'always' | 'matched' | 'on_demand';
export type LoadedSkillStatus = 'prepared' | 'reused' | 'delivered' | 'invoked';

export interface LoadedSkillNotice {
  id: string;
  name: string;
  trigger: LoadedSkillTrigger;
  /** 技能在本轮中的真实状态：prepared=已准备正文，reused=复用同线程已送达正文，delivered=已随请求送达引擎/模型，invoked=被工具显式调用。 */
  status?: LoadedSkillStatus;
  /** 技能按需加载时的模型说明原因。 */
  reason?: string;
  /** 技能内容指纹（用于同上下文去重与版本校验）。 */
  fingerprint?: string;
  /** 技能或所属插件版本号。 */
  version?: string;
}

export interface StreamEvents {
  queue_changed: Pick<MessageQueue, 'sessionId' | 'revision'>;
  workflow_updated: Turn & { run: WorkflowRun };
  dag_workflow_updated: { sessionId: string; run: DagWorkflowRun };
  workflow_delta: Turn & {
    runId: string;
    revision: number;
    /** 仅包含本轮变化阶段，避免轨迹刷新反复携带整条运行及已完成阶段的 Diff。 */
    stages: WorkflowStageRecord[];
  };
  task_dispatched: TaskDispatchedPayload;
  task_progress: TaskProgressPayload;
  task_completed: TaskCompletedPayload;
  worktree_ready: WorktreeReadyPayload;
  task_merged: TaskMergedPayload;
  task_discarded: TaskDiscardedPayload;
  task_draft_submitted: TaskDraftSubmittedPayload;
  /** Worker 完成时真实 Diff 超出声明 fileScope：记录已标记越界，采纳默认被阻断。 */
  task_out_of_scope: TaskOutOfScopePayload;
  user_message: Turn & {
    content: string; attachedFiles: string[]; attachments: AttachmentMeta[]; skillIds?: string[];
    replyTo?: MessageReplyReference;
    /** 发起该消息时的执行配置快照（不含密钥），供异常原地重试恢复使用。 */
    harnessId?: HarnessId;
    modelId?: string;
    providerId?: string;
    reasoning?: ReasoningLevel;
    scene?: Scene;
  };
  turn_instruction: Turn & { id: string; content: string };
  turn_started: Turn & {
    scene: Scene;
    modelId: string;
    harnessId: HarnessId;
    providerId?: string;
    modelSource?: z.infer<typeof sessionModelSourceSchema>;
  };
  harness_switched: HarnessSwitchedPayload;
  harness_handoff_result: HarnessHandoffResultPayload;
  harness_resume_fallback: Turn & { harnessId: HarnessId; reason?: HandoffFallbackReason; message?: string };
  checkpoint_created: CheckpointCreatedPayload;
  text_delta: Turn & { delta: string };
  reasoning_delta: Turn & { delta: string };
  tool_call: Turn & ToolPosition & {
    callId: string; toolName: string; args: object; argsRef?: string; riskLevel: Risk; mcp?: ToolMcpMeta;
  };
  tool_result: Turn & ToolPosition & {
    callId: string; toolName: string; ok: boolean; summary: string; output: unknown; outputRef?: string;
    durationMs: number; code?: number; execution?: ToolExecutionTrace; mcp?: ToolMcpMeta;
  };
  approval_required: Omit<PendingApprovalRecord, 'allowSession'> & { allowSession?: boolean };
  approval_resolved: Turn & ResolveApprovalResult;
  snapshot_created: Turn & { source?: 'export' | 'restore' | 'copy'; snapshot: Pick<Snapshot, 'id' | 'filePath' | 'isNew' | 'additions' | 'deletions' | 'diffText'> };
  session_title_updated: { sessionId: string; title: string };
  bot_schedule_result: {
    sessionId: string;
    scheduleId: string;
    runId: string;
    outcome: 'succeeded' | 'failed' | 'cancelled';
    summary: string;
    runSessionId: string | null;
    notification: 'always' | 'on_anomaly';
  };
  /** 本轮显式选择的技能未能加载；由界面直接提示，不依赖模型转述。 */
  skill_unavailable: Turn & { skills: SkillUnavailableNotice[] };
  /** 本轮实际注入正文的技能清单（不含仅放进目录简介的候选技能）。 */
  skills_loaded: Turn & { skills: LoadedSkillNotice[] };
  task_usage: TaskUsage;
  turn_metrics: SseTurnMetricsPayload;
  session_compacted: SessionCompactedPayload;
  context_status: ContextStatusPayload;
  artifact_preview: ArtifactPreviewPayload;
  subagent_started: SubagentEventPayload & { task: string };
  subagent_completed: SubagentEventPayload & {
    ok: boolean; summary: string; durationMs: number;
    /** 明确终态区分完整、部分完成、失败与取消（旧事件缺省时按 ok / incomplete 兼容）。 */
    status?: 'completed' | 'partial' | 'failed' | 'cancelled';
    /** 长度截断或单次超窗后无法完整续接：summary 为已保留的部分结果。 */
    incomplete?: boolean;
    /** 部分完成的具体原因说明。 */
    incompleteReason?: string;
    /** 仅展示摘要超过 8000 字被节选（并非模型未完成生成）。 */
    summaryTruncated?: boolean;
    /** 完整结果正文（summary 仅用于展示，超过 8000 字时被截断）。 */
    result?: string;
  };
  browser_state_updated: BrowserSessionState & { turnId?: string };
  browser_handoff_required: Turn & { mode: BrowserMode; reason: string; url: string };
  browser_handoff_resolved: { sessionId: string; action: BrowserHandoffAction; url: string };
  /** 电脑操作状态变化：只带应用名、窗口标题、阶段与阻塞原因，不带控件内容。 */
  desktop_state_updated: DesktopPublicState & { turnId?: string };
  desktop_handoff_required: Turn & { windowBindingId: string; appName: string; title: string; reason: string };
  desktop_handoff_resolved: { sessionId: string; action: BrowserHandoffAction; windowBindingId: string };
  turn_completed: SseTurnMetricsPayload & {
    /** 服务端实际结束时间。实时推送与断线重放复用同一值，旧事件可能缺失。 */
    createdAt?: string;
    answerStart?: number; finishReason: 'stop' | 'aborted'; stepLimitReached?: boolean;
    /** 主 Agent 结束时仍在排队或运行的后台 Worker 数；大于 0 时会话保持后台运行态。 */
    unfinishedTaskCount?: number;
    /** 主 Agent 提前退出而后台 Worker 尚未终态；后续以 task_* 事件与服务端任务记录为准。 */
    awaitingWorkers?: true;
  };
  turn_error: Turn & {
    /** 服务端实际结束时间。实时推送与断线重放复用同一值，旧事件可能缺失。 */
    createdAt?: string;
    code: number; message: string; recoverable?: boolean;
    errorCategory?: TurnErrorCategory;
    outcomeStatus?: 'failed' | 'outcome_unknown';
    recoveryMode?: TurnRecoveryMode;
    sideEffectsObserved?: boolean;
    confirmedZeroExecution?: boolean;
    autoRetried?: boolean;
    diagnosticId?: string;
  };
  /** 轮次能力或未决操作发生变化；只带标识、状态与版本，界面按版本重新查询，不携带正文。 */
  turn_input_capabilities_changed: { sessionId: string; turnId?: string; revision: number };
  turn_input_changed: TurnInputChangedPayload;
  /** 仅通知状态变更，不在事件流中携带服务配置。 */
  mcp_servers_updated: { at: string };
  /** 后台异步复检发现引擎可用性、登录态、版本或模型清单变化时广播。 */
  harnesses_updated: { at: string; harnessIds: HarnessId[] };
  /** 项目任务与执行记录的轻量变更通知。 */
  project_control_updated: import('./project-control.ts').ProjectControlUpdatedPayload;
  /** 个人助手配置、话题、记忆、守望与草案的轻量变更通知。 */
  assistant_updated: import('./personal-assistant.ts').AssistantUpdatedPayload;
  assistant_message: {
    sessionId: string;
    id: string;
    content: string;
    watchId?: string | null;
    taskId?: string | null;
    runId?: string | null;
    workspaceId?: string | null;
    evidence?: unknown;
    createdAt: string;
  };
  heartbeat: { ts: number; replayGap?: boolean };
}

/** createdAt 随终态事件写入 SSE 载荷并随重放帧原样复用，不在广播层另行生成。 */
export type Publish = <K extends keyof StreamEvents>(
  type: K, data: StreamEvents[K], replayTurnId?: string, eventId?: string, createdAt?: string,
) => void;

export interface HostBridge {
  encrypt(value: string): string;
  decrypt(ciphertext: string): string;
  browser?: BrowserHostBridge;
  /** 电脑操作原生宿主；旧宿主或测试环境可以不提供，此时能力如实返回不可用。 */
  desktop?: DesktopHostBridge;
}

export interface DatabaseStats {
  diskBytes: number;
  databaseBytes: number;
  freeBytes: number;
  cacheBytes: number;
  walBytes: number;
}

export interface RuntimeConfig {
  baseUrl: string;
  token: string;
}

export interface VersionStorage {
  keep: number; days: number; plan: string;
  backups: number; contents: number; protectedBytes: number;
  affected: string[];
  affectedCount: number;
  count: number; eligible: number; reclaimable: number; removed: number; released: number;
  incomplete: boolean;
  scope: 'session' | 'all';
  quotaBytes: number;
  files: VersionStorageFile[];
  sessions: VersionStorageSession[];
  cleanup: VersionCleanupRecord[];
  selection: VersionStorageSelection[];
  filesLimited: boolean;
  schedule: VersionStorageSchedule;
  reminder: VersionStorageReminder;
  reminderHistory: VersionReminderHistoryEntry[];
}

export interface VersionStorageSchedule {
  enabled: boolean;
  mode: VersionScheduleMode;
  intervalHours: number;
  dailyTime: string;
  timeZone: string;
  quotaOnly: boolean;
  notify: boolean;
  retryCount: number;
  retryScheduledFor: string | null;
  maxRetries: number;
  lastRunAt: string | null;
  nextRunAt: string | null;
  lastResult: VersionScheduleRun | null;
  history: VersionScheduleHistoryEntry[];
}

export interface VersionScheduleRun {
  at: string;
  trigger: 'manual' | 'schedule' | 'retry';
  status: 'cleaned' | 'empty' | 'within-quota' | 'failed';
  removed: number;
  released: number;
  message: string;
  scheduledFor?: string | null;
  catchUp?: boolean;
  missedCount?: number;
  retryAttempt?: number;
  nextRetryAt?: string | null;
}

export interface VersionScheduleHistoryEntry {
  id: string;
  scheduledFor: string | null;
  startedAt: string;
  trigger: 'manual' | 'schedule' | 'retry';
  status: VersionScheduleRun['status'];
  removed: number;
  released: number;
  message: string;
  catchUp: boolean;
  missedCount: number;
  retryAttempt: number;
  nextRetryAt: string | null;
}

export type VersionReminderChannel = 'in-app' | 'system';

export interface VersionReminderHistoryEntry {
  id: string;
  createdAt: string;
  kind: VersionStorageReminder['kind'];
  message: string;
  channel: VersionReminderChannel;
  signature: string;
}

export interface VersionStorageReminder {
  needed: boolean;
  kind: 'quota' | 'eligible' | 'schedule-failed' | 'retention-failed' | 'retention-blocked' | null;
  message: string;
  signature: string;
}

export type VersionDiffExportField = 'address' | 'before' | 'after';
export type VersionDiffCellChange = 'changed' | 'added' | 'removed';
export type VersionScheduleMode = 'interval' | 'daily';
export type NotificationStatus = { supported: boolean };
export type WorkbookFilterRange = 'current' | 'all';
export type WorkbookFilterField = 'all' | VersionDiffExportField;

export interface WorkbookFilterPortable {
  name: string;
  range: WorkbookFilterRange;
  field: WorkbookFilterField;
  query: string;
  kinds: VersionDiffCellChange[];
}

export interface StorageOverview {
  totalBytes: number;
  database: DatabaseStats;
  history: {
    bytes: number;
    backups: number;
    contents: number;
    count: number;
    protectedBytes: number;
    reclaimable: number;
    sessions: VersionStorageSession[];
    sessionsLimited: boolean;
    files: VersionStorageFile[];
    filesLimited: boolean;
    incomplete: boolean;
  };
  attachments: {
    bytes: number; files: number; incomplete: boolean;
    items: StorageFileEntry[]; itemsLimited: boolean;
  };
  exports: {
    bytes: number; files: number; incomplete: boolean;
    items: StorageFileEntry[]; itemsLimited: boolean;
  };
  limited: boolean;
  scannedAt: string;
  trend: StorageUsagePoint[];
}

export interface StorageUsagePoint {
  at: string;
  totalBytes: number;
  databaseBytes: number;
  historyBytes: number;
  attachmentBytes: number;
  exportBytes: number;
}

export interface StorageFileEntry {
  area: 'attachments' | 'exports';
  sessionId: string;
  sessionTitle: string;
  name: string;
  path: string;
  bytes: number;
  modifiedAt: string;
  referenced: boolean;
}

export interface StorageDeletion {
  overview: StorageOverview | null;
  removedBytes: number;
  removedFiles: number;
}

export interface StorageDeletionItemResult {
  area: 'attachments' | 'exports';
  path: string;
  status: 'removed' | 'failed';
  removedFiles: number;
  removedBytes: number;
  error: string | null;
}

export interface StorageBatchDeletion extends StorageDeletion {
  removedEntries: number;
  failedEntries: number;
  status: 'completed' | 'partial' | 'failed';
  items: StorageDeletionItemResult[];
}

export interface StorageRetentionRule {
  enabled: boolean;
  maxAgeDays: number;
  maxBytes: number;
}

export interface StorageRetentionPolicyInput {
  attachments: StorageRetentionRule;
  exports: StorageRetentionRule;
  autoEnabled: boolean;
  intervalHours: number;
  totalMaxBytes: number;
}

export type StorageRetentionTrigger = 'manual' | 'schedule' | 'retry';
export type StorageRetentionStatus = 'cleaned' | 'partial' | 'empty' | 'blocked' | 'failed';

export interface StorageRetentionRun {
  id: string;
  at: string;
  trigger: StorageRetentionTrigger;
  status: StorageRetentionStatus;
  removedEntries: number;
  failedEntries: number;
  removedFiles: number;
  removedBytes: number;
  items: StorageDeletionItemResult[];
  message: string;
  scheduledFor: string | null;
  catchUp: boolean;
  missedCount: number;
  retryAttempt: number;
  nextRetryAt: string | null;
}

export interface StorageRetentionPolicy extends StorageRetentionPolicyInput {
  retryCount: number;
  retryScheduledFor: string | null;
  nextRetryAt: string | null;
  maxRetries: number;
  nextRunAt: string | null;
  lastRunAt: string | null;
  lastResult: StorageRetentionRun | null;
  history: StorageRetentionRun[];
}

export type StorageRetentionArea = 'attachments' | 'exports';
export type StorageRetentionReason = 'age' | 'size' | 'budget';

export interface StorageRetentionFile extends StorageFileEntry {
  reclaimableBytes: number;
  reasons: StorageRetentionReason[];
}

export interface StorageRetentionAreaState {
  area: StorageRetentionArea;
  scanned: boolean;
  bytes: number;
  files: number;
  protectedBytes: number;
  protectedFiles: number;
  incomplete: boolean;
  eligibleFiles: number;
  eligibleBytes: number;
  remainingBytes: number;
  overLimitBytes: number;
  preview: StorageRetentionFile[];
  previewLimited: boolean;
}

export interface StorageRetentionState {
  policy: StorageRetentionPolicy;
  areas: Record<StorageRetentionArea, StorageRetentionAreaState>;
  totalBytes: number;
  totalMaxBytes: number;
  totalOverLimitBytes: number;
  plan: string;
  incomplete: boolean;
  truncated: boolean;
  timeline: StorageTimelineEntry[];
}

export interface StorageTimelineEntry {
  id: string;
  at: string;
  kind: 'run' | 'usage';
  run: StorageRetentionRun | null;
  usage: StorageUsagePoint | null;
}

export interface StorageRetentionRunResult {
  state: StorageRetentionState;
  overview: StorageOverview | null;
  run: StorageRetentionRun;
}

export interface VersionStorageSelection {
  sessionId: string;
  path: string;
}

export interface VersionStorageFile extends VersionStorageSelection {
  sessionTitle: string;
  copies: number;
  bytes: number;
  protectedBytes: number;
  eligible: number;
  reclaimable: number;
}

export interface VersionStorageSession {
  id: string;
  title: string;
  copies: number;
  bytes: number;
  protectedBytes: number;
  eligible: number;
  reclaimable: number;
}

export interface VersionCleanupRecord {
  id: string;
  createdAt: string;
  sessionId: string;
  sessionTitle: string;
  scope: 'session' | 'all';
  files: string[];
  copies: number;
  released: number;
  keep: number;
  days: number;
  quotaBytes: number;
  trigger: 'manual' | 'system';
}

export interface MovePreview {
  path: string;
  issue?: string;
  choices: { destination: string; plan?: string; conflict?: string }[];
}

export interface MoveResult {
  preview?: MovePreview[];
  linked?: number;
  candidates: string[];
  limited?: boolean;
  digest?: string;
  matched?: boolean;
  path?: string;
}

export interface SheetChanges {
  name: string;
  status: 'added' | 'removed' | 'changed' | 'same';
  count: number;
  cells: { address: string; before: string | null; after: string | null }[];
}

export interface WorkbookDiffPage {
  sheet: string;
  page: number;
  pageSize: number;
  pages: number;
  cells: { address: string; before: string | null; after: string | null }[];
}

export interface FileVersion {
  origin?: string;
  id: string;
  source: 'write' | 'export' | 'restore' | 'copy' | 'git' | 'before' | 'mention';
  createdAt: string;
  reverted?: boolean;
  version?: string;
  turnId?: string;
  task?: string;
  callId?: string;
}

export interface FileVersions {
  origins?: string[];
  moves?: { origin: string; linkedTo?: string; createdAt: string }[];
  movedTo?: string;
  path: string;
  missing: boolean;
  items: FileVersion[];
  limited: boolean;
}

export interface VersionDiff {
  sheets?: SheetChanges[];
  workbook?: WorkbookDiffPage;
  excelNotice?: string;
  missing?: boolean;
  currentHash: string;
  versionHash: string;
  currentBytes: number;
  versionBytes: number;
  diff?: string;
  truncated?: boolean;
}

export interface SessionFile {
  path: string;
  source: 'created' | 'modified' | 'export' | 'mentioned';
  bytes: number;
  modified: number;
}

export interface FileCatalog {
  deleted: SessionFile[];
  files: SessionFile[];
  limited: boolean;
}

export interface DeliverableContext {
  messageId?: string;
  turnId?: string;
  rawReference?: string;
  /** 外部单文件只读授权标识。 */
  grantId?: string;
  /** 引用来源：catalog 表示来自会话产物列表的精确相对路径（含根路径裸文件名）。 */
  source?: 'catalog';
}

export type DeliverableErrorReason =
  | 'needs_selection'
  | 'unresolved'
  | 'ambiguous'
  | 'incomplete'
  | 'denied'
  | 'missing'
  | 'changed'
  | 'expired'
  | 'read_failed';

export type DeliverableKind = 'file' | 'directory';

/** HTML 静态视觉预览的资源内联与安全拦截摘要 */
export interface HtmlPreviewResourceSummary {
  /** 已安全内联的本地相对样式表数量 */
  inlinedStylesheets: number;
  /** 已安全内联的本地相对图片/字体数量 */
  inlinedAssets: number;
  /** 已拦截的 <script> 标签数量 */
  blockedScripts: number;
  /** 已剥离的内联 on* 事件属性数量 */
  strippedEventHandlers: number;
  /** 已拦截的危险嵌入式标签数量（iframe/object/embed/base/meta refresh 等） */
  blockedEmbeds: number;
  /** 是否包含依赖脚本绘制的 canvas 元素 */
  hasCanvas: boolean;
  /** 是否疑似纯脚本驱动空壳（无有效静态内容但包含脚本） */
  scriptOnlyShell: boolean;
  /** 被拦截的外部网络资源样本（去重，上限 16 条） */
  blockedExternal: string[];
  /** 被拦截的未授权/越界/外部单文件相邻本地资源样本（去重，上限 16 条） */
  blockedUnauthorized: string[];
  /** 缺失或不可读的本地相对资源样本（去重，上限 16 条） */
  missingLocal: string[];
  /** 超过大小/数量/总预算限制而未内联的资源样本（去重，上限 16 条） */
  skippedByLimit: string[];
  /** 是否触发总内联预算上限 */
  budgetExceeded: boolean;
}

/** HTML 静态视觉预览构建结果 */
export interface HtmlVisualPreview {
  status: 'ready' | 'too_large' | 'invalid';
  /** 仅 status === 'ready' 时提供：已注入强制预览 CSP 并完成资源内联与净化的 srcdoc */
  srcdoc?: string;
  /** 静态推断的设计参考画布宽度（像素，默认 1280，范围 360..1920） */
  designWidth?: number;
  /** 无法预览时的中文明确提示 */
  reason?: string;
  /** 超限上限字节数 */
  maxBytes?: number;
  summary: HtmlPreviewResourceSummary;
}

export interface DeliverableInfo {
  name: string;
  path: string;
  kind: DeliverableKind;
  /** 相对当前工作空间或会话导出目录的稳定路径，用于代码引用与跨 Agent 交接。 */
  referencePath?: string;
  bytes: number;
  modified: number;
  /** 当前文件状态与身份的版本标识，用于拒绝旧地址读取被覆盖后的同名文件。 */
  revision: string;
  /** 外部单文件只读授权标识（仅工作区外已授权文件返回）。 */
  externalGrantId?: string;
  /** true 表示当前预览来自本会话单文件只读授权，不支持版本恢复与编辑。 */
  externalReadOnly?: boolean;
  text?: string;
  truncated?: boolean;
  image?: string;
  pdf?: Uint8Array;
  /** 可交给应用内播放器直接播放的视频 MIME 类型。 */
  video?: string;
  /** HTML 静态视觉预览结果（仅 .html / .htm 产物返回）。 */
  htmlPreview?: HtmlVisualPreview;
  table?: { sheets: string[]; sheet: string; columns: string[]; rows: string[][]; totalRows: number };
  notice?: string;
}

export type DeliverableAction = 'preview' | 'reveal' | 'openWith' | 'inspect' | 'openDirectory' | 'copyPath';
export type DeliverableResult =
  | { ok: true; info?: DeliverableInfo }
  | {
      ok: false;
      message: string;
      code?: number;
      reason?: DeliverableErrorReason;
      resolvedPath?: string;
      candidates?: string[];
      canSelectFile?: boolean;
      hasHistoryHint?: boolean;
    };

export type WorkbenchWindowState = 'visible' | 'minimized' | 'tray';

export interface WorkbenchVisibilitySnapshot {
  windowId: number;
  state: WorkbenchWindowState;
  seq: number;
  restoreSeq: number;
}

export interface WorkbenchRestoreDiagSample {
  windowId: number;
  seq: number;
  restoreSeq: number;
  phase: 'raf1' | 'raf2' | 'resume-refresh';
  elapsedMs: number;
  refreshCount?: number;
}

export interface RendererJankSample {
  kind: 'long-task' | 'animation-frame';
  durationMs: number;
  thresholdMs: number;
}

export interface CreaOneHostBridge {
  saveVersionAs(sessionId: string, path: string, version: string, versionHash: string): Promise<{
    saved: boolean; message?: string;
  }>;
  saveTaskHistory(name: string, csv: string): Promise<{ saved: boolean; filePath?: string; message?: string }>;
  saveDiffAs(sessionId: string, path: string, version: string, versionHash: string, currentHash: string,
    base?: string, sheet?: string, query?: string, fields?: string[], kinds?: string[]): Promise<{
      saved: boolean; message?: string; rows?: number;
    }>;
  exportWorkbookFilters?(presets: WorkbookFilterPortable[], suggestedName: string): Promise<{
    saved: boolean; count?: number; message?: string;
  }>;
  importWorkbookFilters?(): Promise<{
    opened: boolean; presets?: WorkbookFilterPortable[]; message?: string;
  }>;
  revealStorageEntry?(area: 'attachments' | 'exports', path: string): Promise<{ ok: boolean; message?: string }>;
  deliverable(sessionId: string, path: string, action: DeliverableAction, sheet?: string, context?: DeliverableContext): Promise<DeliverableResult>;
  selectExternalDeliverable?(sessionId: string, expectedWorkspaceId: string, expectedPath?: string, rawReference?: string): Promise<DeliverableResult & { canceled?: boolean }>;
  revokeExternalDeliverable?(sessionId: string, grantId: string): Promise<{ ok: boolean }>;
  getRuntimeConfig(): Promise<RuntimeConfig>;
  pickDirectory(): Promise<string | null>;
  windowControl(action: 'minimize' | 'maximize' | 'close-to-tray'): Promise<void>;
  /** 同步当前主题，避免 Windows 恢复最小化窗口时先露出默认白底。 */
  setWindowTheme?(theme: 'light' | 'dark' | {
    preference: import('../../common/appearance.ts').ThemePreference;
    resolved: import('../../common/appearance.ts').ResolvedTheme;
  }): Promise<void>;
  listSystemFonts?(options?: { refresh?: boolean }): Promise<import('../../common/appearance.ts').SystemFontMeta[]>;
  /** 查询当前工作台真实窗口状态（用于关闭后台节流后仍准确暂停最小化/托盘轮询）。 */
  getWorkbenchWindowState?(): Promise<WorkbenchVisibilitySnapshot | null>;
  /** 订阅主进程推送的工作台真实窗口状态。 */
  onWorkbenchWindowState?(listener: (snapshot: WorkbenchVisibilitySnapshot) => void): () => void;
  /** 诊断开关开启时上报脱敏的恢复帧耗时与补查计数，不包含消息正文或路径。 */
  reportRestoreDiag?(sample: WorkbenchRestoreDiagSample): void;
  /** 渲染线程卡顿超过阈值时上报耗时，不包含正文、路径或会话内容。 */
  reportJank?(sample: RendererJankSample): void;
  /** 主进程在销毁工作台前请求保存草稿、当前会话和滚动位置。 */
  onTraySleepPrepare?(listener: () => void | Promise<void>): () => void;
  /** 后台任务状态或审批列表变化时触发轻量补全，替代未打开任务中心时的定时请求。 */
  onActivityChanged?(listener: (change: ActivityChangedSignal) => void): () => void;
  /** 点击后台通知后，将原会话、审批或编排目标交给工作台。 */
  onTaskOpen?(listener: (target: TaskNavigationTarget) => void): () => void;
  /** 同步界面里的审批通知偏好，供窗口隐藏期间主进程独立提醒。 */
  setApprovalNotifications?(enabled: boolean): Promise<boolean>;
  notifyApproval?(target?: TaskNavigationTarget): Promise<boolean>;
  /** 同步后台任务成功与失败通知偏好，供窗口隐藏、最小化或失焦时由主进程独立提醒。 */
  setTaskNotifications?(settings: TaskNotificationSettings): Promise<boolean>;
  /** 发送一条测试桌面通知，用于核对系统通知权限和显示设置。 */
  notifyTest?(): Promise<boolean>;
  notifyStorage?(): Promise<boolean>;
  notificationStatus?(): Promise<NotificationStatus>;
  copyText?(text: string): Promise<boolean>;
  /** 按需采样主进程、界面、GPU 与外部子进程占用；不轮询也不终止进程。 */
  diagnoseProcesses?(): Promise<ProcessMemoryDiagnostic>;
  getPlatformInfo(): Promise<{ platform: 'win32' | 'darwin' | 'linux'; version: string }>;
  openExternal(url: string): Promise<{ opened: boolean }>;
  /** 打开受信任的系统权限设置页（仅允许固定权限枚举，不开放任意 URL Scheme）。 */
  openDesktopPermissionSettings?(pane: import('../../common/computer-use.ts').DesktopPermissionKey): Promise<{ opened: boolean; reason?: string }>;
  /** 试注册全局唤起快捷键，空字符串表示关闭；无效或被占用时保留原快捷键并返回 false。 */
  setGlobalShortcut(accelerator: string): Promise<{ ok: boolean }>;
  /** 在工作台内下载当前平台的更新安装包；未提供时界面回退为浏览器下载。 */
  downloadUpdate?(asset: UpdateDownloadAsset, onProgress?: (progress: UpdateDownloadProgress) => void, version?: string): Promise<UpdateDownloadResult>;
  cancelUpdateDownload?(taskId?: string): Promise<void>;
  /** 退出工作台并启动已下载的安装包完成升级；安装准备进度通过回调回报。 */
  installUpdate?(filePath: string, onProgress?: (progress: UpdateInstallProgress) => void, version?: string): Promise<UpdateInstallResult>;
  /** 主进程当前持有的下载/安装状态；新窗口在重新订阅前先查询一次。 */
  getUpdateCheckResult?(): Promise<UpdateCheckResult | null>;
  onUpdateCheckResult?(listener: (result: UpdateCheckResult | null) => void): () => void;
  getUpdateState?(): Promise<UpdateTaskState | null>;
  onUpdateState?(listener: (state: UpdateTaskState | null) => void): () => void;
  /** 读取并消费一次 macOS 更新自动回滚结果；没有回滚时返回 null。 */
  consumeUpdateRollback?(): Promise<MacUpdateRollbackResult | null>;
  /** 打开已校验的安装包，供无法自动安装时手动完成升级。 */
  openUpdatePackage?(filePath: string): Promise<{ ok: boolean; error?: string }>;
  /** 工作台首屏与本地 Runtime 就绪后的回执：macOS 应用内更新据此确认新版本可用并清理旧版备份。 */
  acknowledgeUpdateReady?(): Promise<boolean>;
  pathForFile?(file: File): Promise<string>;
}

export interface ActivityChangedSignal {
  approvalsChanged: boolean;
}
