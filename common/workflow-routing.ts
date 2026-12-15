import type { WorkflowGraphRecord, WorkflowGraphNode, WorkflowGraphEdge, WorkflowRun, WorkflowRunMode } from '../src/shared/contract.ts';

export type Implementer = 'frontend' | 'backend';
export type Routing = {
  first: Implementer | 'independent';
  maxRevisions: number;
  frontend: boolean;
  backend: boolean;
};
type Role = WorkflowGraphNode['role'];
const implementers: Implementer[] = ['frontend', 'backend'];
const phases: [Role, Role][] = [
  ['planner', 'gate'], ['gate', 'frontend'], ['gate', 'backend'],
  ['frontend', 'merge'], ['backend', 'merge'], ['merge', 'reviewer'], ['reviewer', 'delivery'],
];
const key = (from: Role, to: Role) => from + '/' + to;

// 规则仅允许标准角色间的依赖与受限回跳。旧画布的展示连线不自动升级为执行指令。
export function routingError(graph: WorkflowGraphRecord): string | undefined {
  const types = { planner: 'role', gate: 'gate', frontend: 'role', backend: 'role', merge: 'merge', reviewer: 'role', delivery: 'gate' };
  if (graph.nodes.length !== 7 || Object.entries(types).some(([role, type]) =>
    !graph.nodes.some(node => node.role === role && node.type === type))) return '执行规则需要完整的七个标准节点，每个角色只能出现一次。';
  const roles = new Map(graph.nodes.map(node => [node.id, node.role]));
  const required = new Set(phases.map(([from, to]) => key(from, to)));
  const seen = new Set<string>();
  for (const edge of graph.edges) {
    const from = roles.get(edge.from), to = roles.get(edge.to);
    if (!from || !to || from === to) return '依赖必须连接不同的现有节点。';
    const pair = key(from, to);
    if (seen.has(pair)) return '同一对节点不能重复连接。';
    seen.add(pair);
    if (edge.kind === 'loop') {
      if (pair !== 'gate/planner' && pair !== 'reviewer/frontend' && pair !== 'reviewer/backend') return '仅允许重新规划或按责任方返工。';
    } else if (!required.delete(pair)) {
      if (pair !== 'frontend/backend' && pair !== 'backend/frontend') return '依赖不能跨过规划确认、合并或审测。';
      if (seen.has(key(to, from))) return '前后端互相依赖形成循环，请保留一个执行方向。';
    }
  }
  if (required.size) return '缺少必要的阶段连线，请检查规划、确认、实现、合并、审测和交付。';
  if (graph.execution) {
    if (seen.has('gate/planner') !== (graph.execution.maxRevisions > 0)) return '重新规划次数与门禁回跳连线不一致。';
    for (const role of ['gate', 'reviewer']) {
      const node = graph.nodes.find(item => item.role === role)!;
      const exits = graph.edges.filter(edge => edge.kind === 'loop' && edge.from === node.id);
      if (node.onFail === 'block' && exits.length) return '停止策略与返工连线冲突。';
      if (node.onFail?.startsWith('loop-to:') && !exits.some(edge => node.onFail === 'loop-to:' + edge.to)) {
        return '回跳目标与当前规则不一致。';
      }
    }
  }
}

export function readRouting(graph: WorkflowGraphRecord): Routing {
  const role = (name: Role) => graph.nodes.find(node => node.role === name);
  const has = (from: Role, to: Role) => graph.edges.some(edge => edge.from === role(from)?.id && edge.to === role(to)?.id);
  const legacyFix = role('reviewer')?.onFail !== 'block';
  return {
    first: has('frontend', 'backend') ? 'frontend' : has('backend', 'frontend') ? 'backend' : 'independent',
    maxRevisions: graph.execution?.maxRevisions ?? 2,
    frontend: graph.execution ? has('reviewer', 'frontend') : legacyFix,
    backend: graph.execution ? has('reviewer', 'backend') : legacyFix,
  };
}

export function applyRouting(graph: WorkflowGraphRecord, rules: Routing, rounds: number): WorkflowGraphRecord {
  const id = (name: Role) => graph.nodes.find(node => node.role === name)!.id;
  const edges: WorkflowGraphEdge[] = graph.edges.filter(edge => edge.kind === 'normal' &&
    !implementers.some(role => edge.from === id(role) && edge.to === id(role === 'frontend' ? 'backend' : 'frontend')));
  const add = (from: Role, to: Role, label: string, kind: WorkflowGraphEdge['kind'] = 'loop') => {
    const existing = graph.edges.find(edge => edge.from === id(from) && edge.to === id(to));
    let edgeId = existing?.id ?? 'route-' + from + '-' + to;
    while (edges.some(edge => edge.id === edgeId)) edgeId += '-';
    edges.push({ id: edgeId, from: id(from), to: id(to), kind, label });
  };
  if (rules.first !== 'independent') add(rules.first, rules.first === 'frontend' ? 'backend' : 'frontend', rules.first === 'frontend' ? '前端先行' : '后端先行', 'normal');
  if (rules.maxRevisions) add('gate', 'planner', '修改方案 · 最多 ' + rules.maxRevisions + ' 次');
  if (rules.frontend) add('reviewer', 'frontend', '前端问题返工');
  if (rules.backend) add('reviewer', 'backend', '后端问题返工');
  const nodes = graph.nodes.map((node): WorkflowGraphNode => {
    if (node.role === 'gate') return { ...node, onFail: rules.maxRevisions ? `loop-to:${id('planner')}` : 'block' };
    if (node.role === 'reviewer') return { ...node, maxRounds: rounds,
      onFail: rules.frontend || rules.backend ? `loop-to:${id(rules.frontend ? 'frontend' : 'backend')}` : 'block' };
    return node;
  });
  return { ...graph, execution: { maxRevisions: rules.maxRevisions }, nodes, edges };
}

export function implementationGroups(graph: WorkflowGraphRecord | undefined, roles: Implementer[]): Implementer[][] {
  const first = graph?.execution && readRouting(graph).first;
  if (!first || first === 'independent' || roles.length < 2) return [roles];
  return [[first], [first === 'frontend' ? 'backend' : 'frontend']];
}

export function participants(mode: WorkflowRunMode): Implementer[] {
  return implementers.filter(role => mode === 'full' || mode === 'review_only' || mode === role + '_only');
}

// 任一阻塞项无法在当前模式中处理，就整轮停下，避免只修一端后继续交付。
export function fixTargets(graph: WorkflowGraphRecord | undefined, mode: WorkflowRunMode,
  owners: ('frontend' | 'backend' | 'contract')[]): Implementer[] | null {
  const active = participants(mode);
  const targets = active.filter(role => owners.includes(role) || owners.includes('contract'));
  if (graph?.execution) {
    const rules = readRouting(graph);
    if (owners.some(owner => owner !== 'contract' && !active.includes(owner)) || targets.some(role => !rules[role])) return null;
  }
  return targets;
}

export type Trial = 'pass' | Implementer | 'both' | 'contract' | 'repeat' | 'revise';
export function trialRoute(graph: WorkflowGraphRecord, mode: WorkflowRunMode, trial: Trial,
  profile: { requirePlanApproval: boolean; maxReviewRounds: number; haltOnContractConflict: boolean; haltOnRepeatedError: boolean }) {
  const steps: string[] = [];
  const node = (role: Role) => graph.nodes.find(item => item.role === role);
  const rounds = node('reviewer')?.maxRounds ?? profile.maxReviewRounds;
  const approval = node('gate')?.requireApproval ?? profile.requirePlanApproval;
  const names = { frontend: '前端', backend: '后端' };
  const implement = (roles: Implementer[], phase: string) => {
    for (const group of implementationGroups(graph, roles)) {
      steps.push(group.map(role => names[role]).join('、') + phase);
    }
    steps.push('汇总改动');
  };
  if (mode !== 'review_only') {
    steps.push('规划');
    if (approval) {
      steps.push('人工确认');
      if (trial === 'revise') {
        for (let n = 0; n < (graph.execution?.maxRevisions ?? 0); n++) steps.push('重规划 ' + (n + 1), '人工确认');
        return [...steps, '达到重规划上限，停止'];
      }
    }
    implement(participants(mode), '实现');
  }
  for (let round = 1; round <= rounds; round++) {
    steps.push('审测 ' + round);
    if (trial === 'pass' || trial === 'revise' || (round > 1 && trial !== 'repeat')) return [...steps, '交付'];
    if (trial === 'contract' && profile.haltOnContractConflict) return [...steps, '契约冲突，停止'];
    if (round > 1 && trial === 'repeat' && profile.haltOnRepeatedError) return [...steps, '问题重复，停止'];
    const roles = fixTargets(graph, mode, trial === 'both' ? implementers : trial === 'repeat' ? participants(mode) : [trial]);
    if (!roles) return [...steps, '需要人工处理，停止'];
    if (round === rounds) return [...steps, '达到审测上限，停止'];
    implement(roles, '返工');
  }
  return steps;
}

export function remainingRevisions(run?: WorkflowRun | null) {
  const limit = run?.graphSnapshot?.execution?.maxRevisions;
  if (!run || limit === undefined) return undefined;
  const plans = run.stages.filter(stage => stage.phase === 'planning' && stage.status === 'completed').length;
  return Math.max(0, limit - Math.max(0, plans - 1));
}
