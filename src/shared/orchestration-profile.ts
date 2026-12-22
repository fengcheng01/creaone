import { NATIVE_HARNESS, orchestrationRoleIdSchema } from './contract.ts';
import type {
  AutonomousCollaborationConfig, AutonomousTurnSnapshot, CollaborationMode, HarnessId, OrchestrationModelSource,
  OrchestrationPreset, OrchestrationProfile, OrchestrationRoleConfig, OrchestrationRoleId, WorkflowImplementationMode,
} from './contract.ts';

export const orchestrationRoles = orchestrationRoleIdSchema.options;
export const orchestrationRoleNames: Record<OrchestrationRoleId, string> = {
  planner: '规划与架构', frontend: '前端实现', backend: '后端实现', reviewer: '只读审测',
};

function preset(id: string, name: string, description: string,
  planner: HarnessId, frontend: HarnessId, backend: HarnessId, reviewer: HarnessId,
  implementationMode: WorkflowImplementationMode = 'standard'): OrchestrationPreset {
  return { id, name, description, implementationMode, roles: {
    planner: { harnessId: planner }, frontend: { harnessId: frontend },
    backend: { harnessId: backend }, reviewer: { harnessId: reviewer },
  } };
}

export const ORCHESTRATION_PRESETS = [
  preset('unified-implementation', '统一实现', '需求分析后由一个 Agent 在同一执行工作区完成所需改动，再进入只读审查验收。',
    'antigravity', 'antigravity', 'antigravity', 'claude-code', 'unified'),
  preset('all-star', '全明星多引擎', 'Antigravity 规划并实现前端，Codex 实现后端，Claude Code 审测。',
    'antigravity', 'antigravity', 'codex', 'claude-code'),
];

export const LEGACY_ORCHESTRATION_PRESETS = [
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

/** 普通聊天自主协同的默认配置；与 autonomousCollaborationConfigSchema 的各项默认值保持一致。 */
export const DEFAULT_AUTONOMOUS_COLLABORATION_CONFIG: AutonomousCollaborationConfig = {
  defaultMode: 'auto',
  harnessPolicy: 'auto_all',
  enabledHarnesses: [],
  maxConcurrency: 4,
  preferWorktreeForWrites: true,
};

export const DEFAULT_ORCHESTRATION_PROFILE: OrchestrationProfile = {
  presetId: ORCHESTRATION_PRESETS[0].id,
  implementationMode: 'unified',
  roles: presetRoleConfigs(ORCHESTRATION_PRESETS[0]),
  requirePlanApproval: true,
  useWorktreeForParallel: true,
  maxReviewRounds: 5,
  haltOnContractConflict: true,
  haltOnRepeatedError: true,
  injectIntoMasterPrompt: true,
  autonomous: DEFAULT_AUTONOMOUS_COLLABORATION_CONFIG,
};

/** 旧版档案没有 autonomous 字段时填充默认值，不写回存储。 */
export function resolveAutonomousConfig(profile: Pick<OrchestrationProfile, 'autonomous'>): AutonomousCollaborationConfig {
  return { ...DEFAULT_AUTONOMOUS_COLLABORATION_CONFIG, ...profile.autonomous };
}

/**
 * 在消息受理或入队瞬间冻结本轮协同配置：之后修改设置只影响后续新提交的消息。
 * 显式传入的模式覆盖默认模式。
 */
export function freezeAutonomousSnapshot(
  config: AutonomousCollaborationConfig, mode?: CollaborationMode, frozenAt = new Date().toISOString(),
): AutonomousTurnSnapshot {
  return {
    mode: mode ?? config.defaultMode,
    harnessPolicy: config.harnessPolicy,
    enabledHarnesses: [...config.enabledHarnesses],
    maxConcurrency: config.maxConcurrency,
    preferWorktreeForWrites: config.preferWorktreeForWrites,
    frozenAt,
  };
}
