import type { WorkflowGraphRecord } from "../types/contract";

export function editableGraphKey(graph: WorkflowGraphRecord): string {
  return JSON.stringify({
    id: graph.id,
    name: graph.name,
    description: graph.description,
    nodes: graph.nodes,
    edges: graph.edges,
    execution: graph.execution,
  });
}

/**
 * 合并保存回执。只有当前草稿仍等于请求发送的版本时才能用服务端结果替换；
 * 保存期间继续产生的修改必须保留为未保存草稿。
 */
export function reconcileGraphSave(
  current: WorkflowGraphRecord,
  sent: WorkflowGraphRecord,
  updated: WorkflowGraphRecord,
  acceptedBaselineKeys: readonly string[] = [editableGraphKey(sent)],
): { graph: WorkflowGraphRecord; apply: boolean; dirty: boolean; newerEdits: boolean } {
  if (current.id !== sent.id) {
    return { graph: current, apply: false, dirty: true, newerEdits: false };
  }
  if (acceptedBaselineKeys.includes(editableGraphKey(current))) {
    return { graph: updated, apply: true, dirty: false, newerEdits: false };
  }
  return { graph: current, apply: false, dirty: true, newerEdits: true };
}
