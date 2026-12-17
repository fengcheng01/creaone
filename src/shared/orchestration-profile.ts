import { NATIVE_HARNESS, orchestrationRoleIdSchema } from './contract.ts';
import type {
  HarnessId, OrchestrationModelSource, OrchestrationPreset, OrchestrationProfile, OrchestrationRoleConfig, OrchestrationRoleId,
} from './contract.ts';

export const orchestrationRoles = orchestrationRoleIdSchema.options;
export const orchestrationRoleNames: Record<OrchestrationRoleId, string> = {
  planner: '规划与架构', frontend: '前端实现', backend: '后端实现', reviewer: '只读审测',
};

function preset(id: string, name: string, description: string,
  planner: HarnessId, frontend: HarnessId, backend: HarnessId, reviewer: HarnessId): OrchestrationPreset {
  return { id, name, description, roles: {
    planner: { harnessId: planner }, frontend: { harnessId: frontend },
    backend: { harnessId: backend }, reviewer: { harnessId: reviewer },
  } };
}

export const ORCHESTRATION_PRESETS = [
  preset('all-star', '全明星多引擎', 'Antigravity 规划并实现前端，Codex 实现后端，Claude Code 审测。',
    'antigravity', 'antigravity', 'codex', 'claude-code'),
  preset('claude-codex', 'Claude + Codex 双核', 'Claude Code 负责规划、前端与审测，Codex 负责后端。',
    'claude-code', 'claude-code', 'codex', 'claude-code'),
  preset('deepseek-opencode', 'DeepSeek + OpenCode 轻快', 'DeepSeek Harness 负责规划、后端与审测，OpenCode 负责前端。',
    'deepseek-harness', 'opencode', 'deepseek-harness', 'deepseek-harness'),
  preset('creaone-native-only', 'CreaOne 全内置零依赖', '四个角色均使用 CreaOne 内置引擎。',
    NATIVE_HARNESS, NATIVE_HARNESS, NATIVE_HARNESS, NATIVE_HARNESS),
];

export function mapOrchestrationRoles<T>(map: (role: OrchestrationRoleId) => T): Record<OrchestrationRoleId, T> {
  return { planner: map('planner'), frontend: map('frontend'), backend: map('backend'), reviewer: map('reviewer') };
}

export function effectiveOrchestrationModelSource(
  role: Pick<OrchestrationRoleConfig, 'modelSource' | 'sharedConnectionId'>,
): OrchestrationModelSource {
  return role.modelSource ?? (role.sharedConnectionId ? 'creaone' : 'inherit');
}

export function presetRoleConfigs(preset: OrchestrationPreset): OrchestrationProfile['roles'] {
  return mapOrchestrationRoles(role => {
    const config = preset.roles[role];
    const modelSource = config.modelSource ?? (config.sharedConnectionId ? 'creaone' : 'inherit');
    return {
      harnessId: config.harnessId, modelId: config.modelId ?? '', modelSource,
      ...(modelSource === 'creaone' && config.sharedConnectionId
        ? { sharedConnectionId: config.sharedConnectionId } : {}),
      extraPrompt: '',
    };
  });
}

export const DEFAULT_ORCHESTRATION_PROFILE: OrchestrationProfile = {
  presetId: ORCHESTRATION_PRESETS[0].id,
  roles: presetRoleConfigs(ORCHESTRATION_PRESETS[0]),
  requirePlanApproval: true,
  useWorktreeForParallel: true,
  maxReviewRounds: 5,
  haltOnContractConflict: true,
  haltOnRepeatedError: true,
  injectIntoMasterPrompt: true,
};
