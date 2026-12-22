import type {
  ModelCheckClient,
  ModelCheckOutcome,
  ModelCheckPhase,
  ModelCheckPhaseResult,
  ModelCheckReport,
  ModelCheckTarget,
  ModelCheckVerdict,
  ModelProvider,
  PublicAgentModelConnection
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
