import { activityPoint } from "./turnActivity.ts";
/**
 * 多 Agent Harness 元数据解析、切换交接文案、以及时间线事件投影纯逻辑工具
 * 供前端组件与 Node 单元测试共用（无 DOM / React 运行时依赖）
 */

import type {
  AcpHarnessPreset,
  ApprovalApplicant,
  AttachmentMeta,
  ChatEntry,
  HandoffFallbackReason,
  HandoffMode,
  HarnessHandoffOutcome,
  HarnessHandoffResultPayload,
  HarnessId,
  HarnessInfo,
  SessionEventRecord,
  SessionHandoffOption,
  SessionStats,
  StreamEvents,
  SceneType,
  ToolExecutionTrace,
  WorkspaceKind
} from "../types/contract.ts";
import { isClaudeCodeInternalTranscriptMessage } from "../../../common/claude-transcript.ts";
import { isWorkerApproval, settleEndedTurnApprovals } from "./approvals.ts";
import { settleEndedTurnTraces } from "./chatUi.ts";
import { formatSkillUnavailableMessage } from "./skillFeedback.ts";
import { mergeLoadedSkills } from "./turnCapabilities.ts";

export { settleEndedTurnApprovals, settleEndedTurnTraces };

function toolExecution(value: unknown): ToolExecutionTrace | undefined {
  if (!value || typeof value !== "object") return undefined;
  const candidate = value as Partial<ToolExecutionTrace>;
  if (candidate.backend !== "fastsh" && candidate.backend !== "native" && candidate.backend !== "desktop") return undefined;
  const rawCu = candidate.computerUse;
  const computerUse = rawCu && typeof rawCu === "object"
    && (rawCu.capability === "semantic" || rawCu.capability === "visual" || rawCu.capability === "drive")
    ? {
        capability: rawCu.capability,
        ...(typeof rawCu.actions === "number" ? { actions: rawCu.actions } : {}),
        ...(typeof rawCu.screenshots === "number" ? { screenshots: rawCu.screenshots } : {}),
        ...(typeof rawCu.failureReason === "string" ? { failureReason: rawCu.failureReason } : {}),
        ...(typeof rawCu.recoveryHint === "string" ? { recoveryHint: rawCu.recoveryHint } : {}),
      }
    : undefined;
  return {
    backend: candidate.backend,
    ...(typeof candidate.durationMs === "number" ? { durationMs: candidate.durationMs } : {}),
    ...(typeof candidate.commandCount === "number" ? { commandCount: candidate.commandCount } : {}),
    ...(typeof candidate.fallbackReason === "string" ? { fallbackReason: candidate.fallbackReason } : {}),
    ...(typeof candidate.failedCount === "number" ? { failedCount: candidate.failedCount } : {}),
    ...(typeof candidate.skippedCount === "number" ? { skippedCount: candidate.skippedCount } : {}),
    ...(computerUse ? { computerUse } : {}),
  };
}

const loadedSkillTriggers = new Set(["explicit", "always", "matched", "on_demand"]);
const loadedSkillStatuses = new Set(["prepared", "reused", "delivered", "invoked"]);
const validMcpSources = new Set(["native", "bridge", "external", "computer_use", "work_browser"]);

type LoadedSkillNotice = StreamEvents["skills_loaded"]["skills"][number];
type ToolMcpMeta = NonNullable<StreamEvents["tool_call"]["mcp"]>;

/** 校验并归一化事件负载中的结构化 MCP 元数据。 */
function normalizeToolMcpMeta(value: unknown): ToolMcpMeta | undefined {
  if (!value || typeof value !== "object") return undefined;
  const item = value as Record<string, unknown>;
  if (typeof item.source !== "string" || !validMcpSources.has(item.source)) return undefined;
  if (typeof item.serverName !== "string" || !item.serverName.trim()) return undefined;
  if (typeof item.toolName !== "string" || !item.toolName.trim()) return undefined;
  const serverId = typeof item.serverId === "string" && item.serverId.trim() ? item.serverId.trim() : undefined;
  return {
    source: item.source as ToolMcpMeta["source"],
    ...(serverId ? { serverId } : {}),
    serverName: item.serverName.trim(),
    toolName: item.toolName.trim()
  };
}

/** 历史事件里的已加载技能同样来自结构化事件，实时与回放保持一致。 */
function normalizeLoadedSkillNotices(value: unknown): LoadedSkillNotice[] {
  if (!Array.isArray(value)) return [];
  const notices: LoadedSkillNotice[] = [];
  for (const raw of value) {
    if (!raw || typeof raw !== "object") continue;
    const item = raw as Record<string, unknown>;
    if (typeof item.id !== "string" || !item.id) continue;
    if (typeof item.name !== "string" || !item.name.trim()) continue;
    if (typeof item.trigger !== "string" || !loadedSkillTriggers.has(item.trigger)) continue;
    const status = typeof item.status === "string" && loadedSkillStatuses.has(item.status)
      ? (item.status as LoadedSkillNotice["status"])
      : undefined;
    const reason = typeof item.reason === "string" && item.reason.trim() ? item.reason.trim() : undefined;
    const fingerprint = typeof item.fingerprint === "string" && item.fingerprint.trim() ? item.fingerprint.trim() : undefined;
    const version = typeof item.version === "string" && item.version.trim() ? item.version.trim() : undefined;
    notices.push({
      id: item.id,
      name: item.name.trim(),
      trigger: item.trigger as LoadedSkillNotice["trigger"],
      ...(status ? { status } : {}),
      ...(reason ? { reason } : {}),
      ...(fingerprint ? { fingerprint } : {}),
      ...(version ? { version } : {})
    });
  }
  return notices;
}

const skillUnavailableReasons = new Set(["missing", "disabled", "plugin-disabled", "project-scope"]);

type SkillUnavailableNotice = StreamEvents["skill_unavailable"]["skills"][number];

/** 历史事件里的未加载技能提示同样来自结构化事件，不依赖实时 SSE 或模型转述。 */
function normalizeSkillUnavailableNotices(value: unknown): SkillUnavailableNotice[] {
  if (!Array.isArray(value)) return [];
  const notices: SkillUnavailableNotice[] = [];
  for (const raw of value) {
    if (!raw || typeof raw !== "object") continue;
    const item = raw as Record<string, unknown>;
    if (typeof item.id !== "string" || !item.id) continue;
    if (typeof item.reason !== "string" || !skillUnavailableReasons.has(item.reason)) continue;
    notices.push({
      id: item.id,
      ...(typeof item.name === "string" && item.name ? { name: item.name } : {}),
      reason: item.reason as SkillUnavailableNotice["reason"]
    });
  }
  return notices;
}

export function harnessResumeFallbackEntry(
  turnId: string,
  createdAt: string,
  reason?: HandoffFallbackReason,
  message?: string
): ChatEntry {
  const fallback = reason === "context_window"
    ? "目标模型无法容纳原线程上下文，已改用新线程并发送精简交接上下文。"
    : "引擎未能续接原线程，已新建引擎线程并使用本地交接上下文。";
  return {
    id: `harness-resume-fallback-${turnId}`,
    role: "system",
    type: "harness_resume_fallback",
    content: message?.trim() || fallback,
    toolCalls: [],
    approvals: [],
    createdAt
  };
}

/** 内置兜底引擎清单（尚未拉取服务端探测或离线时使用） */
export const DEFAULT_HARNESS_LIST: HarnessInfo[] = [
  {
    id: "creaone-native",
    name: "CreaOne 内置",
    kind: "builtin",
    available: true,
    authenticated: true,
    version: "builtin",
    executablePath: null,
    configuredPath: "",
    defaultModel: "",
    reason: null,
    models: [],
    capabilities: {
      canBeMaster: true,
      canInjectMcp: true,
      supportsResume: true,
      supportsApprovals: true,
      supportsStreaming: true,
      supportsOfficeAndBrowser: true,
      supportsSteering: true
    },
    checkedAt: ""
  },
  {
    id: "claude-code",
    name: "Claude Code",
    kind: "builtin",
    available: false,
    authenticated: false,
    version: null,
    executablePath: null,
    configuredPath: "",
    defaultModel: "",
    reason: "正在检测本机 Claude Code CLI 状态…",
    models: [],
    capabilities: {
      canBeMaster: true,
      canInjectMcp: true,
      supportsResume: true,
      supportsApprovals: true,
      supportsStreaming: true,
      supportsOfficeAndBrowser: true,
      supportsSteering: false
    },
    checkedAt: ""
  },
  {
    id: "codex",
    name: "Codex",
    kind: "builtin",
    available: false,
    authenticated: false,
    version: null,
    executablePath: null,
    configuredPath: "",
    defaultModel: "",
    reason: "正在检测本机 Codex CLI 状态…",
    models: [],
    capabilities: {
      canBeMaster: true,
      canInjectMcp: true,
      supportsResume: true,
      supportsApprovals: true,
      supportsStreaming: true,
      supportsOfficeAndBrowser: true,
      supportsSteering: true
    },
    checkedAt: ""
  },
  {
    id: "pi",
    name: "Pi Agent",
    kind: "builtin",
    available: false,
    authenticated: false,
    version: null,
    executablePath: null,
    configuredPath: "",
    defaultModel: "",
    reason: "正在检测本机 Pi Agent CLI 状态…",
    models: [],
    capabilities: {
      canBeMaster: true,
      canInjectMcp: false,
      supportsResume: true,
      supportsApprovals: true,
      supportsStreaming: true,
      supportsOfficeAndBrowser: false,
      supportsSteering: true
    },
    checkedAt: ""
  },
  {
    id: "deepseek-harness",
    name: "DeepSeek Harness",
    kind: "acp",
    command: "dsh",
    args: ["--profile", "acp"],
    available: false,
    authenticated: false,
    version: null,
    executablePath: null,
    configuredPath: "",
    defaultModel: "",
    reason: "正在检测本机 DeepSeek Harness CLI 状态…",
    models: [],
    capabilities: {
      canBeMaster: true,
      canInjectMcp: true,
      supportsResume: true,
      supportsApprovals: true,
      supportsStreaming: true,
      supportsOfficeAndBrowser: true
    },
    checkedAt: ""
  },
  {
    id: "opencode",
    name: "OpenCode",
    kind: "acp",
    command: "opencode",
    args: ["acp"],
    available: false,
    authenticated: false,
    version: null,
    executablePath: null,
    configuredPath: "",
    defaultModel: "",
    reason: "正在检测本机 OpenCode CLI 状态…",
    models: [],
    capabilities: {
      canBeMaster: true,
      canInjectMcp: true,
      supportsResume: true,
      supportsApprovals: true,
      supportsStreaming: true,
      supportsOfficeAndBrowser: true
    },
    checkedAt: ""
  },
  {
    id: "mimo-code",
    name: "MiMo Code",
    kind: "acp",
    command: "mimo",
    args: ["acp"],
    available: false,
    authenticated: false,
    version: null,
    executablePath: null,
    configuredPath: "",
    defaultModel: "",
    reason: "正在检测本机 MiMo Code CLI 状态…",
    models: [],
    capabilities: {
      canBeMaster: true,
      canInjectMcp: true,
      supportsResume: true,
      supportsApprovals: true,
      supportsStreaming: true,
      supportsOfficeAndBrowser: true
    },
    checkedAt: ""
  },
  {
    id: "antigravity",
    name: "Antigravity",
    kind: "acp",
    command: "agy",
    args: ["acp"],
    available: false,
    authenticated: false,
    version: null,
    executablePath: null,
    configuredPath: "",
    defaultModel: "",
    reason: "正在检测本机 Antigravity CLI 状态…",
    models: [],
    capabilities: {
      canBeMaster: true,
      canInjectMcp: false,
      supportsResume: true,
      supportsApprovals: true,
      supportsStreaming: true,
      supportsOfficeAndBrowser: false
    },
    checkedAt: ""
  },
  {
    id: "qoder",
    name: "Qoder",
    kind: "acp",
    command: "qoder",
    args: ["--acp"],
    available: false,
    authenticated: false,
    version: null,
    executablePath: null,
    configuredPath: "",
    defaultModel: "",
    reason: "正在检测本机 Qoder CLI 状态…",
    models: [],
    capabilities: {
      canBeMaster: true,
      canInjectMcp: true,
      supportsResume: true,
      supportsApprovals: true,
      supportsStreaming: true,
      supportsOfficeAndBrowser: true
    },
    checkedAt: ""
  },
  {
    id: "qoder-cn",
    name: "Qoder CN",
    kind: "acp",
    command: "qodercn",
    args: ["--acp"],
    available: false,
    authenticated: false,
    version: null,
    executablePath: null,
    configuredPath: "",
    defaultModel: "",
    reason: "正在检测本机 Qoder CN CLI 状态…",
    models: [],
    capabilities: {
      canBeMaster: true,
      canInjectMcp: true,
      supportsResume: true,
      supportsApprovals: true,
      supportsStreaming: true,
      supportsOfficeAndBrowser: true
    },
    checkedAt: ""
  },
  {
    id: "zcode",
    name: "ZCode",
    kind: "acp",
    command: "acp-extension-zcode",
    args: [],
    available: false,
    authenticated: false,
    version: null,
    executablePath: null,
    configuredPath: "",
    defaultModel: "",
    reason: "正在检测本机 ZCode CLI 状态…",
    models: [],
    capabilities: {
      canBeMaster: true,
      canInjectMcp: false,
      supportsResume: true,
      supportsApprovals: true,
      supportsStreaming: true,
      supportsOfficeAndBrowser: false
    },
    checkedAt: ""
  },
  {
    id: "omp",
    name: "Oh My Pi (ACP)",
    kind: "acp",
    command: "omp",
    args: ["acp", "--approval-mode=always-ask", "--tools=read,grep,glob,todo,bash", "--no-extensions"],
    available: false,
    authenticated: false,
    version: null,
    executablePath: null,
    configuredPath: "",
    defaultModel: "",
    reason: "正在检测本机 Oh My Pi CLI 状态…",
    models: [],
    capabilities: {
      canBeMaster: true,
      canInjectMcp: true,
      supportsResume: true,
      supportsApprovals: true,
      supportsStreaming: true,
      supportsOfficeAndBrowser: true,
      supportsSteering: false,
      supportsWriteWorker: false
    },
    checkedAt: ""
  }
];

/** 读取用户保存的新会话默认 Agent；空字符串表示自动选择。 */
export function normalizeDefaultHarnessId(raw: unknown): string {
  return typeof raw === "string" ? raw.trim() : "";
}

/**
 * 解析新会话默认 Agent。
 * 已明确选择且当前可用的 Agent 优先；未选择或当前不可用时，优先使用可用的外部 Agent，
 * 全部外部 Agent 都不可用才回退内置。
 */
export function resolveDefaultHarnessId(
  preferred: unknown,
  harnesses: readonly HarnessInfo[] = DEFAULT_HARNESS_LIST
): HarnessId {
  const list = harnesses.length > 0 ? harnesses : DEFAULT_HARNESS_LIST;
  const ready = (item: HarnessInfo) => item.available && item.authenticated;
  const selected = normalizeDefaultHarnessId(preferred);
  if (selected) {
    const match = list.find(item => item.id === selected);
    if (match && (match.id === "creaone-native" || ready(match))) {
      return match.id;
    }
  }
  const external = list.find(item => item.id !== "creaone-native" && ready(item));
  if (external) return external.id;
  const native = list.find(item => item.id === "creaone-native");
  return native && ready(native) ? native.id : "creaone-native";
}

export interface HarnessDisplayMeta {
  id: HarnessId;
  name: string;
  shortLabel: string;
  badgeTone: "native" | "claude" | "codex" | "acp" | "custom";
  available: boolean;
  authenticated: boolean;
  reason: string | null;
}

/** 内置兜底 ACP 预设清单（离线或首次打开设置页未拉取到服务端清单时使用） */
export const DEFAULT_ACP_PRESETS: AcpHarnessPreset[] = [
  {
    id: "deepseek-harness",
    name: "DeepSeek Harness (ACP)",
    description: "DeepSeek 官方编码 Agent Harness（dsh --profile acp）",
    command: "dsh",
    args: ["--profile", "acp"],
    defaultModel: ""
  },
  {
    id: "opencode",
    name: "OpenCode (ACP)",
    description: "OpenCode 终端编程 Agent（opencode acp）",
    command: "opencode",
    args: ["acp"],
    defaultModel: ""
  },
  {
    id: "mimo-code",
    name: "MiMo Code (ACP)",
    description: "小米 MiMo Code 编程 Agent（mimo acp）",
    command: "mimo",
    args: ["acp"],
    defaultModel: ""
  },
  {
    id: "antigravity",
    name: "Antigravity (ACP)",
    description: "Google Antigravity CLI（agy acp）",
    command: "agy",
    args: ["acp"],
    defaultModel: ""
  },
  {
    id: "qoder",
    name: "Qoder (ACP)",
    description: "Qoder 官方编程 Agent（qoder --acp）",
    command: "qoder",
    args: ["--acp"],
    defaultModel: ""
  },
  {
    id: "qoder-cn",
    name: "Qoder CN (ACP)",
    description: "Qoder 中国版编程 Agent（qodercn --acp）",
    command: "qodercn",
    args: ["--acp"],
    defaultModel: ""
  },
  {
    id: "zcode",
    name: "ZCode (ACP)",
    description: "智谱 Z.AI ZCode CLI（GLM 模型，经 acp-extension-zcode 桥接为 ACP）",
    command: "acp-extension-zcode",
    args: [],
    defaultModel: ""
  },
  {
    id: "gemini-cli",
    name: "Gemini CLI (ACP)",
    description: "Google Gemini CLI（通过 ACP 协议接入）",
    command: "gemini",
    args: ["--experimental-acp"],
    defaultModel: ""
  },
  {
    id: "omp",
    name: "Oh My Pi (ACP)",
    description: "Oh My Pi 编程 Agent（omp acp；受限预设：写入只经命令审批，暂不承担写入型 Worker）",
    command: "omp",
    args: ["acp", "--approval-mode=always-ask", "--tools=read,grep,glob,todo,bash", "--no-extensions"],
    defaultModel: ""
  },
  {
    id: "custom",
    name: "自定义本地 ACP Agent",
    description: "任意兼容 Agent Client Protocol (JSON-RPC 2.0 over stdio) 的本地命令行 Agent",
    command: "",
    args: [],
    defaultModel: ""
  }
];

/** 将 acp-* 引擎 ID 格式化为可读回退名称（当引擎不在列表中或已被删除时使用） */
function formatAcpFallbackDisplayName(id: string): string {
  const slug = id.replace(/^acp-/i, "").trim();
  if (!slug) return "ACP Agent";
  const words = slug
    .split(/[-_]+/)
    .filter(Boolean)
    .map((part) => {
      const lower = part.toLowerCase();
      if (lower === "cli" || lower === "acp" || lower === "ai" || lower === "mcp") {
        return lower.toUpperCase();
      }
      return lower.charAt(0).toUpperCase() + lower.slice(1);
    });
  return words.length > 0 ? words.join(" ") : id;
}

/** 规范化引擎 ID，缺失时安全回退为 creaone-native */
export function normalizeHarnessId(raw?: string | null): HarnessId {
  const trimmed = (raw ?? "").trim();
  return trimmed ? (trimmed as HarnessId) : "creaone-native";
}

export interface HarnessProbeSummary {
  ready: string[];
  issues: Array<{ id: HarnessId; name: string; reason: string }>;
}

/** 把批量探测结果整理成包含引擎名称的持久摘要，避免只显示最后一条通用错误。 */
export function summarizeHarnessProbe(
  expected: readonly HarnessInfo[],
  results: readonly HarnessInfo[]
): HarnessProbeSummary {
  const byId = new Map(results.map((item) => [item.id, item]));
  const ready: string[] = [];
  const issues: HarnessProbeSummary["issues"] = [];
  for (const harness of expected) {
    const result = byId.get(harness.id);
    if (!result) {
      issues.push({
        id: harness.id,
        name: harness.name,
        reason: "检测请求失败，请查看应用日志后重试"
      });
      continue;
    }
    if (result.available && result.authenticated) {
      ready.push(result.name);
      continue;
    }
    issues.push({
      id: result.id,
      name: result.name,
      reason: result.available
        ? `CLI 已安装，但尚未就绪：${result.reason || "请完成登录或选择可用的 CreaOne 模型"}`
        : result.reason || "未找到可执行文件，请检查命令和路径"
    });
  }
  return { ready, issues };
}

/** 解析引擎显示名称、简标与语义色调 */
export function resolveHarnessDisplayMeta(
  harnessId?: string | null,
  harnesses: readonly HarnessInfo[] = DEFAULT_HARNESS_LIST
): HarnessDisplayMeta {
  const id = normalizeHarnessId(harnessId);
  const found = harnesses.find((h) => h.id === id) ?? DEFAULT_HARNESS_LIST.find((h) => h.id === id);

  if (id === "creaone-native") {
    return {
      id,
      name: found?.name || "CreaOne 内置",
      shortLabel: "CreaOne 内置",
      badgeTone: "native",
      available: found ? found.available : true,
      authenticated: found ? found.authenticated : true,
      reason: found?.reason ?? null
    };
  }
  if (id === "claude-code") {
    return {
      id,
      name: found?.name || "Claude Code",
      shortLabel: "Claude Code",
      badgeTone: "claude",
      available: found?.available ?? false,
      authenticated: found?.authenticated ?? false,
      reason: found?.reason ?? null
    };
  }
  if (id === "codex") {
    return {
      id,
      name: found?.name || "Codex",
      shortLabel: "Codex",
      badgeTone: "codex",
      available: found?.available ?? false,
      authenticated: found?.authenticated ?? false,
      reason: found?.reason ?? null
    };
  }

  if (id === "deepseek-harness") {
    return {
      id,
      name: found?.name || "DeepSeek Harness",
      shortLabel: "DeepSeek",
      badgeTone: "acp",
      available: found?.available ?? false,
      authenticated: found?.authenticated ?? false,
      reason: found?.reason ?? null
    };
  }
  if (id === "opencode") {
    return {
      id,
      name: found?.name || "OpenCode",
      shortLabel: "OpenCode",
      badgeTone: "acp",
      available: found?.available ?? false,
      authenticated: found?.authenticated ?? false,
      reason: found?.reason ?? null
    };
  }
  if (id === "mimo-code") {
    return {
      id,
      name: found?.name || "MiMo Code",
      shortLabel: "MiMo",
      badgeTone: "acp",
      available: found?.available ?? false,
      authenticated: found?.authenticated ?? false,
      reason: found?.reason ?? null
    };
  }
  if (id === "antigravity") {
    return {
      id,
      name: found?.name || "Antigravity",
      shortLabel: "Antigravity",
      badgeTone: "acp",
      available: found?.available ?? false,
      authenticated: found?.authenticated ?? false,
      reason: found?.reason ?? null
    };
  }
  if (id === "qoder") {
    return {
      id,
      name: found?.name || "Qoder",
      shortLabel: "Qoder",
      badgeTone: "acp",
      available: found?.available ?? false,
      authenticated: found?.authenticated ?? false,
      reason: found?.reason ?? null
    };
  }
  if (id === "qoder-cn") {
    return {
      id,
      name: found?.name || "Qoder CN",
      shortLabel: "Qoder CN",
      badgeTone: "acp",
      available: found?.available ?? false,
      authenticated: found?.authenticated ?? false,
      reason: found?.reason ?? null
    };
  }

  const isAcp = found?.kind === "acp" || id.startsWith("acp-");
  const resolvedName = found?.name?.trim() || (isAcp ? formatAcpFallbackDisplayName(id) : id);
  const shortLabel = resolvedName.length > 24 ? `${resolvedName.slice(0, 22)}…` : resolvedName;

  return {
    id,
    name: resolvedName,
    shortLabel,
    badgeTone: isAcp ? "acp" : "custom",
    available: found?.available ?? false,
    authenticated: found?.authenticated ?? false,
    reason: found?.reason ?? null
  };
}

/** 菜单里的切换能力提示。这里只描述将要发生什么，不代表结果已经发生。 */
export function resolveHandoffModeLabel(mode?: HandoffMode | string): {
  label: string;
  desc: string;
} {
  switch (mode) {
    case "resume":
      return { label: "可续接原线程", desc: "继续该 Agent 原线程，不重复带入历史" };
    case "delta_handoff":
      return { label: "可续接原线程", desc: "继续该 Agent 原线程，并自动补齐切换期间的新增上下文" };
    case "full_handoff":
      return { label: "带入上下文", desc: "切换时将自动带入关键约束、最新决定与未完成事项" };
    case "none":
    default:
      return { label: "直接切换", desc: "当前没有历史上下文，直接切换到目标 Agent" };
  }
}

export interface HarnessSwitchDisplay {
  outcome: HarnessHandoffOutcome | "pending";
  label: string;
  detail: string;
}

/**
 * 时间线切换条的唯一文案出口。只有送达结果事件才能给出完成态；
 * 无结果事件的历史记录最多显示中性的「已选择」。
 */
export function resolveHarnessSwitchResultLabel(
  info: NonNullable<ChatEntry["harnessSwitch"]>,
  harnesses: readonly HarnessInfo[] = DEFAULT_HARNESS_LIST
): HarnessSwitchDisplay {
  const result = info.result;
  if (!result) {
    const target = resolveHarnessDisplayMeta(info.toHarness, harnesses).shortLabel;
    return {
      outcome: "pending",
      label: `已选择 ${target}`,
      detail: `已选择 ${target}，目标 Agent 确认收到首条消息后显示实际衔接结果`
    };
  }

  const outcome: HarnessHandoffOutcome = result.fallbackReason || result.receiverChanged
    ? "new_thread"
    : result.outcome === "resumed" || result.outcome === "new_thread" || result.outcome === "switched"
      ? result.outcome
      : "switched";
  if (outcome === "resumed") {
    return {
      outcome,
      label: "已续接原线程",
      detail: "目标 Agent 已确认收到消息，并已在原线程中继续"
    };
  }
  if (outcome === "new_thread") {
    const contextInjected = result.contextInjected === true;
    if (!contextInjected) {
      return {
        outcome,
        label: "已新开线程",
        detail: result.fallbackReason === "resume_failed"
          ? "原线程续接失败，已新开线程"
          : result.fallbackReason === "context_window"
            ? "原线程上下文放不下，已新开线程"
            : result.receiverChanged
              ? "接收方配置已变化，已新开线程"
              : "目标 Agent 已确认收到消息，并已新开线程"
      };
    }
    return {
      outcome,
      label: "已新开线程并带入上下文",
      detail: result.fallbackReason === "resume_failed"
        ? "原线程续接失败，已新开线程并带入上下文"
        : result.fallbackReason === "context_window"
          ? "原线程上下文放不下，已新开线程并带入上下文"
          : result.receiverChanged
            ? "接收方配置已变化，已新开线程并带入上下文"
            : "目标 Agent 已确认收到消息，并已新开线程带入上下文"
    };
  }
  return {
    outcome: "switched",
    label: "已切换",
    detail: "目标 Agent 已确认收到消息"
  };
}

function sameHarnessHandoffResult(
  left: HarnessHandoffResultPayload,
  right: HarnessHandoffResultPayload
): boolean {
  return left.sessionId === right.sessionId
    && left.turnId === right.turnId
    && left.fromHarness === right.fromHarness
    && left.toHarness === right.toHarness
    && left.modelId === right.modelId
    && left.providerId === right.providerId
    && left.handoffMode === right.handoffMode
    && left.outcome === right.outcome
    && left.contextInjected === right.contextInjected
    && left.fallbackReason === right.fallbackReason
    && left.receiverChanged === right.receiverChanged
    && left.handoffId === right.handoffId
    && left.selectionEventId === right.selectionEventId;
}

function sameHarnessHandoffIdentity(
  left: HarnessHandoffResultPayload,
  right: HarnessHandoffResultPayload
): boolean {
  if (left.handoffId && right.handoffId) return left.handoffId === right.handoffId;
  if (left.selectionEventId && right.selectionEventId) {
    return left.selectionEventId === right.selectionEventId;
  }
  if (left.handoffId || right.handoffId || left.selectionEventId || right.selectionEventId) {
    return false;
  }
  return left.turnId === right.turnId;
}

function matchesHarnessSwitchResult(
  entry: ChatEntry,
  info: NonNullable<ChatEntry["harnessSwitch"]>,
  result: HarnessHandoffResultPayload
): boolean {
  if (info.resultOnly) return false;
  if (info.handoffId && result.handoffId) return info.handoffId === result.handoffId;
  const selectionEventId = result.selectionEventId;
  return Boolean(selectionEventId && (info.selectionEventId ?? entry.id) === selectionEventId);
}

function attachHarnessHandoffResult(entry: ChatEntry, result: HarnessHandoffResultPayload): ChatEntry {
  const info = entry.harnessSwitch;
  if (!info || (info.result && sameHarnessHandoffResult(info.result, result))) return entry;
  return {
    ...entry,
    harnessSwitch: {
      ...info,
      ...(result.handoffId ? { handoffId: result.handoffId } : {}),
      ...(result.selectionEventId ? { selectionEventId: result.selectionEventId } : {}),
      fromHarness: result.fromHarness,
      toHarness: result.toHarness,
      ...(result.modelId || info.modelId ? { modelId: result.modelId || info.modelId } : {}),
      ...(result.providerId !== undefined || info.providerId !== undefined
        ? { providerId: result.providerId ?? info.providerId } : {}),
      handoffMode: result.handoffMode,
      ...(result.receiverChanged || info.receiverChanged ? { receiverChanged: true } : {}),
      result
    }
  };
}

function harnessHandoffResultEntryId(result: HarnessHandoffResultPayload): string {
  return `harness-handoff-result-${result.handoffId ?? result.selectionEventId ?? result.turnId}`;
}

/** 应用一条已送达结果；存在同 handoffId/selectionEventId 的选择项时原地更新。 */
export function applyHarnessHandoffResult(
  entries: readonly ChatEntry[],
  result: HarnessHandoffResultPayload,
  options: { appendIfMissing?: boolean; createdAt?: string; eventSeq?: number } = {}
): ChatEntry[] {
  let matchIndex = -1;
  for (let index = entries.length - 1; index >= 0; index--) {
    const entry = entries[index];
    const info = entry.harnessSwitch;
    if (info && matchesHarnessSwitchResult(entry, info, result)) {
      matchIndex = index;
      break;
    }
  }
  if (matchIndex >= 0) {
    const current = entries[matchIndex];
    const updated = attachHarnessHandoffResult(current, result);
    return updated === current ? [...entries] : entries.map((entry, index) => index === matchIndex ? updated : entry);
  }

  let resultOnlyIndex = -1;
  for (let index = entries.length - 1; index >= 0; index--) {
    const entry = entries[index];
    const info = entry.harnessSwitch;
    if (info?.resultOnly && info.result && sameHarnessHandoffIdentity(info.result, result)) {
      resultOnlyIndex = index;
      break;
    }
  }
  if (resultOnlyIndex >= 0) {
    const current = entries[resultOnlyIndex];
    const updated = attachHarnessHandoffResult(current, result);
    return updated === current
      ? [...entries]
      : entries.map((entry, index) => index === resultOnlyIndex ? updated : entry);
  }

  if (options.appendIfMissing === false) return [...entries];
  const fromLabel = resolveHarnessDisplayMeta(result.fromHarness).shortLabel;
  const toLabel = resolveHarnessDisplayMeta(result.toHarness).shortLabel;
  const entry: ChatEntry = {
    id: harnessHandoffResultEntryId(result),
    role: "system",
    type: "harness_switched",
    content: `引擎已从「${fromLabel}」切换至「${toLabel}」`,
    harnessSwitch: {
      ...(result.handoffId ? { handoffId: result.handoffId } : {}),
      ...(result.selectionEventId ? { selectionEventId: result.selectionEventId } : {}),
      fromHarness: result.fromHarness,
      toHarness: result.toHarness,
      ...(result.modelId ? { modelId: result.modelId } : {}),
      ...(result.providerId !== undefined ? { providerId: result.providerId } : {}),
      handoffMode: result.handoffMode,
      ...(result.receiverChanged ? { receiverChanged: true } : {}),
      result,
      resultOnly: true
    },
    toolCalls: [],
    approvals: [],
    ...(options.createdAt ? { createdAt: options.createdAt } : {}),
    ...(typeof options.eventSeq === "number" ? { eventSeq: options.eventSeq } : {})
  };
  // 分页首屏暂时缺少选择事件时，结果条仍应出现在本轮用户消息之前，而不是助手回复之后。
  if (result.turnId) {
    const insertion = entries.findIndex((candidate) =>
      candidate.turnId === result.turnId && (candidate.role === "user" || candidate.role === "assistant")
    );
    if (insertion >= 0) return [...entries.slice(0, insertion), entry, ...entries.slice(insertion)];
  }
  return [...entries, entry];
}

/** 供工作台判断结果应更新已加载页，还是作为独立结果条加入当前 live 列表。 */
export function hasHarnessHandoffMatch(
  entries: readonly ChatEntry[],
  result: HarnessHandoffResultPayload
): boolean {
  return entries.some((entry) => {
    const info = entry.harnessSwitch;
    return Boolean(info && matchesHarnessSwitchResult(entry, info, result));
  });
}

/**
 * 合并选择事件与结果事件分属不同历史页时的投影：把独立结果并入最早可确定的选择项，
 * 并去掉重复的独立结果条。
 */
export function mergeHarnessHandoffEntries(entries: readonly ChatEntry[]): ChatEntry[] {
  const working = [...entries];
  const removed = new Set<number>();

  // 同一 handoffId 是同一个切换动作；历史页与实时 SSE 重叠时只保留最早一项，并合入后到结果。
  const selectionByHandoff = new Map<string, number>();
  for (let index = 0; index < working.length; index++) {
    const info = working[index].harnessSwitch;
    if (!info?.handoffId || info.resultOnly) continue;
    const primaryIndex = selectionByHandoff.get(info.handoffId);
    if (primaryIndex === undefined) {
      selectionByHandoff.set(info.handoffId, index);
      continue;
    }
    let primary = working[primaryIndex];
    if (info.result) primary = attachHarnessHandoffResult(primary, info.result);
    if (!primary.harnessSwitch?.selectionEventId && info.selectionEventId) {
      primary = {
        ...primary,
        harnessSwitch: { ...primary.harnessSwitch!, selectionEventId: info.selectionEventId }
      };
    }
    working[primaryIndex] = primary;
    removed.add(index);
  }

  const standaloneIndexes: number[] = [];
  for (let index = 0; index < working.length; index++) {
    if (removed.has(index)) continue;
    const entry = working[index];
    const info = entry.harnessSwitch;
    if (!info?.resultOnly || !info.result) continue;
    const result = info.result;
    let matchIndex = -1;
    for (let candidate = 0; candidate < working.length; candidate++) {
      if (candidate === index || removed.has(candidate)) continue;
      const candidateEntry = working[candidate];
      const candidateInfo = candidateEntry.harnessSwitch;
      if (!candidateInfo || !matchesHarnessSwitchResult(candidateEntry, candidateInfo, result)) continue;
      if (matchIndex < 0 || (candidate < index && (matchIndex > index || candidate > matchIndex))) {
        matchIndex = candidate;
      }
    }
    if (matchIndex >= 0) {
      const updated = attachHarnessHandoffResult(working[matchIndex], result);
      if (matchIndex > index) {
        // 历史页的结果条比后到的实时选择更接近真实事件位置；迁移选择到该位置，
        // 否则合并后会把它挪到本轮回复之后。
        working[index] = updated;
        removed.add(matchIndex);
      } else {
        working[matchIndex] = updated;
        removed.add(index);
      }
      continue;
    }
    const duplicateIndex = standaloneIndexes.find((candidate) => {
      if (removed.has(candidate)) return false;
      const candidateResult = working[candidate].harnessSwitch?.result;
      return candidateResult ? sameHarnessHandoffIdentity(candidateResult, result) : false;
    });
    if (duplicateIndex !== undefined) {
      working[duplicateIndex] = attachHarnessHandoffResult(working[duplicateIndex], result);
      removed.add(index);
    } else {
      standaloneIndexes.push(index);
    }
  }
  return removed.size ? working.filter((_, index) => !removed.has(index)) : [...entries];
}

export interface HarnessChoiceGroup {
  key: "current" | "resumable" | "handoff" | "fresh" | "all";
  label: string;
  items: HarnessInfo[];
}

/** 引擎菜单按目标会话的真实交接能力分组，避免把“续接原会话”和“首次交接”混在一起。 */
export function groupHarnessChoices(
  harnesses: readonly HarnessInfo[],
  activeHarness: HarnessId,
  options?: readonly SessionHandoffOption[] | null
): HarnessChoiceGroup[] {
  const current = harnesses.filter((item) => item.id === activeHarness);
  const others = harnesses.filter((item) => item.id !== activeHarness);
  if (!options) {
    return [
      ...(current.length ? [{ key: "current" as const, label: "当前 Agent", items: current }] : []),
      ...(others.length ? [{ key: "all" as const, label: "切换 Agent", items: others }] : [])
    ];
  }
  const modes = new Map(options.map((item) => [item.harnessId, item.mode]));
  const resumable = others.filter((item) => {
    const mode = modes.get(item.id);
    return mode === "resume" || mode === "delta_handoff";
  });
  const handoff = others.filter((item) => modes.get(item.id) === "full_handoff");
  const fresh = others.filter((item) => {
    const mode = modes.get(item.id);
    return mode === "none" || mode === undefined;
  });
  return [
    ...(current.length ? [{ key: "current" as const, label: "当前 Agent", items: current }] : []),
    ...(resumable.length ? [{ key: "resumable" as const, label: "可续接原线程", items: resumable }] : []),
    ...(handoff.length ? [{ key: "handoff" as const, label: "切换并带入上下文", items: handoff }] : []),
    ...(fresh.length ? [{ key: "fresh" as const, label: "直接切换", items: fresh }] : [])
  ];
}

/** 解析指定外部引擎当前应使用的默认或选定模型 ID */
export function resolveHarnessEffectiveModel(
  harness: HarnessInfo | undefined,
  preferredModelId?: string
): string {
  if (!harness) return preferredModelId?.trim() ?? "";
  const preferred = (preferredModelId ?? "").trim();
  if (preferred) {
    if (harness.models.length === 0 || harness.models.some((m) => m.id === preferred)) {
      return preferred;
    }
  }
  const defaultOpt = harness.models.find((m) => m.isDefault);
  if (defaultOpt?.id) return defaultOpt.id;
  if (harness.defaultModel.trim()) return harness.defaultModel.trim();
  return harness.models[0]?.id ?? "";
}

/**
 * 按模型来源解析外部 Agent 的实际模型。
 * 原生默认只参考 Agent 清单，共享连接只参考该连接的模型；固定选择即使暂时缺失也原样保留，
 * 让界面提示用户重选，避免静默换成清单中的另一个模型。
 */
export function resolveSelectedHarnessModel(
  harness: HarnessInfo | undefined,
  source: "default" | "native" | "creaone",
  options: { preferredModelId?: string; sharedModels?: readonly string[]; sharedDefaultModelId?: string } = {}
): string {
  const preferred = (options.preferredModelId ?? "").trim();
  if (source === "default") return resolveHarnessEffectiveModel(harness);
  if (source === "native") return preferred || resolveHarnessEffectiveModel(harness);
  if (preferred) return preferred;
  const shared = (options.sharedModels ?? []).map((model) => model.trim()).filter(Boolean);
  const sharedDefault = (options.sharedDefaultModelId ?? harness?.sharedModelId ?? "").trim();
  if (sharedDefault && (!shared.length || shared.includes(sharedDefault))) return sharedDefault;
  return shared[0] ?? sharedDefault;
}

/** 判断在当前工作空间下选择外部编码引擎时是否需要展示轻量提示 */
export function shouldShowPersonalHarnessHint(
  workspaceKind: WorkspaceKind | undefined,
  harnessId: HarnessId,
  harnesses: readonly HarnessInfo[] = DEFAULT_HARNESS_LIST
): boolean {
  if (workspaceKind !== "personal") return false;
  if (harnessId === "creaone-native") return false;
  const info = harnesses.find((h) => h.id === harnessId);
  return info ? !info.capabilities.supportsOfficeAndBrowser : true;
}

/** 从历史事件中提取 turnId -> harnessId 映射 */
export function extractTurnHarnessMap(events: readonly SessionEventRecord[]): Record<string, HarnessId> {
  const map: Record<string, HarnessId> = {};
  for (const ev of events) {
    if (ev.type !== "turn_started") continue;
    const p = ev.payload ?? {};
    const turnId = typeof p.turnId === "string" ? p.turnId : "";
    const harnessId = typeof p.harnessId === "string" ? p.harnessId.trim() : "";
    if (turnId && harnessId) {
      map[turnId] = harnessId as HarnessId;
    }
  }
  return map;
}

export interface HarnessDraftFields {
  name: string;
  command: string;
  argsText: string;
  executablePath: string;
  defaultModel: string;
}

export interface HarnessDraftState extends HarnessDraftFields {
  envText: string;
  removedEnvKeys: string[];
}

/** 将参数数组格式化为可编辑文本 */
export function formatHarnessArgsInput(args?: readonly string[]): string {
  if (!args || args.length === 0) return "";
  return args.some((a) => /\s/.test(a)) ? args.join("\n") : args.join(" ");
}

/** 提取引擎服务端配置对应的草稿基线字段 */
export function harnessServerBaseline(harness: HarnessInfo): HarnessDraftFields {
  return {
    name: harness.name ?? "",
    command: harness.command ?? "",
    argsText: formatHarnessArgsInput(harness.args),
    executablePath: harness.configuredPath ?? "",
    defaultModel: harness.defaultModel ?? ""
  };
}

/**
 * 同步引擎列表刷新时的草稿状态：
 * 仅当某个字段在上一轮后尚未被用户手动改脏时才跟随服务端刷新，保护未保存的表单编辑不被探测覆盖。
 */
export function syncHarnessDrafts(
  harnesses: readonly HarnessInfo[],
  prevDrafts: Readonly<Record<string, HarnessDraftState>>,
  prevBaselines: Readonly<Record<string, HarnessDraftFields>>
): {
  drafts: Record<string, HarnessDraftState>;
  baselines: Record<string, HarnessDraftFields>;
} {
  const drafts: Record<string, HarnessDraftState> = {};
  const baselines: Record<string, HarnessDraftFields> = {};
  const keys: ReadonlyArray<keyof HarnessDraftFields> = [
    "name",
    "command",
    "argsText",
    "executablePath",
    "defaultModel"
  ];

  for (const h of harnesses) {
    const nextBase = harnessServerBaseline(h);
    const prevBase = prevBaselines[h.id];
    const prevDraft = prevDrafts[h.id];
    baselines[h.id] = nextBase;

    if (!prevDraft || !prevBase) {
      drafts[h.id] = {
        ...nextBase,
        envText: prevDraft?.envText ?? "",
        removedEnvKeys: prevDraft?.removedEnvKeys ?? []
      };
      continue;
    }

    const merged: HarnessDraftFields = { ...nextBase };
    for (const key of keys) {
      merged[key] = prevDraft[key] === prevBase[key] ? nextBase[key] : prevDraft[key];
    }
    drafts[h.id] = {
      ...merged,
      envText: prevDraft.envText,
      removedEnvKeys: prevDraft.removedEnvKeys
    };
  }

  return { drafts, baselines };
}

/** 规范化用户消息事件中的附件元数据：优先使用 payload.attachments 并过滤非法项，否则回退 attachedFiles */
export function normalizeEventAttachments(
  rawAttachments: unknown,
  attachedFiles?: string[]
): AttachmentMeta[] | undefined {
  if (Array.isArray(rawAttachments)) {
    const valid: AttachmentMeta[] = [];
    for (const item of rawAttachments) {
      if (!item || typeof item !== "object") continue;
      const rec = item as Record<string, unknown>;
      const kind = rec.kind;
      if (kind !== "image" && kind !== "file") continue;

      const rawId = typeof rec.id === "string" ? rec.id.trim() : "";
      const rawPath = typeof rec.path === "string" ? rec.path.trim() : "";
      const rawName = typeof rec.name === "string" ? rec.name.trim() : "";

      if (kind === "image" && !rawId) continue;
      if (kind === "file" && !rawId && !rawPath) continue;

      const name = rawName || rawPath || rawId;
      if (!name) continue;

      const mime = typeof rec.mime === "string" ? rec.mime.trim() : "";
      const size =
        typeof rec.size === "number" && Number.isFinite(rec.size) && rec.size >= 0
          ? rec.size
          : 0;
      const width =
        typeof rec.width === "number" && Number.isFinite(rec.width) && rec.width > 0
          ? Math.round(rec.width)
          : undefined;
      const height =
        typeof rec.height === "number" && Number.isFinite(rec.height) && rec.height > 0
          ? Math.round(rec.height)
          : undefined;

      const normalized: AttachmentMeta = {
        id: rawId || `file-path-${valid.length}-${rawPath}`,
        kind,
        name,
        mime,
        size,
        ...(width !== undefined ? { width } : {}),
        ...(height !== undefined ? { height } : {}),
        ...(kind === "file" && rawPath ? { path: rawPath } : {})
      };
      valid.push(normalized);
    }
    if (valid.length > 0) return valid;
    // 若 payload.attachments 明确为空数组且存在旧版 attachedFiles，则向下回退兼容
    if (rawAttachments.length > 0) return undefined;
  }

  if (attachedFiles && attachedFiles.length > 0) {
    return attachedFiles
      .map((p) => p.trim())
      .filter(Boolean)
      .map((path, idx) => ({
        id: `legacy-file-${idx}-${path}`,
        kind: "file" as const,
        name: path,
        mime: "",
        size: 0,
        path
      }));
  }

  return undefined;
}

/** 规范化 HandoffMode 字符串 */
function normalizeHandoffMode(raw: unknown): HandoffMode {
  if (raw === "resume" || raw === "full_handoff" || raw === "delta_handoff" || raw === "none") {
    return raw;
  }
  return "none";
}

function normalizeImportSource(raw: unknown): ChatEntry["importSource"] {
  if (!raw || typeof raw !== "object") return undefined;
  const source = raw as Record<string, unknown>;
  if (source.harnessId !== "claude-code" && source.harnessId !== "codex") return undefined;
  if (typeof source.externalId !== "string" || !source.externalId.trim()) return undefined;
  return {
    harnessId: source.harnessId,
    externalId: source.externalId,
    ...(typeof source.sourceCreatedAt === "string" ? { sourceCreatedAt: source.sourceCreatedAt } : {})
  };
}

function normalizeHarnessHandoffResult(
  raw: Record<string, unknown>,
  sessionId: string | undefined
): HarnessHandoffResultPayload | null {
  const resolvedSessionId =
    typeof raw.sessionId === "string" && raw.sessionId.trim() ? raw.sessionId.trim() : sessionId;
  const turnId = typeof raw.turnId === "string" ? raw.turnId.trim() : "";
  const fromHarness = typeof raw.fromHarness === "string" ? raw.fromHarness.trim() : "";
  const toHarness = typeof raw.toHarness === "string" ? raw.toHarness.trim() : "";
  if (
    !resolvedSessionId
    || !turnId
    || !fromHarness
    || !toHarness
    || typeof raw.modelId !== "string"
  ) {
    return null;
  }
  if (raw.outcome !== "resumed" && raw.outcome !== "new_thread" && raw.outcome !== "switched") {
    return null;
  }
  const fallbackReason = raw.fallbackReason === "resume_failed" || raw.fallbackReason === "context_window"
    ? raw.fallbackReason
    : typeof raw.fallbackReason === "string" && raw.fallbackReason.trim()
      ? "resume_failed"
      : undefined;
  const handoffId = typeof raw.handoffId === "string" && raw.handoffId.trim()
    ? raw.handoffId.trim()
    : undefined;
  const selectionEventId = typeof raw.selectionEventId === "string" && raw.selectionEventId.trim()
    ? raw.selectionEventId.trim()
    : undefined;
  const providerId = typeof raw.providerId === "string" && raw.providerId.trim()
    ? raw.providerId.trim()
    : undefined;
  return {
    sessionId: resolvedSessionId,
    turnId,
    fromHarness: fromHarness as HarnessId,
    toHarness: toHarness as HarnessId,
    modelId: raw.modelId.trim(),
    ...(providerId ? { providerId } : {}),
    handoffMode: normalizeHandoffMode(raw.handoffMode),
    outcome: raw.outcome,
    contextInjected: raw.contextInjected === true,
    ...(fallbackReason ? { fallbackReason } : {}),
    ...(raw.receiverChanged === true ? { receiverChanged: true as const } : {}),
    ...(handoffId ? { handoffId } : {}),
    ...(selectionEventId ? { selectionEventId } : {})
  };
}

/** 归并历史事件记录为聊天消息流条目（支持多 Harness 徽标与切换分隔卡投影） */
export function projectEventsToChatEntries(
  events: readonly SessionEventRecord[],
  harnesses: readonly HarnessInfo[] = DEFAULT_HARNESS_LIST,
  deferredActivityTurns?: Record<string, import("../types/contract").DeferredTurnActivitySummary>
): ChatEntry[] {
  const sorted = [...events].sort((a, b) => a.seq - b.seq);
  const entries: ChatEntry[] = [];
  const turnEntryMap = new Map<string, ChatEntry>();
  const endedEntries = new Set<ChatEntry>();
  const endedTurnIds = new Set<string>();
  // 主 Agent 结束时仍有子 Agent 在后台运行：其 Worker 审批保持待确认，等全部落定后提供汇总入口。
  const awaitingWorkerTurnIds = new Set<string>();

  /** 获取或创建与 turnId 关联的助手条目 */
  const ensureAssistantEntry = (turnId: string | undefined, createdAt: string, eventSeq?: number): ChatEntry => {
    if (turnId && turnEntryMap.has(turnId)) {
      const existing = turnEntryMap.get(turnId)!;
      if (typeof eventSeq === "number") existing.eventSeq = Math.max(existing.eventSeq ?? eventSeq, eventSeq);
      return existing;
    }
    const last = entries[entries.length - 1];
    if (!turnId && last && last.role === "assistant" && !last.finishReason) {
      if (typeof eventSeq === "number") last.eventSeq = Math.max(last.eventSeq ?? eventSeq, eventSeq);
      return last;
    }
    const entry: ChatEntry = {
      id: turnId ? `turn-${turnId}` : `asst-${createdAt}-${entries.length}`,
      role: "assistant",
      turnId,
      content: "",
      toolCalls: [],
      subagents: [],
      approvals: [],
      createdAt,
      ...(typeof eventSeq === "number" ? { eventSeq } : {})
    };
    entries.push(entry);
    if (turnId) turnEntryMap.set(turnId, entry);
    return entry;
  };

  for (const ev of sorted) {
    const p = ev.payload ?? {};
    const turnId = typeof p.turnId === "string" ? p.turnId : undefined;

    if (ev.type === "turn_instruction") {
      if (turnId && typeof p.id === "string" && typeof p.content === "string") {
        const entry = ensureAssistantEntry(turnId, ev.createdAt, ev.seq);
        (entry.instructions ??= []).push({ id: p.id, content: p.content });
      }
      continue;
    }
    if (ev.role === "user" || ev.type === "user_message") {
      const content =
        typeof p.content === "string"
          ? p.content
          : typeof p.text === "string"
            ? p.text
            : "";
      const attachedFiles = Array.isArray(p.attachedFiles)
        ? p.attachedFiles.filter((x): x is string => typeof x === "string")
        : undefined;
      const attachments = normalizeEventAttachments(p.attachments, attachedFiles);
      const skillIds = Array.isArray(p.skillIds)
        ? p.skillIds.filter((x): x is string => typeof x === "string")
        : undefined;
      const imported = p.imported === true;
      const importSource = normalizeImportSource(p.importSource);
      const replyReference = p.replyTo && typeof p.replyTo === "object" ? p.replyTo as Record<string, unknown> : null;
      const replyTo = replyReference && typeof replyReference.messageId === "string" &&
        (replyReference.role === "user" || replyReference.role === "assistant") &&
        typeof replyReference.excerpt === "string"
        ? {
          messageId: replyReference.messageId,
          role: replyReference.role as "user" | "assistant",
          excerpt: replyReference.excerpt,
          ...(typeof replyReference.createdAt === "string" ? { createdAt: replyReference.createdAt } : {})
        }
        : undefined;
      if (imported && importSource?.harnessId === "claude-code" &&
          isClaudeCodeInternalTranscriptMessage(content)) continue;
      entries.push({
        id: ev.id,
        role: "user",
        turnId,
        content,
        ...(attachments ? { attachments } : {}),
        ...(skillIds?.length ? { skillIds } : {}),
        attachedFiles,
        ...(typeof p.harnessId === "string" && p.harnessId ? { harnessId: p.harnessId as HarnessId } : {}),
        ...(typeof p.modelId === "string" && p.modelId ? { modelId: p.modelId } : {}),
        ...(typeof p.providerId === "string" && p.providerId ? { providerId: p.providerId } : {}),
        ...(typeof p.reasoning === "string" && p.reasoning ? { reasoningLevel: p.reasoning as ChatEntry["reasoningLevel"] } : {}),
        ...(typeof p.scene === "string" && p.scene ? { scene: p.scene as SceneType } : {}),
        ...(imported ? { imported: true } : {}),
        ...(importSource ? { importSource } : {}),
        ...(replyTo ? { replyTo } : {}),
        toolCalls: [],
        approvals: [],
        eventSeq: ev.seq,
        createdAt: ev.createdAt
      });
      continue;
    }

    if (ev.type === "bot_schedule_result") {
      const outcome = p.outcome === "succeeded" || p.outcome === "failed" || p.outcome === "cancelled"
        ? p.outcome
        : "failed";
      const policy = p.notification === "on_anomaly" ? "仅异常通知" : "每次汇报";
      const label = outcome === "succeeded" ? "已完成" : outcome === "cancelled" ? "已取消" : "失败";
      const summary = typeof p.summary === "string" && p.summary.trim()
        ? p.summary.trim()
        : outcome === "succeeded" ? "结果已保存在独立运行记录。" : "未提供失败原因。";
      entries.push({
        id: ev.id,
        role: "system",
        type: "bot_schedule_result",
        content: `定时任务${label}（${policy}）：${summary}`,
        toolCalls: [],
        approvals: [],
        eventSeq: ev.seq,
        createdAt: ev.createdAt
      });
      continue;
    }

    if (ev.type === "harness_switched") {
      const fromHarness = normalizeHarnessId(
        typeof p.fromHarness === "string" ? p.fromHarness : undefined
      );
      const toHarness = normalizeHarnessId(
        typeof p.toHarness === "string" ? p.toHarness : undefined
      );
      const modelId = typeof p.modelId === "string" && p.modelId.trim() ? p.modelId.trim() : undefined;
      const providerId = typeof p.providerId === "string" && p.providerId.trim()
        ? p.providerId.trim()
        : undefined;
      const handoffId = typeof p.handoffId === "string" && p.handoffId.trim()
        ? p.handoffId.trim()
        : undefined;
      const handoffMode = normalizeHandoffMode(p.handoffMode);
      const receiverChanged = p.receiverChanged === true;
      const toLabel = resolveHarnessDisplayMeta(toHarness, harnesses).shortLabel;
      entries.push({
        id: ev.id,
        role: "system",
        type: "harness_switched",
        content: receiverChanged
          ? `「${toLabel}」的接收方身份已变化，下一条消息将重新交接`
          : `已选择「${toLabel}」`,
        harnessSwitch: {
          ...(handoffId ? { handoffId } : {}),
          selectionEventId: ev.id,
          fromHarness,
          toHarness,
          modelId,
          ...(providerId ? { providerId } : {}),
          handoffMode,
          ...(receiverChanged ? { receiverChanged: true } : {})
        },
        toolCalls: [],
        approvals: [],
        eventSeq: ev.seq,
        createdAt: ev.createdAt
      });
      continue;
    }

    if (ev.type === "harness_handoff_result") {
      const result = normalizeHarnessHandoffResult(p, ev.sessionId);
      if (!result) continue;
      const next = applyHarnessHandoffResult(entries, result, {
        createdAt: ev.createdAt,
        eventSeq: ev.seq
      });
      entries.splice(0, entries.length, ...next);
      continue;
    }

    if (ev.type === "harness_resume_fallback" && turnId) {
      const entry = { ...harnessResumeFallbackEntry(turnId, ev.createdAt), eventSeq: ev.seq };
      const turnIndex = entries.findIndex((item) => item.role === "assistant" && item.turnId === turnId);
      if (turnIndex < 0) entries.push(entry);
      else entries.splice(turnIndex, 0, entry);
      continue;
    }

    if (ev.type === "skill_unavailable") {
      const skills = normalizeSkillUnavailableNotices(p.skills);
      if (!skills.length) continue;
      const entry: ChatEntry = {
        id: ev.id,
        role: "system",
        type: "skill_unavailable",
        ...(turnId ? { turnId } : {}),
        content: formatSkillUnavailableMessage(skills),
        toolCalls: [],
        approvals: [],
        eventSeq: ev.seq,
        createdAt: ev.createdAt
      };
      const turnIndex = turnId
        ? entries.findIndex((item) => item.role === "assistant" && item.turnId === turnId)
        : -1;
      if (turnIndex < 0) entries.push(entry);
      else entries.splice(turnIndex, 0, entry);
      continue;
    }

    if (ev.type === "skills_loaded" && turnId) {
      const skills = normalizeLoadedSkillNotices(p.skills);
      if (!skills.length) continue;
      const entry = ensureAssistantEntry(turnId, ev.createdAt, ev.seq);
      entry.loadedSkills = mergeLoadedSkills(entry.loadedSkills, skills);
      continue;
    }

    if (ev.type === "turn_started") {
      const entry = ensureAssistantEntry(turnId, ev.createdAt, ev.seq);
      if (typeof p.modelId === "string") entry.modelId = p.modelId;
      if (typeof p.scene === "string") entry.scene = p.scene as SceneType;
      if (typeof p.harnessId === "string" && p.harnessId.trim()) {
        entry.harnessId = p.harnessId.trim() as HarnessId;
      }
      entry.isStreaming = true;
      continue;
    }

    if (ev.type === "text_delta" || ev.type === "assistant_message" || ev.type === "message") {
      if (p.imported === true && ev.type === "assistant_message") {
        const importSource = normalizeImportSource(p.importSource);
        const content = typeof p.content === "string" ? p.content : typeof p.text === "string" ? p.text : "";
        if (importSource?.harnessId === "claude-code" &&
            isClaudeCodeInternalTranscriptMessage(content)) continue;
        const importedEntry = {
          id: ev.id,
          role: "assistant",
          content,
          imported: true,
          ...(importSource ? { harnessId: importSource.harnessId, importSource } : {}),
          toolCalls: [],
          approvals: [],
          eventSeq: ev.seq,
          createdAt: ev.createdAt
        } as ChatEntry;
        // 旧版补救逻辑可能给已有本地轮次事件补了 imported 标记。
        // 有 turnId 时仍归属原卡片，避免错误状态和补回正文被拆成两张。
        const existing = turnId
          ? entries.find((item) => item.role === "assistant" && item.turnId === turnId)
          : undefined;
        if (existing) {
          existing.content = importedEntry.content;
          existing.imported = true;
          if (importedEntry.importSource) existing.importSource = importedEntry.importSource;
        } else {
          entries.push(importedEntry);
        }
        continue;
      }
      // T05：独立个人助手通知/交付消息不得并入上一条未结束的助手条目或流式模型回答，按事件 ID 独立成卡并去重。
      const isStandaloneNotification = ev.type === "assistant_message" && !turnId && (
        p.watchId != null || p.taskId != null || p.runId != null || p.evidence != null || ev.id.startsWith("notify-")
      );
      if (isStandaloneNotification) {
        if (entries.some((item) => item.id === ev.id || item.messageEventId === ev.id)) continue;
        const content = typeof p.content === "string"
          ? p.content
          : typeof p.text === "string"
            ? p.text
            : "";
        entries.push({
          id: ev.id,
          messageEventId: ev.id,
          role: "assistant",
          content,
          toolCalls: [],
          approvals: [],
          isStreaming: false,
          finishReason: "stop",
          createdAt: ev.createdAt,
          eventSeq: ev.seq,
          assistantMeta: {
            watchId: typeof p.watchId === "string" ? p.watchId : null,
            taskId: typeof p.taskId === "string" ? p.taskId : null,
            runId: typeof p.runId === "string" ? p.runId : null,
            workspaceId: typeof p.workspaceId === "string" ? p.workspaceId : null,
            evidence: p.evidence ?? null,
          },
        });
        continue;
      }
      const entry = ensureAssistantEntry(turnId, ev.createdAt, ev.seq);
      if (ev.type === "assistant_message") {
        entry.messageEventId = ev.id;
        if (p.watchId || p.taskId || p.runId || p.evidence != null) {
          entry.assistantMeta = {
            watchId: typeof p.watchId === "string" ? p.watchId : null,
            taskId: typeof p.taskId === "string" ? p.taskId : null,
            runId: typeof p.runId === "string" ? p.runId : null,
            workspaceId: typeof p.workspaceId === "string" ? p.workspaceId : null,
            evidence: p.evidence ?? null,
          };
        }
      }
      const chunk =
        typeof p.delta === "string"
          ? p.delta
          : typeof p.content === "string"
            ? p.content
            : typeof p.text === "string"
              ? p.text
              : "";
      entry.content += chunk;
      if (p.stepLimitReached === true) {
        entry.stepLimitReached = true;
      }
      continue;
    }

    if (ev.type === "reasoning_delta" || ev.type === "reasoning") {
      const entry = ensureAssistantEntry(turnId, ev.createdAt, ev.seq);
      const chunk =
        typeof p.delta === "string"
          ? p.delta
          : typeof p.text === "string"
            ? p.text
            : "";
      entry.reasoning = (entry.reasoning ?? "") + chunk;
      continue;
    }

    if (ev.type === "tool_call") {
      const entry = ensureAssistantEntry(turnId, ev.createdAt, ev.seq);
      const callId = typeof p.callId === "string" ? p.callId : ev.id;
      const mcp = normalizeToolMcpMeta(p.mcp);
      if (!entry.toolCalls.some((t) => t.callId === callId)) {
        (entry.activity ??= []).push(activityPoint(entry, callId, false, p, "history"));
        entry.toolCalls.push({
          callId,
          toolName: typeof p.toolName === "string" ? p.toolName : "tool",
          argsRef: typeof p.argsRef === "string" ? p.argsRef : undefined,
          args: (typeof p.args === "object" && p.args !== null ? p.args : {}) as Record<string, unknown>,
          riskLevel: (p.riskLevel === "L2" || p.riskLevel === "L3" ? p.riskLevel : "L1"),
          ...(mcp ? { mcp } : {}),
          status: "running"
        });
      }
      continue;
    }

    if (ev.type === "tool_result") {
      const entry = ensureAssistantEntry(turnId, ev.createdAt, ev.seq);
      const callId = typeof p.callId === "string" ? p.callId : "";
      const mcp = normalizeToolMcpMeta(p.mcp);
      (entry.activity ??= []).push(activityPoint(entry, callId || ev.id, true, p, "history"));
      const target = entry.toolCalls.find((t) => t.callId === callId);
      const ok = Boolean(p.ok);
      if (target) {
        target.status = ok ? "done" : "error";
        target.ok = ok;
        target.summary = typeof p.summary === "string" ? p.summary : "";
        target.output = p.output;
        target.outputRef = typeof p.outputRef === "string" ? p.outputRef : undefined;
        target.durationMs = typeof p.durationMs === "number" ? p.durationMs : undefined;
        target.execution = toolExecution(p.execution);
        if (mcp && !target.mcp) target.mcp = mcp;
      } else {
        entry.toolCalls.push({
          callId: callId || ev.id,
          toolName: typeof p.toolName === "string" ? p.toolName : "tool",
          args: {},
          riskLevel: "L1",
          status: ok ? "done" : "error",
          ok,
          summary: typeof p.summary === "string" ? p.summary : "",
          output: p.output,
          outputRef: typeof p.outputRef === "string" ? p.outputRef : undefined,
          durationMs: typeof p.durationMs === "number" ? p.durationMs : undefined,
          execution: toolExecution(p.execution),
          ...(mcp ? { mcp } : {})
        });
      }
      continue;
    }

    if (ev.type === "subagent_started") {
      const entry = ensureAssistantEntry(turnId, ev.createdAt, ev.seq);
      const subagentId = typeof p.subagentId === "string" ? p.subagentId : ev.id;
      const list = entry.subagents ?? (entry.subagents = []);
      if (!list.some((s) => s.subagentId === subagentId)) {
        list.push({
          subagentId,
          precedingTools: entry.toolCalls.length,
          role: typeof p.role === "string" ? p.role : "只读子代理",
          task: typeof p.task === "string" ? p.task : "",
          status: "running"
        });
      }
      continue;
    }

    if (ev.type === "subagent_completed") {
      const entry = ensureAssistantEntry(turnId, ev.createdAt, ev.seq);
      const subagentId = typeof p.subagentId === "string" ? p.subagentId : "";
      const ok = Boolean(p.ok);
      const status = resolveSubagentStatus(p);
      const incomplete = p.incomplete === true || status === "partial";
      const incompleteReason = typeof p.incompleteReason === "string" && p.incompleteReason ? p.incompleteReason : undefined;
      const summaryTruncated = p.summaryTruncated === true;
      const result = typeof p.result === "string" && p.result ? p.result : undefined;
      const list = entry.subagents ?? (entry.subagents = []);
      const target = list.find((s) => s.subagentId === subagentId);
      if (target) {
        target.status = status;
        target.ok = ok;
        target.summary = typeof p.summary === "string" ? p.summary : "";
        target.durationMs = typeof p.durationMs === "number" ? p.durationMs : undefined;
        target.incomplete = incomplete || undefined;
        target.incompleteReason = incompleteReason;
        target.summaryTruncated = summaryTruncated || undefined;
        target.result = result;
      } else {
        list.push({
          subagentId: subagentId || ev.id,
          precedingTools: entry.toolCalls.length,
          role: typeof p.role === "string" ? p.role : "只读子代理",
          task: "",
          status,
          ok,
          summary: typeof p.summary === "string" ? p.summary : "",
          durationMs: typeof p.durationMs === "number" ? p.durationMs : undefined,
          ...(incomplete ? { incomplete: true } : {}),
          ...(incompleteReason ? { incompleteReason } : {}),
          ...(summaryTruncated ? { summaryTruncated: true } : {}),
          ...(result ? { result } : {}),
        });
      }
      continue;
    }

    if (ev.type === "approval_required") {
      const entry = ensureAssistantEntry(turnId, ev.createdAt, ev.seq);
      const approvalId = typeof p.approvalId === "string" ? p.approvalId : ev.id;
      const applicants = Array.isArray(p.applicants)
        ? p.applicants.flatMap((item): ApprovalApplicant[] => {
            if (!item || typeof item !== "object") return [];
            const value = item as Record<string, unknown>;
            return typeof value.taskId === "string" && typeof value.role === "string" && typeof value.cwd === "string"
              ? [{ taskId: value.taskId, role: value.role, cwd: value.cwd }]
              : [];
          })
        : undefined;
      const existing = entry.approvals.find((a) => a.approvalId === approvalId);
      if (existing) {
        existing.callId = typeof p.callId === "string" ? p.callId : existing.callId;
        existing.applicants = applicants;
      } else {
        entry.approvals.push({
          approvalId,
          callId: typeof p.callId === "string" ? p.callId : "",
          toolName: typeof p.toolName === "string" ? p.toolName : "tool",
          riskLevel: p.riskLevel === "L2" ? "L2" : "L3",
          title: typeof p.title === "string" ? p.title : "操作风险确认",
          detail: typeof p.detail === "string" ? p.detail : "",
          commandOrPath: typeof p.commandOrPath === "string" ? p.commandOrPath : "",
          ...(p.budget === true ? { budget: true as const } : {}),
          guardrailReason: typeof p.guardrailReason === "string" ? p.guardrailReason : undefined,
          allowSession: typeof p.allowSession === "boolean" ? p.allowSession : undefined,
          sessionGrantLabel: typeof p.sessionGrantLabel === "string" ? p.sessionGrantLabel : undefined,
          ...(applicants ? { applicants } : {}),
          status: "pending"
        });
      }
      continue;
    }

    if (ev.type === "approval_resolved") {
      const entry = ensureAssistantEntry(turnId, ev.createdAt, ev.seq);
      const approvalId = typeof p.approvalId === "string" ? p.approvalId : "";
      const card = entry.approvals.find((a) => a.approvalId === approvalId);
      if (card && (p.decision === "allow_once" || p.decision === "allow_session" || p.decision === "reject")) {
        card.status = p.decision;
        if (p.decision === "reject" && (p.reason === "timeout" || p.reason === "user_rejected" || p.reason === "cancelled")) {
          card.resolutionReason = p.reason;
        }
      }
      continue;
    }

    if (ev.type === "turn_error") {
      const entry = ensureAssistantEntry(turnId, ev.createdAt, ev.seq);
      entry.errorMessage = typeof p.message === "string" ? p.message : "执行过程中出现异常";
      if (typeof p.errorCategory === "string") entry.errorCategory = p.errorCategory as ChatEntry["errorCategory"];
      if (p.outcomeStatus === "failed" || p.outcomeStatus === "outcome_unknown") entry.outcomeStatus = p.outcomeStatus;
      if (p.recoveryMode === "retry_original" || p.recoveryMode === "resume_or_inspect" || p.recoveryMode === "fix_config") {
        entry.recoveryMode = p.recoveryMode;
      }
      if (typeof p.sideEffectsObserved === "boolean") entry.sideEffectsObserved = p.sideEffectsObserved;
      if (typeof p.confirmedZeroExecution === "boolean") entry.confirmedZeroExecution = p.confirmedZeroExecution;
      if (typeof p.autoRetried === "boolean") entry.autoRetried = p.autoRetried;
      if (typeof p.diagnosticId === "string") entry.diagnosticId = p.diagnosticId;
      entry.isStreaming = false;
      entry.endedAt = ev.createdAt;
      endedEntries.add(entry);
      if (turnId) endedTurnIds.add(turnId);
      continue;
    }

    if (ev.type === "turn_completed") {
      const entry = ensureAssistantEntry(turnId, ev.createdAt, ev.seq);
      if (typeof p.answerStart === "number") entry.answerStart = p.answerStart;
      entry.finishReason = p.finishReason === "aborted" ? "aborted" : "stop";
      if (p.stepLimitReached === true) entry.stepLimitReached = true;
      if (p.awaitingWorkers === true && turnId) {
        entry.awaitingWorkers = true;
        awaitingWorkerTurnIds.add(turnId);
      }
      entry.isStreaming = false;
      entry.endedAt = ev.createdAt;
      endedEntries.add(entry);
      if (turnId) endedTurnIds.add(turnId);
      continue;
    }

    if (ev.type === "session_compacted") {
      const summaryText =
        typeof p.summaryText === "string"
          ? p.summaryText
          : typeof p.content === "string"
            ? p.content
            : "";
      const compactedBeforeSeq =
        typeof p.compactedBeforeSeq === "number" ? p.compactedBeforeSeq : undefined;
      const compactedCount =
        typeof p.compactedCount === "number" ? p.compactedCount : undefined;
      const statsObj = p.stats as Partial<SessionStats> | undefined;
      const contextTokensAfter =
        statsObj && typeof statsObj.lastContextTokens === "number"
          ? statsObj.lastContextTokens
          : undefined;
      entries.push({
        id: ev.id,
        role: "system",
        type: "session_compacted",
        content: summaryText,
        compactedBeforeSeq,
        compactedCount,
        contextTokensAfter,
        compactAuto: Boolean(p.auto),
        toolCalls: [],
        approvals: [],
        eventSeq: ev.seq,
        createdAt: ev.createdAt
      });
      continue;
    }

    // 忽略纯内部辅助事件（如 checkpoint_created），避免把工具类占位归入未识别文本
    if (ev.type === "checkpoint_created" || ev.type === "snapshot_created") {
      continue;
    }

    // 兜底处理纯 assistant 文本事件
    if (ev.role === "assistant") {
      const entry = ensureAssistantEntry(turnId, ev.createdAt, ev.seq);
      const text = typeof p.content === "string" ? p.content : typeof p.text === "string" ? p.text : "";
      if (text) entry.content += text;
    }
  }

  // 汇总入口只对会话最新一轮有意义：其后一旦开始新轮次，旧轮的待汇总标记即失效。
  if (awaitingWorkerTurnIds.size > 0) {
    let latestTurnId: string | undefined;
    for (let index = entries.length - 1; index >= 0 && !latestTurnId; index -= 1) latestTurnId = entries[index].turnId;
    for (const entry of entries) {
      if (entry.awaitingWorkers && (!entry.turnId || entry.turnId !== latestTurnId)) entry.awaitingWorkers = false;
    }
  }
  // 先收敛已结束轮次（同时按引用与稳定 turnId 判定），再挂载延后活动标记，避免复制对象导致漏收敛。
  const settled = endedEntries.size > 0 || endedTurnIds.size > 0
    ? entries.map((entry) => {
      const isEnded = endedEntries.has(entry) || Boolean(entry.turnId && endedTurnIds.has(entry.turnId));
      if (!isEnded) return entry;
      const keepWorkerApprovals = Boolean(entry.turnId && awaitingWorkerTurnIds.has(entry.turnId));
      return settleEndedTurnTraces(settleEndedTurnApprovals(entry, keepWorkerApprovals ? isWorkerApproval : undefined));
    })
    : entries;
  const projected = deferredActivityTurns
    ? settled.map((entry) => {
      if (entry.role !== "assistant" || !entry.turnId) return entry;
      const summary = deferredActivityTurns[entry.turnId];
      if (!summary) return entry;
      return { ...entry, deferredActivity: { turnId: entry.turnId, ...summary } };
    })
    : settled;

  return mergeHarnessHandoffEntries(projected);
}

/**
 * 用重新拉取的事件投影替换本地会话条目，但保留仍在流式输出的回合已收到的文本与思考内容：
 * 文本增量在回合结束前不落库，断线重连触发的重载若直接覆盖，已显示的内容会被清空。
 */
/** 统一实时推送与历史回放的子代理终态映射：partial/incomplete 优先于通用 ok=true，兼容旧事件缺省字段。 */
export function resolveSubagentStatus(payload: {
  ok?: unknown;
  status?: unknown;
  incomplete?: unknown;
}): "done" | "partial" | "error" | "interrupted" {
  if (payload.status === "cancelled") return "interrupted";
  if (payload.status === "failed") return "error";
  if (payload.status === "partial" || payload.incomplete === true) return "partial";
  if (payload.status === "completed") return "done";
  return Boolean(payload.ok) ? "done" : "error";
}

export function preserveStreamingTurns(current: ChatEntry[], reloaded: ChatEntry[]): ChatEntry[] {
  const streaming = new Map(
    current.flatMap((entry) => entry.role === "assistant" && entry.isStreaming && entry.turnId ? [[entry.turnId, entry] as const] : [])
  );
  if (streaming.size === 0) return reloaded;
  const retained = new Set<string>();
  const merged = reloaded.map((entry) => {
    const live = entry.turnId ? streaming.get(entry.turnId) : undefined;
    if (live) retained.add(live.turnId!);
    // 重载后仍是流式状态才沿用；回合已在断线期间结束时，以落库的完整内容为准。
    if (live && entry.role === "assistant" && entry.isStreaming) {
      return live;
    }
    return entry;
  });
  // 首轮增量尚未落库时，历史页里甚至还没有对应占位条目，不能把它丢掉或与下一条重复。
  const newestReloadedAt = reloaded.reduce((latest, entry) => {
    const timestamp = entry.createdAt ? Date.parse(entry.createdAt) : Number.NaN;
    return Number.isFinite(timestamp) ? Math.max(latest, timestamp) : latest;
  }, Number.NEGATIVE_INFINITY);
  for (const [turnId, live] of streaming) {
    const liveAt = live.createdAt ? Date.parse(live.createdAt) : Number.NaN;
    const stillNewest = !Number.isFinite(newestReloadedAt)
      || !Number.isFinite(liveAt)
      || liveAt >= newestReloadedAt;
    if (!retained.has(turnId) && stillNewest) merged.push(live);
  }
  return merged;
}
