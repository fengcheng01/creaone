import type {
  AgentModelProtocol,
  ApiType,
  ExplicitReasoningLevel,
  HarnessId,
  HarnessModelOption,
  ReasoningLevel
} from "../types/contract.ts";
import {
  normalizeReasoningForTarget,
  resolveSupportedReasoningLevels
} from "../../../common/reasoning-capabilities.ts";

/** 输入框触发器短文案 */
export const REASONING_LABELS: Record<ReasoningLevel, string> = {
  auto: "自动",
  low: "低",
  medium: "中",
  high: "高"
};

/** 菜单选项完整文案 */
export const REASONING_OPTION_LABELS: Record<ReasoningLevel, string> = {
  auto: "自动（跟随模型）",
  low: "低",
  medium: "中",
  high: "高"
};

export type StoredReasoningValue = ReasoningLevel | Record<string, ReasoningLevel>;
export type StoredReasoningMap = Record<string, StoredReasoningValue>;

const VALID_LEVELS = new Set<ReasoningLevel>(["auto", "low", "medium", "high"]);

function normalizeStoredLevel(value: unknown): ReasoningLevel {
  return typeof value === "string" && VALID_LEVELS.has(value as ReasoningLevel)
    ? (value as ReasoningLevel)
    : "auto";
}

/** 解析 localStorage 中保存的思考等级映射，兼容旧版 `Record<sessionId, ReasoningLevel>`。 */
export function parseStoredReasoningMap(raw: string | null): StoredReasoningMap {
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const result: StoredReasoningMap = {};
    for (const [sessionId, entry] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof entry === "string") {
        result[sessionId] = normalizeStoredLevel(entry);
      } else if (entry && typeof entry === "object" && !Array.isArray(entry)) {
        const byHarness: Record<string, ReasoningLevel> = {};
        for (const [harnessId, level] of Object.entries(entry as Record<string, unknown>)) {
          byHarness[harnessId] = normalizeStoredLevel(level);
        }
        result[sessionId] = byHarness;
      }
    }
    return result;
  } catch {
    return {};
  }
}

/** 按「会话 + Agent」读取记忆的思考等级；兼容旧版单层记录。 */
export function readStoredSessionReasoning(
  map: StoredReasoningMap,
  sessionId: string,
  harnessId: HarnessId
): ReasoningLevel {
  const entry = map[sessionId];
  if (!entry) return "auto";
  if (typeof entry === "string") return normalizeStoredLevel(entry);
  return normalizeStoredLevel(entry[harnessId]);
}

/** 按「会话 + Agent」写入思考等级，保留同会话其他 Agent 各自的记忆值。 */
export function writeStoredSessionReasoning(
  map: StoredReasoningMap,
  sessionId: string,
  harnessId: HarnessId,
  level: ReasoningLevel
): StoredReasoningMap {
  const existing = map[sessionId];
  const nextByHarness: Record<string, ReasoningLevel> =
    existing && typeof existing === "object"
      ? { ...existing }
      : existing
        ? { [harnessId]: normalizeStoredLevel(existing) }
        : {};
  nextByHarness[harnessId] = normalizeStoredLevel(level);
  return { ...map, [sessionId]: nextByHarness };
}

/** 新建会话后，把草稿键 `"__new_session__"` 下记录的思考等级迁移到真实会话 ID。 */
export function migrateDraftSessionReasoning(
  map: StoredReasoningMap,
  newSessionId: string,
  draftKey = "__new_session__"
): StoredReasoningMap {
  const draft = map[draftKey];
  if (!draft) return map;
  const next: StoredReasoningMap = { ...map, [newSessionId]: draft };
  delete next[draftKey];
  return next;
}

export interface ComposerReasoningInput {
  harnessId: HarnessId;
  modelSource?: "default" | "native" | "creaone";
  modelId?: string;
  providerApiType?: ApiType;
  configuredReasoningLevels?: readonly ExplicitReasoningLevel[];
  sharedProtocol?: AgentModelProtocol;
  sharedUpstreamProtocol?: AgentModelProtocol;
  harnessModels?: readonly HarnessModelOption[];
  harnessDefaultModel?: string;
  requestedLevel?: ReasoningLevel;
}

export interface ComposerReasoningState {
  supportedLevels: ExplicitReasoningLevel[];
  visible: boolean;
  effectiveLevel: ReasoningLevel;
}

/** 计算当前聊天输入框的思考等级可见性、可选档位与校验后的实际值。 */
export function resolveComposerReasoningState(input: ComposerReasoningInput): ComposerReasoningState {
  const supportedLevels = resolveSupportedReasoningLevels(input);
  const effectiveLevel = normalizeReasoningForTarget(input.requestedLevel, supportedLevels);
  return {
    supportedLevels,
    visible: supportedLevels.length > 0,
    effectiveLevel
  };
}
