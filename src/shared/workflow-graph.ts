import { routingError } from '../../common/workflow-routing.ts';
import { NATIVE_HARNESS } from './contract.ts';
import type {
  OrchestrationPreset, OrchestrationProfile, OrchestrationRoleId, WorkflowGraphEdge, WorkflowGraphNode, WorkflowGraphRecord,
} from './contract.ts';
import { ApiError } from './errors.ts';
import { DEFAULT_ORCHESTRATION_PROFILE, mapOrchestrationRoles, orchestrationRoles, presetRoleConfigs } from './orchestration-profile.ts';

const roleNodeIds: Record<OrchestrationRoleId, string> = {
  planner: 'n-plan', frontend: 'n-fe', backend: 'n-be', reviewer: 'n-review',
};

export function workflowRoleNode(graph: WorkflowGraphRecord, role: OrchestrationRoleId) {
  const candidates = graph.nodes.filter(node => node.type === 'role' && node.role === role);
  return candidates.find(node => node.id === roleNodeIds[role]) ?? candidates[0];
}

export function workflowControlNode(graph: WorkflowGraphRecord, role: 'gate' | 'merge' | 'delivery') {
  const id = { gate: 'n-gate', merge: 'n-merge', delivery: 'n-done' }[role];
  const candidates = graph.nodes.filter(node => node.role === role && node.type === (role === 'merge' ? 'merge' : 'gate'));
  return candidates.find(node => node.id === id) ?? candidates[0];
}

export function createBuiltinWorkflowGraph(preset: OrchestrationPreset, updatedAt = ''): WorkflowGraphRecord {
  const native = { harnessId: NATIVE_HARNESS, modelId: '' };
  if (preset.implementationMode === 'unified') {
    const nodes: WorkflowGraphNode[] = [
      { ...native, id: 'n-plan', type: 'role', role: 'planner', title: '需求分析', icon: '🧭',
        x: 56, y: 184, permission: 'read_only' },
      { ...native, id: 'n-gate', type: 'gate', role: 'gate', title: '确认需求与验收条件', icon: '🛡️',
        x: 356, y: 184, permission: 'approval', onFail: 'loop-to:n-plan',
        invariant: '改动范围、接口约定与验收条件已明确并获用户确认' },
      { ...native, id: 'n-unified', type: 'role', role: 'frontend', title: '统一实现', icon: '🛠️',
        x: 678, y: 184, permission: 'worktree_write', worktreeGroup: true },
      { ...native, id: 'n-merge', type: 'merge', role: 'merge', title: '汇总统一实现', icon: '🌿',
        x: 992, y: 184, permission: 'checkpoint' },
      { ...native, id: 'n-review', type: 'role', role: 'reviewer', title: '审查验收', icon: '🔍',
        x: 1292, y: 184, permission: 'read_only', onFail: 'loop-to:n-unified' },
      { ...native, id: 'n-done', type: 'gate', role: 'delivery', title: '交付结果', icon: '✅',
        x: 1592, y: 184, permission: 'read_only', requireApproval: false, onFail: 'block',
        invariant: '实际 Diff、接口与必需测试均通过审查验收' },
    ];
    const edges: WorkflowGraphEdge[] = [
      { id: 'e1', from: 'n-plan', to: 'n-gate', kind: 'normal', label: '提交需求与验收条件' },
      { id: 'e2', from: 'n-gate', to: 'n-unified', kind: 'normal', label: '批准统一实现' },
      { id: 'e3', from: 'n-unified', to: 'n-merge', kind: 'normal', label: '统一实现产物' },
      { id: 'e4', from: 'n-merge', to: 'n-review', kind: 'normal', label: '提请审查验收' },
      { id: 'e5', from: 'n-review', to: 'n-done', kind: 'normal', label: '审查验收通过' },
      { id: 'e6', from: 'n-review', to: 'n-unified', kind: 'loop', label: '验收失败回跳' },
      { id: 'e7', from: 'n-gate', to: 'n-plan', kind: 'loop', label: '需求分析驳回回跳' },
    ];
    return syncGraphWithProfile({
      id: preset.id, name: preset.name, description: preset.description, builtin: true, presetId: preset.id,
      execution: { maxRevisions: 2, implementationMode: 'unified' },
      nodes, edges, updatedAt,
    }, { ...DEFAULT_ORCHESTRATION_PROFILE, implementationMode: 'unified', roles: presetRoleConfigs(preset) });
  }
  const nodes: WorkflowGraphNode[] = [
    { ...native, id: 'n-plan', type: 'role', role: 'planner', title: '规划与架构', icon: '🧭', x: 56, y: 184, permission: 'read_only' },
    { ...native, id: 'n-gate', type: 'gate', role: 'gate', title: '人工确认门禁', icon: '🛡️', x: 356, y: 184,
      permission: 'approval', onFail: 'loop-to:n-plan', invariant: '前后端接口契约字段与错误码必须对齐' },
    { ...native, id: 'n-fe', type: 'role', role: 'frontend', title: '前端实现', icon: '🎨', x: 678, y: 84,
      permission: 'worktree_write', worktreeGroup: true },
    { ...native, id: 'n-be', type: 'role', role: 'backend', title: '后端实现', icon: '⚙️', x: 678, y: 290,
      permission: 'worktree_write', worktreeGroup: true },
    { ...native, id: 'n-merge', type: 'merge', role: 'merge', title: 'Worktree 合并', icon: '🌿', x: 992, y: 184, permission: 'checkpoint' },
    { ...native, id: 'n-review', type: 'role', role: 'reviewer', title: '只读审测与返工判定', icon: '🔍', x: 1292, y: 184,
      permission: 'read_only', onFail: 'loop-to:n-fe' },
    { ...native, id: 'n-done', type: 'gate', role: 'delivery', title: '终审汇总交付', icon: '✅', x: 1592, y: 184,
      permission: 'read_only', requireApproval: false, onFail: 'block', invariant: '无阻塞或严重问题' },
  ];
  const edges: WorkflowGraphEdge[] = [
    { id: 'e1', from: 'n-plan', to: 'n-gate', kind: 'normal', label: '提交规划规格' },
    { id: 'e2', from: 'n-gate', to: 'n-fe', kind: 'normal', label: '批准前端实施' },
    { id: 'e3', from: 'n-gate', to: 'n-be', kind: 'normal', label: '批准后端实施' },
    { id: 'e4', from: 'n-fe', to: 'n-merge', kind: 'normal', label: 'wt/frontend' },
    { id: 'e5', from: 'n-be', to: 'n-merge', kind: 'normal', label: 'wt/backend' },
    { id: 'e6', from: 'n-merge', to: 'n-review', kind: 'normal', label: '提请审测' },
    { id: 'e7', from: 'n-review', to: 'n-done', kind: 'normal', label: '审测通过' },
    { id: 'e8', from: 'n-review', to: 'n-fe', kind: 'loop', label: '审测失败回跳' },
    { id: 'e9', from: 'n-gate', to: 'n-plan', kind: 'loop', label: '门禁驳回回跳' },
    { id: 'e10', from: 'n-review', to: 'n-be', kind: 'loop', label: '审测失败回跳（后端）' },
  ];
  return syncGraphWithProfile({ id: preset.id, name: preset.name, description: preset.description,
    builtin: true, presetId: preset.id, nodes, edges, updatedAt },
    { ...DEFAULT_ORCHESTRATION_PROFILE, roles: presetRoleConfigs(preset) });
}

export function validateWorkflowGraph(graph: WorkflowGraphRecord) {
  const { nodes, edges } = graph;
  if (graph.execution) {
    const issue = routingError(graph);
    if (issue) throw new ApiError(40001, issue);
  }
  if (nodes.length < 1 || nodes.length > 32) throw new ApiError(40001, '编排图必须包含 1 到 32 个节点');
  if (!nodes.some(node => node.type === 'role')) throw new ApiError(40001, '编排图至少需要一个角色节点');
  const nodeIds = new Set(nodes.map(node => node.id));
  if (nodeIds.size !== nodes.length) throw new ApiError(40001, '编排图节点 ID 必须唯一');
  if (new Set(edges.map(edge => edge.id)).size !== edges.length) throw new ApiError(40001, '编排图连线 ID 必须唯一');
  if (edges.some(edge => edge.from === edge.to || !nodeIds.has(edge.from) || !nodeIds.has(edge.to))) {
    throw new ApiError(40001, '编排图连线必须连接两个不同的现有节点');
  }
  if (nodes.some(node => node.onFail?.startsWith('loop-to:') && !nodeIds.has(node.onFail.slice('loop-to:'.length)))) {
    throw new ApiError(40001, '编排图回跳目标不存在');
  }
}

export function syncGraphWithProfile(graph: WorkflowGraphRecord, profile: OrchestrationProfile): WorkflowGraphRecord {
  const gate = workflowControlNode(graph, 'gate');
  const settings = new Map<WorkflowGraphNode, Partial<WorkflowGraphNode>>();
  for (const role of orchestrationRoles) {
    const node = workflowRoleNode(graph, role);
    if (!node) continue;
    const { harnessId, modelId, modelSource, sharedConnectionId, extraPrompt, reasoning } = profile.roles[role];
    const source = modelSource ?? (sharedConnectionId ? 'creaone' : 'inherit');
    settings.set(node, { harnessId, modelId, modelSource: source,
      sharedConnectionId: source === 'creaone' ? sharedConnectionId || '' : '',
      prompt: extraPrompt, ...(reasoning ? { reasoning } : {}),
      ...(role === 'reviewer' && { maxRounds: profile.maxReviewRounds }) });
  }
  return { ...graph, nodes: graph.nodes.map(node => {
    if (graph.execution && node.role === 'custom') {
      const { harnessId, modelId, modelSource, sharedConnectionId, reasoning } = profile.roles.reviewer;
      const source = modelSource ?? (sharedConnectionId ? 'creaone' : 'inherit');
      const next = { ...node, harnessId, modelId, modelSource: source,
        ...(source === 'creaone' && sharedConnectionId ? { sharedConnectionId } : {}), reasoning };
      if (source !== 'creaone' || !sharedConnectionId) delete next.sharedConnectionId;
      return next;
    }
    if (node === gate) return { ...node, requireApproval: profile.requirePlanApproval };
    const config = settings.get(node);
    if (!config) return node;
    const next = { ...node, ...config };
    if (!next.sharedConnectionId) delete next.sharedConnectionId;
    return next;
  }) };
}

export function extractProfilePatchFromGraph(graph: WorkflowGraphRecord, currentProfile: OrchestrationProfile) {
  return {
    presetId: graph.presetId ?? graph.id,
    implementationMode: graph.execution?.implementationMode ?? 'standard',
    roles: mapOrchestrationRoles(role => {
      const node = workflowRoleNode(graph, role);
      return node ? { harnessId: node.harnessId, modelId: node.modelId,
        modelSource: node.modelSource ?? (node.sharedConnectionId ? 'creaone' : 'inherit'),
        ...(node.sharedConnectionId ? { sharedConnectionId: node.sharedConnectionId } : {}), extraPrompt: node.prompt ?? '',
        ...(node.reasoning ? { reasoning: node.reasoning } : {}) } : currentProfile.roles[role];
    }),
    requirePlanApproval: workflowControlNode(graph, 'gate')?.requireApproval ?? currentProfile.requirePlanApproval,
    maxReviewRounds: workflowRoleNode(graph, 'reviewer')?.maxRounds ?? currentProfile.maxReviewRounds,
  };
}
