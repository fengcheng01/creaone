/**
 * 对话轮次内 MCP 与 Skill 能力的识别、实时预览与汇总纯函数。
 * 优先消费后端上报的结构化 `mcp` 元数据与完整轮次延后摘要；
 * 对未携带 `mcp` 的旧历史事件提供兼容兜底（覆盖 Codex `mcp_tool`、OMP/ACP 扁平化共享 MCP、裸桥接名与 `mcp__*__*`）。
 */

import type {
  ChatEntry,
  DeferredTurnCapabilitiesSummary,
  LoadedSkillNotice,
  LoadedSkillStatus,
  LoadedSkillTrigger,
  SubagentTraceItem,
  ToolMcpSource,
  ToolTraceItem
} from "../types/contract.ts";
import { summarizeToolArgs } from "./chatUi.ts";

type TraceStep = ToolTraceItem | SubagentTraceItem;

export type StepCapability =
  | {
    kind: "mcp" | "computer_use" | "work_browser";
    source?: ToolMcpSource;
    serverId?: string;
    server: string;
    tool: string;
    badge: string;
  }
  | { kind: "skill"; name: string; badge: string };

export interface LiveActivityPreview {
  badgeKind?: "mcp" | "skill" | "computer_use" | "work_browser";
  badgeLabel?: string;
  text: string;
}

export interface McpCapabilitySummary {
  key: string;
  kind?: "mcp" | "computer_use" | "work_browser";
  serverId?: string;
  server: string;
  source?: ToolMcpSource;
  totalCount: number;
  tools: { name: string; count: number }[];
  active: boolean;
}

export interface SkillCapabilitySummary {
  key: string;
  id?: string;
  name: string;
  origin: "creaone" | "engine";
  trigger?: LoadedSkillTrigger;
  status: LoadedSkillStatus;
  /** 存在多个不同 ID 的同名 CreaOne 技能时填充简短 ID 用于视觉区分。 */
  disambiguator?: string;
  count: number;
  active: boolean;
}

export interface TurnCapabilitiesSummary {
  mcps: McpCapabilitySummary[];
  skills: SkillCapabilitySummary[];
  hasAny: boolean;
}

const ORCHESTRATOR_MCP_PREFIX = "creaone_orchestrator_mcp_";
const ORCHESTRATOR_TOOL_PREFIX = /^(?:mcp__)?creaone[-_]orchestrator(?:__|_)(.+)$/iu;
const SKILL_TOOL_NAME = /^(?:skill|use_skill)$/iu;
const CREAONE_LOAD_SKILL_NAME = /^(?:mcp__creaone[-_]orchestrator__|creaone[-_]orchestrator_)?load_skill$/iu;
const MCP_TOOL_NAME = /^mcp__([A-Za-z0-9_.-]+?)__(.+)$/u;
const STD_BRIDGE_TOOL = /^mcp__([a-f0-9]{12})__(.+)$/iu;
const FLAT_BRIDGE_TOOL = /^mcp_([a-f0-9]{12})_(.+)$/iu;
const SHORT_HASH_SERVER = /^[a-f0-9]{12}$/iu;
const ORCHESTRATOR_INTERNAL_TOOLS = new Set([
  "list_agents",
  "dispatch_task",
  "dispatch_worker",
  "list_workers",
  "wait_tasks",
  "get_task_output",
  "cancel_task",
  "read_session_history"
]);
const STATUS_RANK: Record<LoadedSkillStatus, number> = {
  prepared: 1,
  reused: 2,
  delivered: 3,
  invoked: 4
};

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed || undefined;
}

function isOrchestratorServer(server: string): boolean {
  return server === "creaone-orchestrator" || server.startsWith(ORCHESTRATOR_MCP_PREFIX);
}

function isBridgeToolCandidate(name: string): boolean {
  return name.startsWith("mcp__") || FLAT_BRIDGE_TOOL.test(name);
}

function canonicalizeBridgeToolName(raw: string): string | undefined {
  const std = STD_BRIDGE_TOOL.exec(raw);
  if (std?.[1] && std[2]) {
    return `mcp__${std[1].toLowerCase()}__${std[2]}`;
  }
  const flat = FLAT_BRIDGE_TOOL.exec(raw);
  if (flat?.[1] && flat[2]) {
    return `mcp__${flat[1].toLowerCase()}__${flat[2]}`;
  }
  return undefined;
}

function parseBridgeToolFallback(bridgeTool: string): { server: string; tool: string; source: ToolMcpSource } | null {
  const canonical = canonicalizeBridgeToolName(bridgeTool) ?? bridgeTool;
  const inner = MCP_TOOL_NAME.exec(canonical);
  if (inner?.[1] && inner[2]) {
    const innerServer = inner[1];
    const cleanTool = inner[2].replace(/^_+/u, "") || inner[2];
    if (ORCHESTRATOR_INTERNAL_TOOLS.has(cleanTool.toLowerCase())) {
      return null;
    }
    return {
      source: "bridge",
      // 无映射表时绝不把 12 位哈希暴露为服务名
      server: SHORT_HASH_SERVER.test(innerServer) ? "共享 MCP" : innerServer,
      tool: cleanTool
    };
  }
  const fallbackTool = bridgeTool.replace(/^mcp__?/u, "").replace(/^_+/u, "") || bridgeTool;
  if (ORCHESTRATOR_INTERNAL_TOOLS.has(fallbackTool.toLowerCase())) {
    return null;
  }
  return {
    source: "bridge",
    server: "共享 MCP",
    tool: fallbackTool
  };
}

/**
 * 兜底解析旧历史/合成事件中的 MCP 工具调用：
 * - 自动过滤内部编排工具（包括 OMP/ACP 扁平化命名）；
 * - 保留经 Host Bridge 转发的共享 MCP（含扁平化与裸 12 位哈希桥接名，不暴露哈希）；
 * - 兼容 Codex `mcp_tool` / `item.type === 'mcpToolCall'` 与 ACP `args.serverName` 结构。
 */
export function parseMcpToolCall(
  toolName: string,
  args?: Record<string, unknown>
): { server: string; tool: string; source?: ToolMcpSource } | null {
  if (toolName === "mcp_tool" || args?.type === "mcpToolCall") {
    const rawServer = nonEmptyString(args?.server) ?? nonEmptyString(args?.serverName) ?? nonEmptyString(args?.mcpServer);
    const rawTool = nonEmptyString(args?.tool) ?? nonEmptyString(args?.toolName) ?? nonEmptyString(args?.name);
    if (rawServer && isOrchestratorServer(rawServer)) {
      if (rawTool && isBridgeToolCandidate(rawTool)) {
        return parseBridgeToolFallback(rawTool);
      }
      return null;
    }
    if (rawServer) {
      return { source: "external", server: rawServer, tool: rawTool ?? "mcp_tool" };
    }
    if (toolName === "mcp_tool") {
      return { source: "external", server: "MCP", tool: rawTool ?? "mcp_tool" };
    }
    return null;
  }

  // 带编排前缀的任意引擎格式（Claude Code / OMP / ACP 扁平化与单/双下划线）
  const orchMatch = ORCHESTRATOR_TOOL_PREFIX.exec(toolName);
  if (orchMatch?.[1]) {
    const rest = orchMatch[1];
    if (isBridgeToolCandidate(rest)) {
      return parseBridgeToolFallback(rest);
    }
    return null;
  }

  // 直接上报的裸桥接工具名（标准或扁平化 12 位哈希）
  const canonicalBridge = canonicalizeBridgeToolName(toolName);
  if (canonicalBridge) {
    return parseBridgeToolFallback(canonicalBridge);
  }

  const match = MCP_TOOL_NAME.exec(toolName);
  if (match?.[1] && match[2]) {
    const server = match[1];
    const tool = match[2];
    if (isOrchestratorServer(server)) {
      if (isBridgeToolCandidate(tool)) {
        return parseBridgeToolFallback(tool);
      }
      return null;
    }
    return { source: "external", server, tool };
  }

  // ACP 常规外部 MCP 通过 args.serverName / args.mcpServerName 传服务名
  const argServer = nonEmptyString(args?.serverName) ?? nonEmptyString(args?.mcpServerName);
  if (argServer) {
    if (isOrchestratorServer(argServer)) {
      if (isBridgeToolCandidate(toolName)) {
        return parseBridgeToolFallback(toolName);
      }
      return null;
    }
    return { source: "external", server: argServer, tool: toolName };
  }

  return null;
}

/** 解析外部引擎直接触发的 Skill 工具调用（排除 CreaOne 托管 load_skill，只认成功发布的 skills_loaded 事件）。 */
export function parseSkillToolCall(
  toolName: string,
  args?: Record<string, unknown>
): { name: string } | null {
  if (CREAONE_LOAD_SKILL_NAME.test(toolName)) return null;
  if (!SKILL_TOOL_NAME.test(toolName)) return null;
  const candidates = [args?.skill, args?.skillName, args?.name, args?.id];
  for (const val of candidates) {
    const str = nonEmptyString(val);
    if (str) return { name: str };
  }
  return { name: "技能调用" };
}

/** 识别单个执行步骤对应的电脑操作、工作浏览器、MCP 或 Skill 能力来源（优先使用后端结构化 `step.mcp`）。 */
export function resolveStepCapability(step: TraceStep): StepCapability | null {
  if (!("toolName" in step)) return null;
  if (step.mcp) {
    if (step.mcp.source === "computer_use") {
      return {
        kind: "computer_use",
        source: "computer_use",
        ...(step.mcp.serverId ? { serverId: step.mcp.serverId } : {}),
        server: step.mcp.serverName || "CreaOne 电脑操作",
        tool: step.mcp.toolName,
        badge: "CreaOne 电脑操作"
      };
    }
    if (step.mcp.source === "work_browser") {
      return {
        kind: "work_browser",
        source: "work_browser",
        ...(step.mcp.serverId ? { serverId: step.mcp.serverId } : {}),
        server: step.mcp.serverName || "CreaOne 工作浏览器",
        tool: step.mcp.toolName,
        badge: "CreaOne 工作浏览器"
      };
    }
    return {
      kind: "mcp",
      source: step.mcp.source,
      ...(step.mcp.serverId ? { serverId: step.mcp.serverId } : {}),
      server: step.mcp.serverName,
      tool: step.mcp.toolName,
      badge: step.mcp.source === "external" ? `外部 MCP · ${step.mcp.serverName}` : `MCP · ${step.mcp.serverName}`
    };
  }
  // 宿主权威审计事件（外部 Agent 调用电脑操作/工作浏览器时由宿主单独写入）。
  if (step.toolName === "creaone_computer_use_trace" && step.callId.startsWith("creaone-computer-use:")) {
    const tool = step.summary?.split(" · ")[0]?.trim() || "desktop";
    return {
      kind: "computer_use",
      source: "computer_use",
      serverId: "creaone-computer-use",
      server: "CreaOne 电脑操作",
      tool,
      badge: "CreaOne 电脑操作"
    };
  }
  if (step.toolName === "creaone_work_browser_trace" && step.callId.startsWith("creaone-work-browser:")) {
    const tool = step.summary?.split(" · ")[0]?.trim() || "browser";
    return {
      kind: "work_browser",
      source: "work_browser",
      serverId: "creaone-work-browser",
      server: "CreaOne 工作浏览器",
      tool,
      badge: "CreaOne 工作浏览器"
    };
  }
  const mcp = parseMcpToolCall(step.toolName, step.args);
  if (mcp) {
    return {
      kind: "mcp",
      ...(mcp.source ? { source: mcp.source } : {}),
      server: mcp.server,
      tool: mcp.tool,
      badge: mcp.source === "external" ? `外部 MCP · ${mcp.server}` : `MCP · ${mcp.server}`
    };
  }
  const skill = parseSkillToolCall(step.toolName, step.args);
  if (skill) {
    return {
      kind: "skill",
      name: skill.name,
      badge: "Skill"
    };
  }
  return null;
}

/** 生成思考条右侧实时预览：优先显示正在运行或刚完成的 MCP / Skill 具体动作，避免只写“工具执行完成”。 */
export function resolveLiveActivityPreview(
  steps: readonly TraceStep[],
  points: ChatEntry["activity"],
  reasoning = "",
  progress = ""
): LiveActivityPreview | null {
  // 1. 优先展示正在执行中的 MCP / Skill 步骤
  for (let i = steps.length - 1; i >= 0; i -= 1) {
    const step = steps[i];
    if (step.status !== "running") continue;
    const cap = resolveStepCapability(step);
    if (!cap) continue;
    if (cap.kind === "mcp" || cap.kind === "computer_use" || cap.kind === "work_browser") {
      const argText = "toolName" in step ? summarizeToolArgs(step.args, 48) : "";
      return {
        badgeKind: cap.kind,
        badgeLabel: cap.badge,
        text: argText ? `${cap.tool} · ${argText}` : cap.tool
      };
    }
    if (cap.kind === "skill") {
      return {
        badgeKind: "skill",
        badgeLabel: cap.badge,
        text: cap.name
      };
    }
    continue;
  }

  // 2. 延续原行为：若有新增的思考或进度末行，优先展示最新一句
  const last = points?.at(-1);
  const tail = (text: string, from: number) =>
    text.slice(Math.max(from, text.length - 96)).trim().split(/\r?\n/u).at(-1)?.trim();
  const note = tail(reasoning, last?.reasoning ?? 0) || tail(progress, last?.text ?? 0);
  if (note) return { text: note };

  // 3. 若最近一步为 MCP / Skill，显示结构化来源与工具/技能名，替代笼统的“工具执行完成”
  const recent = last ? steps.find((s) => "callId" in s && s.callId === last.callId) : steps.at(-1);
  if (recent) {
    const cap = resolveStepCapability(recent);
    if (cap?.kind === "mcp" || cap?.kind === "computer_use" || cap?.kind === "work_browser") {
      const summary = recent.summary && recent.summary !== "工具执行完成" && recent.summary !== "操作完成"
        ? ` · ${recent.summary.trim().slice(0, 48)}`
        : "";
      return {
        badgeKind: cap.kind,
        badgeLabel: cap.badge,
        text: `${cap.tool}${summary}`
      };
    }
    if (cap?.kind === "skill") {
      return {
        badgeKind: "skill",
        badgeLabel: cap.badge,
        text: cap.name
      };
    }
    const text = recent.summary?.trim().slice(0, 96);
    if (text) return { text };
  }
  return null;
}

function formatSkillDisambiguator(id: string): string {
  const clean = id.trim();
  if (clean.length <= 10) return clean;
  const tail = clean.split(/[:/\\_-]+/u).filter(Boolean).at(-1);
  if (tail && tail.length >= 4 && tail.length <= 10) return tail;
  return clean.slice(0, 8);
}

/**
 * 汇总本轮实际使用的 MCP 服务与 Skill 列表：
 * - CreaOne 注入技能严格按 `creaone:${id}` 去重（不同 ID 的同名技能绝不合并，并自动补简短 ID 区分）；
 * - 外部引擎 Skill 工具调用按 `engine:${name}` 独立聚合，不与 CreaOne 技能合并；
 * - 若传入 `deferredCapabilities`（后端完整轮次汇总）：
 *   - 有 `coveredCallIds` 时按 callId 精确去重增量合并（快照内旧调用不重复计，快照后新调用持续累加，轮次结束后稳定）；
 *   - 无 `coveredCallIds` 时仅在 `options.live === true` 按本地 callId 去重增量合并，已结束轮次只同步活跃态。
 */
export function summarizeTurnCapabilities(
  steps: readonly TraceStep[],
  loadedSkills?: readonly LoadedSkillNotice[],
  deferredCapabilities?: DeferredTurnCapabilitiesSummary,
  options?: { live?: boolean }
): TurnCapabilitiesSummary {
  const mcpMap = new Map<string, {
    key: string;
    kind: "mcp" | "computer_use" | "work_browser";
    serverId?: string;
    server: string;
    source?: ToolMcpSource;
    totalCount: number;
    tools: Map<string, number>;
    active: boolean;
  }>();
  const skillMap = new Map<string, SkillCapabilitySummary>();

  // 同轮若已存在真实的 desktop_* / browser_* 工具步骤，则跳过对应的宿主 trace 避免重复计数。
  const hasNativeComputerUseStep = steps.some(step =>
    "toolName" in step && step.toolName !== "creaone_computer_use_trace" && resolveStepCapability(step)?.kind === "computer_use"
  );
  const hasNativeWorkBrowserStep = steps.some(step =>
    "toolName" in step && step.toolName !== "creaone_work_browser_trace" && resolveStepCapability(step)?.kind === "work_browser"
  );
  const isDuplicateTraceStep = (step: TraceStep): boolean => {
    if (!("toolName" in step)) return false;
    if (step.toolName === "creaone_computer_use_trace" && hasNativeComputerUseStep) return true;
    if (step.toolName === "creaone_work_browser_trace" && hasNativeWorkBrowserStep) return true;
    return false;
  };

  const addCapabilityStep = (step: TraceStep, cap: StepCapability) => {
    if (cap.kind === "mcp" || cap.kind === "computer_use" || cap.kind === "work_browser") {
      const bucketKey = cap.serverId ? `id:${cap.serverId}` : `name:${cap.server}`;
      let bucket = mcpMap.get(bucketKey);
      if (!bucket) {
        bucket = {
          key: bucketKey,
          kind: cap.kind,
          ...(cap.serverId ? { serverId: cap.serverId } : {}),
          server: cap.server,
          ...(cap.source ? { source: cap.source } : {}),
          totalCount: 0,
          tools: new Map(),
          active: false
        };
        mcpMap.set(bucketKey, bucket);
      }
      bucket.totalCount += 1;
      bucket.tools.set(cap.tool, (bucket.tools.get(cap.tool) ?? 0) + 1);
      if (step.status === "running") bucket.active = true;
    } else if (cap.kind === "skill") {
      const key = `engine:${cap.name.trim().toLowerCase()}`;
      const existing = skillMap.get(key);
      if (existing) {
        existing.count += 1;
        if (step.status === "running") existing.active = true;
      } else {
        skillMap.set(key, {
          key,
          name: cap.name,
          origin: "engine",
          status: "invoked",
          count: 1,
          active: step.status === "running"
        });
      }
    }
  };

  const markCapabilityActive = (cap: StepCapability) => {
    if (cap.kind === "mcp" || cap.kind === "computer_use" || cap.kind === "work_browser") {
      const bucketKey = cap.serverId ? `id:${cap.serverId}` : `name:${cap.server}`;
      const bucket = mcpMap.get(bucketKey);
      if (bucket) bucket.active = true;
    } else if (cap.kind === "skill") {
      const key = `engine:${cap.name.trim().toLowerCase()}`;
      const existing = skillMap.get(key);
      if (existing) existing.active = true;
    }
  };

  for (const sk of loadedSkills ?? []) {
    if (!sk?.id || !sk?.name?.trim()) continue;
    const key = `creaone:${sk.id}`;
    const status: LoadedSkillStatus = sk.status ?? "delivered";
    const existing = skillMap.get(key);
    if (existing) {
      if (STATUS_RANK[status] > STATUS_RANK[existing.status]) {
        existing.status = status;
      }
      continue;
    }
    skillMap.set(key, {
      key,
      id: sk.id,
      name: sk.name.trim(),
      origin: "creaone",
      trigger: sk.trigger,
      status,
      count: 1,
      active: false
    });
  }

  if (deferredCapabilities) {
    for (const mcp of deferredCapabilities.mcps) {
      const bucketKey = mcp.serverId ? `id:${mcp.serverId}` : `name:${mcp.serverName}`;
      const kind: "mcp" | "computer_use" | "work_browser" =
        mcp.source === "computer_use" ? "computer_use" : mcp.source === "work_browser" ? "work_browser" : "mcp";
      mcpMap.set(bucketKey, {
        key: bucketKey,
        kind,
        ...(mcp.serverId ? { serverId: mcp.serverId } : {}),
        server: mcp.serverName,
        ...(mcp.source ? { source: mcp.source } : {}),
        totalCount: mcp.totalCount,
        tools: new Map(mcp.tools.map(t => [t.name, t.count])),
        active: false
      });
    }
    for (const sk of deferredCapabilities.engineSkills) {
      const key = `engine:${sk.name.trim().toLowerCase()}`;
      skillMap.set(key, {
        key,
        name: sk.name.trim(),
        origin: "engine",
        status: "invoked",
        count: sk.count,
        active: false
      });
    }

    if (Array.isArray(deferredCapabilities.coveredCallIds)) {
      const covered = new Set(deferredCapabilities.coveredCallIds);
      for (const step of steps) {
        if (!("callId" in step) || isDuplicateTraceStep(step)) continue;
        const cap = resolveStepCapability(step);
        if (!cap) continue;
        if (covered.has(step.callId)) {
          if (step.status === "running") markCapabilityActive(cap);
          continue;
        }
        covered.add(step.callId);
        addCapabilityStep(step, cap);
      }
    } else if (options?.live) {
      const seenLive = new Set<string>();
      for (const step of steps) {
        if (!("callId" in step) || seenLive.has(step.callId) || isDuplicateTraceStep(step)) continue;
        const cap = resolveStepCapability(step);
        if (!cap) continue;
        seenLive.add(step.callId);
        addCapabilityStep(step, cap);
      }
    } else {
      for (const step of steps) {
        if (step.status !== "running") continue;
        const cap = resolveStepCapability(step);
        if (cap) markCapabilityActive(cap);
      }
    }
  } else {
    for (const step of steps) {
      if (isDuplicateTraceStep(step)) continue;
      const cap = resolveStepCapability(step);
      if (!cap) continue;
      addCapabilityStep(step, cap);
    }
  }

  // 若存在多个不同 ID 的同名 CreaOne 技能，为每个条目生成简短 ID 用于界面区分。
  const creaoneNameCounts = new Map<string, number>();
  for (const sk of skillMap.values()) {
    if (sk.origin !== "creaone") continue;
    const norm = sk.name.toLowerCase();
    creaoneNameCounts.set(norm, (creaoneNameCounts.get(norm) ?? 0) + 1);
  }
  const skills = Array.from(skillMap.values()).map(sk => {
    if (sk.origin === "creaone" && sk.id && (creaoneNameCounts.get(sk.name.toLowerCase()) ?? 0) > 1) {
      return { ...sk, disambiguator: formatSkillDisambiguator(sk.id) };
    }
    return sk;
  });

  const mcps: McpCapabilitySummary[] = Array.from(mcpMap.values()).map(info => ({
    key: info.key,
    kind: info.kind,
    ...(info.serverId ? { serverId: info.serverId } : {}),
    server: info.server,
    ...(info.source ? { source: info.source } : {}),
    totalCount: info.totalCount,
    tools: Array.from(info.tools.entries()).map(([name, count]) => ({ name, count })),
    active: info.active
  }));
  return {
    mcps,
    skills,
    hasAny: mcps.length > 0 || skills.length > 0
  };
}

/** 将 MCP / 宿主工具来源枚举转化为简明中文说明。 */
export function describeMcpCapabilitySource(source?: ToolMcpSource): string {
  switch (source) {
    case "computer_use":
      return "CreaOne 电脑操作";
    case "work_browser":
      return "CreaOne 工作浏览器";
    case "native":
      return "CreaOne 内置 MCP";
    case "bridge":
      return "CreaOne 共享 MCP · Host Bridge";
    case "external":
      return "外部 MCP";
    default:
      return "MCP 服务";
  }
}

/** 将技能触发来源与送达状态转化为简明中文说明。 */
export function describeSkillCapabilityOrigin(skill: SkillCapabilitySummary): string {
  if (skill.origin === "engine") {
    return "外部引擎通过 Skill 工具调用";
  }
  if (skill.trigger === "on_demand") {
    return "CreaOne 模型按需加载 · 已调用";
  }
  if (skill.status === "reused") return "CreaOne · 复用当前会话已加载的技能正文";
  const statusText = skill.status === "invoked"
    ? "已调用"
    : skill.status === "prepared" ? "已准备正文，待送达" : "已送达本轮请求";
  switch (skill.trigger) {
    case "explicit":
      return `CreaOne 显式挂载 · ${statusText}`;
    case "always":
      return `CreaOne 常驻加载 · ${statusText}`;
    case "matched":
      return `CreaOne 自动意图命中 · ${statusText}`;
    default:
      return `CreaOne · ${statusText}`;
  }
}

/** 合并去重本轮已加载的技能清单（按 id 去重，同 id 保留更高进度状态）。 */
export function mergeLoadedSkills(
  existing: readonly LoadedSkillNotice[] | undefined,
  incoming: readonly LoadedSkillNotice[]
): LoadedSkillNotice[] {
  const byId = new Map<string, LoadedSkillNotice>();
  for (const item of [...(existing ?? []), ...incoming]) {
    if (!item?.id || !item?.name) continue;
    const prev = byId.get(item.id);
    if (!prev) {
      byId.set(item.id, {
        id: item.id,
        name: item.name,
        trigger: item.trigger,
        ...(item.status ? { status: item.status } : {}),
        ...(item.reason ? { reason: item.reason } : {}),
        ...(item.fingerprint ? { fingerprint: item.fingerprint } : {}),
        ...(item.version ? { version: item.version } : {})
      });
      continue;
    }
    const prevRank = prev.status ? STATUS_RANK[prev.status] : 0;
    const nextRank = item.status ? STATUS_RANK[item.status] : 0;
    if (nextRank > prevRank) {
      byId.set(item.id, {
        ...prev,
        status: item.status,
        ...(item.reason ? { reason: item.reason } : {}),
        ...(item.fingerprint ? { fingerprint: item.fingerprint } : {}),
        ...(item.version ? { version: item.version } : {})
      });
    }
  }
  return Array.from(byId.values());
}
