/**
 * 个人助手话题前端单一权威路由与真实模型选择纯工具。
 * - 发送/排队/引导/停止并发送/重试：助手话题统一剥离旧 composer 与重试底座字段，交给后端权威路由决定。
 * - 模型选择：复用已配置真实供应商模型、共享连接与引擎原生清单，严禁自由文本或空厂商覆盖。
 */

import type {
  AssistantEngineSpec,
  HarnessInfo,
  ModelProvider,
  PublicAgentModelConnection,
} from "../types/contract";

const NATIVE_HARNESS = "creaone-native";

/** 剥离发往运行时的引擎/模型/厂商/来源字段（仅在个人助手话题下生效；普通项目会话原样返回）。 */
export function sanitizeOutgoingEngineFields<
  T extends {
    harnessId?: unknown;
    modelId?: unknown;
    providerId?: unknown;
    modelSource?: unknown;
  },
>(isAssistantTopic: boolean, input: T): T {
  if (!isAssistantTopic) return input;
  const next = { ...input };
  delete next.harnessId;
  delete next.modelId;
  delete next.providerId;
  delete next.modelSource;
  return next;
}

export interface AssistantModelChoice {
  value: string;
  label: string;
  group: string;
  spec: AssistantEngineSpec;
}

/** 将底座规格编码为下拉选项唯一值。 */
export function encodeAssistantEngineChoice(spec: AssistantEngineSpec): string {
  return `${spec.harnessId}::${spec.modelSource}::${spec.providerId}::${spec.modelId}`;
}

/** 比较两个底座规格是否指向同一执行路由。 */
export function isSameAssistantEngineSpec(
  a: AssistantEngineSpec | null | undefined,
  b: AssistantEngineSpec | null | undefined,
): boolean {
  if (!a || !b) return false;
  return (
    a.harnessId === b.harnessId &&
    (a.providerId || "") === (b.providerId || "") &&
    (a.modelId || "") === (b.modelId || "") &&
    (a.modelSource || "default") === (b.modelSource || "default")
  );
}

/** 为指定引擎构建真实可选模型清单（无自由文本、无空厂商共享连接）。 */
export function buildAssistantModelChoices(params: {
  harnessId: string;
  harnesses?: readonly HarnessInfo[];
  models?: readonly ModelProvider[];
  connections?: readonly PublicAgentModelConnection[];
}): AssistantModelChoice[] {
  const { harnessId, harnesses = [], models = [], connections = [] } = params;
  const choices: AssistantModelChoice[] = [];

  if (harnessId === NATIVE_HARNESS) {
    const defaultSpec: AssistantEngineSpec = {
      harnessId: NATIVE_HARNESS,
      providerId: "",
      modelId: "",
      modelSource: "default",
    };
    choices.push({
      value: encodeAssistantEngineChoice(defaultSpec),
      label: "跟随系统默认内置模型",
      group: "默认",
      spec: defaultSpec,
    });
    for (const provider of models) {
      if (!provider.id) continue;
      for (const rawModel of provider.models ?? []) {
        const modelId = rawModel.trim();
        if (!modelId) continue;
        const spec: AssistantEngineSpec = {
          harnessId: NATIVE_HARNESS,
          providerId: provider.id,
          modelId,
          modelSource: "native",
        };
        choices.push({
          value: encodeAssistantEngineChoice(spec),
          label: modelId,
          group: provider.name || provider.id,
          spec,
        });
      }
    }
    return choices;
  }

  const defaultSpec: AssistantEngineSpec = {
    harnessId,
    providerId: "",
    modelId: "",
    modelSource: "default",
  };
  choices.push({
    value: encodeAssistantEngineChoice(defaultSpec),
    label: "跟随引擎原生默认",
    group: "默认",
    spec: defaultSpec,
  });

  // CreaOne 共享连接：严格过滤有真实连接 ID、兼容目标引擎且非空模型的条目。
  for (const conn of connections) {
    if (!conn.id || !conn.supportedHarnesses?.includes(harnessId)) continue;
    const groupLabel = conn.automatic
      ? `CreaOne · ${conn.providerName}`
      : `CreaOne · ${conn.name} (${conn.providerName})`;
    for (const rawModel of conn.models ?? []) {
      const modelId = rawModel.trim();
      if (!modelId) continue;
      const spec: AssistantEngineSpec = {
        harnessId,
        providerId: conn.id,
        modelId,
        modelSource: "creaone",
      };
      choices.push({
        value: encodeAssistantEngineChoice(spec),
        label: modelId,
        group: groupLabel,
        spec,
      });
    }
  }

  const harnessInfo = harnesses.find((item) => item.id === harnessId);
  for (const opt of harnessInfo?.models ?? []) {
    if (!opt.id) continue;
    const spec: AssistantEngineSpec = {
      harnessId,
      providerId: "",
      modelId: opt.id,
      modelSource: "native",
    };
    choices.push({
      value: encodeAssistantEngineChoice(spec),
      label: opt.label || opt.id,
      group: `${harnessInfo?.name || harnessId} 原生模型`,
      spec,
    });
  }

  return choices;
}

/** 在已构建的模型选项中查找匹配当前底座的项。 */
export function findAssistantEngineChoice(
  choices: readonly AssistantModelChoice[],
  spec: AssistantEngineSpec | null | undefined,
): AssistantModelChoice | undefined {
  if (!spec) return choices[0];
  return choices.find((item) => isSameAssistantEngineSpec(item.spec, spec));
}

export interface AssistantSpecMeta {
  engineId: string;
  modelId: string;
  providerId: string;
  providerName: string;
  baseUrl?: string;
}

/** 解析底座规格的品牌图标元信息（仅用于视觉展示，不参与路由判断）。 */
export function resolveAssistantSpecMeta(
  spec: AssistantEngineSpec | null | undefined,
  params?: {
    harnesses?: readonly HarnessInfo[];
    models?: readonly ModelProvider[];
    connections?: readonly PublicAgentModelConnection[];
  },
): AssistantSpecMeta {
  const models = params?.models ?? [];
  const connections = params?.connections ?? [];
  const engineId = spec?.harnessId ?? NATIVE_HARNESS;
  const modelId = spec?.modelId ?? "";
  const providerId = spec?.providerId ?? "";
  if (engineId === NATIVE_HARNESS && providerId) {
    const prov = models.find((p) => p.id === providerId);
    return {
      engineId,
      modelId,
      providerId,
      providerName: prov?.name || providerId,
      baseUrl: prov?.baseUrl,
    };
  }
  if (spec?.modelSource === "creaone" && providerId) {
    const conn = connections.find((c) => c.id === providerId);
    return {
      engineId,
      modelId,
      providerId,
      providerName: conn ? (conn.automatic ? conn.providerName : conn.name) : providerId,
    };
  }
  return { engineId, modelId, providerId, providerName: "" };
}

/** 将底座规格格式化为可读文本（使用真实供应商/连接与引擎名）。 */
export function formatAssistantEngineDisplay(
  spec: AssistantEngineSpec | null | undefined,
  params?: {
    harnesses?: readonly HarnessInfo[];
    models?: readonly ModelProvider[];
    connections?: readonly PublicAgentModelConnection[];
  },
): string {
  if (!spec) return "未指定";
  const harnesses = params?.harnesses ?? [];
  const models = params?.models ?? [];
  const connections = params?.connections ?? [];
  const engineName =
    spec.harnessId === NATIVE_HARNESS
      ? "内置"
      : harnesses.find((h) => h.id === spec.harnessId)?.name || spec.harnessId;
  if (!spec.modelId && spec.modelSource === "default") {
    return `${engineName} · 默认模型`;
  }
  if (spec.harnessId === NATIVE_HARNESS) {
    const providerName = spec.providerId
      ? models.find((p) => p.id === spec.providerId)?.name || spec.providerId
      : "";
    return providerName
      ? `${spec.modelId || "默认模型"} · ${providerName}（内置）`
      : `${spec.modelId || "默认模型"} · 内置`;
  }
  if (spec.modelSource === "creaone" && spec.providerId) {
    const conn = connections.find((c) => c.id === spec.providerId);
    const connLabel = conn ? (conn.automatic ? conn.providerName : conn.name) : spec.providerId;
    return `${spec.modelId || "默认模型"} · ${connLabel} → ${engineName}`;
  }
  return spec.modelId ? `${spec.modelId} · ${engineName}` : `${engineName} · 默认模型`;
}
