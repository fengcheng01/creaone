import { channel } from 'node:diagnostics_channel';
import type { ModelMessage, ToolSet } from 'ai';
import { estimateTokens } from '../../common/token-estimate.ts';

// 只有本地诊断/回放订阅时才收集对照。不写事件、账本或提示词。
export const requestFootprints = channel('creaone.request-footprint');
export const handoffMeasurements = channel('creaone.handoff-preparation');

interface WindowSpec {
  contextWindow?: number;
  budgetMode?: 'input' | 'total';
  maxInputTokens?: number;
  maxOutputTokens?: number;
}

export interface SingleRequestWindowSpec extends WindowSpec {
  /** 该协议是否必填 maxOutputTokens（例如 Anthropic Messages API）。 */
  requiresMaxOutputTokens?: boolean;
  /** 协议必填且用户未声明上限时使用的安全默认输出上限。 */
  defaultRequiredOutputTokens?: number;
}

export type SingleRequestBudgetResult =
  | { ok: true; inputLimit: number; maxOutputTokens: number | undefined; overflowTokens: 0 }
  | { ok: false; inputLimit: number; maxOutputTokens: undefined; overflowTokens: number };

/**
 * 统一主代理、Worker 与子代理的单次请求容量与输出上限计算：
 * - 区分独立输入窗口（input）与共享总窗口（total）；
 * - 严格尊重 maxInputTokens，不重复扣除输出预留；
 * - 未声明 maxOutputTokens 且协议允许省略时返回 undefined，绝不盲填剩余总窗口；
 * - 超窗时直接返回 ok=false 与真实缺口，严禁以最小输出值 1 掩盖输入超窗。
 */
export function resolveSingleRequestBudget(
  spec: SingleRequestWindowSpec | undefined,
  estimatedInputTokens: number,
): SingleRequestBudgetResult {
  const inputTokens = Math.max(0, Math.ceil(estimatedInputTokens));
  if (!spec || !spec.contextWindow || spec.contextWindow <= 0) {
    const out = spec?.maxOutputTokens !== undefined
      ? spec.maxOutputTokens
      : spec?.requiresMaxOutputTokens
        ? spec.defaultRequiredOutputTokens
        : undefined;
    return { ok: true, inputLimit: Number.POSITIVE_INFINITY, maxOutputTokens: out, overflowTokens: 0 };
  }
  const budgetMode = spec.budgetMode ?? 'total';
  if (budgetMode === 'input') {
    const inputLimit = spec.maxInputTokens ?? spec.contextWindow;
    if (inputTokens > inputLimit) {
      return { ok: false, inputLimit, maxOutputTokens: undefined, overflowTokens: inputTokens - inputLimit };
    }
    const maxOutputTokens = spec.maxOutputTokens !== undefined
      ? spec.maxOutputTokens
      : spec.requiresMaxOutputTokens
        ? spec.defaultRequiredOutputTokens
        : undefined;
    return { ok: true, inputLimit, maxOutputTokens, overflowTokens: 0 };
  }
  // total 模式：若显式给定 maxInputTokens，直接以 min(contextWindow, maxInputTokens) 作为输入上限，不再重复扣输出预留。
  const { capacity, outputReserve } = inputWindow(spec);
  const inputLimit = spec.maxInputTokens !== undefined
    ? Math.min(spec.contextWindow, spec.maxInputTokens)
    : (capacity ?? spec.contextWindow);
  if (inputTokens > inputLimit || spec.contextWindow - inputTokens < 1) {
    const effectiveOverflow = Math.max(
      1,
      inputTokens > inputLimit ? inputTokens - inputLimit : inputTokens - (spec.contextWindow - 1),
    );
    return { ok: false, inputLimit, maxOutputTokens: undefined, overflowTokens: effectiveOverflow };
  }
  const remaining = Math.max(1, spec.contextWindow - inputTokens);
  let maxOutputTokens: number | undefined;
  if (spec.maxOutputTokens !== undefined) {
    maxOutputTokens = Math.min(spec.maxOutputTokens, remaining);
  } else if (spec.requiresMaxOutputTokens || spec.contextWindow <= 16_384) {
    maxOutputTokens = Math.min(spec.defaultRequiredOutputTokens ?? outputReserve, remaining);
  } else {
    // 协议允许省略且用户未声明上限：保留 undefined，由上游使用默认上限，严禁盲填剩余总窗口。
    maxOutputTokens = undefined;
  }
  return { ok: true, inputLimit, maxOutputTokens, overflowTokens: 0 };
}

export function inputWindow(spec: WindowSpec) {
  const size = spec.contextWindow;
  if (!size || size <= 0) return { capacity: undefined, outputReserve: 0 };
  const outputReserve = spec.budgetMode === 'input' ? 0 :
    Math.min(spec.maxOutputTokens ?? 8192, Math.max(256, Math.floor(size * 0.2)));
  const capacity = Math.max(0, Math.min(size - outputReserve, spec.maxInputTokens ?? size));
  return { capacity, outputReserve };
}

export function toolDefinitionCost(tools: ToolSet) {
  let text = '';
  try {
    text = JSON.stringify(tools, (_key, value) => typeof value === 'function' ? undefined : value) ?? '';
  } catch {
    // 无法序列化时按每个工具保守估算。
  }
  return Math.max(Object.keys(tools).length * 90, estimateTokens(text));
}

function messageCost(message: ModelMessage) {
  let text = 0;
  let images = 0;
  let missing = false;
  const commands: { callId: string; tokens: number }[] = [];
  let project = 0;
  const content = message.content;
  if (typeof content === 'string') text = estimateTokens(content);
  else for (const part of content) {
    if (part.type === 'image' || (part.type === 'file' && part.mediaType.startsWith('image/'))) {
      images++;
    } else if (part.type === 'file') {
      missing = true;
    } else if (part.type === 'text') {
      text += estimateTokens(part.text);
    } else {
      try {
        // 仅识别协议层图片。业务 JSON 即便带有 image/data 键也按原值计量。
        const tokens = estimateTokens(JSON.stringify(part));
        text += tokens;
        if (part.type === 'tool-result') {
          if (part.toolName === 'run_shell') commands.push({ callId: part.toolCallId, tokens });
          if (part.toolName === 'run_project_action') project += tokens;
        }
      } catch {
        missing = true;
      }
    }
  }
  return { text, images, missing, commands, project };
}

export type CommandSource = 'native' | 'truncated' | 'fastsh' | 'project' | 'unknown';

export interface FootprintInput extends WindowSpec {
  sources?: ReadonlyMap<string, CommandSource>;
  systemTokens: number;
  toolTokens: number;
  messages: readonly ModelMessage[];
  frames?: readonly ModelMessage[];
  cache?: WeakMap<ModelMessage, ReturnType<typeof messageCost>>;
}

/** 估算当前请求，绝不将历史累计用量或预留输出加入输入费用。 */
export function estimateRequestFootprint(input: FootprintInput) {
  const { capacity, outputReserve } = inputWindow(input);
  let textTokens = 0;
  let images = 0;
  let missing = false;
  let shellTokens = 0;
  const commands = { native: 0, truncated: 0, fastsh: 0, project: 0, unknown: 0 };
  let shellResults = 0;
  let projectActionTokens = 0;
  for (const group of [input.messages, input.frames ?? []]) {
    for (const message of group) {
      let cost = input.cache?.get(message);
      if (!cost) {
        cost = messageCost(message);
        input.cache?.set(message, cost);
      }
      textTokens += cost.text;
      images += cost.images;
      missing ||= cost.missing;
      for (const item of cost.commands) {
        const source = input.sources?.get(item.callId) ?? 'unknown';
        if (source === 'project') projectActionTokens += item.tokens;
        else {
          shellTokens += item.tokens;
          shellResults++;
        }
        commands[source] += item.tokens;
      }
      projectActionTokens += cost.project;
    }
  }
  const imageTokens = images * 1024;
  const { systemTokens, toolTokens } = input;
  const inputTokens = systemTokens + toolTokens + textTokens + imageTokens;
  return {
    systemTokens, toolTokens, textTokens, imageTokens, inputTokens, capacity, outputReserve,
    // 这两项为 textTokens 的子集，只用于评估携带成本，不能重复加总。
    shellTokens, shellResults, commands, projectActionTokens,
    remaining: capacity === undefined || missing ? undefined : capacity - inputTokens,
    source: 'estimate', missing,
  };
}

/** 两种行为均默认关闭，独立试验。未订阅且未试开时不扫描请求。 */
export function footprintExperiment() {
  const mode = process.env.CREAONE_REQUEST_FOOTPRINT;
  const window = mode === 'window';
  const budget = mode === 'budget';
  return { window, budget, enabled: window || budget || requestFootprints.hasSubscribers };
}
