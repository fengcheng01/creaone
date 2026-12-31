/**
 * 对话消息区纯逻辑与剪贴板辅助工具
 * 负责审批记录拆分统计、已处理审批汇总文案格式化及文本安全复制
 */

import type { ApprovalCardItem, ChatEntry, SubagentTraceItem, ToolTraceItem } from "../types/contract.ts";

/** 只接收服务端提供的合法终态时间。实时事件缺失或损坏时不显示，不采用浏览器接收时间。 */
export function terminalEndedAt(value: unknown) {
  if (typeof value !== "string" || !value.trim() || !Number.isFinite(Date.parse(value))) return undefined;
  return value;
}

/**
 * 只取本轮终态时间。流式回复及未记录结束事件的历史消息不推算时间。
 * 当天显示时分，昨天/前天显示相对日加时分，更早显示日期加时分，悬停标签始终精确到秒。
 */
export function replyEndTime(
  { endedAt, isStreaming }: Pick<ChatEntry, "endedAt" | "isStreaming">,
  nowMs: number = Date.now(),
) {
  if (isStreaming || !endedAt) return null;
  const date = new Date(endedAt);
  if (!Number.isFinite(date.getTime())) return null;
  const now = new Date(nowMs);
  const pad = (value: number) => String(value).padStart(2, "0");
  const time = `${pad(date.getHours())}:${pad(date.getMinutes())}`;
  const day = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  const dayNumber = (value: Date) => Date.UTC(value.getFullYear(), value.getMonth(), value.getDate()) / 86_400_000;
  const dayDiff = dayNumber(now) - dayNumber(date);
  let clock = time;
  if (dayDiff === 1) clock = `昨天 ${time}`;
  else if (dayDiff === 2) clock = `前天 ${time}`;
  else if (dayDiff > 2) {
    const shortDay = `${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
    clock = `${dayDiff <= 6 && now.getFullYear() === date.getFullYear() ? shortDay : day} ${time}`;
  }
  return { clock, label: `回复结束于 ${day} ${time}:${pad(date.getSeconds())}` };
}

/** 已处理审批的分项计数 */
export interface ApprovalResolvedCounts {
  allowOnce: number;
  allowSession: number;
  rejected: number;
  timedOut: number;
  cancelled: number;
}

/** 审批队列按处理状态拆分结果 */
export interface PartitionedApprovals {
  pending: ApprovalCardItem[];
  resolved: ApprovalCardItem[];
  counts: ApprovalResolvedCounts;
}

/**
 * 将同轮审批列表拆分为待确认队列与已处理队列，并统计各决议数量
 */
export function partitionApprovals(approvals: readonly ApprovalCardItem[]): PartitionedApprovals {
  const pending: ApprovalCardItem[] = [];
  const resolved: ApprovalCardItem[] = [];
  const counts: ApprovalResolvedCounts = {
    allowOnce: 0,
    allowSession: 0,
    rejected: 0,
    timedOut: 0,
    cancelled: 0
  };

  for (const item of approvals) {
    if (item.status === "pending") {
      pending.push(item);
      continue;
    }
    resolved.push(item);
    if (item.status === "allow_once") {
      counts.allowOnce += 1;
    } else if (item.status === "allow_session") {
      counts.allowSession += 1;
    } else if (item.status === "reject") {
      if (item.resolutionReason === "timeout") counts.timedOut += 1;
      else if (item.resolutionReason === "cancelled") counts.cancelled += 1;
      else counts.rejected += 1;
    }
  }

  return { pending, resolved, counts };
}

/**
 * 解析单条审批状态对应的简明中文标签
 */
export function resolveApprovalStatusLabel(
  status: ApprovalCardItem["status"],
  expired = false,
  resolutionReason?: ApprovalCardItem["resolutionReason"]
): string {
  if (status === "reject" && resolutionReason === "timeout") return "⏱ 审批等待超时";
  if (status === "reject" && resolutionReason === "cancelled") return "审批已取消";
  if (expired && status !== "pending" && !resolutionReason) {
    return "⏱ 已失效/已结束";
  }
  switch (status) {
    case "allow_once":
      return "✓ 已允许本次";
    case "allow_session":
      return "✓ 已在本会话放行";
    case "reject":
      return "✕ 已拒绝执行";
    case "pending":
    default:
      return "等待确认";
  }
}

/**
 * 生成已处理审批折叠汇总栏的中文摘要文案
 */
export function formatResolvedApprovalsSummary(
  resolved: readonly ApprovalCardItem[],
  counts?: ApprovalResolvedCounts
): string {
  if (resolved.length === 0) return "";
  const effectiveCounts = counts ?? partitionApprovals(resolved).counts;
  const parts: string[] = [];
  if (effectiveCounts.allowOnce > 0) {
    parts.push(`允许本次 ${effectiveCounts.allowOnce}`);
  }
  if (effectiveCounts.allowSession > 0) {
    parts.push(`本会话放行 ${effectiveCounts.allowSession}`);
  }
  if (effectiveCounts.rejected > 0) {
    parts.push(`已拒绝 ${effectiveCounts.rejected}`);
  }
  if (effectiveCounts.timedOut > 0) parts.push(`超时 ${effectiveCounts.timedOut}`);
  if (effectiveCounts.cancelled > 0) parts.push(`取消 ${effectiveCounts.cancelled}`);
  const detail = parts.length > 0 ? `（${parts.join(" · ")}）` : "";
  return `✓ 已处理 ${resolved.length} 项审批${detail}`;
}

/**
 * 压缩空白字符并截断用户消息文本，用作编辑态提示条预览
 */
export function summarizeEditTargetPreview(content: string, maxChars = 48): string {
  const compact = content.replace(/\s+/g, " ").trim();
  if (!compact || compact.length <= maxChars) return compact;
  return `${compact.slice(0, maxChars)}…`;
}

/**
 * 将较长的 MCP 工具别名格式化为紧凑可读名称
 */
export function formatToolDisplayName(toolName: string): string {
  const match = /^mcp__[A-Za-z0-9-]+__(.+)$/u.exec(toolName);
  if (match?.[1]) {
    return `MCP · ${match[1]}`;
  }
  return toolName;
}

/**
 * 将字符数格式化为直观紧凑的中文长度提示
 */
export function formatCharCount(length: number): string {
  const safe = Math.max(0, Math.floor(length));
  if (safe >= 10000) {
    return `${(safe / 10000).toFixed(1)} 万字`;
  }
  return `${safe.toLocaleString()} 字`;
}

const PRIORITY_ARG_KEYS = [
  "path",
  "filePath",
  "file_path",
  "command",
  "query",
  "pattern",
  "url",
  "name",
  "actionId",
  "role"
] as const;

/**
 * 提取工具入参的单行精简摘要，避免超长 JSON 直接平铺撑高对话区
 */
export function summarizeToolArgs(args: Record<string, unknown>, maxChars = 72): string {
  const keys = Object.keys(args);
  if (keys.length === 0) return "";
  let raw = "";
  for (const key of PRIORITY_ARG_KEYS) {
    if (!(key in args)) continue;
    const val = args[key];
    if (typeof val === "string" || typeof val === "number" || typeof val === "boolean") {
      raw = `${key}: ${String(val)}`;
      break;
    }
  }
  if (!raw) {
    try {
      raw = JSON.stringify(args);
    } catch {
      raw = keys.join(", ");
    }
  }
  const compact = raw.replace(/\s+/g, " ").trim();
  if (compact.length <= maxChars) return compact;
  return `${compact.slice(0, maxChars)}…`;
}

/**
 * 将纯文本复制到系统剪贴板，优先使用 Clipboard API，失败时回退 textarea 选区复制
 */
export async function copyTextToClipboard(text: string): Promise<boolean> {
  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // 某些受限上下文下 Clipboard API 可能拒签，继续走 DOM 降级方案
    }
  }

  if (typeof document === "undefined" || !document.body) {
    return false;
  }

  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.setAttribute("readonly", "");
  textarea.style.position = "fixed";
  textarea.style.left = "-9999px";
  textarea.style.opacity = "0";
  document.body.appendChild(textarea);

  try {
    textarea.focus();
    textarea.select();
    textarea.setSelectionRange(0, text.length);
    return document.execCommand("copy");
  } catch {
    return false;
  } finally {
    document.body.removeChild(textarea);
  }
}

/** Electron 优先走受信任的宿主剪贴板；浏览器环境复用原有降级方案。 */
export async function copyTextWithHost(
  text: string,
  host: { copyText?: (value: string) => Promise<boolean> } | undefined =
    typeof window === "undefined" ? undefined : window.creaoneHost,
  fallback: (value: string) => Promise<boolean> = copyTextToClipboard
): Promise<boolean> {
  try {
    if (host?.copyText) return (await host.copyText(text)) === true;
    return (await fallback(text)) === true;
  } catch {
    return false;
  }
}

/** SSE 临时消息未必有时间戳。保持会话事件顺序，只用时间决定编排卡片插入的位置。 */
export function timelineTimestamps(entries: readonly Pick<ChatEntry, "createdAt">[]): number[] {
  let previous = 0;
  return entries.map(({ createdAt }) => {
    const timestamp = createdAt ? Date.parse(createdAt) : NaN;
    if (Number.isFinite(timestamp)) previous = Math.max(previous, timestamp);
    return previous;
  });
}

const toolActions = new Map(Object.entries({
  list_dir: "查看目录", search_files: "查找文件", search_text: "搜索内容",
  read_file: "读取文件", write_file: "写入文件", patch_file: "修改文件", edit_file: "编辑文件",
  run_shell: "执行命令", spawn_subagent: "调度子代理", emit_table_preview: "生成表格",
  emit_review_checklist: "生成评审清单",
  desktop_list_targets: "列出可操作应用", desktop_observe: "观察应用窗口", desktop_find: "查找控件",
  desktop_read: "读取应用内容", desktop_act: "操作应用界面", desktop_wait: "等待界面状态",
  desktop_status: "查看电脑操作状态", desktop_stop: "停止电脑操作", desktop_request_handoff: "请求人工接管",
  desktop_screenshot: "截取窗口画面", desktop_locate: "视觉定位", creaone_computer_use_trace: "电脑操作"
}));

export function toolAction(name: string) {
  return toolActions.get(name) ?? formatToolDisplayName(name);
}

type TraceStep = ToolTraceItem | SubagentTraceItem;

/**
 * 收敛已结束轮次中缺少结果事件的步骤。
 * 未返回结果不能视为完成，统一记为中断，避免停止或断线后残留“正在执行”。
 */
export function settleEndedTurnTraces(entry: ChatEntry): ChatEntry {
  if (entry.role !== "assistant") return entry;
  const hasRunningTool = entry.toolCalls.some((step) => step.status === "running");
  const hasRunningAgent = entry.subagents?.some((step) => step.status === "running") ?? false;
  if (!hasRunningTool && !hasRunningAgent) return entry;
  return {
    ...entry,
    toolCalls: hasRunningTool
      ? entry.toolCalls.map((step) =>
          step.status === "running" ? { ...step, status: "interrupted" as const } : step
        )
      : entry.toolCalls,
    ...(entry.subagents && hasRunningAgent
      ? {
          subagents: entry.subagents.map((step) =>
            step.status === "running" ? { ...step, status: "interrupted" as const } : step
          )
        }
      : {})
  };
}

/** 恢复草稿仅包含固定动作名，不复用外部工具名、调用参数、输出或子代理任务原文。 */
export function recoveryDraft(steps: readonly TraceStep[]) {
  const issues: string[] = [];
  for (const [index, step] of steps.entries()) {
    if (step.status !== "error" && step.status !== "interrupted") continue;
    const name = "toolName" in step ? toolActions.get(step.toolName) ?? "工具调用" : "子代理调研";
    issues.push(`第 ${index + 1} 步（${name}，${step.status === "error" ? "失败" : "中断"}）`);
  }
  if (!issues.length) return "";
  const list = issues.slice(0, 8).join("、") + (issues.length > 8 ? `等 ${issues.length} 项` : "");
  return `请复查上一轮的${list}。先核对当前状态和已完成的改动，只继续尚未完成的工作。不要重复已生效的操作，情况不明时先向我确认。完成后说明验证结果。`;
}

export function formatStepTime(ms: number) {
  if (ms < 1000) return `${Math.round(ms)} ms`;
  const seconds = Math.round(ms / 100) / 10;
  return seconds < 60 ? `${seconds} 秒` : `${Math.floor(seconds / 60)} 分 ${Math.floor(seconds % 60)} 秒`;
}

/** 只统计已收到的步骤。模型尚未规划的工具调用没有可靠的总数。 */
export function summarizeTrace(tools: ChatEntry["toolCalls"], agents: ChatEntry["subagents"], waiting: boolean) {
  const steps: TraceStep[] = [];
  let toolIndex = 0;
  for (const agent of agents ?? []) {
    const before = Math.min(agent.precedingTools ?? 0, tools.length);
    while (toolIndex < before) steps.push(tools[toolIndex++]);
    steps.push(agent);
  }
  while (toolIndex < tools.length) steps.push(tools[toolIndex++]);
  if (!steps.length) return null;
  const counts = { running: 0, done: 0, partial: 0, error: 0, interrupted: 0 };
  let action = "";
  const timing = { count: 0, totalMs: 0, longestMs: 0, longestStep: 0 };
  for (const [index, step] of steps.entries()) {
    counts[step.status]++;
    const ms = step.durationMs;
    if (step.status !== "running" && typeof ms === "number" && Number.isFinite(ms) && ms >= 0) {
      timing.count++;
      timing.totalMs += ms;
      if (!timing.longestStep || ms > timing.longestMs) {
        timing.longestStep = index + 1;
        timing.longestMs = ms;
      }
    }
    if (step.status === "running") {
      if ("toolName" in step) {
        const verb = toolActions.get(step.toolName);
        action = verb ? `正在${verb}` : `正在执行 · ${formatToolDisplayName(step.toolName)}`;
      } else action = "子代理调研中";
    }
  }
  const state = waiting ? "waiting" : counts.running ? "running" : counts.error ? "error"
    : counts.interrupted ? "interrupted" : counts.partial ? "error" : "done";
  const label = waiting ? "等待确认" : counts.running ? action
    : state === "done" ? `已完成 ${steps.length} 步` : `共 ${steps.length} 步`;
  const details = [
    !waiting && counts.running > 1 && `${counts.running} 项进行中`,
    counts.done > 0 && steps.length > counts.done && `已完成 ${counts.done} 步`,
    counts.partial && `${counts.partial} 项部分完成`,
    counts.error && `${counts.error} 项失败`,
    counts.interrupted && `${counts.interrupted} 项中断`,
    agents?.length && `${agents.length} 个子代理`
  ].filter(Boolean).join(" · ");
  return { state, label, details, steps, counts, timing: timing.count ? timing : null,
    issues: counts.error + counts.interrupted + counts.partial, marks: steps.slice(-10).map(step => step.status) };
}

/** 保留原始正文。旧版仅在有多次工具调用和明确完结段时折叠短更新。 */
export function splitAssistantOutput(entry: ChatEntry) {
  const { content } = entry;
  const full = { progress: "", answer: content };
  if (entry.errorMessage || entry.finishReason === "aborted") return full;
  let start = entry.answerStart ?? 0;
  if (!start && !entry.isStreaming && entry.finishReason === "stop" && entry.toolCalls.length >= 3) {
    const result = /\n[ \t\r]*\n(?=(?:#{1,4} +)?(?:\*\*)?(?:已完成|已实现|已修复|已更新|已新增|已将|完成情况|最终结果|变更摘要))/gu;
    const match = [...content.matchAll(result)].at(-1);
    if (match) {
      const notes = content.slice(0, match.index).split(/\n\s*\n/u);
      if (notes.length >= 3 && notes.every(note => note.length < 240 && !/\n|^`{3}|^[-#*>]/u.test(note))) start = match.index;
    }
  }
  if (!Number.isSafeInteger(start) || start <= 0 || start >= content.length) return full;
  const progress = content.slice(0, start).trimEnd();
  const answer = content.slice(start).replace(/^\s*\n/u, "");
  if (!answer.trim() || !progress || (progress.match(/^ {0,3}(?:`{3,}|~{3,})/gmu)?.length ?? 0) % 2) return full;
  return { progress, answer };
}

function hasRetryablePayload(entry: ChatEntry): boolean {
  return (
    entry.role === "user" &&
    (Boolean(entry.content.trim()) ||
      Boolean(entry.attachments?.length) ||
      Boolean(entry.attachedFiles?.length))
  );
}

/** 按异常类别生成面向用户的简洁标题，避免所有异常笼统显示为“执行异常”。 */
export function turnErrorCategoryLabel(entry: Pick<ChatEntry, "errorCategory" | "outcomeStatus">): string {
  if (entry.outcomeStatus === "outcome_unknown" || entry.errorCategory === "outcome_unknown") return "结果未知";
  switch (entry.errorCategory) {
    case "auth": return "认证失败";
    case "quota": return "额度不足或限流";
    case "network": return "网络异常";
    case "model": return "模型配置异常";
    case "api": return "API 异常";
    case "process": return "引擎进程异常";
    case "empty_result": return "空响应异常";
    case "context_overflow": return "上下文超限";
    default: return "执行异常";
  }
}

/**
 * 为每个助手回复匹配可重试的原始用户消息：
 * 优先按 turnId 精确匹配同轮用户消息；未命中时回退到时间线上前一条有效用户消息。
 */
export function buildRetrySourceMap(entries: readonly ChatEntry[]): Map<string, ChatEntry> {
  const userByTurnId = new Map<string, ChatEntry>();
  for (const item of entries) {
    if (hasRetryablePayload(item) && item.turnId && !userByTurnId.has(item.turnId)) {
      userByTurnId.set(item.turnId, item);
    }
  }
  const map = new Map<string, ChatEntry>();
  let lastUser: ChatEntry | undefined;
  for (const item of entries) {
    if (hasRetryablePayload(item)) {
      lastUser = item;
    } else if (item.role === "assistant") {
      const source = (item.turnId ? userByTurnId.get(item.turnId) : undefined) ?? lastUser;
      if (source) {
        map.set(item.id, source);
      }
    }
  }
  return map;
}

export function findChatMessages(entries: readonly ChatEntry[], query: string, limit = 40) {
  const keyword = query.trim().toLowerCase();
  const matches = [];
  for (let index = entries.length - 1; index >= 0 && matches.length < limit; index--) {
    const entry = entries[index];
    if (entry.role === "system") continue;
    const instruction = keyword && entry.instructions?.find(item => item.content.toLowerCase().includes(keyword));
    const text = instruction ? instruction.content : entry.role === "assistant" ? splitAssistantOutput(entry).answer : entry.content;
    if (!text.trim()) continue;
    const offset = keyword ? text.toLowerCase().indexOf(keyword) : 0;
    if (offset < 0) continue;
    const start = Math.max(0, offset - 32);
    const fragment = text.slice(start, start + 128);
    const plain = fragment.replace(/^ {0,3}#{1,6}\s+|^ {0,3}(?:`{3,}|~{3,})[^\n]*/gmu, "")
      .replace(/\*\*([^*\n]+)\*\*/gu, "$1");
    const source = entry.role === "assistant" && plain.toLowerCase().includes(keyword) ? plain : fragment;
    const excerpt = (start ? "…" : "") + source.replace(/\s+/gu, " ").trim() + (start + 128 < text.length ? "…" : "");
    const term = keyword.replace(/\s+/gu, " ");
    const hit = term ? excerpt.toLowerCase().indexOf(term) : -1;
    matches.push({ id: entry.id, role: instruction ? "user" : entry.role, excerpt, createdAt: entry.createdAt, hit, length: term.length });
  }
  return matches;
}
