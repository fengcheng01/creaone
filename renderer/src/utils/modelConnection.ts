import type { PublicAgentModelConnection } from "../types/contract";

export function sharedConnectionModelError(
  connections: readonly PublicAgentModelConnection[],
  loaded: boolean,
  connectionId: string,
  modelId: string
): string | null {
  if (!loaded) return "共享模型连接暂时无法读取，请检查本地服务后重试发送";
  const connection = connections.find(item => item.id === connectionId);
  if (!connectionId || !connection) return "共享模型连接已删除，请先重选模型或连接";
  if (modelId && connection.models.length > 0 && !connection.models.includes(modelId)) {
    return `共享模型「${modelId}」已从该连接移除，请先重选模型`;
  }
  return null;
}
