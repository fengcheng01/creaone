/**
 * 前后端共用的模型来源继承与歧义判定规则（零 Node/DOM 依赖）。
 * - 明确来源（native / creaone）与纯继承（inherit 且 modelId 为空）保持原义。
 * - 旧配置仅记录 modelId 且 modelSource 为 inherit 时，若存在跨渠道或跨厂商歧义，
 *   一律判定为 ambiguous，由后端阻断启动并在前端标为错误要求用户重新选择。
 */

export type ModelPolicySource = 'inherit' | 'native' | 'creaone';

export interface InheritedModelPolicyInput {
  harnessId: string;
  modelSource?: ModelPolicySource;
  sharedConnectionId?: string;
  modelId?: string;
  harnessDefaultSharedConnectionId?: string;
  harnessDefaultSharedModelId?: string;
  harnessDefaultModel?: string;
  nativeModelIds?: readonly string[];
  compatibleConnections: ReadonlyArray<{ id: string; models: readonly string[] }>;
}

export type InheritedModelPolicyDecision =
  | { kind: 'native'; modelId: string; fromInherit: boolean }
  | { kind: 'creaone'; connectionId: string; modelId: string; fromInherit: boolean }
  | { kind: 'missing_connection'; reason: string }
  | { kind: 'ambiguous'; reason: string; modelId: string };

const NATIVE_HARNESS_ID = 'creaone-native';

export function resolveInheritedModelPolicy(
  input: InheritedModelPolicyInput,
): InheritedModelPolicyDecision {
  const requestedSource: ModelPolicySource =
    input.modelSource ?? (input.sharedConnectionId ? 'creaone' : 'inherit');
  const trimmedModelId = (input.modelId ?? '').trim();

  if (input.harnessId === NATIVE_HARNESS_ID || requestedSource === 'native') {
    return {
      kind: 'native',
      modelId: trimmedModelId || input.harnessDefaultModel || '',
      fromInherit: false,
    };
  }

  if (requestedSource === 'creaone') {
    if (!input.sharedConnectionId) {
      return {
        kind: 'missing_connection',
        reason: '已选择 CreaOne 模型但缺少连接信息，请重新选择具体厂商与模型',
      };
    }
    return {
      kind: 'creaone',
      connectionId: input.sharedConnectionId,
      modelId: trimmedModelId,
      fromInherit: false,
    };
  }

  // requestedSource === 'inherit'
  const defaultSharedConnectionId = input.harnessDefaultSharedConnectionId || '';
  const defaultSharedModelId = (input.harnessDefaultSharedModelId ?? '').trim();

  // 未指定模型名：明确继承引擎默认来源
  if (!trimmedModelId) {
    if (defaultSharedConnectionId) {
      return {
        kind: 'creaone',
        connectionId: defaultSharedConnectionId,
        modelId: defaultSharedModelId,
        fromInherit: true,
      };
    }
    return {
      kind: 'native',
      modelId: input.harnessDefaultModel || '',
      fromInherit: true,
    };
  }

  // 旧配置仅记录了 modelId 且未明确来源，严格核查是否存在跨渠道或跨厂商歧义
  const matchingConnections = input.compatibleConnections.filter(conn =>
    conn.models.includes(trimmedModelId));
  const inNativeList = Boolean(input.nativeModelIds?.includes(trimmedModelId));
  const hasKnownNativeList = Boolean(input.nativeModelIds && input.nativeModelIds.length > 0);

  if (!defaultSharedConnectionId) {
    if (matchingConnections.length > 0) {
      return {
        kind: 'ambiguous',
        modelId: trimmedModelId,
        reason: `旧配置仅记录了模型「${trimmedModelId}」且未明确来源（inherit），但该模型存在于 CreaOne 共享连接中；为避免误请求原生渠道或猜错厂商，请重新选择明确来源`,
      };
    }
    return {
      kind: 'native',
      modelId: trimmedModelId,
      fromInherit: true,
    };
  }

  // 引擎已配置默认共享连接：排查原生同名、多共享厂商同名、不在默认连接允许列表及原生列表未知等歧义
  if (inNativeList) {
    return {
      kind: 'ambiguous',
      modelId: trimmedModelId,
      reason: `旧配置仅记录了模型「${trimmedModelId}」且未明确来源（inherit），同时存在引擎默认共享连接与同名原生模型；请重新选择明确来源`,
    };
  }
  if (matchingConnections.length > 1) {
    return {
      kind: 'ambiguous',
      modelId: trimmedModelId,
      reason: `旧配置仅记录了模型「${trimmedModelId}」且未明确来源（inherit），且多个 CreaOne 厂商连接均包含该模型；请重新选择具体厂商连接`,
    };
  }
  if (!matchingConnections.some(conn => conn.id === defaultSharedConnectionId)) {
    return {
      kind: 'ambiguous',
      modelId: trimmedModelId,
      reason: `旧配置仅记录了模型「${trimmedModelId}」且未明确来源（inherit），该模型不在当前引擎默认共享连接中，无法确认应走原生还是其他厂商；请重新选择明确来源`,
    };
  }
  if (trimmedModelId === defaultSharedModelId || hasKnownNativeList) {
    return {
      kind: 'creaone',
      connectionId: defaultSharedConnectionId,
      modelId: trimmedModelId,
      fromInherit: true,
    };
  }
  return {
    kind: 'ambiguous',
    modelId: trimmedModelId,
    reason: `旧配置仅记录了模型「${trimmedModelId}」且未明确来源（inherit），当前无法确认原生列表是否包含同名模型；请重新选择明确来源`,
  };
}
