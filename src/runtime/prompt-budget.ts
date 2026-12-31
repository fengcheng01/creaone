import { NATIVE_HARNESS, type HarnessId, type WorkflowModelBinding } from '../shared/contract.ts';
import { ApiError } from '../shared/errors.ts';
import type { Store } from '../storage/db.ts';
import { resolveDefaultMaxOutputTokens, type ModelSelection, type Models } from './models.ts';
import { resolveSingleRequestBudget, type SingleRequestWindowSpec } from './request-footprint.ts';
import type { SharedModelRouter } from './shared-model-router.ts';

export interface ResolvedPromptBudget {
  maxInputTokens: number;
  spec: SingleRequestWindowSpec;
  selection: ModelSelection;
}

/**
 * 第六轮 P1-3：统一解析 DAG/Worker 派发前单次请求输入预算。
 * - 复用真实请求的供应商、连接、协议与模型选择逻辑，确保手动共享连接的连接级覆盖生效；
 * - 已知连接或供应商解析异常明确抛出，绝不静默吞错回退为未知窗口；
 * - 移除与实际系统提示/工具开销脱节的固定 4,096 扣除与 Math.max(512, ...) 硬塞最低值，
 *   统一使用 resolveSingleRequestBudget 计算真实输入上限（原生 Worker 在工具与系统提示确定后还会再复算）。
 */
/**
 * 原生模型选择公共辅助：优先尊重会话默认供应商，避免同名模型误命中其他供应商；
 * 若显式指定了不在会话默认供应商中的模型 ID，再按全局供应商列表解析。
 */
export function selectNativeModel(
  store: Pick<Store, 'sessionProvider'> & Partial<Pick<Store, 'provider'>>,
  models: Pick<Models, 'select'>,
  sessionId: string | undefined,
  modelId: string | undefined,
): ModelSelection {
  const sessionProvider = sessionId ? store.sessionProvider(sessionId) : undefined;
  const trimmedModel = modelId?.trim() || undefined;
  if (!trimmedModel) {
    return models.select(sessionProvider, undefined);
  }
  if (sessionProvider && typeof store.provider === 'function') {
    try {
      const provider = store.provider(sessionProvider);
      if (provider.models.includes(trimmedModel)) {
        return models.select(sessionProvider, trimmedModel);
      }
    } catch {
      // 会话绑定供应商已删除时交由 models.select 按模型 ID 解析或给出明确错误。
    }
  }
  return models.select(undefined, trimmedModel);
}

export function resolvePromptBudgetForBinding(input: {
  sessionId?: string;
  harnessId: HarnessId;
  modelBinding?: WorkflowModelBinding;
  store: Pick<Store, 'sessionProvider'> & Partial<Pick<Store, 'provider'>>;
  models: Pick<Models, 'select' | 'resolveContextWindow'>;
  sharedModels: Pick<SharedModelRouter, 'resolveSelection'>;
}): ResolvedPromptBudget | undefined {
  const { sessionId, harnessId, modelBinding, store, models, sharedModels } = input;
  let selection: ModelSelection | undefined;
  if (modelBinding?.source === 'creaone') {
    if (!modelBinding.connectionId) {
      throw new ApiError(40001, '共享模型绑定缺少连接 ID，无法解析模型输入窗口');
    }
    selection = sharedModels.resolveSelection(modelBinding.connectionId, modelBinding.modelId || undefined);
  } else if (harnessId === NATIVE_HARNESS) {
    selection = selectNativeModel(store, models, sessionId, modelBinding?.modelId);
  }
  if (!selection) return undefined;

  const spec = models.resolveContextWindow(selection);
  const windowSpec: SingleRequestWindowSpec = {
    contextWindow: spec.tokens,
    ...(spec.budgetMode ? { budgetMode: spec.budgetMode } : {}),
    ...(spec.maxInputTokens !== undefined ? { maxInputTokens: spec.maxInputTokens } : {}),
    ...(spec.maxOutputTokens !== undefined ? { maxOutputTokens: spec.maxOutputTokens } : {}),
    requiresMaxOutputTokens: (selection.transport?.protocol ?? selection.provider.apiType) === 'anthropic-messages'
      || selection.provider.apiType === 'anthropic',
    defaultRequiredOutputTokens: resolveDefaultMaxOutputTokens({
      ...selection,
      protocol: selection.transport?.protocol,
    }),
  };
  const base = resolveSingleRequestBudget(windowSpec, 0);
  if (!spec.tokens || spec.tokens <= 0 || !Number.isFinite(base.inputLimit) || base.inputLimit <= 0) {
    return undefined;
  }
  return { maxInputTokens: base.inputLimit, spec: windowSpec, selection };
}
