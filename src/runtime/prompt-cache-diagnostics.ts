import { createHash } from 'node:crypto';
import type {
  AgentModelProtocol,
  CacheInvalidationReason,
  SessionContinuityEvent,
} from '../shared/contract.ts';

/**
 * 脱敏的出站请求分段指纹，绝不保存原始正文、源码、工具输出或凭据。
 */
export interface PromptSegmentDigest {
  key: string;
  role: string;
  bytes: number;
  digest: string;
  hasSystemReminder?: boolean;
  hasCacheControl?: boolean;
  toolNames?: string[];
}

/**
 * 单次出站请求与上一请求的模拟前缀稳定比对结果。
 * 注意：此为本地出站 payload 字节级结构比对（模拟指标），绝不代表上游真实 KV Cache 命中率。
 */
export interface PromptPrefixDiagnosticRecord {
  requestId: string;
  logicalTaskId: string;
  at: string;
  protocol: AgentModelProtocol | 'internal' | 'external_cli';
  phase?: string;
  stageId?: string;
  modelId?: string;
  modelSource?: 'native' | 'creaone';
  connectionIdentity?: string;
  protocolFallback?: string;
  invalidationReason: CacheInvalidationReason;
  totalBytes: number;
  stablePrefixBytes: number;
  simulatedPrefixRatio: number | null;
  firstDiffSegment: string | null;
  segmentCount: number;
  hasCacheControl: boolean;
  segments: Array<{
    key: string;
    role: string;
    bytes: number;
    digest: string;
    hasSystemReminder?: boolean;
  }>;
}

/** 按键名递归排序 JSON 对象，消除键序抖动造成的假前缀变化。 */
export function canonicalizeJsonValue<T>(value: T): T {
  if (value === null || value === undefined || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(item => canonicalizeJsonValue(item)) as unknown as T;
  const record = value as Record<string, unknown>;
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(record).sort()) {
    const entry = record[key];
    if (entry !== undefined) sorted[key] = canonicalizeJsonValue(entry);
  }
  return sorted as T;
}

/** 计算稳定短摘要（SHA-256 前 16 位十六进制），仅用于结构比对。 */
export function promptSegmentDigest(value: unknown): string {
  const text = typeof value === 'string' ? value : JSON.stringify(canonicalizeJsonValue(value));
  return createHash('sha256').update(text).digest('hex').slice(0, 16);
}

/** 剥离纯缓存标记字段后计算语义内容摘要，避免 cache_control 断点移动被误报为正文前缀突变。 */
function stripCacheControlFields(value: unknown): unknown {
  if (value === null || value === undefined || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    return value
      .filter(item => !(item && typeof item === 'object' && (item as Record<string, unknown>).type === 'cache_control'))
      .map(item => stripCacheControlFields(item));
  }
  const record = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(record).sort()) {
    if (key === 'cache_control' || key === 'cacheControl') continue;
    const entry = record[key];
    if (entry !== undefined) out[key] = stripCacheControlFields(entry);
  }
  return out;
}

/** 提取各协议出站请求体的分段指纹（不含正文与凭据）。 */
export function extractPromptSegments(
  protocol: AgentModelProtocol | 'internal' | 'external_cli',
  body: Record<string, unknown> | undefined,
): { segments: PromptSegmentDigest[]; hasCacheControl: boolean } {
  if (!body || typeof body !== 'object' || protocol === 'external_cli') {
    return { segments: [], hasCacheControl: false };
  }
  const segments: PromptSegmentDigest[] = [];
  let hasCacheControl = false;

  const pushSegment = (key: string, role: string, rawValue: unknown, toolNames?: string[]) => {
    const rawJson = JSON.stringify(rawValue ?? '');
    const segHasCc = rawJson.includes('"cache_control"') || rawJson.includes('"cacheControl"');
    if (segHasCc) hasCacheControl = true;
    const stripped = stripCacheControlFields(rawValue);
    const bytes = Buffer.byteLength(rawJson, 'utf8');
    segments.push({
      key,
      role,
      bytes,
      digest: promptSegmentDigest(stripped),
      ...(rawJson.includes('system-reminder') ? { hasSystemReminder: true } : {}),
      ...(segHasCc ? { hasCacheControl: true } : {}),
      ...(toolNames?.length ? { toolNames } : {}),
    });
  };

  if (protocol === 'openai-chat-completions') {
    if (Array.isArray(body.tools) && body.tools.length) {
      const names = body.tools
        .map(item => (item as { function?: { name?: unknown }; name?: unknown } | null))
        .map(item => String(item?.function?.name ?? item?.name ?? ''))
        .filter(Boolean);
      pushSegment('tools', 'tools', body.tools, names);
    }
    const messages = Array.isArray(body.messages) ? body.messages : [];
    messages.forEach((msg, index) => {
      const role = String((msg as { role?: unknown } | null)?.role ?? 'unknown');
      pushSegment(`messages[${index}]`, role, msg);
    });
    return { segments, hasCacheControl };
  }

  if (protocol === 'anthropic-messages') {
    if (body.system !== undefined) {
      pushSegment('system', 'system', body.system);
    }
    if (Array.isArray(body.tools) && body.tools.length) {
      const names = body.tools
        .map(item => String((item as { name?: unknown } | null)?.name ?? ''))
        .filter(Boolean);
      pushSegment('tools', 'tools', body.tools, names);
    }
    const messages = Array.isArray(body.messages) ? body.messages : [];
    messages.forEach((msg, index) => {
      const role = String((msg as { role?: unknown } | null)?.role ?? 'unknown');
      pushSegment(`messages[${index}]`, role, msg);
    });
    return { segments, hasCacheControl };
  }

  if (protocol === 'openai-responses') {
    if (body.instructions !== undefined) {
      pushSegment('instructions', 'system', body.instructions);
    }
    if (Array.isArray(body.tools) && body.tools.length) {
      const names = body.tools
        .map(item => String((item as { name?: unknown } | null)?.name ?? ''))
        .filter(Boolean);
      pushSegment('tools', 'tools', body.tools, names);
    }
    const input = Array.isArray(body.input) ? body.input : (body.input !== undefined ? [{ role: 'user', content: body.input }] : []);
    input.forEach((item, index) => {
      const role = String((item as { role?: unknown; type?: unknown } | null)?.role ?? (item as { type?: unknown } | null)?.type ?? 'unknown');
      pushSegment(`input[${index}]`, role, item);
    });
    return { segments, hasCacheControl };
  }

  // internal (AgentLoop)
  if (body.staticSystem !== undefined) pushSegment('system_static', 'system', body.staticSystem);
  if (body.tools !== undefined) {
    const names = Array.isArray(body.tools)
      ? body.tools.map(String).filter(Boolean)
      : undefined;
    pushSegment('tools', 'tools', body.tools, names);
  }
  const messages = Array.isArray(body.messages) ? body.messages : [];
  messages.forEach((msg, index) => {
    const role = String((msg as { role?: unknown } | null)?.role ?? 'unknown');
    pushSegment(`messages[${index}]`, role, msg);
  });
  if (body.dynamicSystem !== undefined && String(body.dynamicSystem).length > 0) {
    pushSegment('system_dynamic', 'system_dynamic', body.dynamicSystem);
  }
  return { segments, hasCacheControl };
}

/** 对比同一任务相邻两次请求的分段摘要，得出模拟稳定前缀长度与首个变化段。 */
export function comparePromptPrefixes(
  previous: readonly PromptSegmentDigest[] | undefined,
  current: readonly PromptSegmentDigest[],
): { totalBytes: number; stablePrefixBytes: number; simulatedPrefixRatio: number | null; firstDiffSegment: string | null } {
  const totalBytes = current.reduce((sum, seg) => sum + seg.bytes, 0);
  if (!previous) {
    return { totalBytes, stablePrefixBytes: 0, simulatedPrefixRatio: null, firstDiffSegment: null };
  }
  let stablePrefixBytes = 0;
  let firstDiffSegment: string | null = null;
  const minLen = Math.min(previous.length, current.length);
  for (let i = 0; i < minLen; i++) {
    const prev = previous[i];
    const curr = current[i];
    if (prev.key === curr.key && prev.role === curr.role && prev.digest === curr.digest) {
      stablePrefixBytes += curr.bytes;
    } else {
      firstDiffSegment = curr.key;
      break;
    }
  }
  if (firstDiffSegment === null && current.length > previous.length) {
    firstDiffSegment = 'append_only';
  } else if (firstDiffSegment === null && current.length < previous.length) {
    firstDiffSegment = 'truncated';
  }
  return {
    totalBytes,
    stablePrefixBytes,
    simulatedPrefixRatio: totalBytes > 0 ? Math.round((stablePrefixBytes / totalBytes) * 1000) / 10 : null,
    firstDiffSegment,
  };
}

const MAX_TASKS = 64;
const MAX_RECORDS_PER_TASK = 120;
const MAX_CONTINUITY_PER_TASK = 120;

type StreamState = {
  segments: PromptSegmentDigest[];
  modelId?: string;
  connectionIdentity?: string;
  atMs: number;
  lastCacheReadTokens?: number;
};

/**
 * 内存有界前缀诊断与会话连续性记录器：
 * - 按逻辑任务与协议独立跟踪上一请求分段与缓存失效原因；
 * - 明确区分本地模拟前缀稳定率与上游真实 KV Cache 命中率，不伪造命中；
 * - 外部原生 CLI 绕过 Relay 时标记 `unobservable_external_prefix`。
 */
export class PromptCacheDiagnosticsStore {
  private readonly recordsByTask = new Map<string, PromptPrefixDiagnosticRecord[]>();
  private readonly continuityByTask = new Map<string, SessionContinuityEvent[]>();
  private readonly lastState = new Map<string, StreamState>();
  private readonly compactedTasks = new Set<string>();

  /** 标记某逻辑任务刚发生上下文压缩，下一次请求自动归因为 context_compacted。 */
  markCompacted(logicalTaskId: string) {
    this.compactedTasks.add(logicalTaskId);
  }

  /** 记录一次会话连续性事件（创建、延续、恢复、重启、压缩、回退交接）。 */
  recordContinuity(event: SessionContinuityEvent) {
    let list = this.continuityByTask.get(event.logicalTaskId);
    if (!list) {
      list = [];
      this.continuityByTask.set(event.logicalTaskId, list);
      while (this.continuityByTask.size > MAX_TASKS) {
        const oldest = this.continuityByTask.keys().next().value;
        if (oldest === undefined) break;
        this.continuityByTask.delete(oldest);
      }
    }
    list.push({ ...event });
    if (list.length > MAX_CONTINUITY_PER_TASK) list.splice(0, list.length - MAX_CONTINUITY_PER_TASK);
  }

  listContinuity(logicalTaskId: string): SessionContinuityEvent[] {
    return (this.continuityByTask.get(logicalTaskId) ?? []).map(item => ({ ...item }));
  }

  record(input: {
    logicalTaskId: string;
    requestId: string;
    protocol: AgentModelProtocol | 'internal' | 'external_cli';
    phase?: string;
    stageId?: string;
    modelId?: string;
    modelSource?: 'native' | 'creaone';
    connectionIdentity?: string;
    protocolFallback?: string;
    recentlyCompacted?: boolean;
    observedCacheReadTokens?: number;
    idleMs?: number;
    unobservableExternal?: boolean;
    body?: Record<string, unknown>;
  }): PromptPrefixDiagnosticRecord {
    const streamKey = `${input.logicalTaskId}::${input.protocol}`;
    const prev = this.lastState.get(streamKey);
    const nowMs = Date.now();
    const { segments, hasCacheControl } = extractPromptSegments(input.protocol, input.body);
    const comparison = comparePromptPrefixes(prev?.segments, segments);
    const wasCompacted = Boolean(input.recentlyCompacted) || this.compactedTasks.delete(input.logicalTaskId);
    const idleMs = input.idleMs ?? (prev ? Math.max(0, nowMs - prev.atMs) : 0);

    let invalidationReason: CacheInvalidationReason = 'none';
    if (input.unobservableExternal || input.protocol === 'external_cli') {
      invalidationReason = 'unobservable_external_prefix';
    } else if (!prev) {
      invalidationReason = 'new_session';
    } else if (wasCompacted) {
      invalidationReason = 'context_compacted';
    } else if (
      (prev.modelId && input.modelId && prev.modelId !== input.modelId) ||
      (prev.connectionIdentity && input.connectionIdentity && prev.connectionIdentity !== input.connectionIdentity)
    ) {
      invalidationReason = 'model_or_route_changed';
    } else if (comparison.firstDiffSegment === 'tools') {
      invalidationReason = 'tool_schema_changed';
    } else if (comparison.firstDiffSegment !== null && comparison.firstDiffSegment !== 'append_only') {
      invalidationReason = 'prefix_changed';
    } else if (
      prev.lastCacheReadTokens !== undefined &&
      prev.lastCacheReadTokens > 0 &&
      input.observedCacheReadTokens !== undefined &&
      input.observedCacheReadTokens < prev.lastCacheReadTokens * 0.5 &&
      idleMs > 0
    ) {
      invalidationReason = 'possible_cache_expiry';
    }

    if (!input.unobservableExternal && input.protocol !== 'external_cli') {
      this.lastState.set(streamKey, {
        segments,
        modelId: input.modelId ?? prev?.modelId,
        connectionIdentity: input.connectionIdentity ?? prev?.connectionIdentity,
        atMs: nowMs,
        lastCacheReadTokens: input.observedCacheReadTokens ?? prev?.lastCacheReadTokens,
      });
      if (this.lastState.size > MAX_TASKS * 4) {
        const oldest = this.lastState.keys().next().value;
        if (oldest !== undefined) this.lastState.delete(oldest);
      }
    }

    const entry: PromptPrefixDiagnosticRecord = {
      requestId: input.requestId,
      logicalTaskId: input.logicalTaskId,
      at: new Date(nowMs).toISOString(),
      protocol: input.protocol,
      ...(input.phase ? { phase: input.phase } : {}),
      ...(input.stageId ? { stageId: input.stageId } : {}),
      ...(input.modelId ? { modelId: input.modelId } : {}),
      ...(input.modelSource ? { modelSource: input.modelSource } : {}),
      ...(input.connectionIdentity ? { connectionIdentity: input.connectionIdentity } : {}),
      ...(input.protocolFallback ? { protocolFallback: input.protocolFallback } : {}),
      invalidationReason,
      ...comparison,
      segmentCount: segments.length,
      hasCacheControl,
      segments: segments.slice(0, 64).map(({ key, role, bytes, digest, hasSystemReminder }) => ({
        key,
        role,
        bytes,
        digest,
        ...(hasSystemReminder ? { hasSystemReminder: true } : {}),
      })),
    };

    let list = this.recordsByTask.get(input.logicalTaskId);
    if (!list) {
      list = [];
      this.recordsByTask.set(input.logicalTaskId, list);
      while (this.recordsByTask.size > MAX_TASKS) {
        const oldestTask = this.recordsByTask.keys().next().value;
        if (oldestTask === undefined) break;
        this.recordsByTask.delete(oldestTask);
      }
    }
    list.push(entry);
    if (list.length > MAX_RECORDS_PER_TASK) list.splice(0, list.length - MAX_RECORDS_PER_TASK);
    return entry;
  }

  list(logicalTaskId: string): PromptPrefixDiagnosticRecord[] {
    return (this.recordsByTask.get(logicalTaskId) ?? []).map(item => structuredClone(item));
  }

  resetTask(logicalTaskId: string) {
    this.recordsByTask.delete(logicalTaskId);
    this.continuityByTask.delete(logicalTaskId);
    this.compactedTasks.delete(logicalTaskId);
    for (const key of this.lastState.keys()) {
      if (key.startsWith(`${logicalTaskId}::`)) this.lastState.delete(key);
    }
  }
}
