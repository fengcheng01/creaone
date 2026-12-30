/**
 * 工具调用 MCP / 外部引擎 Skill 元数据的纯解析与聚合模块。
 * 不依赖 Node 模块，供运行时、存储层延后汇总及单元测试共享。
 */

import type {
  DeferredTurnCapabilitiesSummary,
  ToolMcpMeta,
  ToolMcpSource,
  TurnMcpCapabilityTotal,
  TurnSkillToolCapabilityTotal,
} from './contract.ts';

const ORCHESTRATOR_MCP_PREFIX = 'creaone_orchestrator_mcp_';
const ORCHESTRATOR_TOOL_PREFIX = /^(?:mcp__)?creaone[-_]orchestrator(?:__|_)(.+)$/iu;
const MCP_TOOL_NAME = /^mcp__([A-Za-z0-9_.-]+?)__(.+)$/u;
const STD_BRIDGE_TOOL = /^mcp__([a-f0-9]{12})__(.+)$/iu;
const FLAT_BRIDGE_TOOL = /^mcp_([a-f0-9]{12})_(.+)$/iu;
const SKILL_TOOL_NAME = /^(?:skill|use_skill)$/iu;
const CREAONE_LOAD_SKILL_NAME = /^(?:mcp__creaone[-_]orchestrator__|creaone[-_]orchestrator_)?load_skill$/iu;
const SHORT_HASH_SERVER = /^[a-f0-9]{12}$/iu;
const VALID_MCP_SOURCES = new Set<ToolMcpSource>(['native', 'bridge', 'external', 'computer_use', 'work_browser']);
const ORCHESTRATOR_INTERNAL_TOOLS = new Set([
  'list_agents',
  'dispatch_task',
  'dispatch_worker',
  'list_workers',
  'wait_tasks',
  'get_task_output',
  'cancel_task',
  'read_session_history',
]);

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed || undefined;
}

/** 校验并归一化未知结构中的 ToolMcpMeta。 */
export function normalizeToolMcpMeta(value: unknown): ToolMcpMeta | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const raw = value as Record<string, unknown>;
  const source = raw.source;
  if (typeof source !== 'string' || !VALID_MCP_SOURCES.has(source as ToolMcpSource)) return undefined;
  const serverName = nonEmptyString(raw.serverName);
  const toolName = nonEmptyString(raw.toolName);
  if (!serverName || !toolName) return undefined;
  const serverId = nonEmptyString(raw.serverId);
  return {
    source: source as ToolMcpSource,
    ...(serverId ? { serverId } : {}),
    serverName,
    toolName,
  };
}

/** 判断服务名是否属于 CreaOne 内部编排/宿主桥接 MCP。 */
export function isOrchestratorMcpServer(serverName: string): boolean {
  return serverName === 'creaone-orchestrator' || serverName.startsWith(ORCHESTRATOR_MCP_PREFIX);
}

/** 将标准或扁平化的 12 位哈希桥接工具名归一化为 `mcp__<12位hex>__<tool>`。 */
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

function isBridgeToolCandidate(name: string): boolean {
  return name.startsWith('mcp__') || FLAT_BRIDGE_TOOL.test(name);
}

function resolveBridgeToolMeta(
  bridgeTool: string,
  resolveBridge?: (bridgeName: string) => ToolMcpMeta | undefined,
  resolveServerName?: (serverId: string) => string | undefined,
): ToolMcpMeta | undefined {
  const mapped = resolveBridge?.(bridgeTool);
  if (mapped) return mapped.source === 'computer_use' || mapped.source === 'work_browser' ? { ...mapped } : { ...mapped, source: 'bridge' };

  const canonical = canonicalizeBridgeToolName(bridgeTool);
  if (canonical && canonical !== bridgeTool) {
    const mappedCanonical = resolveBridge?.(canonical);
    if (mappedCanonical) {
      return mappedCanonical.source === 'computer_use' || mappedCanonical.source === 'work_browser'
        ? { ...mappedCanonical }
        : { ...mappedCanonical, source: 'bridge' };
    }
  }

  const inner = MCP_TOOL_NAME.exec(canonical ?? bridgeTool);
  if (inner?.[1] && inner[2]) {
    const innerServer = inner[1];
    const cleanTool = inner[2].replace(/^_+/u, '') || inner[2];
    // OMP/ACP 会给内部编排工具也加上 mcp_<12位hex>_ 前缀；未命中共享 MCP 映射表时按内部工具过滤。
    if (ORCHESTRATOR_INTERNAL_TOOLS.has(cleanTool.toLowerCase())) {
      return undefined;
    }
    const resolvedName = nonEmptyString(resolveServerName?.(innerServer));
    // 无映射表时绝不把 12 位哈希裸显示为服务名
    const serverName = resolvedName ?? (SHORT_HASH_SERVER.test(innerServer) ? '共享 MCP' : innerServer);
    return {
      source: 'bridge',
      ...(resolvedName ? { serverId: innerServer } : {}),
      serverName,
      toolName: cleanTool,
    };
  }
  const fallbackTool = bridgeTool.replace(/^mcp__?/u, '').replace(/^_+/u, '') || bridgeTool;
  if (ORCHESTRATOR_INTERNAL_TOOLS.has(fallbackTool.toLowerCase())) {
    return undefined;
  }
  return {
    source: 'bridge',
    serverName: '共享 MCP',
    toolName: fallbackTool,
  };
}

export interface ResolveToolMcpOptions {
  toolName: string;
  args?: Record<string, unknown>;
  existing?: unknown;
  resolveBridge?: (bridgeName: string) => ToolMcpMeta | undefined;
  resolveServerName?: (serverId: string) => string | undefined;
}

/**
 * 统一解析工具调用的 MCP 元数据，覆盖各真实引擎事件格式：
 * 1. 已携带结构化 `mcp` 字段的事件（必要时用可读服务名替换 UUID serverId）；
 * 2. Codex 的 `mcp_tool` / `item.type === 'mcpToolCall'`（含扁平化 Host Bridge 共享 MCP）；
 * 3. Claude Code / OMP / ACP 编排前缀及扁平化命名（过滤内部编排工具，保留共享 MCP）；
 * 4. Pi 等引擎直接上报的裸桥接工具名（标准或扁平化 12 位哈希）；
 * 5. 常规 `mcp__<server>__<tool>` 前缀命名；
 * 6. ACP 经 `args.serverName` / `args.mcpServerName` 上报的 MCP 调用。
 */
export function resolveToolMcpMeta(options: ResolveToolMcpOptions): ToolMcpMeta | undefined {
  const { toolName, args, existing, resolveBridge, resolveServerName } = options;

  // 1. 优先消费已有结构化元数据（但若上游误标为 external 且服务名是编排前缀或 12 位哈希，则继续走桥接真实映射）
  const normalized = normalizeToolMcpMeta(existing);
  if (normalized) {
    const suspectBridge = normalized.source === 'external' && !normalized.serverId &&
      (isOrchestratorMcpServer(normalized.serverName) || SHORT_HASH_SERVER.test(normalized.serverName));
    if (!suspectBridge) {
      if (normalized.serverId) {
        const readable = nonEmptyString(resolveServerName?.(normalized.serverId));
        if (readable && normalized.serverName === normalized.serverId) {
          return { ...normalized, serverName: readable };
        }
      }
      return normalized;
    }
  }

  // 2. Codex mcp_tool / mcpToolCall 结构
  if (toolName === 'mcp_tool' || args?.type === 'mcpToolCall') {
    const rawServer = nonEmptyString(args?.server) ?? nonEmptyString(args?.serverName) ?? nonEmptyString(args?.mcpServer);
    const rawTool = nonEmptyString(args?.tool) ?? nonEmptyString(args?.toolName) ?? nonEmptyString(args?.name);
    if (rawServer && isOrchestratorMcpServer(rawServer)) {
      if (rawTool) {
        const mappedHost = resolveBridge?.(rawTool);
        if (mappedHost && (mappedHost.source === 'computer_use' || mappedHost.source === 'work_browser')) {
          return { ...mappedHost };
        }
        if (isBridgeToolCandidate(rawTool)) {
          return resolveBridgeToolMeta(rawTool, resolveBridge, resolveServerName);
        }
      }
      // 内部编排工具不作为外部 MCP 展示
      return undefined;
    }
    if (rawServer) {
      const resolvedName = nonEmptyString(resolveServerName?.(rawServer));
      return {
        source: resolvedName ? 'native' : 'external',
        ...(resolvedName ? { serverId: rawServer } : {}),
        serverName: resolvedName ?? rawServer,
        toolName: rawTool ?? 'mcp_tool',
      };
    }
    if (toolName === 'mcp_tool') {
      return {
        source: 'external',
        serverName: 'MCP',
        toolName: rawTool ?? 'mcp_tool',
      };
    }
    return undefined;
  }

  // 3. 带编排前缀的任意引擎格式（Claude Code / OMP / ACP 扁平化与单/双下划线）
  const orchMatch = ORCHESTRATOR_TOOL_PREFIX.exec(toolName);
  if (orchMatch?.[1]) {
    const rest = orchMatch[1];
    const mappedHost = resolveBridge?.(rest);
    if (mappedHost && (mappedHost.source === 'computer_use' || mappedHost.source === 'work_browser')) {
      return { ...mappedHost };
    }
    if (isBridgeToolCandidate(rest)) {
      return resolveBridgeToolMeta(rest, resolveBridge, resolveServerName);
    }
    // 内部编排工具一律过滤
    return undefined;
  }

  // 4. 直接上报的裸桥接工具名（Pi / 直接调用 / 扁平裸桥接名）
  const directMapped = resolveBridge?.(toolName);
  if (directMapped) {
    return directMapped.source === 'computer_use' || directMapped.source === 'work_browser'
      ? { ...directMapped }
      : { ...directMapped, source: 'bridge' };
  }
  const canonicalBridge = canonicalizeBridgeToolName(toolName);
  if (canonicalBridge) {
    return resolveBridgeToolMeta(canonicalBridge, resolveBridge, resolveServerName);
  }

  // 5. 常规前缀命名 mcp__<server>__<tool>
  const match = MCP_TOOL_NAME.exec(toolName);
  if (match?.[1] && match[2]) {
    const serverPart = match[1];
    const toolPart = match[2];
    if (isOrchestratorMcpServer(serverPart)) {
      const mappedHost = resolveBridge?.(toolPart);
      if (mappedHost && (mappedHost.source === 'computer_use' || mappedHost.source === 'work_browser')) {
        return { ...mappedHost };
      }
      if (isBridgeToolCandidate(toolPart)) {
        return resolveBridgeToolMeta(toolPart, resolveBridge, resolveServerName);
      }
      return undefined;
    }
    const resolvedName = nonEmptyString(resolveServerName?.(serverPart));
    if (resolvedName) {
      return {
        source: 'native',
        serverId: serverPart,
        serverName: resolvedName,
        toolName: toolPart,
      };
    }
    return {
      source: 'external',
      serverName: serverPart,
      toolName: toolPart,
    };
  }

  // 6. ACP 常规外部 MCP 通过 args.serverName / args.mcpServerName 传服务名
  const argServer = nonEmptyString(args?.serverName) ?? nonEmptyString(args?.mcpServerName);
  if (argServer) {
    if (isOrchestratorMcpServer(argServer)) {
      const mappedHost = resolveBridge?.(toolName);
      if (mappedHost && (mappedHost.source === 'computer_use' || mappedHost.source === 'work_browser')) {
        return { ...mappedHost };
      }
      if (isBridgeToolCandidate(toolName)) {
        return resolveBridgeToolMeta(toolName, resolveBridge, resolveServerName);
      }
      return undefined;
    }
    const resolvedName = nonEmptyString(resolveServerName?.(argServer));
    return {
      source: resolvedName ? 'native' : 'external',
      ...(resolvedName ? { serverId: argServer } : {}),
      serverName: resolvedName ?? argServer,
      toolName,
    };
  }

  return undefined;
}

/** 解析外部引擎直接触发的 Skill 工具调用名称（排除 CreaOne 托管 load_skill，避免失败调用或重复徽章）。 */
export function parseEngineSkillToolName(
  toolName: string,
  args?: Record<string, unknown>,
): string | undefined {
  if (CREAONE_LOAD_SKILL_NAME.test(toolName)) return undefined;
  if (!SKILL_TOOL_NAME.test(toolName)) return undefined;
  const candidates = [args?.skill, args?.skillName, args?.name, args?.id];
  for (const val of candidates) {
    const str = nonEmptyString(val);
    if (str) return str;
  }
  return '技能调用';
}

/** 将一批 tool_call 事件聚合为完整轮次的 MCP 与外部引擎 Skill 调用总量，并记录已覆盖的 callId。 */
export function aggregateToolCallCapabilities(
  records: readonly { callId?: string; toolName: string; args?: Record<string, unknown>; mcp?: unknown }[],
  resolveServerName?: (serverId: string) => string | undefined,
  resolveBridge?: (bridgeName: string) => ToolMcpMeta | undefined,
): DeferredTurnCapabilitiesSummary {
  const mcpMap = new Map<string, {
    serverId?: string;
    serverName: string;
    source?: ToolMcpSource;
    totalCount: number;
    tools: Map<string, number>;
  }>();
  const skillMap = new Map<string, { name: string; count: number }>();
  const coveredCallIds: string[] = [];
  const seenCallIds = new Set<string>();
  const markCovered = (callId: string | undefined) => {
    const clean = nonEmptyString(callId);
    if (!clean || seenCallIds.has(clean)) return;
    seenCallIds.add(clean);
    coveredCallIds.push(clean);
  };

  const seenHostSources = new Set<string>();
  for (const record of records) {
    if (record.toolName === 'creaone_computer_use_trace' || record.toolName === 'creaone_work_browser_trace') continue;
    const mapped = resolveToolMcpMeta({
      toolName: record.toolName,
      args: record.args,
      existing: record.mcp,
      resolveBridge,
      resolveServerName,
    });
    if (mapped?.source === 'computer_use' || mapped?.source === 'work_browser') {
      seenHostSources.add(mapped.source);
    }
  }
  for (const record of records) {
    const cleanCallId = nonEmptyString(record.callId);
    if (cleanCallId && seenCallIds.has(cleanCallId)) continue;
    if (record.toolName === 'creaone_computer_use_trace' && seenHostSources.has('computer_use')) continue;
    if (record.toolName === 'creaone_work_browser_trace' && seenHostSources.has('work_browser')) continue;
    const mcp = resolveToolMcpMeta({
      toolName: record.toolName,
      args: record.args,
      existing: record.mcp,
      resolveBridge,
      resolveServerName,
    });
    if (mcp) {
      const bucketKey = mcp.serverId ? `id:${mcp.serverId}` : `name:${mcp.serverName}`;
      let bucket = mcpMap.get(bucketKey);
      if (!bucket) {
        bucket = {
          ...(mcp.serverId ? { serverId: mcp.serverId } : {}),
          serverName: mcp.serverName,
          source: mcp.source,
          totalCount: 0,
          tools: new Map(),
        };
        mcpMap.set(bucketKey, bucket);
      } else if (bucket.serverId && bucket.serverName === bucket.serverId && mcp.serverName !== mcp.serverId) {
        bucket.serverName = mcp.serverName;
      }
      bucket.totalCount += 1;
      bucket.tools.set(mcp.toolName, (bucket.tools.get(mcp.toolName) ?? 0) + 1);
      markCovered(record.callId);
      continue;
    }

    const skillName = parseEngineSkillToolName(record.toolName, record.args);
    if (skillName) {
      const skillKey = skillName.toLowerCase();
      const existing = skillMap.get(skillKey);
      if (existing) existing.count += 1;
      else skillMap.set(skillKey, { name: skillName, count: 1 });
      markCovered(record.callId);
    }
  }

  const mcps: TurnMcpCapabilityTotal[] = Array.from(mcpMap.values()).map(info => ({
    ...(info.serverId ? { serverId: info.serverId } : {}),
    serverName: info.serverName,
    ...(info.source ? { source: info.source } : {}),
    totalCount: info.totalCount,
    tools: Array.from(info.tools.entries()).map(([name, count]) => ({ name, count })),
  }));
  const engineSkills: TurnSkillToolCapabilityTotal[] = Array.from(skillMap.values());
  return { mcps, engineSkills, coveredCallIds };
}
