/**
 * 厂商缓存能力分类（不硬编码所有模型使用同一 TTL）：
 * - unknown：未知或未观测到缓存能力
 * - ephemeral_short：短生命周期临时缓存（如部分 API 默认数分钟级窗口）
 * - ephemeral_long：长生命周期临时缓存（如部分订阅或显式长 TTL 路由）
 * - disk_prefix：基于前缀匹配的硬盘上下文缓存（如 DeepSeek Context Caching on Disk）
 */
export type ProviderCacheCapability = 'unknown' | 'ephemeral_short' | 'ephemeral_long' | 'disk_prefix';

export interface CompactionStrategyInput {
  contextWindow?: number;
  usedTokens: number;
  tokenGrowthPerTurn: number;
  recentUncachedTokens: number;
  /** 真实观测到的加权缓存命中率（0~100）；未上报时必须传 null。 */
  observedCacheHitRate: number | null;
  idleMs: number;
  providerCacheCapability: ProviderCacheCapability;
  remainingWorkEstimate: 'small' | 'medium' | 'large';
  supportsNativeCompaction: boolean;
}

export interface CompactionStrategyDecision {
  action: 'none' | 'native_compact' | 'structured_handoff';
  coldCacheRisk: boolean;
  utilizationRatio: number | null;
  /** 永不为了提高命中率发送空请求或保活 ping。 */
  neverSendKeepAlivePing: true;
  reason: string;
}

/**
 * 参考 T3 Code（providers-claude.md）与 DeepSeek KV Cache 前缀机制的压缩决策器：
 * - 不硬编码所有模型统一 TTL，仅结合厂商能力类型与真实观测到的命中率判定冷缓存风险；
 * - 剩余工作量很小时尽量避免不必要压缩，防止额外付费请求与上下文丢失；
 * - 冷缓存且上下文巨大时，优先权衡结构化交接，避免无意义的大额冷缓存写入后再立刻丢弃；
 * - 绝不发送空请求或保活 ping，且调用方必须将实际压缩请求纳入同一任务预算。
 */
export function evaluateCompactionStrategy(input: CompactionStrategyInput): CompactionStrategyDecision {
  const window = input.contextWindow && input.contextWindow > 0 ? input.contextWindow : undefined;
  const utilizationRatio = window ? Math.min(1, Math.max(0, input.usedTokens / window)) : null;

  // 仅依据厂商声明能力与真实观测命中率综合评估冷缓存风险，不虚构统一 TTL。
  const observedCold = input.observedCacheHitRate !== null && input.observedCacheHitRate < 25;
  const capabilitySusceptible =
    (input.providerCacheCapability === 'ephemeral_short' && input.idleMs >= 5 * 60_000) ||
    (input.providerCacheCapability === 'ephemeral_long' && input.idleMs >= 60 * 60_000);
  const coldCacheRisk = observedCold || capabilitySusceptible;

  const growthTurnsLeft = window && input.tokenGrowthPerTurn > 0
    ? Math.max(0, (window - input.usedTokens) / input.tokenGrowthPerTurn)
    : Infinity;

  const highPressure = (utilizationRatio !== null && utilizationRatio >= 0.78) || growthTurnsLeft <= 2;

  if (!highPressure) {
    if (coldCacheRisk && input.usedTokens >= 100_000 && input.remainingWorkEstimate === 'large') {
      return {
        action: 'structured_handoff',
        coldCacheRisk: true,
        utilizationRatio,
        neverSendKeepAlivePing: true,
        reason: '观测到冷缓存风险且历史上下文较大、后续工作量仍多，建议采用结构化交接以避免大额冷缓存重复写入。',
      };
    }
    return {
      action: 'none',
      coldCacheRisk,
      utilizationRatio,
      neverSendKeepAlivePing: true,
      reason: '当前上下文窗口余量充足，无需执行压缩或交接，继续保持前缀连续性。',
    };
  }

  if (input.remainingWorkEstimate === 'small' && (utilizationRatio === null || utilizationRatio < 0.9)) {
    return {
      action: 'none',
      coldCacheRisk,
      utilizationRatio,
      neverSendKeepAlivePing: true,
      reason: '预计剩余工作量较小且尚未逼近硬上限，暂不额外发起付费压缩请求。',
    };
  }

  if (coldCacheRisk && input.usedTokens >= 80_000) {
    return {
      action: 'structured_handoff',
      coldCacheRisk: true,
      utilizationRatio,
      neverSendKeepAlivePing: true,
      reason: '高上下文压力叠加冷缓存风险：直接原生压缩会产生一次性大额未命中/写入成本，改用结构化任务交接更经济且保留关键证据。',
    };
  }

  if (input.supportsNativeCompaction) {
    return {
      action: 'native_compact',
      coldCacheRisk,
      utilizationRatio,
      neverSendKeepAlivePing: true,
      reason: '上下文使用率或增长速度接近上限，且处于热缓存/支持原生压缩状态，执行受预算管控的原生压缩。',
    };
  }

  return {
    action: 'structured_handoff',
    coldCacheRisk,
    utilizationRatio,
    neverSendKeepAlivePing: true,
    reason: '当前引擎不支持原生压缩，采用结构化摘要交接以控制后续未命中输入。',
  };
}
