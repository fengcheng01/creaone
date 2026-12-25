export {
  FALLBACK_CONTEXT_WINDOW,
  MAX_CONTEXT_WINDOW_TOKENS,
  MODEL_SPEC_LIBRARY_VERSION,
  OFFICIAL_MODEL_SPECS,
  OFFICIAL_MODEL_SPECS_VERIFIED_AT,
  normalizeContextWindowTokens,
  parseDiscoveredModelMetadata,
  resolveContextWindow,
} from '../../common/model-specs.ts';
export type {
  ContextBudgetMode,
  ContextWindowResolution,
  ContextWindowSource,
  ModelConnectionMetadata,
  OfficialModelSpec,
  ResolveContextWindowInput,
  RoutingCapacityConfidence,
} from '../../common/model-specs.ts';

export const CONTEXT_WINDOW_SOURCES = ['user', 'discovered', 'provider', 'official', 'fallback'] as const;
export const DISCOVERED_CTX_TTL_MS = 30 * 24 * 60 * 60 * 1000;

export function isContextWindowSource(value: unknown): value is import('../../common/model-specs.ts').ContextWindowSource {
  return typeof value === 'string' && (CONTEXT_WINDOW_SOURCES as readonly string[]).includes(value);
}
