import type {
  WorkflowGraphRecord, WorkflowGraphNode, WorkflowGraphEdge, WorkflowReviewIssue, WorkflowRun, WorkflowRunMode,
} from '../src/shared/contract.ts';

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

export const maxReviewChecks = 3;

export function isUnifiedWorkflow(graph?: WorkflowGraphRecord) {
  return graph?.execution?.implementationMode === 'unified';
}

// 旧画布上的展示节点不能自动成为 Agent。专项节点按保存顺序逐个审查。
export function reviewChecks(graph?: WorkflowGraphRecord) {
  return graph?.execution ? graph.nodes.filter(node => node.role === 'custom') : [];
}

export function withReviewChecks(graph: WorkflowGraphRecord, checks: WorkflowGraphNode[]): WorkflowGraphRecord {
  const previous = reviewChecks(graph);
  const reviewer = graph.nodes.find(node => node.role === 'reviewer')!;
  const merge = graph.nodes.find(node => node.role === 'merge')!;
  const shift = (checks.length - previous.length) * 300;
  const nodes = graph.nodes.filter(node => node.role !== 'custom').map(node =>
    node.role === 'reviewer' || node.role === 'delivery' ? { ...node, x: node.x + shift } : node);
  const reviewerSource = reviewer.modelSource ?? (reviewer.sharedConnectionId ? 'creaone' : 'inherit');
  const custom = checks.map((node, index) => {
    const { sharedConnectionId: _sharedConnectionId, ...base } = node;
    return {
      ...base, harnessId: reviewer.harnessId, modelId: reviewer.modelId, modelSource: reviewerSource,
      ...(reviewerSource === 'creaone' && reviewer.sharedConnectionId
        ? { sharedConnectionId: reviewer.sharedConnectionId } : {}),
      reasoning: reviewer.reasoning,
      ...(previous[index]?.id === node.id ? {} : { x: reviewer.x + (index - previous.length) * 300, y: reviewer.y }),
    };
  });
  const ids = new Set(previous.map(node => node.id));
  const edges = graph.edges.filter(edge => !ids.has(edge.from) && !ids.has(edge.to)
    && !(edge.from === merge.id && edge.to === reviewer.id));
  let from = merge.id;
  for (const node of [...custom, reviewer]) {
    let id = node === reviewer ? 'e6' : 'to-' + node.id;
    while (edges.some(edge => edge.id === id)) id += '-';
    edges.push({ id, from, to: node.id, kind: 'normal', label: node === reviewer ? '提请审测' : '专项审查' });
    from = node.id;
  }
  return { ...graph, nodes: [...nodes, ...custom], edges };
}

// 只允许合并 → 有序专项审查 → 综合审测，禁止绕过任何一项检查。
export function routingError(graph: WorkflowGraphRecord): string | undefined {
  const unified = isUnifiedWorkflow(graph);
  const types = unified
    ? { planner: 'role', gate: 'gate', frontend: 'role', merge: 'merge', reviewer: 'role', delivery: 'gate' }
    : { planner: 'role', gate: 'gate', frontend: 'role', backend: 'role', merge: 'merge', reviewer: 'role', delivery: 'gate' };
  const expectedNodeCount = (unified ? 6 : 7) + reviewChecks(graph).length;
  const requiredPairs = (unified ? phases.filter(([from, to]) => from !== 'backend' && to !== 'backend') : phases);
  const checks = reviewChecks(graph);
  if (checks.length > maxReviewChecks) return '每轮最多添加三个专项审查节点。';
  if (checks.some(node => node.type !== 'role' || node.permission !== 'read_only' || node.worktreeGroup ||
    node.onFail || node.maxRounds || node.requireApproval || node.invariant)) return '专项审查只能使用只读角色，不能设置独立回跳或审批。';
  if (checks.some(node => !node.title.trim() || node.title.length > 32 || !node.prompt?.trim())) return '请填写专项名称（最多 32 字）和检查要求。';
  if (new Set(checks.map(node => node.title.trim())).size !== checks.length) return '专项审查名称不能重复。';
  if (graph.nodes.length !== expectedNodeCount || Object.entries(types).some(([role, type]) =>
    graph.nodes.filter(node => node.role === role).length !== 1 ||
    !graph.nodes.some(node => node.role === role && node.type === type))) {
    return unified
      ? '统一实现需要需求分析、确认门禁、统一实现、合并、审查验收和交付各一个节点。'
      : '执行规则需要完整的七个标准节点，每个角色只能出现一次。';
  }
  const roles = new Map(graph.nodes.map(node => [node.id, node.role]));
  const required = new Set(requiredPairs.map(([from, to]) => key(from, to)));
  const chain = [graph.nodes.find(node => node.role === 'merge')!, ...checks, graph.nodes.find(node => node.role === 'reviewer')!];
  const links = new Map(chain.slice(1).map((node, index) => [chain[index].id, node.id]));
  const seen = new Set<string>();
  for (const edge of graph.edges) {
    const from = roles.get(edge.from), to = roles.get(edge.to);
    if (!from || !to || edge.from === edge.to) return '依赖必须连接不同的现有节点。';
    if (checks.length && (from === 'merge' || to === 'reviewer' || from === 'custom' || to === 'custom')) {
      if (edge.kind !== 'normal' || links.get(edge.from) !== edge.to) return '专项审查必须按顺序连接合并与综合审测，不能跳过或回跳。';
      links.delete(edge.from);
      if (!links.size) required.delete('merge/reviewer');
      continue;
    }
    const pair = key(from, to);
    if (seen.has(pair)) return '同一对节点不能重复连接。';
    seen.add(pair);
    if (edge.kind === 'loop') {
      if (pair !== 'gate/planner' && pair !== 'reviewer/frontend' &&
          (unified || pair !== 'reviewer/backend')) return unified
        ? '统一实现只允许重新分析或回跳到统一实现节点。'
        : '仅允许重新规划或按责任方返工。';
    } else if (!required.delete(pair)) {
      if (unified || (pair !== 'frontend/backend' && pair !== 'backend/frontend')) return '依赖不能跨过规划确认、合并或审测。';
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
  if (isUnifiedWorkflow(graph)) {
    return {
      first: 'independent',
      maxRevisions: graph.execution?.maxRevisions ?? 2,
      frontend: has('reviewer', 'frontend'),
      backend: false,
    };
  }
  return {
    first: has('frontend', 'backend') ? 'frontend' : has('backend', 'frontend') ? 'backend' : 'independent',
    maxRevisions: graph.execution?.maxRevisions ?? 2,
    frontend: graph.execution ? has('reviewer', 'frontend') : legacyFix,
    backend: graph.execution ? has('reviewer', 'backend') : legacyFix,
  };
}

export function applyRouting(graph: WorkflowGraphRecord, rules: Routing, rounds: number): WorkflowGraphRecord {
  const id = (name: Role) => graph.nodes.find(node => node.role === name)!.id;
  const unified = isUnifiedWorkflow(graph);
  const activeImplementers = unified ? ['frontend'] as const : implementers;
  const edges: WorkflowGraphEdge[] = graph.edges.filter(edge => {
    if (edge.kind === 'normal' && !unified && implementers.some(role =>
      edge.from === id(role) && edge.to === id(role === 'frontend' ? 'backend' : 'frontend'))) return false;
    if (edge.kind === 'loop' && (edge.from === id('gate') || edge.from === id('reviewer'))) {
      return !activeImplementers.some(role =>
        (edge.from === id('reviewer') && edge.to === id(role)) ||
        (edge.from === id('gate') && edge.to === id('planner')));
    }
    return true;
  });
  const add = (from: Role, to: Role, label: string, kind: WorkflowGraphEdge['kind'] = 'loop') => {
    const existing = graph.edges.find(edge => edge.from === id(from) && edge.to === id(to));
    let edgeId = existing?.id ?? 'route-' + from + '-' + to;
    while (edges.some(edge => edge.id === edgeId)) edgeId += '-';
    edges.push({ id: edgeId, from: id(from), to: id(to), kind, label });
  };
  if (!unified && rules.first !== 'independent') add(rules.first, rules.first === 'frontend' ? 'backend' : 'frontend', rules.first === 'frontend' ? '前端先行' : '后端先行', 'normal');
  if (rules.maxRevisions) add('gate', 'planner', '修改方案 · 最多 ' + rules.maxRevisions + ' 次');
  if (rules.frontend) add('reviewer', 'frontend', unified ? '审查问题返工' : '前端问题返工');
  if (!unified && rules.backend) add('reviewer', 'backend', '后端问题返工');
  const nodes = graph.nodes.map((node): WorkflowGraphNode => {
    if (node.role === 'gate') return { ...node, onFail: rules.maxRevisions ? `loop-to:${id('planner')}` : 'block' };
    if (node.role === 'reviewer') return { ...node, maxRounds: rounds,
      onFail: rules.frontend || rules.backend ? `loop-to:${id(rules.frontend ? 'frontend' : 'backend')}` : 'block' };
    return node;
  });
  return { ...graph, execution: { ...graph.execution, maxRevisions: rules.maxRevisions }, nodes, edges };
}

export function implementationGroups(graph: WorkflowGraphRecord | undefined, roles: Implementer[]): Implementer[][] {
  if (isUnifiedWorkflow(graph)) return roles.includes('frontend') ? [['frontend']] : [];
  const first = graph?.execution && readRouting(graph).first;
  if (!first || first === 'independent' || roles.length < 2) return [roles];
  return [[first], [first === 'frontend' ? 'backend' : 'frontend']];
}

export function participants(mode: WorkflowRunMode, graph?: WorkflowGraphRecord): Implementer[] {
  if (isUnifiedWorkflow(graph)) return ['frontend'];
  return implementers.filter(role => mode === 'full' || mode === 'review_only' || mode === role + '_only');
}

// 任一阻塞项无法在当前模式中处理，就整轮停下，避免只修一端后继续交付。
export function fixTargets(graph: WorkflowGraphRecord | undefined, mode: WorkflowRunMode,
  owners: ('frontend' | 'backend' | 'contract')[]): Implementer[] | null {
  const active = participants(mode, graph);
  if (isUnifiedWorkflow(graph)) {
    if (!owners.length) return [];
    return readRouting(graph!).frontend ? ['frontend'] : null;
  }
  const targets = active.filter(role => owners.includes(role) || owners.includes('contract'));
  if (graph?.execution) {
    const rules = readRouting(graph);
    if (owners.some(owner => owner !== 'contract' && !active.includes(owner)) || targets.some(role => !rules[role])) return null;
  }
  return targets;
}

/**
 * 把审测责任扩展到真实下游依赖。样式问题在接口不变时只改所属端；行为变化沿正常依赖传播；
 * 契约变化影响当前模式内的全部实现端。旧问题没有 impact 时按未知保守处理。
 */
export function fixTargetsForIssues(graph: WorkflowGraphRecord | undefined, mode: WorkflowRunMode,
  issues: readonly WorkflowReviewIssue[]): Implementer[] | null {
  const active = participants(mode, graph);
  if (isUnifiedWorkflow(graph)) {
    return issues.some(issue => issue.severity !== 'minor')
      ? (readRouting(graph!).frontend ? ['frontend'] : null)
      : [];
  }
  const owners = new Set<'frontend' | 'backend' | 'contract'>();
  const affected = new Set<Implementer>();
  for (const issue of issues) {
    if (issue.severity === 'minor') continue;
    owners.add(issue.owner);
    if (issue.owner !== 'contract' && active.includes(issue.owner)) affected.add(issue.owner);
    if (issue.impact === 'contract' || issue.owner === 'contract') {
      for (const role of active) {
        affected.add(role);
        owners.add(role);
      }
    }
  }
  if (!affected.size) return fixTargets(graph, mode, [...owners]);

  const roleByNode = new Map<string, Implementer>();
  for (const node of graph?.nodes ?? []) {
    if (node.role === 'frontend' || node.role === 'backend') roleByNode.set(node.id, node.role);
  }
  let changed = true;
  while (changed) {
    changed = false;
    for (const edge of graph?.edges ?? []) {
      if (edge.kind !== 'normal') continue;
      const from = roleByNode.get(edge.from);
      const to = roleByNode.get(edge.to);
      if (!from || !to || !affected.has(from) || !active.includes(to) || affected.has(to)) continue;
      // 明确标成纯样式的问题不因实现先后顺序连带重跑下游。
      if (issues.some(issue => issue.owner === from && issue.severity !== 'minor' && issue.impact === 'style') &&
          !issues.some(issue => issue.owner === from && issue.severity !== 'minor' && issue.impact !== 'style')) continue;
      affected.add(to);
      changed = true;
    }
  }
  for (const role of affected) owners.add(role);
  return fixTargets(graph, mode, [...owners]);
}

export type Trial = 'pass' | Implementer | `${Implementer}-style` | 'both' | 'contract' | 'repeat' | 'revise';

/**
 * 试运行使用的结构化问题假设。行为变化沿正常实现依赖传播，纯样式只返工所属端；
 * 与运行时审测使用同一个 fixTargetsForIssues，避免预演与真实调度分叉。
 */
export function trialIssues(trial: Trial, active: Implementer[]): WorkflowReviewIssue[] {
  const issue = (owner: 'frontend' | 'backend' | 'contract', impact: WorkflowReviewIssue['impact'], index: number) => ({
    id: `trial-${index}`,
    severity: 'major' as const,
    owner,
    impact,
    summary: '试运行问题假设',
  });
  if (trial === 'contract') return [issue('contract', 'contract', 0)];
  if (trial === 'both') return implementers.map((owner, index) => issue(owner, 'behavior', index));
  if (trial === 'repeat') return active.map((owner, index) => issue(owner, 'behavior', index));
  if (trial === 'frontend-style') return [issue('frontend', 'style', 0)];
  if (trial === 'backend-style') return [issue('backend', 'style', 0)];
  if (trial === 'frontend' || trial === 'backend') return [issue(trial, 'behavior', 0)];
  return [];
}

export function trialRoute(graph: WorkflowGraphRecord, mode: WorkflowRunMode, trial: Trial,
  profile: { requirePlanApproval: boolean; maxReviewRounds?: number; haltOnContractConflict: boolean; haltOnRepeatedError: boolean }) {
  const steps: string[] = [];
  const node = (role: Role) => graph.nodes.find(item => item.role === role);
  const rounds = node('reviewer')?.maxRounds ?? profile.maxReviewRounds ?? 3;
  const approval = node('gate')?.requireApproval ?? profile.requirePlanApproval;
  const unified = isUnifiedWorkflow(graph);
  const names = { frontend: '前端', backend: '后端' };
  const implement = (roles: Implementer[], phase: string) => {
    for (const group of implementationGroups(graph, roles)) {
      steps.push(unified
        ? '统一实现' + (phase === '返工' ? '返工' : '')
        : group.map(role => names[role]).join('、') + phase);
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
    implement(participants(mode, graph), '实现');
  }
  for (let round = 1; round <= rounds; round++) {
    steps.push(...reviewChecks(graph).map(check => check.title), '审测 ' + round);
    if (trial === 'pass' || trial === 'revise' || (round > 1 && trial !== 'repeat')) return [...steps, '交付'];
    if (trial === 'contract' && profile.haltOnContractConflict) return [...steps, '契约冲突，停止'];
    if (round > 1 && trial === 'repeat' && profile.haltOnRepeatedError) return [...steps, '问题重复，停止'];
    const roles = fixTargetsForIssues(graph, mode, trialIssues(trial, participants(mode, graph)));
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
