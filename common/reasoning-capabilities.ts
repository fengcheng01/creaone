/**
 * 思考等级能力矩阵纯逻辑（供运行时与前端共同复用，零运行时后端依赖）。
 */

export type ReasoningLevelValue = 'auto' | 'low' | 'medium' | 'high';
export type ExplicitReasoningLevelValue = Exclude<ReasoningLevelValue, 'auto'>;

export interface ReasoningModelOption {
  id: string;
  isDefault?: boolean;
  supportedReasoningLevels?: ExplicitReasoningLevelValue[];
}

/** 当前版本对外开放且按能力验证的显式思考等级顺序（不含 auto）。 */
export const EXPLICIT_REASONING_LEVELS: readonly ExplicitReasoningLevelValue[] = ['low', 'medium', 'high'];

/** 将任意候选思考等级列表过滤为去重、有序的受支持等级（low / medium / high）。 */
export function normalizeExplicitReasoningLevels(levels?: readonly string[]): ExplicitReasoningLevelValue[] {
  if (!levels?.length) return [];
  const allowed = new Set(levels);
  return EXPLICIT_REASONING_LEVELS.filter(level => allowed.has(level));
}

/** 与内置引擎 models.ts 对齐：判断是否属于已确认支持 Anthropic thinking 预算的模型。 */
export function supportsAnthropicThinkingModel(modelId?: string): boolean {
  return Boolean(modelId && /think|reason|claude-(?:(?:opus|sonnet|haiku)-)?(?:3[.-]7|4)/iu.test(modelId));
}

/** 判断是否属于已实测支持 Claude Code `--effort` 的 Claude 4+ 模型。 */
export function supportsClaudeEffortModel(modelId?: string): boolean {
  return Boolean(modelId && /claude-(?:opus-4|sonnet-4|haiku-4|4)/iu.test(modelId));
}

/**
 * 按具体模型 ID 与协议返回 OpenAI 确认支持的思考等级（low / medium / high）。
 * 非推理模型（如 gpt-4o、gpt-4.1、o1-mini、o1-preview、gpt-5*-chat*）、深度研究专用模型
 * 及一切未知/自定义模型一律返回空数组，避免向不支持的上游发送 reasoning_effort / reasoning.effort。
 */
export function supportedOpenAiReasoningLevels(
  modelId?: string,
  protocol: 'openai-chat-completions' | 'openai-responses' = 'openai-chat-completions',
): ExplicitReasoningLevelValue[] {
  const raw = modelId?.trim().toLowerCase() ?? '';
  if (!raw) return [];
  const id = raw.startsWith('openai/') ? raw.slice('openai/'.length) : raw;
  // 剥离可选 openai/ 前缀后仍含斜杠，说明并非 OpenAI 原生模型 ID，保持自动。
  if (!id || id.includes('/')) return [];

  // 明确不支持常规低/中/高档位切换的模型。
  if (/^o1-(?:mini|preview)(?:-\d{4}-\d{2}-\d{2})?$/u.test(id)) return [];
  if (/^gpt-5(?:\.\d+)?-chat(?:[-.].*)?$/u.test(id)) return [];
  if (/^(?:o3|o4-mini)-deep-research(?:-\d{4}-\d{2}-\d{2})?$/u.test(id)) return [];

  // Chat Completions 与 Responses 均确认支持 low / medium / high 的推理模型。
  if (
    /^o1(?:-\d{4}-\d{2}-\d{2})?$/u.test(id) ||
    /^o3(?:-\d{4}-\d{2}-\d{2})?$/u.test(id) ||
    /^o3-mini(?:-\d{4}-\d{2}-\d{2})?$/u.test(id) ||
    /^o4-mini(?:-\d{4}-\d{2}-\d{2})?$/u.test(id) ||
    /^gpt-5(?:-(?:mini|nano))?(?:-\d{4}-\d{2}-\d{2})?$/u.test(id) ||
    /^gpt-5\.\d+(?:-(?:mini|nano))?(?:-\d{4}-\d{2}-\d{2})?$/u.test(id)
  ) {
    return [...EXPLICIT_REASONING_LEVELS];
  }

  // 仅 OpenAI Responses API 确认支持的模型及其受限档位。
  if (protocol === 'openai-responses') {
    if (/^gpt-5-pro(?:-\d{4}-\d{2}-\d{2})?$/u.test(id)) return ['high'];
    if (/^gpt-5\.\d+-pro(?:-\d{4}-\d{2}-\d{2})?$/u.test(id)) return ['medium', 'high'];
    if (/^o[13]-pro(?:-\d{4}-\d{2}-\d{2})?$/u.test(id)) return [...EXPLICIT_REASONING_LEVELS];
    if (
      /^codex-mini-latest$/u.test(id) ||
      /^gpt-5(?:\.\d+)?-codex(?:-(?:mini|max))?(?:-\d{4}-\d{2}-\d{2})?$/u.test(id)
    ) {
      return [...EXPLICIT_REASONING_LEVELS];
    }
  }

  return [];
}

export interface ReasoningCapabilityInput {
  harnessId: string;
  modelSource?: 'default' | 'native' | 'creaone';
  modelId?: string;
  /** 内置引擎当前选中供应商的接口类型。 */
  providerApiType?: 'openai' | 'anthropic' | 'openai-compatible';
  /** 用户在模型配置中明确验证并启用的兼容协议推理档位。 */
  configuredReasoningLevels?: readonly string[];
  /** 统一模型规格解析器给出的可用推理档位（仅作为已验证能力约束使用，绝不绕过协议边界）。 */
  resolvedReasoningLevels?: readonly string[];
  /** 外部引擎共享连接暴露的协议。 */
  sharedProtocol?: 'anthropic-messages' | 'openai-responses' | 'openai-chat-completions';
  /** 外部引擎共享连接的真实上游协议（省略时视为与 sharedProtocol 相同）。 */
  sharedUpstreamProtocol?: 'anthropic-messages' | 'openai-responses' | 'openai-chat-completions';
  /** 外部引擎探测到的原生模型清单。 */
  harnessModels?: readonly ReasoningModelOption[];
  /** 外部引擎配置的默认原生模型。 */
  harnessDefaultModel?: string;
}

function findNativeModelOption(
  models: readonly ReasoningModelOption[] | undefined,
  modelSource: 'default' | 'native' | 'creaone' | undefined,
  modelId: string | undefined,
  defaultModel: string | undefined,
  preferDefaultEntry = false,
): ReasoningModelOption | undefined {
  if (!models?.length) return undefined;
  if (modelSource === 'default' || !modelId || modelId === 'default') {
    if (preferDefaultEntry) {
      const alias = models.find(item => item.id === 'default');
      if (alias) return alias;
    }
    if (defaultModel) {
      const byDefaultId = models.find(item => item.id === defaultModel);
      if (byDefaultId) return byDefaultId;
    }
    return models.find(item => item.isDefault);
  }
  return models.find(item => item.id === modelId);
}

/**
 * 统一计算当前「Agent + 模型来源 + 模型 + 协议」真正生效的思考等级档位。
 * 返回空数组表示该组合尚未验证或不支持思考等级覆盖，前后端均须隐藏入口且不发送覆盖参数。
 */
export function resolveSupportedReasoningLevels(input: ReasoningCapabilityInput): ExplicitReasoningLevelValue[] {
  const {
    harnessId,
    modelSource,
    modelId,
    providerApiType,
    configuredReasoningLevels,
    resolvedReasoningLevels,
    sharedProtocol,
    sharedUpstreamProtocol,
    harnessModels,
    harnessDefaultModel,
  } = input;

  if (harnessId === 'creaone-native') {
    if (providerApiType === 'openai') {
      return supportedOpenAiReasoningLevels(modelId, 'openai-chat-completions');
    }
    if (providerApiType === 'anthropic' && supportsAnthropicThinkingModel(modelId)) {
      return [...EXPLICIT_REASONING_LEVELS];
    }
    // 兼容协议无法仅凭模型名推断能力；只有用户明确验证并配置的档位或统一规格确认的档位才开放。
    if (providerApiType === 'openai-compatible') {
      const configured = normalizeExplicitReasoningLevels(configuredReasoningLevels);
      if (configured.length > 0) return configured;
      return normalizeExplicitReasoningLevels(resolvedReasoningLevels);
    }
    return [];
  }

  if (harnessId === 'pi') {
    if (modelSource === 'creaone') {
      // 桥接 Chat Completions 不转换 thinking 预算，仅直连 Anthropic 思考型模型开放。
      const upstream = sharedUpstreamProtocol ?? sharedProtocol;
      if (sharedProtocol === 'anthropic-messages' && upstream === 'anthropic-messages' &&
          supportsAnthropicThinkingModel(modelId)) {
        return [...EXPLICIT_REASONING_LEVELS];
      }
      return [];
    }
    const matched = findNativeModelOption(harnessModels, modelSource, modelId, harnessDefaultModel);
    return normalizeExplicitReasoningLevels(matched?.supportedReasoningLevels);
  }

  if (harnessId === 'omp') {
    if (modelSource === 'creaone') return [];
    const matched = findNativeModelOption(harnessModels, modelSource, modelId, harnessDefaultModel);
    return normalizeExplicitReasoningLevels(matched?.supportedReasoningLevels);
  }

  if (harnessId === 'codex') {
    if (modelSource === 'creaone') {
      const upstream = sharedUpstreamProtocol ?? sharedProtocol;
      if (sharedProtocol === 'openai-responses' && upstream === 'openai-responses') {
        return supportedOpenAiReasoningLevels(modelId, 'openai-responses');
      }
      return [];
    }
    const matched = findNativeModelOption(harnessModels, modelSource, modelId, harnessDefaultModel);
    return normalizeExplicitReasoningLevels(matched?.supportedReasoningLevels);
  }

  if (harnessId === 'claude-code') {
    if (modelSource === 'creaone') {
      const upstream = sharedUpstreamProtocol ?? sharedProtocol;
      if (sharedProtocol === 'anthropic-messages' && upstream === 'anthropic-messages' &&
          supportsClaudeEffortModel(modelId)) {
        return [...EXPLICIT_REASONING_LEVELS];
      }
      return [];
    }
    const matched = findNativeModelOption(harnessModels, modelSource, modelId, harnessDefaultModel, true);
    return normalizeExplicitReasoningLevels(matched?.supportedReasoningLevels);
  }

  // MiMo Code、OpenCode 及其他 ACP 引擎尚未通过统一的思考等级能力验证，一律不开放。
  return [];
}

/** 按受支持档位校验请求的思考等级：不支持或为 auto 时统一归一为 auto（不发覆盖参数）。 */
export function normalizeReasoningForTarget(
  requested: ReasoningLevelValue | undefined,
  supported: readonly ExplicitReasoningLevelValue[],
): ReasoningLevelValue {
  if (!requested || requested === 'auto') return 'auto';
  return supported.includes(requested) ? requested : 'auto';
}
