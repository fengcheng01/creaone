import type {
  WorkflowApprovalOutcome,
  WorkflowGraphRecord,
  WorkflowReviewIssue,
  WorkflowRun,
  WorkflowStageRecord
} from '../src/shared/contract.ts';
import { implementationGroups, isUnifiedWorkflow, trialRoute, type Implementer, type Trial } from './workflow-routing.ts';
import {
  summarizeWorkflowReviewIssues,
  toWorkflowReviewIssueView,
  type WorkflowReviewIssueSummary,
  type WorkflowReviewIssueView
} from './workflow-review.ts';
import {
  workflowDeliveryEvidence,
  workflowDeliveryMarkdown,
  type WorkflowDeliveryEvidence,
  type WorkflowDeliveryEvidenceState
} from './workflow-delivery.ts';

export type WorkflowPathStatus = 'matched' | 'extra' | 'missing' | 'pending';
export type WorkflowDiagnosisTone = 'ok' | 'info' | 'warn' | 'error';
export type WorkflowCheckResult = 'passed' | 'failed' | 'running' | 'pending' | 'invalidated';

export interface WorkflowPathStep {
  label: string;
  status: WorkflowPathStatus;
}

export interface WorkflowCheckSummary {
  nodeId: string;
  title: string;
  executions: number;
  rounds: number[];
  durationMs: number;
  result: WorkflowCheckResult;
  latestSummary: string;
}

export interface WorkflowDiagnosisNote {
  tone: WorkflowDiagnosisTone;
  title: string;
  detail: string;
}

export interface WorkflowTrendEntry {
  id: string;
  prompt: string;
  status: WorkflowRun['status'];
  haltReason: WorkflowRun['haltReason'];
  createdAt: string;
  durationMs: number | null;
  reworked: boolean;
  deliveryState: WorkflowDeliveryEvidenceState | 'unverified';
  verifiedDelivery: boolean;
  legacyUnverified: boolean;
}

export interface WorkflowTrend {
  entries: WorkflowTrendEntry[];
  verifiedDeliveries: number;
  legacyUnverified: number;
  reworked: number;
  medianMs: number | null;
  longestMs: number;
  ruleVersion: string;
  otherRuleRuns: number;
}

export interface WorkflowRuleVersionGroup {
  version: string;
  current: boolean;
  entries: WorkflowTrendEntry[];
  verifiedDeliveries: number;
  legacyUnverified: number;
  reworked: number;
  medianMs: number | null;
  longestMs: number;
}

export interface WorkflowRuleDifference {
  label: string;
  current: string;
  other: string;
}

export interface WorkflowRuleComparison {
  current: WorkflowRuleVersionGroup;
  other: WorkflowRuleVersionGroup;
  differences: WorkflowRuleDifference[];
}

export interface WorkflowRunDiagnosis {
  scenario: Trial;
  scenarioLabel: string;
  expectedPath: string[];
  actualPath: string[];
  expectedSteps: WorkflowPathStep[];
  actualSteps: WorkflowPathStep[];
  deviations: number;
  notes: WorkflowDiagnosisNote[];
  checks: WorkflowCheckSummary[];
  totalDurationMs: number;
  retryCount: number;
  manualRerunCount: number;
  approvalSummary: WorkflowApprovalSummary;
  latestReview: WorkflowLatestReviewSummary | null;
  delivery: WorkflowDeliveryEvidence;
  timing: WorkflowRunTiming;
  outcome: string;
}

export interface WorkflowLatestReviewSummary {
  round: number;
  passed: boolean;
  summary: string;
  issues: WorkflowReviewIssueView[];
  issueSummary: WorkflowReviewIssueSummary;
}

export interface WorkflowPhaseTimingSummary {
  phase: WorkflowStageRecord['phase'];
  label: string;
  stageCount: number;
  coveredMs: number;
  cumulativeMs: number;
}

export interface WorkflowStageTimingSummary {
  id: string;
  label: string;
  phase: WorkflowStageRecord['phase'];
  round: number;
  durationMs: number;
  status: WorkflowStageRecord['status'];
}

export interface WorkflowRunTiming {
  totalMs: number;
  coveredMs: number;
  unattributedMs: number;
  cumulativeStageMs: number;
  overlapMs: number;
  phases: WorkflowPhaseTimingSummary[];
  traces: {
    count: number;
    inputMs: number;
    modelMs: number;
    toolMs: number;
    cumulativeMs: number;
  };
  slowestStages: WorkflowStageTimingSummary[];
}

export interface WorkflowApprovalSummary {
  total: number;
  manual: number;
  automated: number;
  denied: number;
  guided: number;
  reasons: Array<{ reason: string; count: number }>;
}

export const workflowTrialScenarios: ReadonlyArray<{ id: Trial; label: string }> = [
  { id: 'pass', label: '首次审测通过' },
  { id: 'frontend-style', label: '前端仅样式问题' },
  { id: 'backend-style', label: '后端仅样式问题' },
  { id: 'frontend', label: '前端行为变化（影响依赖）' },
  { id: 'backend', label: '后端行为变化（影响依赖）' },
  { id: 'both', label: '两端都有行为问题' },
  { id: 'contract', label: '契约冲突' },
  { id: 'repeat', label: '每轮出现相同问题' },
  { id: 'revise', label: '每次要求修改方案' }
];

const roleNames: Record<Implementer, string> = { frontend: '前端', backend: '后端' };
const terminalStatuses = new Set<WorkflowRun['status']>(['completed', 'halted', 'failed', 'cancelled']);

function scenarioName(scenario: Trial) {
  return workflowTrialScenarios.find(item => item.id === scenario)?.label ?? scenario;
}

/** 判断该运行是否已经结束。 */
export function workflowRunTerminal(run: WorkflowRun) {
  return terminalStatuses.has(run.status);
}

/** 统一将毫秒耗时格式化为紧凑读数。 */
export function formatWorkflowDuration(ms: number) {
  if (!Number.isFinite(ms) || ms < 0) return '—';
  if (ms < 1000) return `${Math.round(ms)} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)} s`;
  const seconds = Math.round(ms / 1000);
  return `${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒`;
}

function validTimestamp(value?: string) {
  const parsed = value ? Date.parse(value) : NaN;
  return Number.isFinite(parsed) ? parsed : undefined;
}

function stageDuration(stage: WorkflowStageRecord, nowMs: number) {
  const start = validTimestamp(stage.startedAt);
  const finished = validTimestamp(stage.finishedAt);
  if (start === undefined) return 0;
  const end = finished ?? (stage.status === 'running' || stage.status === 'queued' ? nowMs : start);
  return Math.max(0, end - start);
}

function totalRunDuration(run: WorkflowRun, nowMs: number) {
  const start = validTimestamp(run.createdAt);
  const updated = validTimestamp(run.updatedAt);
  if (start === undefined) return 0;
  const end = workflowRunTerminal(run) ? updated ?? start : nowMs;
  return Math.max(0, end - start);
}

const approvalOutcomes = new Set<WorkflowApprovalOutcome>([
  'auto_allow', 'auto_deny', 'guided', 'manual_allow', 'manual_reject',
]);

/** 只汇总结构化审批记录；命令正文不会进入这里。 */
export function summarizeWorkflowApprovals(run: WorkflowRun): WorkflowApprovalSummary {
  const seen = new Map<string, { outcome: WorkflowApprovalOutcome; reason: string }>();
  for (const stage of run.stages) {
    for (const trace of stage.traces ?? []) {
      const audit = trace.approvalAudit;
      if (!audit || !approvalOutcomes.has(audit.outcome)) continue;
      seen.set(trace.id, { outcome: audit.outcome, reason: audit.reason });
    }
  }
  const entries = [...seen.values()];
  const counts = new Map<string, number>();
  for (const entry of entries) counts.set(entry.reason, (counts.get(entry.reason) ?? 0) + 1);
  return {
    total: entries.length,
    manual: entries.filter(entry => entry.outcome === 'manual_allow' || entry.outcome === 'manual_reject').length,
    automated: entries.filter(entry => entry.outcome === 'auto_allow' || entry.outcome === 'auto_deny' || entry.outcome === 'guided').length,
    denied: entries.filter(entry => entry.outcome === 'auto_deny' || entry.outcome === 'manual_reject').length,
    guided: entries.filter(entry => entry.outcome === 'guided').length,
    reasons: [...counts.entries()].map(([reason, count]) => ({ reason, count }))
      .sort((left, right) => right.count - left.count || compareText(left.reason, right.reason)).slice(0, 5)
  };
}

function compareText(left: string, right: string) {
  return left < right ? -1 : left > right ? 1 : 0;
}

function implementationRoleName(graph: WorkflowGraphRecord | undefined, role: Implementer) {
  if (isUnifiedWorkflow(graph) && role === 'frontend') {
    return graph?.nodes.find(node => node.role === 'frontend')?.title || '统一实现';
  }
  return roleNames[role];
}

function implementationPhaseName(
  graph: WorkflowGraphRecord | undefined,
  role: Implementer,
  phase: 'implementing' | 'fixing'
) {
  const name = implementationRoleName(graph, role);
  if (isUnifiedWorkflow(graph) && phase === 'implementing') return name;
  return `${name}${phase === 'fixing' ? '返工' : '实现'}`;
}

function shortFingerprint(value: string) {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index++) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0').toUpperCase().slice(0, 8);
}

/**
 * 冻结运行中真正影响执行行为的规则。
 * 画布坐标、图标、名称和更新时间只影响展示，不应拆散可比较的历史样本。
 */
export function workflowRuleSignature(run: WorkflowRun) {
  const graph = run.graphSnapshot;
  if (!graph) return null;
  const nodeKeys = new Map<string, string>();
  for (const node of graph.nodes) {
    nodeKeys.set(node.id, node.role === 'custom'
      ? `check:${node.title}`
      : `node:${node.role}:${node.type}`);
  }
  const nodes = graph.nodes.map(node => ({
    key: nodeKeys.get(node.id)!,
    type: node.type,
    role: node.role,
    title: node.title,
    permission: node.permission,
    harnessId: node.harnessId,
    modelId: node.modelId,
    reasoning: node.reasoning ?? null,
    worktreeGroup: node.worktreeGroup ?? false,
    prompt: node.prompt ?? '',
    requireApproval: node.requireApproval ?? null,
    invariant: node.invariant ?? null,
    onFail: node.onFail ?? null,
    maxRounds: node.maxRounds ?? null
  })).sort((left, right) => compareText(left.key, right.key));
  const edges = graph.edges.map(edge => ({
    from: nodeKeys.get(edge.from) ?? edge.from,
    to: nodeKeys.get(edge.to) ?? edge.to,
    kind: edge.kind
  })).sort((left, right) => compareText(left.from, right.from) || compareText(left.to, right.to)
    || compareText(left.kind, right.kind));
  const profile = run.profileSnapshot;
  const roleIds = (['planner', 'frontend', 'backend', 'reviewer'] as const).filter(role =>
    graph.nodes.some(node => node.role === role));
  return JSON.stringify({
    graph: {
      maxRevisions: graph.execution?.maxRevisions ?? null,
      implementationMode: graph.execution?.implementationMode ?? null,
      nodes,
      edges
    },
    profile: {
      requirePlanApproval: profile.requirePlanApproval,
      useWorktreeForParallel: profile.useWorktreeForParallel,
      maxReviewRounds: profile.maxReviewRounds,
      haltOnContractConflict: profile.haltOnContractConflict,
      haltOnRepeatedError: profile.haltOnRepeatedError,
      injectIntoMasterPrompt: profile.injectIntoMasterPrompt,
      roles: roleIds.map(role => {
        const config = profile.roles[role];
        return {
          role,
          harnessId: config.harnessId,
          modelId: config.modelId,
          extraPrompt: config.extraPrompt,
          reasoning: config.reasoning ?? null
        };
      })
    }
  });
}

/** 为趋势界面提供稳定、不可逆的规则短标识，仅用于区分样本。 */
export function workflowRuleVersion(run: WorkflowRun) {
  const signature = workflowRuleSignature(run);
  return signature === null ? null : shortFingerprint(signature);
}

export function recentWorkflowTrend(selected: WorkflowRun, runs: readonly WorkflowRun[]): WorkflowTrend | null {
  const graphId = selected.graphSnapshot?.id;
  if (!graphId) return null;
  const selectedSignature = workflowRuleSignature(selected);
  if (!selectedSignature) return null;
  const sameGraph = runs
    .filter(run => run.sessionId === selected.sessionId && run.mode === selected.mode &&
      run.graphSnapshot?.id === graphId && workflowRunTerminal(run) && validTimestamp(run.createdAt) !== undefined);
  const matching = sameGraph.filter(run => workflowRuleSignature(run) === selectedSignature);
  const otherRuleRuns = sameGraph.length - matching.length;
  const recent = matching
    .sort((left, right) => Date.parse(right.createdAt) - Date.parse(left.createdAt))
    .slice(0, 10);
  if (recent.length < 2 && otherRuleRuns === 0) return null;

  const entries = recent.map(trendEntry);
  const verifiedDeliveries = entries.filter(entry => entry.verifiedDelivery);
  return {
    entries,
    verifiedDeliveries: verifiedDeliveries.length,
    legacyUnverified: entries.filter(entry => entry.legacyUnverified).length,
    reworked: entries.filter(entry => entry.reworked).length,
    medianMs: medianDuration(entries),
    longestMs: Math.max(...entries.map(entry => entry.durationMs ?? 0)),
    ruleVersion: shortFingerprint(selectedSignature),
    otherRuleRuns
  };
}

function comparableTerminalRuns(selected: WorkflowRun, runs: readonly WorkflowRun[]) {
  const graphId = selected.graphSnapshot?.id;
  if (!graphId) return [];
  return runs
    .filter(run => run.sessionId === selected.sessionId && run.mode === selected.mode &&
      run.graphSnapshot?.id === graphId && workflowRunTerminal(run) && validTimestamp(run.createdAt) !== undefined)
    .sort((left, right) => Date.parse(right.createdAt) - Date.parse(left.createdAt));
}

function trendEntry(run: WorkflowRun): WorkflowTrendEntry {
  const createdAt = Date.parse(run.createdAt);
  const end = validTimestamp(run.updatedAt);
  const evidence = workflowDeliveryEvidence(run);
  const assessable = run.reviews.length > 0 || Boolean(run.planApproval) ||
    run.stages.some(stage => (stage.files?.length ?? 0) > 0);
  const deliveryState = evidence.state === 'ready'
    ? 'ready'
    : run.status === 'completed' && !assessable
      ? 'unverified'
      : evidence.state;
  return {
    id: run.id,
    prompt: run.prompt,
    status: run.status,
    haltReason: run.haltReason,
    createdAt: run.createdAt,
    durationMs: end !== undefined && end >= createdAt ? totalRunDuration(run, end) : null,
    reworked: run.stages.some(stage => stage.phase === 'fixing' && stage.status !== 'queued'),
    deliveryState,
    verifiedDelivery: run.status === 'completed' && deliveryState === 'ready',
    legacyUnverified: run.status === 'completed' && deliveryState === 'unverified'
  };
}

function medianDuration(entries: WorkflowTrendEntry[]) {
  const durations = entries.filter(entry => entry.verifiedDelivery)
    .flatMap(entry => entry.durationMs === null ? [] : [entry.durationMs])
    .sort((left, right) => left - right);
  const middle = Math.floor(durations.length / 2);
  return !durations.length ? null : durations.length % 2
    ? durations[middle] : (durations[middle - 1] + durations[middle]) / 2;
}

function buildRuleVersionGroup(signature: string, runs: WorkflowRun[], current: boolean): WorkflowRuleVersionGroup {
  const entries = runs.slice(0, 10).map(trendEntry);
  return {
    version: shortFingerprint(signature),
    current,
    entries,
    verifiedDeliveries: entries.filter(entry => entry.verifiedDelivery).length,
    legacyUnverified: entries.filter(entry => entry.legacyUnverified).length,
    reworked: entries.filter(entry => entry.reworked).length,
    medianMs: medianDuration(entries),
    longestMs: entries.length ? Math.max(...entries.map(entry => entry.durationMs ?? 0)) : 0
  };
}

/** 按冻结规则归组同会话、同图、同模式的终态运行，按当前规则优先和最近运行排序。 */
export function workflowRuleVersionGroups(selected: WorkflowRun, runs: readonly WorkflowRun[]): WorkflowRuleVersionGroup[] {
  const selectedSignature = workflowRuleSignature(selected);
  if (!selected.graphSnapshot?.id || !selectedSignature) return [];
  const grouped = new Map<string, WorkflowRun[]>([[selectedSignature, []]]);
  for (const run of comparableTerminalRuns(selected, runs)) {
    const signature = workflowRuleSignature(run);
    if (!signature) continue;
    const bucket = grouped.get(signature) ?? [];
    bucket.push(run);
    grouped.set(signature, bucket);
  }
  return [...grouped.entries()]
    .map(([signature, groupRuns]) => buildRuleVersionGroup(signature, groupRuns, signature === selectedSignature))
    .sort((left, right) => {
      if (left.current !== right.current) return left.current ? -1 : 1;
      return (validTimestamp(right.entries[0]?.createdAt) ?? 0) -
        (validTimestamp(left.entries[0]?.createdAt) ?? 0);
    });
}

const ruleRoleNames: Record<string, string> = {
  planner: '规划角色',
  frontend: '前端角色',
  backend: '后端角色',
  reviewer: '审测角色'
};
const ruleNodeTypeNames: Record<string, string> = { role: '角色节点', gate: '门禁节点', merge: '合并节点' };
const rulePermissionNames: Record<string, string> = {
  read_only: '只读',
  worktree_write: '工作树写入',
  approval: '需要审批',
  checkpoint: '检查点'
};
const ruleReasoningNames: Record<string, string> = { auto: '自动', low: '低', medium: '中', high: '高' };

function ruleNodeSettingLabel(node: WorkflowGraphRecord['nodes'][number]) {
  if (node.role === 'custom') return `专项审查「${node.title}」`;
  if (node.role === 'gate') return '人工门禁';
  if (node.role === 'merge') return '汇总改动';
  if (node.role === 'delivery') return '交付节点';
  if (node.id === 'n-unified') return node.title;
  return ruleRoleNames[node.role] ?? node.title ?? node.role;
}

function compactRuleText(value: string | undefined, fallback = '未设置') {
  const normalized = (value ?? '').replace(/\s+/gu, ' ').trim();
  if (!normalized) return fallback;
  return normalized.length > 52 ? normalized.slice(0, 49) + '…' : normalized;
}

function ruleBoolean(value: boolean | undefined) {
  return value === undefined ? '未设置' : value ? '开启' : '关闭';
}

function ruleFailure(value: string | undefined) {
  if (!value) return '默认';
  if (value === 'block') return '失败即阻断';
  return value.startsWith('loop-to:') ? '失败后回跳' : compactRuleText(value);
}

function workflowRuleDifferenceNodes(run: WorkflowRun) {
  const graph = run.graphSnapshot;
  if (!graph) return { nodes: new Map<string, WorkflowGraphRecord['nodes'][number]>(), keys: new Map<string, string>() };
  const keys = new Map<string, string>();
  for (const node of graph.nodes) {
    keys.set(node.id, node.role === 'custom' ? `check:${node.title}` : `node:${node.role}:${node.type}`);
  }
  const nodes = new Map<string, WorkflowGraphRecord['nodes'][number]>();
  for (const node of graph.nodes) nodes.set(keys.get(node.id)!, node);
  return { nodes, keys };
}

function workflowRuleDifferences(current: WorkflowRun, other: WorkflowRun): WorkflowRuleDifference[] {
  const differences: WorkflowRuleDifference[] = [];
  const seen = new Set<string>();
  const add = (label: string, currentValue: string, otherValue: string) => {
    if (currentValue === otherValue) return;
    const key = [label, currentValue, otherValue].join('\0');
    if (seen.has(key)) return;
    seen.add(key);
    differences.push({ label, current: currentValue, other: otherValue });
  };
  const left = workflowRuleDifferenceNodes(current);
  const right = workflowRuleDifferenceNodes(other);
  const nodeKeys = [...new Set([...left.nodes.keys(), ...right.nodes.keys()])].sort(compareText);
  for (const key of nodeKeys) {
    const leftNode = left.nodes.get(key);
    const rightNode = right.nodes.get(key);
    if (!leftNode && rightNode) {
      add('执行节点', `新增「${rightNode.title}」`, '未包含');
      continue;
    }
    if (leftNode && !rightNode) {
      add('执行节点', '未包含', `原有「${leftNode.title}」`);
      continue;
    }
    if (!leftNode || !rightNode) continue;
    const base = ruleNodeSettingLabel(leftNode);
    add(base + ' · 类型', ruleNodeTypeNames[leftNode.type] ?? leftNode.type,
      ruleNodeTypeNames[rightNode.type] ?? rightNode.type);
    add(base + ' · 名称', compactRuleText(leftNode.title), compactRuleText(rightNode.title));
    add(base + ' · 引擎', compactRuleText(leftNode.harnessId), compactRuleText(rightNode.harnessId));
    add(base + ' · 模型', compactRuleText(leftNode.modelId), compactRuleText(rightNode.modelId));
    add(base + ' · 思考等级', ruleReasoningNames[leftNode.reasoning ?? ''] ?? '默认',
      ruleReasoningNames[rightNode.reasoning ?? ''] ?? '默认');
    add(base + ' · 权限', rulePermissionNames[leftNode.permission] ?? leftNode.permission,
      rulePermissionNames[rightNode.permission] ?? rightNode.permission);
    add(base + ' · 并行分组', ruleBoolean(leftNode.worktreeGroup), ruleBoolean(rightNode.worktreeGroup));
    add(base + (leftNode.role === 'custom' ? ' · 检查要求' : ' · 补充要求'),
      compactRuleText(leftNode.prompt), compactRuleText(rightNode.prompt));
    add(base + ' · 人工确认', ruleBoolean(leftNode.requireApproval), ruleBoolean(rightNode.requireApproval));
    add(base + ' · 不变量', compactRuleText(leftNode.invariant), compactRuleText(rightNode.invariant));
    add(base + ' · 失败策略', ruleFailure(leftNode.onFail), ruleFailure(rightNode.onFail));
    add(base + ' · 轮次上限', leftNode.maxRounds === undefined ? '默认' : `${leftNode.maxRounds} 轮`,
      rightNode.maxRounds === undefined ? '默认' : `${rightNode.maxRounds} 轮`);
  }

  const edgeSet = (run: WorkflowRun, keys: Map<string, string>) => {
    const labels = new Map<string, string>();
    for (const node of run.graphSnapshot?.nodes ?? []) labels.set(keys.get(node.id)!, ruleNodeSettingLabel(node));
    const edges = (run.graphSnapshot?.edges ?? []).map(edge => {
      const from = keys.get(edge.from) ?? edge.from;
      const to = keys.get(edge.to) ?? edge.to;
      return { key: `${edge.kind}:${from}->${to}`, text: `${labels.get(from) ?? from} → ${labels.get(to) ?? to}（${edge.kind === 'loop' ? '返工' : '顺序'}）` };
    }).sort((first, second) => compareText(first.key, second.key));
    return edges;
  };
  const leftEdges = edgeSet(current, left.keys);
  const rightEdges = edgeSet(other, right.keys);
  const leftEdgeKeys = new Set(leftEdges.map(edge => edge.key));
  const rightEdgeKeys = new Set(rightEdges.map(edge => edge.key));
  const addedEdges = leftEdges.filter(edge => !rightEdgeKeys.has(edge.key));
  const removedEdges = rightEdges.filter(edge => !leftEdgeKeys.has(edge.key));
  if (addedEdges.length || removedEdges.length) {
    const edgeList = (edges: typeof leftEdges) => compactRuleText(
      edges.slice(0, 2).map(edge => edge.text).join('、') + (edges.length > 2 ? ` 等 ${edges.length} 条` : ''));
    add('依赖与返工连线',
      `${leftEdges.length} 条${addedEdges.length ? '，新增 ' + edgeList(addedEdges) : ''}`,
      `${rightEdges.length} 条${removedEdges.length ? '，原有 ' + edgeList(removedEdges) : ''}`);
  }

  const leftGraph = current.graphSnapshot;
  const rightGraph = other.graphSnapshot;
  const maxRevisions = (graph: WorkflowGraphRecord | undefined) =>
    graph?.execution?.maxRevisions === undefined ? '默认' : `${graph.execution.maxRevisions} 次`;
  add('重新规划上限', maxRevisions(leftGraph), maxRevisions(rightGraph));
  const profiles = { left: current.profileSnapshot, right: other.profileSnapshot };
  add('规划人工确认', ruleBoolean(profiles.left.requirePlanApproval), ruleBoolean(profiles.right.requirePlanApproval));
  add('并行工作树', ruleBoolean(profiles.left.useWorktreeForParallel), ruleBoolean(profiles.right.useWorktreeForParallel));
  add('最大审测轮次', `${profiles.left.maxReviewRounds} 轮`, `${profiles.right.maxReviewRounds} 轮`);
  add('契约冲突熔断', ruleBoolean(profiles.left.haltOnContractConflict), ruleBoolean(profiles.right.haltOnContractConflict));
  add('重复问题熔断', ruleBoolean(profiles.left.haltOnRepeatedError), ruleBoolean(profiles.right.haltOnRepeatedError));
  add('注入主提示词', ruleBoolean(profiles.left.injectIntoMasterPrompt), ruleBoolean(profiles.right.injectIntoMasterPrompt));
  for (const role of ['planner', 'frontend', 'backend', 'reviewer'] as const) {
    if (!leftGraph?.nodes.some(node => node.role === role) ||
        !rightGraph?.nodes.some(node => node.role === role)) continue;
    const label = role === 'frontend' && isUnifiedWorkflow(leftGraph) ? '统一实现' : ruleRoleNames[role];
    const leftRole = profiles.left.roles[role];
    const rightRole = profiles.right.roles[role];
    add(label + ' · 引擎', compactRuleText(leftRole.harnessId), compactRuleText(rightRole.harnessId));
    add(label + ' · 模型', compactRuleText(leftRole.modelId), compactRuleText(rightRole.modelId));
    add(label + ' · 思考等级', ruleReasoningNames[leftRole.reasoning ?? ''] ?? '默认',
      ruleReasoningNames[rightRole.reasoning ?? ''] ?? '默认');
    add(label + ' · 补充要求', compactRuleText(leftRole.extraPrompt), compactRuleText(rightRole.extraPrompt));
  }
  return differences;
}

/** 选择同一会话、同一编排图中的另一规则版本，返回两侧指标与冻结配置差异。 */
export function compareWorkflowRuleVersions(
  selected: WorkflowRun,
  runs: readonly WorkflowRun[],
  otherVersion?: string
): WorkflowRuleComparison | null {
  const groups = workflowRuleVersionGroups(selected, runs);
  const current = groups.find(group => group.current);
  const others = groups.filter(group => !group.current);
  const other = otherVersion ? others.find(group => group.version === otherVersion) : others[0];
  if (!current || !other) return null;
  const representative = comparableTerminalRuns(selected, runs)
    .find(run => workflowRuleVersion(run) === other.version);
  if (!representative) return null;
  return { current, other, differences: workflowRuleDifferences(selected, representative) };
}

function retryKind(stage: WorkflowStageRecord): 'normal' | 'auto' | 'manual' {
  const trigger = stage.trigger ?? '';
  if (trigger.startsWith('手动重跑') || trigger.includes('手动重跑')) return 'manual';
  if (trigger.startsWith('上次') || trigger.includes('自动重试')) return 'auto';
  return 'normal';
}

function stripReviewSummary(summary: string) {
  return summary.replace(/^【[^】]+】\s*/u, '').trim();
}

/** 按专项审查节点汇总执行轮次、耗时、结果与最近结论。 */
export function summarizeWorkflowChecks(run: WorkflowRun, nowMs = Date.now()): WorkflowCheckSummary[] {
  const graph = run.graphSnapshot;
  if (!graph) return [];
  return graph.nodes.filter(node => node.role === 'custom').map(node => {
    const stages = run.stages.filter(stage => stage.nodeId === node.id);
    const latest = stages.at(-1);
    let result: WorkflowCheckResult = 'pending';
    if (latest) {
      if (latest.reviewInvalidated) result = 'invalidated';
      else if (latest.reviewPassed === true) result = 'passed';
      else if (latest.reviewPassed === false || latest.status === 'failed' || latest.status === 'cancelled') result = 'failed';
      else if (latest.status === 'running' || latest.status === 'queued') result = 'running';
      else if (latest.status === 'completed') {
        result = /未通过/u.test(latest.summary) ? 'failed' : 'passed';
      }
    }
    const durationMs = stages.reduce((sum, stage) => sum + stageDuration(stage, nowMs), 0);
    return {
      nodeId: node.id,
      title: node.title,
      executions: stages.length,
      rounds: [...new Set(stages.map(stage => Math.max(1, stage.round)))].sort((a, b) => a - b),
      durationMs,
      result,
      latestSummary: stripReviewSummary(latest?.summary ?? '').slice(0, 1200)
    };
  });
}

function comparisonGraph(run: WorkflowRun): WorkflowGraphRecord | undefined {
  const graph = run.graphSnapshot;
  if (!graph) return undefined;
  const standardRoles = ['planner', 'gate', 'frontend', 'backend', 'merge', 'reviewer', 'delivery'];
    const requiredRoles = isUnifiedWorkflow(graph)
      ? standardRoles.filter(role => role !== 'backend')
      : standardRoles;
    if (requiredRoles.some(role => !graph.nodes.some(node => node.role === role))) return undefined;
  return {
    ...graph,
    nodes: graph.nodes.map(node => {
      if (node.role === 'reviewer') return { ...node, maxRounds: run.maxRounds };
      if (node.role === 'gate') return { ...node, requireApproval: run.profileSnapshot.requirePlanApproval };
      return node;
    })
  };
}

function actualOutcomeLabel(run: WorkflowRun) {
  if (run.status === 'completed') return '交付';
  if (run.status === 'cancelled') return '已取消';
  if (run.status === 'failed') return '执行失败';
  if (run.status !== 'halted') return '';
  switch (run.haltReason) {
    case 'contract_conflict': return '契约冲突，停止';
    case 'repeated_error': return '重复问题，停止';
    case 'max_rounds_exceeded': return '达到审测上限，停止';
    case 'merge_conflict': return '合并冲突，停止';
    case 'user_rejected': return '用户拒绝，停止';
    case 'revision_limit': return '达到重规划上限，停止';
    case 'route_blocked': return '需要人工处理，停止';
    case 'review_workspace_changed': return '工作区持续变化，暂停';
    case 'model_route_changed': return '模型连接已变化，暂停确认';
    default: return '已暂停';
  }
}

/** 将阶段记录归一成与试运行相同的路径词汇，保留重试、手动重跑和实际终止结果。 */
export function buildActualWorkflowPath(run: WorkflowRun) {
  const stages = run.stages;
  const graph = run.graphSnapshot;
  const steps: string[] = [];
  let revisions = 0;
  let mergePending = false;
  let index = 0;

  while (index < stages.length) {
    const stage = stages[index];
    if (stage.phase === 'planning') {
      const trigger = stage.trigger ?? '';
      const kind = retryKind(stage);
      let label = '规划';
      if (trigger.startsWith('人工确认时要求修改方案')) {
        revisions += 1;
        label = `重规划 ${revisions}`;
      } else if (kind === 'manual') {
        label = '手动重跑规划';
      } else if (kind === 'auto') {
        label = '自动重试 · 规划';
      }
      steps.push(label);

      if (stage.status === 'completed' && run.mode !== 'review_only' && run.profileSnapshot.requirePlanApproval && kind !== 'manual') {
        const later = stages.slice(index + 1);
        const stoppedByGate = run.haltReason === 'user_rejected' || run.haltReason === 'revision_limit';
        if (later.length > 0 || run.status === 'completed' || stoppedByGate) {
          steps.push('人工确认');
        } else if (run.status === 'awaiting_approval') {
          steps.push('等待人工确认');
        }
      }
      index += 1;
      continue;
    }

    if (stage.phase === 'implementing' || stage.phase === 'fixing') {
      const phase = stage.phase;
      const round = stage.round;
      let end = index + 1;
      while (end < stages.length && stages[end].phase === phase && stages[end].round === round) end += 1;
      const block = stages.slice(index, end);
      const roles = [...new Set(block.map(item => item.role))]
        .filter((role): role is Implementer => role === 'frontend' || role === 'backend');
      const groups = roles.length < 2 ? [roles] : implementationGroups(graph, roles);
      for (const group of groups) {
        const present = group.filter(role => roles.includes(role));
        if (!present.length) continue;
        const normalRoles = present.filter(role =>
          block.some(stageItem => stageItem.role === role && retryKind(stageItem) === 'normal'));
        if (normalRoles.length) {
          const phaseName = phase === 'fixing' ? '返工' : '实现';
          steps.push(isUnifiedWorkflow(graph)
            ? normalRoles.map(role => implementationPhaseName(graph, role, phase)).join('、')
            : normalRoles.map(role => implementationRoleName(graph, role)).join('、') + phaseName);
        }
        for (const role of present) {
          const roleStages = block.filter(stageItem => stageItem.role === role);
          for (let attempt = 0; attempt < roleStages.filter(item => retryKind(item) === 'auto').length; attempt += 1) {
            steps.push(`自动重试 · ${implementationPhaseName(graph, role, phase)}`);
          }
          for (let attempt = 0; attempt < roleStages.filter(item => retryKind(item) === 'manual').length; attempt += 1) {
            steps.push(`手动重跑 · ${implementationPhaseName(graph, role, phase)}`);
          }
        }
      }
      mergePending = true;
      index = end;
      continue;
    }

    if (stage.phase === 'reviewing') {
      if (mergePending) {
        steps.push('汇总改动');
        mergePending = false;
      }
      const node = graph?.nodes.find(item => item.id === stage.nodeId)
        ?? graph?.nodes.find(item => item.role === (stage.nodeId?.startsWith('check-') ? 'custom' : 'reviewer'));
      const base = node?.role === 'custom'
        ? node.title
        : node?.role === 'reviewer'
          ? `审测 ${Math.max(1, stage.round)}`
          : `审测 ${Math.max(1, stage.round)}`;
      const kind = retryKind(stage);
      steps.push(kind === 'manual' ? `手动重跑 · ${base}` : kind === 'auto' ? `自动重试 · ${base}` : base);
      index += 1;
      continue;
    }

    index += 1;
  }

  const outcome = actualOutcomeLabel(run);
  if (outcome) steps.push(outcome);
  return steps;
}

function matchPaths(expected: string[], actual: string[], allowPartialImplementation = false) {
  const rows = expected.length + 1;
  const cols = actual.length + 1;
  const dp = Array.from({ length: rows }, () => new Uint16Array(cols));
  for (let i = 1; i < rows; i += 1) {
    for (let j = 1; j < cols; j += 1) {
      dp[i][j] = expected[i - 1] === actual[j - 1]
        ? dp[i - 1][j - 1] + 1
        : Math.max(dp[i - 1][j], dp[i][j - 1]);
    }
  }
  const expectedMatched = new Array<boolean>(expected.length).fill(false);
  const actualMatched = new Array<boolean>(actual.length).fill(false);
  let i = expected.length;
  let j = actual.length;
  while (i > 0 && j > 0) {
    if (expected[i - 1] === actual[j - 1]) {
      expectedMatched[i - 1] = true;
      actualMatched[j - 1] = true;
      i -= 1;
      j -= 1;
    } else if (dp[i - 1][j] >= dp[i][j - 1]) {
      i -= 1;
    } else {
      j -= 1;
    }
  }
  if (allowPartialImplementation) {
    for (let actualIndex = 0; actualIndex < actual.length; actualIndex += 1) {
      if (actualMatched[actualIndex]) continue;
      const actualLabel = actual[actualIndex];
      const phase = actualLabel.endsWith('返工') ? '返工' : actualLabel.endsWith('实现') ? '实现' : '';
      if (!phase || actualLabel.startsWith('自动重试') || actualLabel.startsWith('手动重跑')) continue;
      const actualRoles = actualLabel.slice(0, -phase.length).split('、');
      const expectedIndex = expected.findIndex((label, index) =>
        !expectedMatched[index] && label.endsWith(phase) && label !== actualLabel
        && actualRoles.every(role => label.includes(role)));
      if (expectedIndex >= 0) {
        expectedMatched[expectedIndex] = true;
        actualMatched[actualIndex] = true;
      }
    }
  }
  return { expectedMatched, actualMatched };
}

function issueOwners(issues: WorkflowReviewIssue[]) {
  const counts = new Map<string, number>();
  for (const issue of issues) counts.set(issue.owner, (counts.get(issue.owner) ?? 0) + 1);
  return [...counts.entries()].map(([owner, count]) => {
    const name = owner === 'frontend' ? '前端' : owner === 'backend' ? '后端' : '契约';
    return `${name} ${count} 项`;
  }).join('、');
}

function compactList(items: string[], limit = 4) {
  const unique = [...new Set(items)];
  if (!unique.length) return '无';
  if (unique.length <= limit) return unique.join('、');
  return `${unique.slice(0, limit).join('、')} 等 ${unique.length} 项`;
}

function stageRoleLabel(stage: WorkflowStageRecord, graph?: WorkflowGraphRecord) {
  if (stage.phase === 'reviewing') {
    const node = graph?.nodes.find(item => item.id === stage.nodeId);
    return node?.role === 'custom' ? node.title : `审测 ${Math.max(1, stage.round)}`;
  }
  if (stage.phase === 'planning') return '规划';
  if (stage.role === 'frontend' || stage.role === 'backend') {
    return implementationPhaseName(graph, stage.role, stage.phase === 'fixing' ? 'fixing' : 'implementing');
  }
  return `${stage.role}${stage.phase === 'fixing' ? '返工' : '实现'}`;
}

type TimeInterval = [number, number];

const timingPhaseLabels: Record<WorkflowStageRecord['phase'], string> = {
  planning: '规划',
  implementing: '实现',
  reviewing: '审测',
  fixing: '返工'
};

function stageInterval(stage: WorkflowStageRecord, nowMs: number): TimeInterval | null {
  const started = validTimestamp(stage.startedAt);
  if (started === undefined) return null;
  const finished = validTimestamp(stage.finishedAt)
    ?? (stage.status === 'completed' || stage.status === 'failed' || stage.status === 'cancelled'
      ? started
      : nowMs);
  return [started, Math.max(started, finished)];
}

function clippedIntervals(intervals: readonly TimeInterval[], startMs: number, endMs: number): TimeInterval[] {
  return intervals
    .map(([start, end]): TimeInterval => [Math.max(startMs, start), Math.min(endMs, end)])
    .filter(([start, end]) => end > start)
    .sort((left, right) => left[0] - right[0] || left[1] - right[1]);
}

function unionDuration(intervals: readonly TimeInterval[]) {
  if (!intervals.length) return 0;
  let start = intervals[0][0];
  let end = intervals[0][1];
  let total = 0;
  for (const [nextStart, nextEnd] of intervals.slice(1)) {
    if (nextStart <= end) {
      end = Math.max(end, nextEnd);
    } else {
      total += end - start;
      start = nextStart;
      end = nextEnd;
    }
  }
  return total + end - start;
}

/** 用阶段时间戳计算墙钟覆盖，避免把并行 Worker 或并发轨迹误加成运行总耗时。 */
export function workflowRunTiming(run: WorkflowRun, nowMs = Date.now()): WorkflowRunTiming {
  const totalMs = totalRunDuration(run, nowMs);
  const startMs = validTimestamp(run.createdAt) ?? nowMs;
  const endMs = startMs + totalMs;
  const records = run.stages.flatMap(stage => {
    const interval = stageInterval(stage, nowMs);
    if (!interval) return [];
    const [clipped] = clippedIntervals([interval], startMs, endMs);
    if (!clipped) return [];
    return [{
      stage,
      interval: clipped,
      durationMs: clipped[1] - clipped[0],
      label: stageRoleLabel(stage, run.graphSnapshot)
    }];
  });
  const coveredMs = unionDuration(records.map(record => record.interval));
  const cumulativeStageMs = records.reduce((sum, record) => sum + record.durationMs, 0);
  const phases = (['planning', 'implementing', 'reviewing', 'fixing'] as const).flatMap(phase => {
    const matched = records.filter(record => record.stage.phase === phase);
    if (!matched.length) return [];
    return [{
      phase,
      label: timingPhaseLabels[phase],
      stageCount: matched.length,
      coveredMs: unionDuration(matched.map(record => record.interval)),
      cumulativeMs: matched.reduce((sum, record) => sum + record.durationMs, 0)
    }];
  });
  const traceTotals = { inputMs: 0, modelMs: 0, toolMs: 0, count: 0 };
  for (const stage of run.stages) {
    for (const trace of stage.traces ?? []) {
      traceTotals.count += 1;
      const duration = Math.max(0, trace.durationMs || 0);
      if (trace.lane === 'input') traceTotals.inputMs += duration;
      else if (trace.lane === 'model') traceTotals.modelMs += duration;
      else traceTotals.toolMs += duration;
    }
  }
  return {
    totalMs,
    coveredMs,
    unattributedMs: Math.max(0, totalMs - coveredMs),
    cumulativeStageMs,
    overlapMs: Math.max(0, cumulativeStageMs - coveredMs),
    phases,
    traces: {
      ...traceTotals,
      cumulativeMs: traceTotals.inputMs + traceTotals.modelMs + traceTotals.toolMs
    },
    slowestStages: records
      .map(({ stage, durationMs, label }) => ({
        id: stage.id,
        label,
        phase: stage.phase,
        round: Math.max(1, stage.round),
        durationMs,
        status: stage.status
      }))
      .sort((left, right) => right.durationMs - left.durationMs || compareText(left.id, right.id))
      .slice(0, 8)
  };
}

function haltDetail(run: WorkflowRun) {
  if (run.errorMessage?.trim()) return run.errorMessage.trim();
  switch (run.haltReason) {
    case 'revision_limit': return '重新规划次数已用尽。';
    case 'route_blocked': return '当前规则不允许对这些问题自动返工。';
    case 'review_workspace_changed': return '审测期间工作区连续发生变化，本轮结论已作废；请完成编辑后重新审测。';
    case 'contract_conflict': return '审测发现前后端契约冲突，需要人工裁决。';
    case 'repeated_error': return '连续两轮出现相同主要问题，已自动停止。';
    case 'max_rounds_exceeded': return '已达到当前审测轮次上限。';
    case 'merge_conflict': return '工作树合并发生文件冲突。';
    case 'user_rejected': return '用户拒绝了规划方案。';
    case 'model_route_changed': return '模型连接的地址、协议或鉴权方式已变化，本次计划已暂停，需要重新确认模型来源。';
    default: return run.status === 'cancelled' ? '运行已中止。' : '运行提前结束。';
  }
}

/** 将试运行路径、实际路径、阶段来源与专项记录组织成可供界面和导出共用的诊断结果。 */
export function diagnoseWorkflowRun(run: WorkflowRun, options: { scenario?: Trial; nowMs?: number } = {}): WorkflowRunDiagnosis {
  const nowMs = options.nowMs ?? Date.now();
  const requestedScenario = options.scenario ?? 'pass';
  const scenario = requestedScenario === 'revise'
    && (run.mode === 'review_only' || !run.profileSnapshot.requirePlanApproval)
    ? 'pass'
    : requestedScenario;
  const graph = comparisonGraph(run);
  const expectedPath = graph ? trialRoute(graph, run.mode, scenario, run.profileSnapshot) : [];
  const actualPath = buildActualWorkflowPath(run);
  const runEnded = workflowRunTerminal(run);
  const { expectedMatched, actualMatched } = matchPaths(expectedPath, actualPath, !runEnded);
  const expectedSteps = expectedPath.map((label, index) => ({
    label,
    status: expectedMatched[index] ? 'matched' as const : runEnded ? 'missing' as const : 'pending' as const
  }));
  const actualSteps = actualPath.map((label, index) => ({
    label,
    status: actualMatched[index] ? 'matched' as const : 'extra' as const
  }));
  const missing = expectedSteps.filter(step => step.status === 'missing').map(step => step.label);
  const extra = actualSteps.filter(step => step.status === 'extra').map(step => step.label);
  const checks = summarizeWorkflowChecks(run, nowMs);
  const approvalSummary = summarizeWorkflowApprovals(run);
  const delivery = workflowDeliveryEvidence(run);
  const timing = workflowRunTiming(run, nowMs);
  const latestRound = run.reviews.at(-1);
  const latestIssues = (latestRound?.issues ?? [])
    .map(toWorkflowReviewIssueView)
    .filter((issue): issue is WorkflowReviewIssueView => Boolean(issue));
  const latestReview: WorkflowLatestReviewSummary | null = latestRound ? {
    round: latestRound.round,
    passed: latestRound.passed && !latestIssues.some(issue => issue.severity !== 'minor'),
    summary: latestRound.summary,
    issues: latestIssues,
    issueSummary: summarizeWorkflowReviewIssues(latestIssues)
  } : null;
  const retryStages = run.stages.filter(stage => retryKind(stage) === 'auto');
  const manualStages = run.stages.filter(stage => retryKind(stage) === 'manual');
  const outcome = actualOutcomeLabel(run);
  const notes: WorkflowDiagnosisNote[] = [];

  if (!graph) {
    notes.push({
      tone: 'info',
      title: '缺少编排图快照',
      detail: '该历史运行没有保存完整图结构，仍可查看实际路径与阶段记录。'
    });
  } else if (!runEnded) {
    notes.push({
      tone: 'info',
      title: '运行进行中',
      detail: `当前已记录 ${run.stages.length} 个阶段，后续步骤会随实际执行继续更新对照。`
    });
  } else if (missing.length === 0 && extra.length === 0) {
    notes.push({
      tone: 'ok',
      title: '与试运行假设一致',
      detail: `实际按「${scenarioName(scenario)}」路径完成对照，结果为「${outcome || '已结束'}」。`
    });
  } else {
    const expectedEnd = expectedPath.at(-1) ?? '';
    const expectedStops = expectedEnd.includes('停止');
    const actualStops = outcome !== '交付' && outcome !== '';
    let detail = `多出：${compactList(extra)}。缺少：${compactList(missing)}。`;
    if (!expectedStops && actualStops) {
      detail = `试运行假设可交付，实际因「${outcome}」提前结束，基准中 ${compactList(missing)} 未执行。`;
    } else if (expectedStops && outcome === '交付') {
      detail = `试运行假设会在「${expectedEnd}」结束，实际继续完成并生成交付。`;
    } else if (expectedStops && actualStops && expectedEnd !== outcome) {
      detail = `试运行假设以「${expectedEnd}」结束，实际结果为「${outcome}」。`;
    }
    notes.push({
      tone: actualStops && outcome === '执行失败' ? 'error' : 'warn',
      title: `实际路径与假设有 ${missing.length + extra.length} 项差异`,
      detail
    });
  }

  for (const review of run.reviews) {
    const blocking = review.issues.filter(issue => issue.severity !== 'minor');
    if (!blocking.length) continue;
    const sources = [...new Set(blocking.map(issue => issue.sourceTitle).filter((value): value is string => Boolean(value)))];
    const fixes = run.stages.filter(stage => stage.phase === 'fixing' && stage.round === review.round);
    const fixRoles = [...new Set(fixes.map(stage =>
      stage.role === 'frontend' || stage.role === 'backend' ? implementationRoleName(run.graphSnapshot, stage.role) : ''))]
      .filter(Boolean);
    notes.push({
      tone: 'warn',
      title: `第 ${review.round} 轮审测发现 ${blocking.length} 个待处理问题`,
      detail: `责任分布：${issueOwners(blocking)}。${sources.length ? `问题来源：${sources.join('、')}。` : ''}${
        fixRoles.length ? `已派发 ${fixRoles.join('、')} 返工。` : '该轮未派发自动返工。'}` +
        ' 逐项问题、文件和建议已单独列在本轮审测问题单中。'
    });
  }

  if (retryStages.length) {
    notes.push({
      tone: 'info',
      title: `自动重试 ${retryStages.length} 次`,
      detail: compactList(retryStages.map(stage => stageRoleLabel(stage, run.graphSnapshot)), 6)
    });
  }
  if (manualStages.length) {
    notes.push({
      tone: 'info',
      title: `手动重跑 ${manualStages.length} 次`,
      detail: compactList(manualStages.map(stage => stageRoleLabel(stage, run.graphSnapshot)), 6)
    });
  }
  if (approvalSummary.total) {
    notes.push({
      tone: approvalSummary.manual ? 'warn' : 'info',
      title: `审批与自动处理 ${approvalSummary.total} 次`,
      detail: `人工确认 ${approvalSummary.manual} 次，自动处理 ${approvalSummary.automated} 次，其中拦截 ${approvalSummary.denied} 次、工具改写引导 ${approvalSummary.guided} 次。${approvalSummary.reasons[0]
        ? `主要原因：${approvalSummary.reasons[0].reason}${approvalSummary.reasons[0].count > 1 ? `（${approvalSummary.reasons[0].count} 次）` : ''}。`
        : ''}`
    });
  }
  if (runEnded && (run.status !== 'completed' || run.haltReason || run.errorMessage)) {
    notes.push({
      tone: run.status === 'failed' ? 'error' : run.status === 'completed' ? 'ok' : 'warn',
      title: `运行结果：${outcome || '已结束'}`,
      detail: run.status === 'completed' ? '最终审测通过并完成交付。' : haltDetail(run)
    });
  }

  return {
    scenario,
    scenarioLabel: scenarioName(scenario),
    expectedPath,
    actualPath,
    expectedSteps,
    actualSteps,
    deviations: missing.length + extra.length,
    notes,
    checks,
    totalDurationMs: totalRunDuration(run, nowMs),
    retryCount: retryStages.length,
    manualRerunCount: manualStages.length,
    approvalSummary,
    latestReview,
    delivery,
    timing,
    outcome
  };
}

function markdownCell(value: string) {
  return value.replace(/\|/gu, '\\|').replace(/\s+/gu, ' ').trim();
}

function checkResultLabel(result: WorkflowCheckResult) {
  switch (result) {
    case 'passed': return '通过';
    case 'failed': return '未通过';
    case 'running': return '执行中';
    case 'invalidated': return '结论作废';
    default: return '待执行';
  }
}

/** 生成运行导出用的交付核对、实际路径、耗时、专项与审批汇总，不改变运行状态。 */
export function workflowRunAuditMarkdown(run: WorkflowRun, nowMs = Date.now()) {
  const actual = buildActualWorkflowPath(run);
  const checks = summarizeWorkflowChecks(run, nowMs);
  const approvals = summarizeWorkflowApprovals(run);
  const delivery = workflowDeliveryEvidence(run);
  const timing = workflowRunTiming(run, nowMs);
  const sections = ['## 运行诊断', workflowDeliveryMarkdown(delivery)];
  sections.push('### 实际执行路径\n\n' + (actual.length ? actual.join(' → ') : '暂无阶段记录'));
  if (timing.totalMs > 0) {
    const slowest = timing.slowestStages[0];
    sections.push('### 耗时拆解\n\n' +
      `- 运行总耗时：${formatWorkflowDuration(timing.totalMs)}\n` +
      `- 阶段覆盖：${formatWorkflowDuration(timing.coveredMs)}\n` +
      `- 阶段外（含确认、合并与调度）：${formatWorkflowDuration(timing.unattributedMs)}\n` +
      `- 轨迹累计：输入 ${formatWorkflowDuration(timing.traces.inputMs)}，模型 ${formatWorkflowDuration(timing.traces.modelMs)}，工具 ${formatWorkflowDuration(timing.traces.toolMs)}\n` +
      (slowest ? `- 最慢阶段：${markdownCell(slowest.label)} · 第 ${slowest.round} 轮 · ${formatWorkflowDuration(slowest.durationMs)}` : ''));
  }
  if (checks.length) {
    sections.push('### 专项审查汇总\n\n' +
      '| 专项 | 结果 | 执行次数 | 耗时 |\n' +
      '| --- | --- | ---: | ---: |\n' +
      checks.map(check => `| ${markdownCell(check.title)} | ${checkResultLabel(check.result)} | ${check.executions} | ${formatWorkflowDuration(check.durationMs)} |`).join('\n'));
  }
  if (approvals.total) {
    sections.push('### 审批与自动处理\n\n' +
      `共 ${approvals.total} 次，人工确认 ${approvals.manual} 次，自动处理 ${approvals.automated} 次，` +
      `拦截 ${approvals.denied} 次，工具改写引导 ${approvals.guided} 次。` +
      (approvals.reasons.length
        ? '\n\n| 主要原因 | 次数 |\n| --- | ---: |\n' +
          approvals.reasons.map(item => `| ${markdownCell(item.reason)} | ${item.count} |`).join('\n')
        : ''));
  }
  return sections.join('\n\n');
}

/** 供诊断界面按条件过滤可用的试运行假设。 */
export function availableTrialScenarios(run: WorkflowRun) {
  return workflowTrialScenarios.filter(item => item.id !== 'revise' ||
    (run.mode !== 'review_only' && run.profileSnapshot.requirePlanApproval));
}
