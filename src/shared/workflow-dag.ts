import { z } from 'zod';
import { estimateTokens } from '../../common/token-estimate.ts';
import { invalidatedDagNodes, validateDagStructure, type DagValidation } from '../../common/workflow-dag.ts';
import type { WorkflowFailureCategory, WorkflowModelBinding } from './contract.ts';

const id = z.string().trim().min(1).max(128);
const prompt = z.string().max(24_000);
const nonEmptyPrompt = z.string().trim().min(1).max(24_000);

export const dagTriggerModeSchema = z.enum(['manual', 'recommend', 'auto']);
export type DagTriggerMode = z.infer<typeof dagTriggerModeSchema>;

export const dagTriggerSchema = z.strictObject({
  mode: dagTriggerModeSchema.default('recommend'),
  useWhen: z.string().max(2000).default(''),
  examples: z.array(z.string().trim().min(1).max(500)).max(20).default([]),
  workspaceIds: z.array(id).max(100).default([]),
  includeGroups: z.array(z.array(z.string().trim().min(1).max(100)).min(1).max(20)).max(20).default([]),
  excludePhrases: z.array(z.string().trim().min(1).max(100)).max(50).default([]),
});
export type DagTrigger = z.infer<typeof dagTriggerSchema>;

export const dagRoleRefSchema = z.strictObject({
  roleId: id,
  revision: z.number().int().min(1),
});
export type DagRoleRef = z.infer<typeof dagRoleRefSchema>;

export const dagNodeSchema = z.strictObject({
  id,
  kind: z.enum(['agent', 'approval', 'merge']),
  title: z.string().trim().min(1).max(160),
  roleRef: dagRoleRefSchema.optional(),
  modulePrompt: prompt.default(''),
  prompt: prompt.default(''),
  harnessId: id.default('creaone-native'),
  modelId: z.string().max(256).default(''),
  modelSource: z.enum(['inherit', 'native', 'creaone']).default('inherit'),
  sharedConnectionId: id.optional(),
  reasoning: z.enum(['low', 'medium', 'high']).optional(),
  access: z.enum(['read_only', 'serial_write', 'worktree_write', 'control']).default('read_only'),
  outputMode: z.enum(['text', 'assignments', 'review']).default('text'),
  outputFormat: z.string().max(4000).default(''),
  assignmentTargets: z.array(id).max(32).default([]),
  approvalMessage: z.string().max(4000).default(''),
  x: z.number().finite().default(0),
  y: z.number().finite().default(0),
});
export type DagNode = z.infer<typeof dagNodeSchema>;

export const dagEdgeSchema = z.strictObject({
  id,
  from: id,
  to: id,
});
export type DagEdge = z.infer<typeof dagEdgeSchema>;

export const dagReworkRuleSchema = z.strictObject({
  id,
  from: id,
  to: id,
  /** 旧版历史字段：保留旧流程事实，不再作为自动返工次数上限。 */
  maxReturns: z.number().int().optional(),
  label: z.string().trim().min(1).max(160).default('返工'),
});
export type DagReworkRule = z.infer<typeof dagReworkRuleSchema>;

export const dagExecutionSchema = z.strictObject({
  maxConcurrency: z.number().int().min(1).max(4).default(4),
  requireIsolationForParallelWrites: z.literal(true).default(true),
});

export const dagWorkflowSchema = z.strictObject({
  engine: z.literal('dag-v1').default('dag-v1'),
  name: z.string().trim().min(1).max(120),
  description: z.string().max(2000).default(''),
  globalPrompt: prompt.default(''),
  trigger: dagTriggerSchema.default({
    mode: 'recommend', useWhen: '', examples: [], workspaceIds: [], includeGroups: [], excludePhrases: [],
  }),
  nodes: z.array(dagNodeSchema).min(1).max(32),
  edges: z.array(dagEdgeSchema).max(128).default([]),
  reworkRules: z.array(dagReworkRuleSchema).max(64).default([]),
  requiredActions: z.array(z.enum(['compile', 'test_class', 'npm_ci', 'npm_build', 'npm_test'])).max(5).default([]),
  execution: dagExecutionSchema.default({ maxConcurrency: 4, requireIsolationForParallelWrites: true }),
});
export type DagWorkflow = z.infer<typeof dagWorkflowSchema>;

export const dagWorkflowDraftSchema = dagWorkflowSchema.omit({
  engine: true,
  trigger: true,
}).extend({
  engine: z.literal('dag-v1').optional(),
  trigger: dagTriggerSchema.partial().optional(),
});
export type DagWorkflowDraft = z.input<typeof dagWorkflowDraftSchema>;

export const dagWorkflowRecordSchema = z.strictObject({
  graphId: id,
  revision: z.number().int().min(1),
  workflow: dagWorkflowSchema,
  executionHash: z.string().min(1),
  createdAt: z.string().datetime(),
});
export type DagWorkflowRecord = z.infer<typeof dagWorkflowRecordSchema>;

export interface DagWorkflowReadinessBlocker {
  nodeId: string;
  nodeTitle: string;
  harnessId: string;
  modelId: string;
  code:
    | 'model_binding'
    | 'model_unavailable'
    | 'connection_missing'
    | 'protocol_incompatible'
    | 'model_not_allowed'
    | 'engine_unavailable'
    | 'engine_unauthenticated';
  message: string;
  settingsTab: 'models' | 'harnesses';
}

export interface DagWorkflowReadinessWarning {
  nodeId: string;
  nodeTitle: string;
  harnessId: string;
  modelId: string;
  code: 'native_model_unverified';
  message: string;
}

export const dagRolePresetSchema = z.strictObject({
  roleId: id,
  revision: z.number().int().min(1),
  origin: z.enum(['builtin', 'custom']),
  name: z.string().trim().min(1).max(120),
  description: z.string().max(1000).default(''),
  defaultPrompt: nonEmptyPrompt,
  defaults: z.strictObject({
    harnessId: id.default('creaone-native'),
    modelId: z.string().max(256).default(''),
    modelSource: z.enum(['inherit', 'native', 'creaone']).default('inherit'),
    sharedConnectionId: id.optional(),
    access: z.enum(['read_only', 'serial_write', 'worktree_write']).default('read_only'),
    outputMode: z.enum(['text', 'assignments', 'review']).default('text'),
  }).default({
    harnessId: 'creaone-native', modelId: '', modelSource: 'inherit', access: 'read_only', outputMode: 'text',
  }),
});
export type DagRolePreset = z.infer<typeof dagRolePresetSchema>;

export const dagModuleSchema = z.strictObject({
  moduleId: id,
  revision: z.number().int().min(1),
  origin: z.enum(['builtin', 'custom']),
  name: z.string().trim().min(1).max(120),
  description: z.string().max(1000).default(''),
  modulePrompt: prompt.default(''),
  /** 只记录保存时跨出模块的接口提示；展开后仍需在目标画布重新连线。 */
  ports: z.strictObject({
    inputs: z.array(z.string().trim().min(1).max(160)).max(64).default([]),
    outputs: z.array(z.string().trim().min(1).max(160)).max(64).default([]),
  }).optional(),
  nodes: z.array(dagNodeSchema).min(1).max(32),
  edges: z.array(dagEdgeSchema).max(128).default([]),
  reworkRules: z.array(dagReworkRuleSchema).max(64).default([]),
});
export type DagModule = z.infer<typeof dagModuleSchema>;

export interface DagIssue {
  code: string;
  message: string;
  nodeId?: string;
  edgeId?: string;
  ruleId?: string;
}

export type DagRunStatus = 'queued' | 'running' | 'awaiting_approval' | 'blocked' | 'completed' | 'failed' | 'cancelled';
export type DagAttemptStatus = 'running' | 'paused' | 'completed' | 'failed' | 'cancelled';
export type DagNodeRunStatus = 'waiting' | 'running' | 'awaiting_approval' | 'completed' | 'failed' | 'blocked' | 'invalidated';

export interface DagAssignment {
  targetId: string;
  task: string;
  acceptance: string[];
}

export interface DagMergedFileState {
  /** 相对 DAG 运行工作区根目录，便于后续不依赖当前 Git 根位置直接复核。 */
  path: string;
  state: 'file' | 'missing' | 'unverified';
  size?: number;
  sha256?: string;
  mode?: number;
  reason?: string;
}

export interface DagMergeCredential {
  taskId: string;
  sourceNodeId: string;
  files: string[];
  fileStates: DagMergedFileState[];
  /** 同一运行内实际应用补丁的单调序号，同一路径以最后应用的补丁为准。 */
  sequence: number;
  mergedAt: string;
}

export interface DagAttemptRecord {
  id: string;
  number: number;
  status: DagAttemptStatus;
  taskId?: string;
  /** 本次尝试实际冻结的脱敏模型路由身份（不含 API Key 或 relay token）。 */
  harnessId?: string;
  modelId?: string;
  modelSource?: 'native' | 'creaone';
  sharedConnectionId?: string;
  providerName?: string;
  connectionName?: string;
  failureCategory?: WorkflowFailureCategory;
  inputDigest?: string;
  inputPreview?: string;
  files?: Array<{ path: string; additions: number; deletions: number }>;
  /** P1-3：本尝试完整归属产物路径集合（不截断 100，用于返工进展比较）。 */
  artifactPaths?: string[];
  /** 第四轮 P1-2：严格区分已核验归属、已确认无改动与归属未知/基线缺失。 */
  artifactEvidenceStatus?: 'verified' | 'confirmed_unchanged' | 'unverified';
  artifactEvidenceReason?: string;
  unverifiedArtifactPaths?: string[];
  startedAt: string;
  finishedAt?: string;
  output?: string;
  error?: string;
  reviewDecision?: 'pass' | 'rework' | 'block';
  reworkTargetId?: string;
  invalidatedAt?: string;
  invalidatedReason?: string;
  /** 每个成功补丁的任务身份和落盘时间，用于阻塞恢复时跳过已经应用的补丁。 */
  mergeCredentials?: DagMergeCredential[];
}

export interface DagNodeRunRecord {
  nodeId: string;
  status: DagNodeRunStatus;
  attempts: DagAttemptRecord[];
  /** P1-3：跨轮次与重启累计追踪的该节点真实归属产物路径（不含无关工作区变动）。 */
  trackedArtifactPaths?: string[];
  output?: string;
  error?: string;
  approvedAt?: string;
  approvedBy?: string;
  reworkFeedback?: string;
}

export interface DagRunState {
  nodes: Record<string, DagNodeRunRecord>;
  assignments: Record<string, { sourceNodeId: string; sourceAttemptId: string; summary: string; items: DagAssignment[] }>;
  /** 创建运行时解析的模型绑定。执行只读取这里，不在出队时悄悄改用新默认值。 */
  bindings?: Record<string, { harnessId: string; modelBinding: WorkflowModelBinding }>;
  reworkCounts: Record<string, number>;
  /** 自动返工进度指纹：同一返工规则下目标、理由、输入、产物与验证结果均未变化时暂停而非重复派发。 */
  reworkSignatures?: Record<string, string>;
  decisions: Array<{
    id: string; nodeId: string; attemptId: string; decision: 'approve' | 'rework' | 'reject';
    feedback: string; actor: string; createdAt: string; validationActions?: string[];
  }>;
  validations: Array<{
    actionId: string; status: string; summary: string; configDigest: string;
    contentDigest?: string; finalContentDigest?: string; executedAt: string;
  }>;
  nextMergeSequence?: number;
  nextAttempt: number;
}

export interface DagWorkflowRun {
  id: string;
  sessionId: string;
  workspaceId: string;
  turnId: string;
  graphId: string;
  graphRevision: number;
  workflow: DagWorkflow;
  prompt: string;
  triggerSource: 'manual' | 'recommend_confirmed' | 'auto';
  triggerReason: string;
  status: DagRunStatus;
  state: DagRunState;
  error?: string;
  revision: number;
  createdAt: string;
  updatedAt: string;
}

export const dagApprovalTargetId = (runId: string, nodeId: string, attemptId: string) =>
  `dag:${runId}:${nodeId}:${attemptId}`;

/** 只从已加载的运行中提取待人工确认节点，供状态变化判断和通知目标复用。 */
export function pendingDagApprovalTargets(
  run: Pick<DagWorkflowRun, 'id' | 'sessionId' | 'status' | 'state'>,
) {
  if (run.status !== 'awaiting_approval') return [];
  return Object.entries(run.state.nodes)
    .filter(([, state]) => state.status === 'awaiting_approval')
    .flatMap(([nodeId, state]) => {
      const attempt = state.attempts.at(-1);
      return attempt ? [{
        approvalId: dagApprovalTargetId(run.id, nodeId, attempt.id),
        sessionId: run.sessionId,
        dagRunId: run.id,
        dagNodeId: nodeId,
      }] : [];
    });
}

export const startDagWorkflowSchema = z.strictObject({
  graphId: id,
  revision: z.number().int().min(1),
  prompt: nonEmptyPrompt,
  triggerSource: z.enum(['manual', 'recommend_confirmed', 'auto']).default('manual'),
  triggerReason: z.string().max(2000).default('用户手动启动'),
});
export type StartDagWorkflowInput = z.infer<typeof startDagWorkflowSchema>;

export const dagRetryNodeSchema = z.strictObject({
  nodeId: id,
  expectedRevision: z.number().int().min(1),
  feedback: z.string().max(8000).optional(),
  harnessId: id.optional(),
  modelId: z.string().trim().max(256).optional(),
  modelSource: z.enum(['inherit', 'native', 'creaone']).optional(),
  sharedConnectionId: z.union([id, z.literal('')]).optional(),
  reasoning: z.enum(['auto', 'low', 'medium', 'high']).optional(),
  confirmRouteChange: z.boolean().optional(),
});
export type DagRetryNodeInput = z.infer<typeof dagRetryNodeSchema>;

export const dagDecisionSchema = z.strictObject({
  nodeId: id,
  attemptId: id,
  decision: z.enum(['approve', 'rework', 'reject']),
  feedback: z.string().max(8000).default(''),
  targetId: id.optional(),
  validationActions: z.array(z.enum(['compile', 'test_class', 'npm_ci', 'npm_build', 'npm_test'])).max(5).optional(),
  expectedRevision: z.number().int().min(1),
});
export type DagDecisionInput = z.infer<typeof dagDecisionSchema>;

export const dagTriggerCheckSchema = z.strictObject({
  sessionId: id,
  messageId: id,
  text: nonEmptyPrompt,
  /** B 模式推荐卡确认后携带，服务端会再次核对版本与触发模式。 */
  confirmedGraphId: id.optional(),
  confirmedRevision: z.number().int().min(1).optional(),
});
export type DagTriggerCheckInput = z.infer<typeof dagTriggerCheckSchema>;

/** 服务端与画布共用的唯一校验实现；类型在这里收窄，规则不再复制。 */
export function validateDag(
  workflow: Pick<DagWorkflow, 'nodes' | 'edges' | 'reworkRules'> & { requiredActions?: readonly string[] },
): DagValidation {
  return validateDagStructure({
    nodes: workflow.nodes,
    edges: workflow.edges,
    reworkRules: workflow.reworkRules,
    requiredActions: workflow.requiredActions,
  });
}

/**
 * 模块允许保留外部端口：只放行可以由重新接线补齐的完整图约束，
 * 未知目标、环路、控制权限和空提示词仍必须在保存模块时拒绝。
 */
export function validateDagModule(module: Pick<DagModule, 'nodes' | 'edges' | 'reworkRules' | 'ports'>): DagValidation {
  const validation = validateDag(module);
  const hasExternalInputs = Boolean(module.ports?.inputs.length);
  const hasExternalOutputs = Boolean(module.ports?.outputs.length);
  const outgoing = new Map<string, string[]>();
  for (const edge of module.edges) {
    outgoing.set(edge.from, [...outgoing.get(edge.from) ?? [], edge.to]);
  }
  const issues = validation.issues.filter(issue => {
    // 只有确实能由外部端口补齐的边界缺口才放宽；模块内部的错误仍立即拒绝。
    if (issue.code === 'missing_agent') return !hasExternalInputs;
    if (issue.code === 'empty_merge') return !hasExternalInputs;
    if (issue.code === 'worktree_without_merge') {
      return !(hasExternalOutputs && issue.nodeId && (outgoing.get(issue.nodeId)?.length ?? 0) === 0);
    }
    if (issue.code === 'parallel_write' || issue.code === 'rework_not_ancestor') {
      return !(hasExternalInputs && hasExternalOutputs);
    }
    // 分工路径要经过外部节点闭合时，既要从模块出去，也要重新进入目标。
    if (issue.code === 'assignment_path') return !(hasExternalInputs && hasExternalOutputs);
    return true;
  });
  return { ...validation, ok: issues.length === 0, issues };
}

export function readyNodeIds(workflow: DagWorkflow, completed: ReadonlySet<string>) {
  const validation = validateDag(workflow);
  if (!validation.ok) return [];
  const incoming = new Map<string, string[]>();
  for (const edge of workflow.edges) {
    incoming.set(edge.to, [...incoming.get(edge.to) ?? [], edge.from]);
  }
  return validation.order.filter(nodeId => !completed.has(nodeId) &&
    (incoming.get(nodeId) ?? []).every(parent => completed.has(parent)));
}

export function invalidatedByRework(workflow: DagWorkflow, targetId: string) {
  return invalidatedDagNodes(workflow, targetId);
}

export interface DagPromptContext {
  globalPrompt: string;
  modulePrompt: string;
  nodePrompt: string;
  userTask: string;
  assignedTask?: string;
  acceptance?: readonly string[];
  upstream: ReadonlyArray<{ nodeId: string; title: string; output: string; fullOutputRef?: string }>;
  reworkFeedback?: string;
  outputFormat?: string;
  /** 第五轮 P1-2：系统生成的结构化审查/分工协议段，在预算计量前并入核心段防止裁后超限。 */
  protocolSection?: string;
  /** 第五轮 P1-2：基于目标模型真实可用输入窗口的 token 预算（未提供时不人为按固定 64,000 字符截断）。 */
  maxTokens?: number;
  maxCharacters?: number;
}

/** 从开头安全截取字符，避免切断 UTF-16 代理对（emoji）。 */
function safeSliceHead(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  let end = Math.max(0, maxChars);
  const code = text.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return text.slice(0, end);
}

/** 从末尾安全截取字符，避免切断 UTF-16 代理对（emoji）。 */
function safeSliceTail(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  let start = Math.max(0, text.length - maxChars);
  const code = text.charCodeAt(start);
  if (code >= 0xdc00 && code <= 0xdfff && start + 1 < text.length) start += 1;
  return text.slice(start);
}

/** 为必需上游生成最低可用读取方式：有落盘引用时绝不截断路径，无引用时保留可见开头与省略说明。 */
function buildMinimalUpstreamBody(item: { output: string; fullOutputRef?: string }): string {
  if (item.fullOutputRef) {
    return `读取路径：${item.fullOutputRef}`;
  }
  if (item.output.length <= 24) return item.output;
  return `${safeSliceHead(item.output, 16)}…（已省略，共 ${item.output.length} 字符）…`;
}

/** 所有派发入口共用同一组装顺序，审查、预览和实际执行不会出现不同提示词。 */
export function composeDagPrompt(input: DagPromptContext): {
  prompt: string;
  truncated: boolean;
  droppedCharacters: number;
  overflowed: boolean;
  overflowReason?: string;
} {
  const upstreamBody = input.upstream.map(item =>
    `### ${item.title} (${item.nodeId})\n${item.output}`).join('\n\n');
  const sections = [
    input.globalPrompt && `## 流程全局要求\n${input.globalPrompt}`,
    input.modulePrompt && `## 模块要求\n${input.modulePrompt}`,
    input.nodePrompt && `## 本节点职责\n${input.nodePrompt}`,
    `## 本次用户任务\n${input.userTask}`,
    input.assignedTask && `## 分配给你的任务\n${input.assignedTask}`,
    input.acceptance?.length && `## 验收标准\n${input.acceptance.map((item, index) => `${index + 1}. ${item}`).join('\n')}`,
    input.upstream.length && `## 上游结果\n${upstreamBody}`,
    input.reworkFeedback && `## 本次返工意见\n${input.reworkFeedback}`,
    input.outputFormat && `## 输出要求\n${input.outputFormat}`,
    input.protocolSection && input.protocolSection,
  ].filter(Boolean) as string[];
  const combined = sections.join('\n\n');

  // 第五轮 P1-2：未提供真实模型 token 预算或显式字符上限时，不再按固定 64,000 字符截断。
  const useTokens = input.maxTokens !== undefined && input.maxTokens > 0;
  const useChars = !useTokens && input.maxCharacters !== undefined && input.maxCharacters > 0;
  if (!useTokens && !useChars) {
    return { prompt: combined, truncated: false, droppedCharacters: 0, overflowed: false };
  }
  const max = useTokens ? input.maxTokens! : input.maxCharacters!;
  const measure = useTokens ? estimateTokens : (value: string) => value.length;
  const unit = useTokens ? 'tokens' : '字符';
  if (measure(combined) <= max) {
    return { prompt: combined, truncated: false, droppedCharacters: 0, overflowed: false };
  }

  // 只裁剪上游背景；核心任务、分工、验收、权限与结构化协议段绝不静默消失。
  const coreSections = sections.filter(section => !section.startsWith('## 上游结果'));
  const coreWithoutProtocol = coreSections.filter(s => s !== input.protocolSection);
  const core = coreSections.join('\n\n');
  if (measure(core) > max) {
    return {
      prompt: core,
      truncated: false,
      droppedCharacters: 0,
      overflowed: true,
      overflowReason: `核心要求、任务说明与结构化协议估算 ${measure(core)} ${unit}，超过可用上限 ${max} ${unit}`,
    };
  }
  if (!input.upstream.length) {
    return { prompt: core, truncated: false, droppedCharacters: 0, overflowed: false };
  }

  const header = '## 上游结果（已按目标模型窗口保留首尾）\n';
  const assemble = (parts: readonly string[]) => [
    ...coreWithoutProtocol,
    `${header}${parts.join('\n\n')}`,
    ...(input.protocolSection ? [input.protocolSection] : []),
  ].join('\n\n');

  // 第六轮 P1-4：先以每条必需上游的最低可用读取方式执行真实整串终检；放不下必须阻止派发并说明缺少哪些上游。
  const minimalBodies = input.upstream.map(item => buildMinimalUpstreamBody(item));
  const minimalParts = input.upstream.map((item, idx) => `### ${item.title} (${item.nodeId})\n${minimalBodies[idx]}`);
  const minimalAssembled = assemble(minimalParts);
  const minimalSize = measure(minimalAssembled);
  if (minimalSize > max) {
    const missingNames = input.upstream.map(item => `${item.title}(${item.nodeId})`).join('、');
    return {
      prompt: minimalAssembled,
      truncated: true,
      droppedCharacters: upstreamBody.length,
      overflowed: true,
      overflowReason: `核心要求与必需上游读取指引（${missingNames}）合并后估算 ${minimalSize} ${unit}，超过可用上限 ${max} ${unit}，已阻止空审查派发`,
    };
  }

  // 2) 小窗口下（maxTokens=1500），先尝试保证所有必需上游最低可用读取方式；
  // 只有全部满足最低可用读取方式且整串 <= max 才进一步均分余量保留首尾。
  const finalParts = [...minimalParts];
  let droppedTotal = 0;
  for (let i = 0; i < input.upstream.length; i++) {
    const item = input.upstream[i];
    const minBody = minimalBodies[i];
    const fullPart = `### ${item.title} (${item.nodeId})\n${item.output}`;
    const trialFull = [...finalParts];
    trialFull[i] = fullPart;
    if (measure(assemble(trialFull)) <= max) {
      finalParts[i] = fullPart;
      continue;
    }
    const remainingCount = input.upstream.length - i;
    const baseSize = measure(assemble(finalParts));
    const roomForAll = Math.max(0, max - baseSize);
    const fairExtra = Math.floor(roomForAll / remainingCount);
    const bodyRoom = measure(minBody) + fairExtra;
    const refNote = item.fullOutputRef ? `，完整结果可从 ${item.fullOutputRef} 读取` : '';
    let bestPart = finalParts[i];
    let bestDropped = Math.max(0, item.output.length - minBody.length);
    const minInlineHead = item.fullOutputRef ? 1 : Math.max(1, Math.min(16, Math.floor(item.output.length / 2)));
    let lo = minInlineHead;
    let hi = Math.floor(item.output.length / 2);
    while (lo <= hi) {
      const mid = Math.floor((lo + hi) / 2);
      const head = safeSliceHead(item.output, mid);
      const tail = safeSliceTail(item.output, mid);
      const omitted = Math.max(0, item.output.length - head.length - tail.length);
      const start = head.length + 1;
      const end = Math.max(start, item.output.length - tail.length);
      const body = `${head}\n…（已省略中间第 ${start}–${end} 字符，共省略 ${omitted} 字符；完整结果共 ${item.output.length} 字符${refNote}）…\n${tail}`;
      const testPart = `### ${item.title} (${item.nodeId})\n${body}`;
      const nextTrial = [...finalParts];
      nextTrial[i] = testPart;
      if (measure(body) <= bodyRoom && measure(assemble(nextTrial)) <= max) {
        bestPart = testPart;
        bestDropped = omitted;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    finalParts[i] = bestPart;
    droppedTotal += bestDropped;
  }

  const assembled = assemble(finalParts);
  const finalSize = measure(assembled);
  if (finalSize > max) {
    const missingNames = input.upstream.map(item => `${item.title}(${item.nodeId})`).join('、');
    return {
      prompt: assembled,
      truncated: true,
      droppedCharacters: droppedTotal,
      overflowed: true,
      overflowReason: `最终组装文本含上游（${missingNames}）估算 ${finalSize} ${unit}，超过可用上限 ${max} ${unit}`,
    };
  }
  return {
    prompt: assembled,
    truncated: droppedTotal > 0 || measure(combined) > max,
    droppedCharacters: droppedTotal,
    overflowed: false,
  };
}

export function validateAssignments(
  source: DagNode,
  raw: unknown,
): { ok: true; summary: string; assignments: Array<{ targetId: string; task: string; acceptance: string[] }> }
  | { ok: false; message: string } {
  if (!raw || typeof raw !== 'object') return { ok: false, message: '分工输出不是 JSON 对象' };
  const value = raw as { summary?: unknown; assignments?: unknown };
  if (typeof value.summary !== 'string' || !value.summary.trim()) return { ok: false, message: '分工输出缺少 summary' };
  if (!Array.isArray(value.assignments)) return { ok: false, message: '分工输出缺少 assignments 数组' };
  const expected = new Set(source.assignmentTargets);
  const seen = new Set<string>();
  const assignments: Array<{ targetId: string; task: string; acceptance: string[] }> = [];
  for (const item of value.assignments) {
    if (!item || typeof item !== 'object') return { ok: false, message: '分工条目格式无效' };
    const assignment = item as { targetId?: unknown; task?: unknown; acceptance?: unknown };
    if (typeof assignment.targetId !== 'string' || !expected.has(assignment.targetId)) {
      return { ok: false, message: `分工包含未授权目标：${String(assignment.targetId)}` };
    }
    if (seen.has(assignment.targetId)) return { ok: false, message: `分工重复指定目标：${assignment.targetId}` };
    if (typeof assignment.task !== 'string' || !assignment.task.trim()) return { ok: false, message: `${assignment.targetId} 缺少任务内容` };
    if (!Array.isArray(assignment.acceptance) || !assignment.acceptance.length ||
      assignment.acceptance.some(item => typeof item !== 'string' || !item.trim())) {
      return { ok: false, message: `${assignment.targetId} 缺少验收标准` };
    }
    seen.add(assignment.targetId);
    assignments.push({
      targetId: assignment.targetId,
      task: assignment.task.trim(),
      acceptance: assignment.acceptance.map(item => String(item).trim()),
    });
  }
  const missing = [...expected].filter(target => !seen.has(target));
  if (missing.length) return { ok: false, message: `分工缺少以下目标：${missing.join('、')}` };
  return { ok: true, summary: value.summary.trim(), assignments };
}

export function matchDagTrigger(trigger: DagTrigger, input: { text: string; workspaceId: string }) {
  const text = input.text.toLocaleLowerCase();
  const excluded = trigger.excludePhrases.find(phrase => text.includes(phrase.toLocaleLowerCase()));
  if (excluded) return { matched: false as const, reason: `命中排除词：${excluded}` };
  if (trigger.workspaceIds.length && !trigger.workspaceIds.includes(input.workspaceId)) {
    return { matched: false as const, reason: '不适用于当前工作区' };
  }
  const groups = trigger.includeGroups.filter(group => group.length);
  if (!groups.length) return { matched: false as const, reason: '没有可验证的正向触发条件' };
  const matchedGroup = groups.find(group => group.every(phrase => text.includes(phrase.toLocaleLowerCase())));
  if (!matchedGroup) return { matched: false as const, reason: '未同时满足任一组包含词' };
  return { matched: true as const, reason: `命中条件：${matchedGroup.join(' + ')}` };
}

export function parseStructuredJson(output: string): unknown {
  const trimmed = output.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '');
  try { return JSON.parse(trimmed); } catch {
    const start = trimmed.indexOf('{'), end = trimmed.lastIndexOf('}');
    if (start >= 0 && end > start) {
      try { return JSON.parse(trimmed.slice(start, end + 1)); } catch { /* 由调用方给出明确错误 */ }
    }
    return undefined;
  }
}
