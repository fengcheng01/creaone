import type { TaskProgressPayload } from "../types/contract.ts";
import type { AgentTaskProgressMeta } from "../utils/agentTasks.ts";

type Listener = () => void;
type Progress = AgentTaskProgressMeta & { log: string[] };

/** 进度不是持久化事件。仅保留活跃会话最近的输出片段，且只通知对应任务。 */
export function createTaskProgress() {
  const rows = new Map<string, Progress>();
  const listeners = new Map<string, Set<Listener>>();
  const emit = (id: string) => listeners.get(id)?.forEach(fn => fn());
  return {
    read: (id: string) => rows.get(id),
    subscribe(id: string, listener: Listener) {
      const group = listeners.get(id) ?? new Set<Listener>();
      listeners.set(id, group);
      group.add(listener);
      return () => {
        group.delete(listener);
        if (!group.size) listeners.delete(id);
      };
    },
    push({ taskId, message, status, toolName }: TaskProgressPayload) {
      const last = rows.get(taskId);
      if (last && last.message === message && last.status === status && last.toolName === toolName) return;
      const log = last?.log.slice() ?? [];
      // Worker 文本上报为滚动快照，连续增长的同一段只留最近一次。
      if (message) {
        if (!toolName && last?.message && !last.toolName && message.startsWith(last.message)) log.pop();
        log.push(toolName ? `[${toolName}] ${message}` : message);
      }
      rows.delete(taskId);
      rows.set(taskId, { message, status, toolName, log: log.slice(-80) });
      if (rows.size > 100) {
        const oldest = rows.keys().next().value!;
        rows.delete(oldest);
        emit(oldest);
      }
      emit(taskId);
    },
    clear() {
      rows.clear();
      listeners.forEach(group => group.forEach(fn => fn()));
    }
  };
}
export type TaskProgress = ReturnType<typeof createTaskProgress>;
