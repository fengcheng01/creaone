/**
 * 普通聊天「自主协同」三态开关与配置的纯逻辑工具
 * 无 DOM / React 依赖，供 ChatStage、设置页与 Node 单元测试共用
 */

import type {
  AutonomousCollaborationConfig,
  AutonomousHarnessPolicy,
  CollaborationMode,
  HarnessInfo
} from "../types/contract.ts";

/** 输入框按会话记忆最近一次选择的模式；新会话回到设置中的默认模式。 */
export const COLLABORATION_MODE_STORAGE_KEY = "creaone.collaborationMode.v1";

/** 与运行时 DEFAULT_AUTONOMOUS_COLLABORATION_CONFIG 保持一致（契约同步测试校验）。 */
export const DEFAULT_AUTONOMOUS_COLLABORATION_CONFIG: AutonomousCollaborationConfig = {
  defaultMode: "auto",
  harnessPolicy: "auto_all",
  enabledHarnesses: [],
  maxConcurrency: 4,
  preferWorktreeForWrites: true
};

export const AUTONOMOUS_CONCURRENCY_OPTIONS = [1, 2, 3, 4] as const;
/** 与运行时 enabledHarnesses 的长度上限一致。 */
export const MAX_AUTONOMOUS_HARNESSES = 16;

export type CollaborationModeTone = "auto" | "single" | "parallel";

export interface CollaborationModeOption {
  id: CollaborationMode;
  label: string;
  shortLabel: string;
  tone: CollaborationModeTone;
  description: string;
}

export const COLLABORATION_MODE_OPTIONS: readonly CollaborationModeOption[] = [
  {
    id: "auto",
    label: "自动",
    shortLabel: "自动",
    tone: "auto",
    description: "由主 Agent 判断：简单任务直接完成，只有可独立拆解的部分才并行派单。"
  },
  {
    id: "single",
    label: "单 Agent",
    shortLabel: "单 Agent",
    tone: "single",
    description: "禁止 CreaOne 自动派出 Worker 与内置子代理（第三方引擎内部自带能力受引擎本身限制）。"
  },
  {
    id: "parallel",
    label: "优先并行",
    shortLabel: "并行",
    tone: "parallel",
    description: "存在可独立拆解的子任务时，优先并发派出 2–4 个 Worker。"
  }
];

type PreferenceStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

export function isCollaborationMode(value: unknown): value is CollaborationMode {
  return value === "auto" || value === "single" || value === "parallel";
}

/** 读取各会话记住的模式；损坏或过期的记录按空处理。 */
export function readCollaborationModes(storage: PreferenceStorage = localStorage): Record<string, CollaborationMode> {
  try {
    const parsed = JSON.parse(storage.getItem(COLLABORATION_MODE_STORAGE_KEY) ?? "{}") as unknown;
    const result: Record<string, CollaborationMode> = {};
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      for (const [sessionId, mode] of Object.entries(parsed as Record<string, unknown>)) {
        if (sessionId && isCollaborationMode(mode)) result[sessionId] = mode;
      }
    }
    return result;
  } catch {
    return {};
  }
}

/** 记住某会话的选择；传入 undefined 表示清除记忆，回到跟随设置默认值。 */
export function rememberCollaborationMode(
  storage: PreferenceStorage = localStorage,
  sessionId: string,
  mode: CollaborationMode | undefined
): void {
  try {
    const next = readCollaborationModes(storage);
    if (mode) next[sessionId] = mode;
    else delete next[sessionId];
    storage.setItem(COLLABORATION_MODE_STORAGE_KEY, JSON.stringify(next));
  } catch {
    // 存储不可用时只影响下一次打开的默认值，不影响本次发送。
  }
}

/** 输入框实际生效的模式：本会话记住的选择优先，其次设置中的默认模式。 */
export function resolveComposerCollaborationMode(
  remembered: CollaborationMode | undefined,
  configuredDefault: CollaborationMode | undefined
): CollaborationMode {
  return remembered ?? configuredDefault ?? "auto";
}

export function resolveCollaborationModeMeta(mode: CollaborationMode | undefined): CollaborationModeOption {
  return COLLABORATION_MODE_OPTIONS.find((option) => option.id === mode) ?? COLLABORATION_MODE_OPTIONS[0];
}

export function isAutonomousHarnessPolicy(value: unknown): value is AutonomousHarnessPolicy {
  return value === "auto_all" || value === "manual";
}

/** 规范化补全自主协同配置（缺失或非法字段按默认值兜底）。 */
export function normalizeAutonomousConfig(
  raw?: Partial<AutonomousCollaborationConfig> | null
): AutonomousCollaborationConfig {
  const base = DEFAULT_AUTONOMOUS_COLLABORATION_CONFIG;
  const maxConcurrency = raw?.maxConcurrency;
  const enabledHarnesses = Array.isArray(raw?.enabledHarnesses)
    ? raw.enabledHarnesses.filter((id): id is string => typeof id === "string" && id.trim().length > 0).slice(0, MAX_AUTONOMOUS_HARNESSES)
    : [];
  return {
    defaultMode: isCollaborationMode(raw?.defaultMode) ? raw.defaultMode : base.defaultMode,
    harnessPolicy: isAutonomousHarnessPolicy(raw?.harnessPolicy) ? raw.harnessPolicy : base.harnessPolicy,
    enabledHarnesses,
    maxConcurrency: typeof maxConcurrency === "number" && Number.isInteger(maxConcurrency) && maxConcurrency >= 1 && maxConcurrency <= 4
      ? maxConcurrency
      : base.maxConcurrency,
    preferWorktreeForWrites:
      typeof raw?.preferWorktreeForWrites === "boolean" ? raw.preferWorktreeForWrites : base.preferWorktreeForWrites
  };
}

/** 手动引擎池允许全部取消勾选；重复勾选保持原顺序，达到上限时忽略新增。 */
export function toggleEnabledHarness(
  current: readonly string[],
  harnessId: string,
  enabled: boolean
): string[] {
  if (!enabled) return current.filter((id) => id !== harnessId);
  if (current.includes(harnessId) || current.length >= MAX_AUTONOMOUS_HARNESSES) return [...current];
  return [...current, harnessId];
}

/** 引擎已就绪：程序可用且已通过认证。 */
export function isHarnessReadyForAutonomous(info?: HarnessInfo): boolean {
  return Boolean(info?.available && info?.authenticated);
}

/** 能承担写入型 Worker：写入工具经 CreaOne 审批且引擎未声明不承担写入。 */
export function harnessCanWriteWorker(info?: HarnessInfo): boolean {
  const capabilities = info?.capabilities;
  return Boolean(capabilities && capabilities.writesBypassApproval !== true && capabilities.supportsWriteWorker !== false);
}

export interface AutonomousPoolSummary {
  text: string;
  /** 过滤后没有任何可派单引擎：运行时会自动降级为单 Agent。 */
  empty: boolean;
}

/** 引擎池的当前状态说明；空列表绝不反向启用全部引擎。 */
export function describeAutonomousPool(
  config: Pick<AutonomousCollaborationConfig, "harnessPolicy" | "enabledHarnesses">,
  harnesses: readonly HarnessInfo[]
): AutonomousPoolSummary {
  if (config.harnessPolicy === "manual") {
    if (!config.enabledHarnesses.length) {
      return { text: "未选择任何引擎，自主协同将自动降级为单 Agent", empty: true };
    }
    const ready = config.enabledHarnesses.filter((id) =>
      isHarnessReadyForAutonomous(harnesses.find((info) => info.id === id)));
    if (!ready.length) {
      return { text: `已选 ${config.enabledHarnesses.length} 个引擎，但当前都未就绪，将降级为单 Agent`, empty: true };
    }
    return {
      text: `手动选择 ${config.enabledHarnesses.length} 个引擎，其中 ${ready.length} 个已就绪`,
      empty: false
    };
  }
  const ready = harnesses.filter(isHarnessReadyForAutonomous).length;
  return { text: `自动使用全部已就绪引擎，当前 ${ready} 个可用`, empty: ready === 0 };
}
