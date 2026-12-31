export interface DagValidationIssue {
  code: string;
  message: string;
  nodeId?: string;
  edgeId?: string;
  ruleId?: string;
}

export interface DagValidationNode {
  id: string;
  kind: string;
  title: string;
  access: string;
  outputMode: string;
  assignmentTargets: readonly string[];
  x: number;
  y: number;
}

interface DagValidationEdge { id: string; from: string; to: string }
interface DagValidationRule { id: string; from: string; to: string; maxReturns?: number; label: string }

/**
 * 返回从 start 到 target 的既有连线路径。新增 target → start 会闭合这条路径，
 * 因而画布可以在提交前阻止环路并突出真正需要先断开的边。
 */
export function dagEdgePath(
  edges: readonly DagValidationEdge[],
  start: string,
  target: string,
): string[] {
  if (start === target) return [];
  const outgoing = new Map<string, Array<{ id: string; to: string }>>();
  for (const edge of edges) {
    outgoing.set(edge.from, [...outgoing.get(edge.from) ?? [], { id: edge.id, to: edge.to }]);
  }
  const previous = new Map<string, { node: string; edgeId: string }>();
  const pending = [start];
  const seen = new Set([start]);
  while (pending.length) {
    const current = pending.shift()!;
    for (const edge of outgoing.get(current) ?? []) {
      if (seen.has(edge.to)) continue;
      previous.set(edge.to, { node: current, edgeId: edge.id });
      if (edge.to === target) {
        const path = [edge.id];
        let cursor = current;
        while (cursor !== start) {
          const step = previous.get(cursor)!;
          path.unshift(step.edgeId);
          cursor = step.node;
        }
        return path;
      }
      seen.add(edge.to);
      pending.push(edge.to);
    }
  }
  return [];
}

export interface DagValidation {
  ok: boolean;
  issues: DagValidationIssue[];
  order: string[];
  ancestors: Record<string, string[]>;
  descendants: Record<string, string[]>;
  indegree: Record<string, number>;
}

export interface DagValidationInput<
  N extends DagValidationNode = DagValidationNode,
  E extends DagValidationEdge = DagValidationEdge,
  R extends DagValidationRule = DagValidationRule,
> {
  nodes: readonly N[];
  edges: readonly E[];
  reworkRules: readonly R[];
  requiredActions?: readonly string[];
}

function graphIndex(edges: readonly DagValidationEdge[]) {
  const outgoing = new Map<string, string[]>();
  const incoming = new Map<string, string[]>();
  for (const edge of edges) {
    outgoing.set(edge.from, [...outgoing.get(edge.from) ?? [], edge.to]);
    incoming.set(edge.to, [...incoming.get(edge.to) ?? [], edge.from]);
  }
  return { outgoing, incoming };
}

function closure(start: string, next: Map<string, string[]>) {
  const found = new Set<string>();
  const pending = [...next.get(start) ?? []];
  while (pending.length) {
    const current = pending.pop()!;
    if (current === start || found.has(current)) continue;
    found.add(current);
    pending.push(...next.get(current) ?? []);
  }
  return [...found];
}

function descendantReachable(
  target: string,
  source: string,
  outgoing: Map<string, string[]>,
  nodes: Map<string, DagValidationNode>,
) {
  const seen = new Set<string>();
  const pending = [...outgoing.get(source) ?? []];
  while (pending.length) {
    const current = pending.pop()!;
    if (current === target) return true;
    if (seen.has(current)) continue;
    seen.add(current);
    const node = nodes.get(current);
    if (!node) continue;
    // 目标本身允许是 Agent；其他节点只有人工确认可以穿过。
    if (node.kind === 'approval') pending.push(...outgoing.get(current) ?? []);
  }
  return false;
}

/** 画布、接口和运行端使用同一套普通边、写入隔离、分工和返工边界校验。 */
export function validateDagStructure<
  N extends DagValidationNode,
  E extends DagValidationEdge,
  R extends DagValidationRule,
>(workflow: DagValidationInput<N, E, R>): DagValidation {
  const issues: DagValidationIssue[] = [];
  const nodes = new Map<string, N>();
  for (const node of workflow.nodes) {
    if (nodes.has(node.id)) issues.push({ code: 'duplicate_node', nodeId: node.id, message: `节点 ID 重复：${node.id}` });
    else nodes.set(node.id, node);
  }
  if (!workflow.nodes.some(node => node.kind === 'agent')) {
    issues.push({ code: 'missing_agent', message: '流程图至少需要一个 Agent 节点' });
  }
  if (workflow.requiredActions?.length && !workflow.nodes.some(node => node.kind === 'approval')) {
    issues.push({ code: 'validation_approval', message: '声明必需项目验证时至少需要一个人工确认节点批准执行范围' });
  }

  const pairs = new Set<string>();
  const edgeIds = new Set<string>();
  for (const edge of workflow.edges) {
    if (edgeIds.has(edge.id)) issues.push({ code: 'duplicate_edge_id', edgeId: edge.id, message: `连线 ID 重复：${edge.id}` });
    edgeIds.add(edge.id);
    if (!nodes.has(edge.from) || !nodes.has(edge.to)) {
      issues.push({ code: 'dangling_edge', edgeId: edge.id, message: `连线 ${edge.id} 引用了不存在的节点` });
      continue;
    }
    if (edge.from === edge.to) {
      issues.push({ code: 'self_edge', edgeId: edge.id, nodeId: edge.to, message: `${nodes.get(edge.to)!.title} 不能连接到自己` });
    }
    const pair = `${edge.from}\u0000${edge.to}`;
    if (pairs.has(pair)) issues.push({ code: 'duplicate_edge', edgeId: edge.id, message: `${nodes.get(edge.from)!.title} 到 ${nodes.get(edge.to)!.title} 有重复连线` });
    pairs.add(pair);
  }

  const connected = workflow.edges.filter(edge => nodes.has(edge.from) && nodes.has(edge.to));
  const { outgoing, incoming } = graphIndex(connected);
  const originalIndegree = Object.fromEntries(workflow.nodes.map(node => [node.id, incoming.get(node.id)?.length ?? 0]));
  const indegree = { ...originalIndegree };
  const stable = [...nodes.keys()].sort((left, right) => {
    const a = nodes.get(left)!, b = nodes.get(right)!;
    return a.y - b.y || a.x - b.x || left.localeCompare(right);
  });
  const rank = new Map(stable.map((nodeId, index) => [nodeId, index]));
  const queue = stable.filter(nodeId => indegree[nodeId] === 0);
  const order: string[] = [];
  while (queue.length) {
    queue.sort((a, b) => rank.get(a)! - rank.get(b)!);
    const current = queue.shift()!;
    order.push(current);
    for (const next of outgoing.get(current) ?? []) {
      indegree[next]--;
      if (indegree[next] === 0) queue.push(next);
    }
  }
  if (order.length !== nodes.size) {
    const cyclic = [...nodes.keys()].filter(nodeId => indegree[nodeId] > 0).sort();
    issues.push({
      code: 'cycle', nodeId: cyclic[0],
      message: `普通连线不能成环，请断开以下节点之间的回边：${cyclic.map(nodeId => nodes.get(nodeId)!.title).join('、')}`,
    });
  }

  const ancestors: Record<string, string[]> = {};
  const descendants: Record<string, string[]> = {};
  for (const nodeId of nodes.keys()) {
    ancestors[nodeId] = closure(nodeId, incoming).sort();
    descendants[nodeId] = closure(nodeId, outgoing).sort();
  }

  for (const node of workflow.nodes) {
    if (node.kind === 'agent') {
      if (!(node as N & { prompt?: string }).prompt?.trim()) {
        issues.push({ code: 'missing_prompt', nodeId: node.id, message: `${node.title} 还没有节点提示词` });
      }
      if (node.access === 'control') issues.push({ code: 'agent_access', nodeId: node.id, message: `${node.title} 是 Agent，不能使用控制权限` });
    } else if (node.access !== 'control') {
      issues.push({ code: 'control_access', nodeId: node.id, message: `${node.title} 是控制节点，权限必须为 control` });
    }
    if (node.kind === 'merge') {
      const sources = (incoming.get(node.id) ?? []).map(nodeId => nodes.get(nodeId)!);
      if (!sources.some(source => source.access === 'worktree_write')) {
        issues.push({ code: 'empty_merge', nodeId: node.id, message: `${node.title} 至少需要一个隔离写入节点作为输入` });
      }
    }
    if (node.access === 'worktree_write') {
      const outputs = (outgoing.get(node.id) ?? []).map(nodeId => nodes.get(nodeId)!);
      if (outputs.length !== 1 || outputs[0].kind !== 'merge') {
        issues.push({
          code: 'worktree_without_merge', nodeId: node.id,
          message: `${node.title} 使用隔离写入后必须只连接到一个合并节点`,
        });
      }
    }
  }

  const writers = workflow.nodes.filter(node => node.access === 'serial_write' || node.access === 'worktree_write');
  const serialWriters = writers.filter(node => node.access === 'serial_write');
  for (const writer of serialWriters) {
    for (const other of writers) {
      if (writer.id === other.id) continue;
      // 仅在两端同为 serial_write 时按 ID 去重；serial_write 与 worktree_write 组合必须全量检查。
      if (other.access === 'serial_write' && writer.id > other.id) continue;
      const ordered = descendants[writer.id].includes(other.id) || descendants[other.id].includes(writer.id);
      if (!ordered) {
        issues.push({
          code: 'parallel_write', nodeId: writer.id,
          message: `${writer.title} 与 ${other.title} 可能并行写入。请增加先后依赖，或改为隔离写入并显式合并`,
        });
      }
    }
  }

  const assignmentOwners = new Map<string, string>();
  for (const node of workflow.nodes) {
    if (!node.assignmentTargets.length) continue;
    if (node.kind !== 'agent' || node.outputMode !== 'assignments') {
      issues.push({ code: 'assignment_mode', nodeId: node.id, message: `${node.title} 分配任务前需要把输出方式设为结构化分工` });
    }
    for (const targetId of node.assignmentTargets) {
      if (targetId === node.id) {
        issues.push({ code: 'assignment_self', nodeId: node.id, message: `${node.title} 不能给自己分配任务` });
        continue;
      }
      const targetNode = nodes.get(targetId);
      if (!targetNode) {
        issues.push({ code: 'assignment_unknown', nodeId: node.id, message: `${node.title} 的分配目标 ${targetId} 不存在` });
        continue;
      }
      if (targetNode.kind !== 'agent') {
        issues.push({
          code: 'assignment_target_kind', nodeId: node.id,
          message: `${node.title} 只能给 Agent 节点分配任务，不能指向 ${targetNode.title}`,
        });
        continue;
      }
      if (assignmentOwners.has(targetId)) {
        issues.push({ code: 'assignment_duplicate', nodeId: node.id, message: `${targetNode.title} 同时被两个规划节点分配任务` });
      } else assignmentOwners.set(targetId, node.id);
      if (!descendantReachable(targetId, node.id, outgoing, nodes)) {
        issues.push({
          code: 'assignment_path', nodeId: node.id,
          message: `${node.title} 只能给下游 Agent 分配任务，路径中最多经过人工确认节点`,
        });
      }
    }
  }

  const ruleIds = new Set<string>();
  for (const rule of workflow.reworkRules) {
    if (ruleIds.has(rule.id)) issues.push({ code: 'duplicate_rule', ruleId: rule.id, message: `返工规则 ID 重复：${rule.id}` });
    ruleIds.add(rule.id);
    const from = nodes.get(rule.from), to = nodes.get(rule.to);
    if (!from || !to) {
      issues.push({ code: 'dangling_rework', ruleId: rule.id, message: `返工规则 ${rule.label} 引用了不存在的节点` });
      continue;
    }
    if (from.kind !== 'agent' || from.outputMode !== 'review') {
      issues.push({ code: 'rework_source', ruleId: rule.id, nodeId: from.id, message: `${from.title} 不是结构化审查节点，不能自动启动返工` });
    }
    if (to.kind !== 'agent' || to.access === 'read_only') {
      issues.push({ code: 'rework_target', ruleId: rule.id, nodeId: to.id, message: `${to.title} 不是可写入的 Agent，不能作为返工目标` });
    }
    if (!ancestors[from.id].includes(to.id)) {
      issues.push({ code: 'rework_not_ancestor', ruleId: rule.id, message: `${from.title} 只能返工它的普通上游节点，${to.title} 不在其上游路径中` });
    }
  }

  return {
    ok: issues.length === 0, issues, order, ancestors, descendants, indegree: originalIndegree,
  };
}

export function invalidatedDagNodes(
  workflow: Pick<DagValidationInput, 'nodes' | 'edges' | 'reworkRules'>,
  targetId: string,
) {
  const validation = validateDagStructure(workflow);
  return new Set([targetId, ...validation.descendants[targetId] ?? []]);
}
