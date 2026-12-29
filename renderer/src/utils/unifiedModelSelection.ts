/**
 * 编排、模板、重跑与普通对话共用的统一模型选择纯函数。
 * - 自动携带完整模型身份（harnessId / modelSource / sharedConnectionId / modelId / reasoning）。
 * - 同名模型跨厂商通过连接 ID 唯一编码，避免混淆。
 * - 严格保留旧节点明确来源；来源无法判断时提示用户选择，绝不猜测或覆盖原生配置。
 */

import { resolveInheritedModelPolicy } from "../../../common/model-binding-policy.ts";
import {
  normalizeReasoningForTarget,
  resolveSupportedReasoningLevels,
  type ExplicitReasoningLevelValue,
} from "../../../common/reasoning-capabilities.ts";
import type {
  AgentModelProtocol,
  HarnessId,
  HarnessInfo,
  ModelProvider,
  OrchestrationModelSource,
  PublicAgentModelConnection,
  ReasoningLevel,
  WorkflowFailureCategory,
} from "../types/contract";

export const NATIVE_HARNESS_ID = "creaone-native";

export interface UnifiedModelSelection {
  harnessId: HarnessId;
  modelSource: OrchestrationModelSource;
  sharedConnectionId?: string;
  modelId: string;
  reasoning?: ReasoningLevel;
}

export interface UnifiedModelOption {
  /** 编码后的唯一选项值（包含来源与连接 ID，避免跨厂商同名冲突）。 */
  value: string;
  label: string;
  group: string;
  source: "native" | "creaone";
  modelId: string;
  sharedConnectionId?: string;
  providerName?: string;
  connectionName?: string;
  protocol?: AgentModelProtocol;
  disabled?: boolean;
}

export interface UnifiedModelOptionGroup {
  id: "native" | "creaone";
  label: string;
  options: UnifiedModelOption[];
}

export interface UnifiedModelSelectionStatus {
  kind:
    | "ok"
    | "inherit_creaone"
    | "inherit_native"
    | "invalid_connection"
    | "model_not_allowed"
    | "ambiguous_source"
    | "native_unverified"
    | "opencode_blocked";
  message: string | null;
  tone: "ready" | "warning" | "error";
}

function isUnsupportedOpenCodeVersion(version?: string | null): boolean {
  if (!version) return false;
  const trimmed = version.trim().replace(/^v/iu, "");
  const major = Number.parseInt(trimmed.split(".")[0] ?? "", 10);
  if (!Number.isFinite(major)) return true;
  return major !== 1;
}

/** 将「来源 + 连接 ID + 模型 ID」编码为全局唯一选项值。 */
export function encodeUnifiedModelOptionValue(input: {
  source: "native" | "creaone";
  sharedConnectionId?: string;
  modelId: string;
}): string {
  if (input.source === "creaone") {
    return `creaone::${encodeURIComponent(input.sharedConnectionId ?? "")}::${encodeURIComponent(input.modelId)}`;
  }
  return `native::${encodeURIComponent(input.modelId)}`;
}

/** 将编码后的选项值还原为完整模型来源与连接身份。 */
export function decodeUnifiedModelOptionValue(
  value: string,
): { modelSource: "native" | "creaone"; sharedConnectionId?: string; modelId: string } | null {
  if (!value) return null;
  if (value.startsWith("creaone::")) {
    const rest = value.slice("creaone::".length);
    const sep = rest.indexOf("::");
    if (sep < 0) return null;
    const sharedConnectionId = decodeURIComponent(rest.slice(0, sep));
    const modelId = decodeURIComponent(rest.slice(sep + 2));
    if (!sharedConnectionId || !modelId) return null;
    return { modelSource: "creaone", sharedConnectionId, modelId };
  }
  if (value.startsWith("native::")) {
    const modelId = decodeURIComponent(value.slice("native::".length));
    return { modelSource: "native", sharedConnectionId: undefined, modelId };
  }
  return null;
}

/** 格式化连接对应的厂商/连接展示名（脱敏，仅名称）。 */
export function formatConnectionLabel(connection: Pick<PublicAgentModelConnection, "automatic" | "name" | "providerName">): string {
  if (connection.automatic) return connection.providerName;
  return connection.providerName && connection.name !== connection.providerName
    ? `${connection.name} (${connection.providerName})`
    : connection.name;
}

/** 筛选目标引擎真正支持的共享连接（不支持共享的引擎返回空数组）。 */
export function compatibleSharedConnections(
  harnessId: HarnessId,
  connections: readonly PublicAgentModelConnection[],
): PublicAgentModelConnection[] {
  if (!harnessId || harnessId === NATIVE_HARNESS_ID) return [];
  return connections.filter(
    (conn) => Boolean(conn.id) && conn.supportedHarnesses?.includes(harnessId),
  );
}

/**
 * 构建与普通项目对话一致的分层模型选择组：
 * - 分组 1：Agent 默认／原生配置
 * - 分组 2：CreaOne 模型（仅列出目标引擎实际支持的共享连接）
 */
export function buildUnifiedModelOptionGroups(params: {
  harnessId: HarnessId;
  harnesses: readonly HarnessInfo[];
  models: readonly ModelProvider[];
  connections: readonly PublicAgentModelConnection[];
  /** 可选当前已绑定模型 ID（隐藏模型仍保留回显，不破坏已绑定任务）。 */
  selectedModelId?: string;
  selectedSharedConnectionId?: string;
}): UnifiedModelOptionGroup[] {
  const { harnessId, harnesses, models, connections, selectedModelId, selectedSharedConnectionId } = params;
  const harnessInfo = harnesses.find((item) => item.id === harnessId);

  if (harnessId === NATIVE_HARNESS_ID) {
    const nativeOptions: UnifiedModelOption[] = [
      {
        value: encodeUnifiedModelOptionValue({ source: "native", modelId: "" }),
        label: "跟随系统默认内置模型",
        group: "内置默认",
        source: "native",
        modelId: "",
      },
    ];
    for (const provider of models) {
      const hiddenSet = new Set(provider.hiddenModels ?? []);
      for (const rawModel of provider.models ?? []) {
        const modelId = rawModel.trim();
        if (!modelId) continue;
        if (hiddenSet.has(modelId) && modelId !== selectedModelId) continue;
        nativeOptions.push({
          value: encodeUnifiedModelOptionValue({ source: "native", modelId }),
          label: `${modelId} · ${provider.name || provider.id}`,
          group: provider.name || provider.id,
          source: "native",
          modelId,
          providerName: provider.name || provider.id,
        });
      }
    }
    return [{ id: "native", label: "CreaOne 内置模型", options: nativeOptions }];
  }

  const nativeGroupOptions: UnifiedModelOption[] = [
    {
      value: encodeUnifiedModelOptionValue({ source: "native", modelId: "" }),
      label: harnessInfo?.defaultModel
        ? `跟随 Agent 默认（当前：${harnessInfo.defaultModel}）`
        : "跟随 Agent 默认（原生配置）",
      group: "Agent 默认／原生配置",
      source: "native",
      modelId: "",
    },
  ];
  for (const model of harnessInfo?.models ?? []) {
    if (!model.id) continue;
    const baseLabel = model.label && model.label !== model.id
      ? `${model.label} (${model.id})`
      : model.id;
    nativeGroupOptions.push({
      value: encodeUnifiedModelOptionValue({ source: "native", modelId: model.id }),
      label: model.isDefault ? `${baseLabel} · 默认` : baseLabel,
      group: "Agent 默认／原生配置",
      source: "native",
      modelId: model.id,
    });
  }

  const groups: UnifiedModelOptionGroup[] = [
    { id: "native", label: "Agent 默认／原生配置", options: nativeGroupOptions },
  ];

  const shared = compatibleSharedConnections(harnessId, connections);
  const openCodeBlocked = harnessId === "opencode" && isUnsupportedOpenCodeVersion(harnessInfo?.version);
  if (shared.length > 0) {
    const creaoneOptions: UnifiedModelOption[] = [];
    for (const conn of shared) {
      const connLabel = formatConnectionLabel(conn);
      const bridgeNote = conn.upstreamProtocol && conn.upstreamProtocol !== conn.protocol ? " · 协议转换" : "";
      const hiddenSet = new Set(conn.hiddenModels ?? []);
      for (const rawModel of conn.models ?? []) {
        const modelId = rawModel.trim();
        if (!modelId) continue;
        const isCurrent = conn.id === selectedSharedConnectionId && modelId === selectedModelId;
        if (hiddenSet.has(modelId) && !isCurrent) continue;
        creaoneOptions.push({
          value: encodeUnifiedModelOptionValue({
            source: "creaone",
            sharedConnectionId: conn.id,
            modelId,
          }),
          label: `${modelId} · ${connLabel}${bridgeNote}`,
          group: `CreaOne · ${connLabel}`,
          source: "creaone",
          modelId,
          sharedConnectionId: conn.id,
          providerName: conn.providerName,
          connectionName: conn.name,
          protocol: conn.protocol,
          disabled: openCodeBlocked,
        });
      }
    }
    if (creaoneOptions.length > 0) {
      groups.push({ id: "creaone", label: "CreaOne 模型", options: creaoneOptions });
    }
  }

  return groups;
}

function evaluateUnifiedPolicy(
  selection: UnifiedModelSelection,
  harnesses: readonly HarnessInfo[],
  connections: readonly PublicAgentModelConnection[],
) {
  const harnessInfo = harnesses.find((item) => item.id === selection.harnessId);
  const compatible = compatibleSharedConnections(selection.harnessId, connections);
  return {
    harnessInfo,
    compatible,
    decision: resolveInheritedModelPolicy({
      harnessId: selection.harnessId,
      modelSource: selection.modelSource,
      sharedConnectionId: selection.sharedConnectionId,
      modelId: selection.modelId,
      harnessDefaultSharedConnectionId: harnessInfo?.sharedConnectionId,
      harnessDefaultSharedModelId: harnessInfo?.sharedModelId,
      harnessDefaultModel: harnessInfo?.defaultModel,
      nativeModelIds: harnessInfo?.models?.map((m) => m.id),
      compatibleConnections: compatible.map((c) => ({ id: c.id, models: c.models })),
    }),
  };
}

/** 计算当前选择在分组列表中对应的编码 value（歧义或无法匹配时返回空串，由状态条明确阻断提示）。 */
export function resolveCurrentUnifiedOptionValue(
  selection: UnifiedModelSelection,
  groups: readonly UnifiedModelOptionGroup[],
  harnesses: readonly HarnessInfo[],
  connections: readonly PublicAgentModelConnection[],
): string {
  const { compatible, decision } = evaluateUnifiedPolicy(selection, harnesses, connections);
  if (decision.kind === "ambiguous" || decision.kind === "missing_connection") {
    return "";
  }
  if (decision.kind === "creaone") {
    const connExists = compatible.some(
      (conn) => conn.id === decision.connectionId && conn.models.includes(decision.modelId),
    );
    if (!connExists) return "";
    const candidate = encodeUnifiedModelOptionValue({
      source: "creaone",
      sharedConnectionId: decision.connectionId,
      modelId: decision.modelId,
    });
    return groups.some((g) => g.options.some((o) => o.value === candidate)) ? candidate : "";
  }
  const candidate = encodeUnifiedModelOptionValue({
    source: "native",
    modelId: selection.modelId || "",
  });
  return groups.some((g) => g.options.some((o) => o.value === candidate)) ? candidate : "";
}

/** 检测当前选择是否存在连接失效、模型不在列表、来源歧义或原生待验证等情况。 */
export function inspectUnifiedModelSelection(
  selection: UnifiedModelSelection,
  harnesses: readonly HarnessInfo[],
  connections: readonly PublicAgentModelConnection[],
): UnifiedModelSelectionStatus {
  if (selection.harnessId === NATIVE_HARNESS_ID) {
    return { kind: "ok", message: null, tone: "ready" };
  }

  const { harnessInfo, compatible, decision } = evaluateUnifiedPolicy(selection, harnesses, connections);
  if (
    selection.harnessId === "opencode" &&
    (selection.modelSource === "creaone" || decision.kind === "creaone") &&
    isUnsupportedOpenCodeVersion(harnessInfo?.version)
  ) {
    return {
      kind: "opencode_blocked",
      message: "OpenCode 当前版本不受共享模型支持（仅开放 1.x），请切换到原生配置或更换兼容引擎",
      tone: "error",
    };
  }

  if (decision.kind === "missing_connection") {
    return {
      kind: "invalid_connection",
      message: decision.reason,
      tone: "error",
    };
  }

  if (decision.kind === "ambiguous") {
    return {
      kind: "ambiguous_source",
      message: decision.reason,
      tone: "error",
    };
  }

  if (decision.kind === "creaone") {
    const conn = compatible.find((item) => item.id === decision.connectionId);
    if (!conn) {
      return {
        kind: "invalid_connection",
        message: decision.fromInherit
          ? "旧配置继承的引擎默认共享连接已失效，请重新选择模型"
          : "所选 CreaOne 模型连接已删除或与当前引擎协议不兼容，请重新选择",
        tone: "error",
      };
    }
    if (!decision.modelId || !conn.models.includes(decision.modelId)) {
      return {
        kind: "model_not_allowed",
        message: `模型「${decision.modelId || "未指定"}」不在连接「${formatConnectionLabel(conn)}」已启用的模型列表中`,
        tone: "error",
      };
    }
    if (decision.fromInherit) {
      return {
        kind: "inherit_creaone",
        message: `旧配置继承引擎默认：CreaOne · ${formatConnectionLabel(conn)} / ${decision.modelId}`,
        tone: "warning",
      };
    }
    return { kind: "ok", message: null, tone: "ready" };
  }

  if (selection.modelSource === "inherit" && !selection.modelId) {
    return {
      kind: "inherit_native",
      message: "将使用 Agent 原生默认配置（待验证）",
      tone: "warning",
    };
  }

  return {
    kind: "native_unverified",
    message: selection.modelId
      ? `原生模型「${selection.modelId}」待验证：引擎已认证不代表原生渠道支持该模型`
      : "将使用 Agent 原生默认配置（具体模型待验证）",
    tone: "warning",
  };
}

/** 根据「引擎 + 模型来源 + 连接 + 模型」计算可用的显式思考等级。 */
export function resolveUnifiedReasoningLevels(
  selection: UnifiedModelSelection,
  harnesses: readonly HarnessInfo[],
  models: readonly ModelProvider[],
  connections: readonly PublicAgentModelConnection[],
): ExplicitReasoningLevelValue[] {
  const harnessInfo = harnesses.find((item) => item.id === selection.harnessId);
  const conn = selection.modelSource === "creaone" && selection.sharedConnectionId
    ? connections.find((item) => item.id === selection.sharedConnectionId)
    : undefined;
  const nativeProvider = selection.harnessId === NATIVE_HARNESS_ID
    ? models.find((provider) => provider.models.includes(selection.modelId))
    : undefined;

  return resolveSupportedReasoningLevels({
    harnessId: selection.harnessId,
    modelSource: selection.modelSource === "creaone" ? "creaone" : "native",
    modelId: selection.modelId,
    providerApiType: nativeProvider?.apiType,
    configuredReasoningLevels: nativeProvider?.reasoningModels?.[selection.modelId]?.levels,
    sharedProtocol: conn?.protocol,
    sharedUpstreamProtocol: conn?.upstreamProtocol,
    harnessModels: harnessInfo?.models,
    harnessDefaultModel: harnessInfo?.defaultModel,
  });
}

/** 切换引擎或模型后，将不兼容的思考等级自动收敛为 auto。 */
export function sanitizeUnifiedSelection(
  next: UnifiedModelSelection,
  harnesses: readonly HarnessInfo[],
  models: readonly ModelProvider[],
  connections: readonly PublicAgentModelConnection[],
): UnifiedModelSelection {
  const supported = resolveUnifiedReasoningLevels(next, harnesses, models, connections);
  const normalizedReasoning = normalizeReasoningForTarget(next.reasoning, supported);
  const normalizedConnectionId = next.modelSource === "creaone" && next.sharedConnectionId
    ? next.sharedConnectionId
    : undefined;
  return {
    harnessId: next.harnessId,
    modelSource: next.harnessId === NATIVE_HARNESS_ID ? "native" : next.modelSource,
    ...(normalizedConnectionId ? { sharedConnectionId: normalizedConnectionId } : {}),
    modelId: next.modelId,
    ...(normalizedReasoning && normalizedReasoning !== "auto" ? { reasoning: normalizedReasoning } : {}),
  };
}

/** 脱敏展示运行记录/节点上的真实路由标签（不含密钥或 token）。 */
export function formatWorkflowRouteBadge(
  input: {
    harnessId?: string;
    modelId?: string;
    modelSource?: "native" | "creaone" | "inherit";
    sharedConnectionId?: string;
    providerName?: string;
    connectionName?: string;
  },
  connections: readonly PublicAgentModelConnection[] = [],
): string {
  if (input.harnessId === NATIVE_HARNESS_ID) return "内置模型";
  if (input.modelSource === "creaone") {
    const conn = input.sharedConnectionId
      ? connections.find((item) => item.id === input.sharedConnectionId)
      : undefined;
    const vendor = input.providerName
      || (conn ? formatConnectionLabel(conn) : undefined)
      || input.connectionName
      || (input.sharedConnectionId ? input.sharedConnectionId.replace(/^automatic:[^:]+:/u, "") : "共享连接");
    return `CreaOne · ${vendor}`;
  }
  return "原生配置";
}

/** 将失败分类映射为用户可读的修复提示标题。 */
export function formatWorkflowFailureBanner(category?: WorkflowFailureCategory): {
  title: string;
  hint: string;
} | null {
  switch (category) {
    case "model_mismatch":
      return {
        title: "模型与当前请求渠道不匹配（HTTP 400）",
        hint: "请在下方模型选择器中从「CreaOne 模型」或「Agent 默认／原生配置」重新选择正确的厂商模型后重跑本阶段。",
      };
    case "auth":
      return {
        title: "鉴权失败（HTTP 401/403）",
        hint: "请检查所选 CreaOne 供应商的 API Key 或 Agent 原生登录态，或切换到其他可用连接后重跑。",
      };
    case "connection_missing":
      return {
        title: "模型连接已删除或不存在",
        hint: "原连接不可用，请在下方选择新的 CreaOne 模型或 Agent 原生配置后重跑。",
      };
    case "protocol_incompatible":
      return {
        title: "模型连接协议不兼容",
        hint: "当前引擎不支持所选连接的协议，请更换兼容连接或执行引擎后重跑。",
      };
    case "route_changed":
      return {
        title: "模型连接配置已变更，运行已暂停",
        hint: "为防止误请求变更后的地址/协议，请重新确认或选择下方模型路由后再重跑本阶段。",
      };
    default:
      return null;
  }
}
