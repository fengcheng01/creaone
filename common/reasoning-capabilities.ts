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

export interface ReasoningCapabilityInput {
  harnessId: string;
  modelSource?: 'default' | 'native' | 'creaone';
  modelId?: string;
  /** 内置引擎当前选中供应商的接口类型。 */
  providerApiType?: 'openai' | 'anthropic' | 'openai-compatible';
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
    sharedProtocol,
    sharedUpstreamProtocol,
    harnessModels,
    harnessDefaultModel,
  } = input;

  if (harnessId === 'creaone-native') {
    if (providerApiType === 'openai') return [...EXPLICIT_REASONING_LEVELS];
    if (providerApiType === 'anthropic' && supportsAnthropicThinkingModel(modelId)) {
      return [...EXPLICIT_REASONING_LEVELS];
    }
    // openai-compatible 线路默认不宣称支持思考等级，避免向不兼容上游硬塞推理参数。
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

  if (harnessId === 'codex') {
    if (modelSource === 'creaone') {
      const upstream = sharedUpstreamProtocol ?? sharedProtocol;
      if (sharedProtocol === 'openai-responses' && upstream === 'openai-responses') {
        return [...EXPLICIT_REASONING_LEVELS];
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
