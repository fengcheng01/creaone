import type {
  ModelCheckClient,
  ModelCheckOutcome,
  ModelCheckPhase,
  ModelCheckPhaseResult,
  ModelCheckReport,
  ModelCheckTarget,
  ModelCheckVerdict,
  ModelProvider,
  PublicAgentModelConnection,
  UtilityModelTarget,
  VisionCheckReport,
  VisionCheckStatus,
  VisionSupportResolution
} from "../types/contract";

export const modelCheckPhaseLabels: Record<ModelCheckPhase, string> = {
  reachable: "连接可达",
  streaming: "流式有效",
  toolCalling: "工具调用有效"
};

/** 与运行时 endpointLabel 一致：去掉查询串、片段与凭证的接口地址。 */
export function modelCheckEndpoint(url: string): string {
  try {
    const parsed = new URL(url);
    return parsed.origin === "null" ? "(无法识别的地址)" : parsed.origin + parsed.pathname.replace(/\/+$/, "");
  } catch {
    return "(无效地址)";
  }
}

/** 结果只对这一份身份有效：连接、协议、模型与地址任一不同都不能沿用。 */
export function modelCheckKey(target: ModelCheckTarget): string {
  return JSON.stringify([
    target.kind, target.id, target.protocol, target.upstreamProtocol ?? "", target.modelId, target.endpoint
  ]);
}

export function providerCheckTarget(
  provider: Pick<ModelProvider, "id" | "apiType" | "baseUrl">,
  modelId: string
): ModelCheckTarget {
  return {
    kind: "provider",
    id: provider.id,
    protocol: provider.apiType === "anthropic" ? "anthropic-messages" : "openai-chat-completions",
    modelId,
    endpoint: modelCheckEndpoint(provider.baseUrl)
  };
}

export function connectionCheckTarget(
  connection: Pick<PublicAgentModelConnection, "id" | "protocol" | "upstreamProtocol" | "baseUrl">,
  modelId: string
): ModelCheckTarget {
  return {
    kind: "agent_connection",
    id: connection.id,
    protocol: connection.protocol,
    ...(connection.upstreamProtocol && connection.upstreamProtocol !== connection.protocol
      ? { upstreamProtocol: connection.upstreamProtocol }
      : {}),
    modelId,
    endpoint: modelCheckEndpoint(connection.baseUrl)
  };
}

/** 三个阶段是否全部通过；否则给出第一个没有通过的阶段。 */
export function modelCheckSummary(
  report: ModelCheckOutcome
): { passed: true } | { passed: false; phase: ModelCheckPhase; result: ModelCheckPhaseResult } {
  const failed = (Object.keys(modelCheckPhaseLabels) as ModelCheckPhase[])
    .find(phase => report.phases?.[phase]?.verdict !== "passed");
  return failed ? { passed: false, phase: failed, result: report.phases[failed] } : { passed: true };
}

/** 运行时返回的结果必须带完整的阶段与身份，否则丢弃，不落到任何选择上。 */
export function isModelCheckReport(value: unknown): value is ModelCheckReport {
  if (!value || typeof value !== "object") return false;
  const report = value as Partial<ModelCheckReport>;
  const target = report.target;
  if (!target || typeof target !== "object" || !report.phases || !Array.isArray(report.clients)) return false;
  if (![target.kind, target.id, target.protocol, target.modelId, target.endpoint]
    .every(item => typeof item === "string" && item.length > 0)) return false;
  const verdicts: ModelCheckVerdict[] = ["passed", "failed", "skipped"];
  return (Object.keys(modelCheckPhaseLabels) as ModelCheckPhase[])
    .every(phase => verdicts.includes(report.phases![phase]?.verdict));
}

/**
 * 把一次测试结果并入列表。结果只落在它自己的身份上，且必须与发出请求时的身份一致：
 * 切换了连接或模型之后才回来的旧结果不会盖到新的选择上，身份对不上的结果直接丢弃。
 * 返回新的列表；没有变化时返回原列表。
 */
export function recordModelCheck(
  results: Record<string, ModelCheckReport>,
  requestedKey: string,
  report: unknown
): Record<string, ModelCheckReport> {
  if (!isModelCheckReport(report)) return results;
  const key = modelCheckKey(report.target);
  if (key !== requestedKey) return results;
  return results[key] === report ? results : { ...results, [key]: report };
}

const verdictLabels: Record<ModelCheckVerdict, string> = { passed: "通过", failed: "未通过", skipped: "未测" };

/** 客户端未登记时（例如还没添加 OMP）使用固定名称。 */
const clientNames: Record<string, string> = {
  "claude-code": "Claude Code",
  codex: "Codex",
  pi: "Pi",
  "mimo-code": "MiMo Code",
  opencode: "OpenCode",
  omp: "Oh My Pi",
  "deepseek-harness": "DeepSeek Harness"
};

export interface ModelCheckPhaseView {
  phase: ModelCheckPhase;
  verdict: ModelCheckVerdict;
  /** 例如「连接可达 · 通过 (120ms)」。 */
  title: string;
  error?: string;
}

export interface ModelCheckClientView {
  harness: string;
  name: string;
  status: ModelCheckClient["status"];
  /** 「未验证」：这条链路可供它使用，但它本身没测；「不经这条链路」：当前版本不使用。 */
  label: string;
}

export function modelCheckViews(report: ModelCheckReport): { phases: ModelCheckPhaseView[]; clients: ModelCheckClientView[] } {
  const phases = (Object.keys(modelCheckPhaseLabels) as ModelCheckPhase[]).map(phase => {
    const result = report.phases[phase];
    const latency = result.verdict === "passed" && typeof result.latencyMs === "number" ? ` (${result.latencyMs}ms)` : "";
    return {
      phase,
      verdict: result.verdict,
      title: `${modelCheckPhaseLabels[phase]} · ${verdictLabels[result.verdict]}${latency}`,
      ...(result.error ? { error: result.error.message } : {})
    };
  });
  const clients = report.clients.map(client => ({
    harness: client.harness,
    name: clientNames[client.harness] ?? client.harness,
    status: client.status,
    label: client.status === "unverified" ? "未验证" : "不经这条链路"
  }));
  return { phases, clients };
}

const VALID_VISION_CHECK_STATUSES: ReadonlySet<VisionCheckStatus> = new Set([
  "supported",
  "unsupported",
  "unknown",
  "unverified_protocol",
  "auth_failed",
  "rate_limited",
  "model_not_found",
  "timeout",
  "network_error",
  "server_error",
  "invalid_response",
]);

/** 校验视觉检测报告结构与目标身份，避免不完整或伪造结果写入界面状态。 */
export function isVisionCheckReport(value: unknown): value is VisionCheckReport {
  if (!value || typeof value !== "object") return false;
  const report = value as Partial<VisionCheckReport>;
  const target = report.target;
  if (!target || typeof target !== "object") return false;
  if (![target.kind, target.id, target.protocol, target.modelId, target.endpoint]
    .every(item => typeof item === "string" && item.length > 0)) return false;
  if (!report.status || !VALID_VISION_CHECK_STATUSES.has(report.status)) return false;
  if (report.support !== "supported" && report.support !== "unsupported" && report.support !== "unknown") return false;
  return typeof report.message === "string" && typeof report.persisted === "boolean";
}

/** 视觉测试结果严格按目标身份对齐：切换模型或连接后迟到的旧结果会被丢弃。 */
export function recordVisionCheck(
  results: Record<string, VisionCheckReport>,
  requestedKey: string,
  report: unknown
): Record<string, VisionCheckReport> {
  if (!isVisionCheckReport(report)) return results;
  const key = modelCheckKey(report.target);
  if (key !== requestedKey) return results;
  return results[key] === report ? results : { ...results, [key]: report };
}

/** 全局辅助模型检测身份键：同时覆盖供应商、连接与模型，切换任一项都会得到不同键。 */
export function utilityTargetCheckKey(target: UtilityModelTarget): string {
  return JSON.stringify([target.providerId, target.connectionId ?? "", target.modelId]);
}

/** 校验检测报告目标是否与发起测试的辅助模型目标严格一致。 */
export function matchesUtilityCheckTarget(
  target: UtilityModelTarget,
  reportTarget: ModelCheckTarget
): boolean {
  if (reportTarget.modelId !== target.modelId) return false;
  if (target.connectionId) {
    return reportTarget.kind === "agent_connection" && reportTarget.id === target.connectionId;
  }
  return reportTarget.kind === "provider" && reportTarget.id === target.providerId;
}

/** 记录辅助模型连接测试结果：若当前选中项已切换或返回身份不匹配，直接丢弃旧结果。 */
export function recordUtilityModelCheck(
  results: Record<string, ModelCheckReport>,
  requestedTarget: UtilityModelTarget,
  currentKey: string,
  report: unknown
): Record<string, ModelCheckReport> {
  if (!isModelCheckReport(report)) return results;
  const requestedKey = utilityTargetCheckKey(requestedTarget);
  if (requestedKey !== currentKey) return results;
  if (!matchesUtilityCheckTarget(requestedTarget, report.target)) return results;
  return results[requestedKey] === report ? results : { ...results, [requestedKey]: report };
}

/** 记录辅助模型图片能力检测结果：若当前选中项已切换或返回身份不匹配，直接丢弃旧结果。 */
export function recordUtilityVisionCheck(
  results: Record<string, VisionCheckReport>,
  requestedTarget: UtilityModelTarget,
  currentKey: string,
  report: unknown
): Record<string, VisionCheckReport> {
  if (!isVisionCheckReport(report)) return results;
  const requestedKey = utilityTargetCheckKey(requestedTarget);
  if (requestedKey !== currentKey) return results;
  if (!matchesUtilityCheckTarget(requestedTarget, report.target)) return results;
  return results[requestedKey] === report ? results : { ...results, [requestedKey]: report };
}

/** 将细粒度视觉检测状态映射为可读标签与语义色（请求失败绝不误标为不支持图片）。 */
export function visionCheckStatusView(status: VisionCheckStatus): {
  label: string;
  tone: "ok" | "warn" | "error" | "muted";
  inconclusive: boolean;
} {
  switch (status) {
    case "supported": return { label: "支持图片", tone: "ok", inconclusive: false };
    case "unsupported": return { label: "不支持图片", tone: "error", inconclusive: false };
    case "unknown": return { label: "未能确认", tone: "warn", inconclusive: true };
    case "unverified_protocol": return { label: "协议暂未验证", tone: "muted", inconclusive: true };
    case "auth_failed": return { label: "鉴权失败", tone: "warn", inconclusive: true };
    case "rate_limited": return { label: "限流/额度不足", tone: "warn", inconclusive: true };
    case "model_not_found": return { label: "模型不存在", tone: "warn", inconclusive: true };
    case "timeout": return { label: "请求超时", tone: "warn", inconclusive: true };
    case "network_error": return { label: "网络异常", tone: "warn", inconclusive: true };
    case "server_error": return { label: "服务异常", tone: "warn", inconclusive: true };
    case "invalid_response": return { label: "响应异常", tone: "warn", inconclusive: true };
  }
}

/** 格式化模型列表上的视觉能力状态小标签与悬停说明。 */
export function formatVisionCapabilityBadge(vision?: VisionSupportResolution): {
  label: string;
  tone: "ok" | "unsupported" | "unknown";
  tooltip: string;
} {
  if (!vision) {
    return { label: "图片未知", tone: "unknown", tooltip: "暂无法确认该模型是否支持图片输入" };
  }
  const sourceLabels: Record<VisionSupportResolution["source"], string> = {
    user: "手动声明（非实测）",
    verified: "实测已验证",
    discovered: "接口声明",
    official: "官方规格",
    models_dev: "models.dev 参考",
    heuristic: "型号推断",
    unknown: "未知",
  };
  const verifiedSuffix = vision.verifiedAt && !Number.isNaN(Date.parse(vision.verifiedAt))
    ? ` · 验证于 ${new Date(vision.verifiedAt).toLocaleString("zh-CN", { hour12: false })}`
    : "";
  const tooltip = `${vision.detail}（来源：${sourceLabels[vision.source]}${verifiedSuffix}）`;
  if (vision.support === "supported") {
    return {
      label: vision.source === "verified"
        ? "图片已验证"
        : vision.source === "user"
          ? "手动支持图片"
          : "支持图片",
      tone: "ok",
      tooltip,
    };
  }
  if (vision.support === "unsupported") {
    return {
      label: vision.source === "user" ? "手动不支持图片" : "不支持图片",
      tone: "unsupported",
      tooltip,
    };
  }
  return { label: "图片未知", tone: "unknown", tooltip };
}
