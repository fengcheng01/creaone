import type { ContextUsageObservation, ContextUsageState, HarnessId, Session } from '../../shared/contract.ts';

export interface ContextUsageIdentity {
  externalSessionId?: string;
  harnessId: HarnessId;
  routeId: string;
  compactionEpoch: number;
}

/**
 * 校验历史占用读数是否仍描述同一个原生上下文代次。
 * 模型切换不改写原生线程，因此旧读数仍可用于比较新的目标窗口；线程、路由或压缩代次变化则只能拒绝消费。
 */
export function qualifyContextUsage(
  observation: ContextUsageObservation | undefined,
  identity: ContextUsageIdentity,
): { state: ContextUsageState; tokens?: number } {
  if (!observation || !Number.isSafeInteger(observation.tokens) || observation.tokens <= 0) {
    return { state: 'unknown' };
  }
  if (!observation.externalSessionId || !identity.externalSessionId ||
      !observation.harnessId || !observation.modelId || !observation.modelSource ||
      !Number.isSafeInteger(observation.compactionEpoch)) {
    return { state: 'unknown' };
  }
  if (observation.externalSessionId !== identity.externalSessionId ||
      observation.harnessId !== identity.harnessId ||
      observation.routeId !== identity.routeId ||
      observation.compactionEpoch !== identity.compactionEpoch) {
    return { state: 'stale' };
  }
  return { state: 'effective', tokens: observation.tokens };
}

export function contextUsageObservation(input: {
  tokens: number;
  externalSessionId: string;
  harnessId: HarnessId;
  modelId: string;
  modelSource: NonNullable<Session['activeModelSource']>;
  routeId: string;
  compactionEpoch: number;
  observedAt?: string;
}): ContextUsageObservation | undefined {
  if (!Number.isSafeInteger(input.tokens) || input.tokens <= 0 || !input.externalSessionId ||
      !input.modelId || !Number.isSafeInteger(input.compactionEpoch)) return undefined;
  return {
    tokens: input.tokens,
    state: 'effective',
    externalSessionId: input.externalSessionId,
    harnessId: input.harnessId,
    modelId: input.modelId,
    modelSource: input.modelSource,
    routeId: input.routeId,
    compactionEpoch: input.compactionEpoch,
    observedAt: input.observedAt ?? new Date().toISOString(),
  };
}
