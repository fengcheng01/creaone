/**
 * 内置多 Agent 闭环编排流水线纯逻辑工具
 * 包含内置预设兜底、角色与状态文案映射、配置校验、进度条投影及斜杠命令解析
 * 无 React / DOM 强依赖，供前端组件、Store 与 Node 单元测试共用
 */

import type {
  HarnessId,
  OrchestrationPreset,
  OrchestrationProfile,
  OrchestrationRoleConfig,
  OrchestrationRoleId,
  WorkflowHaltReason,
  WorkflowImplementationMode,
  WorkflowReviewIssue,
  WorkflowRun,
  WorkflowRunMode,
  WorkflowRunStatus,
  WorkflowStageRecord
} from "../types/contract.ts";

import {
  DEFAULT_AUTONOMOUS_COLLABORATION_CONFIG,
  MAX_AUTONOMOUS_HARNESSES,
  normalizeAutonomousConfig
} from "./collaborationMode.ts";
/** 四大编排角色固定顺序 */
export const ORCHESTRATION_ROLE_ORDER: OrchestrationRoleId[] = [
  "planner",
  "frontend",
  "backend",
  "reviewer"
];

/** 四大编排角色中文元数据 */
export const ORCHESTRATION_ROLE_META: Record<
  OrchestrationRoleId,
  {
    id: OrchestrationRoleId;
    label: string;
    shortLabel: string;
    icon: string;
    description: string;
    constraintTag: string;
  }
> = {
  planner: {
    id: "planner",
    label: "规划与架构",
    shortLabel: "规划",
    icon: "🧭",
    description: "只读分析需求并输出架构规格书（Spec）与任务拆解（Tasks）",
    constraintTag: "强制只读"
  },
  frontend: {
    id: "frontend",
    label: "前端实现",
    shortLabel: "前端",
    icon: "🎨",
    description: "负责 UI 组件、交互状态、样式适配与前端构建/类型验证",
    constraintTag: "独立 Worktree / 读写"
  },
  backend: {
    id: "backend",
    label: "后端实现",
    shortLabel: "后端",
    icon: "⚙️",
    description: "负责数据模型、业务逻辑、接口路由与服务端测试验证",
    constraintTag: "独立 Worktree / 读写"
  },
  reviewer: {
    id: "reviewer",
    label: "只读审测",
    shortLabel: "审测",
    icon: "🔍",
    description: "只读核验规格落实、代码缺陷与测试结果，输出结构化问题单",
    constraintTag: "强制只读"
  }
};

/** 流水线执行模式元数据 */
export const WORKFLOW_MODE_OPTIONS: Array<{
  id: WorkflowRunMode;
  label: string;
  shortLabel: string;
  description: string;
  involvedRoles: OrchestrationRoleId[];
}> = [
  {
    id: "full",
    label: "全栈闭环",
    shortLabel: "全栈",
    description: "规划 -> 人工门禁 -> 按依赖实现与合并 -> 只读审测与返工",
    involvedRoles: ["planner", "frontend", "backend", "reviewer"]
  },
  {
    id: "frontend_only",
    label: "仅前端",
    shortLabel: "仅前端",
    description: "规划 -> 人工门禁 -> 前端实现 -> 只读审测与返工",
    involvedRoles: ["planner", "frontend", "reviewer"]
  },
  {
    id: "backend_only",
    label: "仅后端",
    shortLabel: "仅后端",
    description: "规划 -> 人工门禁 -> 后端实现 -> 只读审测与返工",
    involvedRoles: ["planner", "backend", "reviewer"]
  },
  {
    id: "review_only",
    label: "仅审测修复",
    shortLabel: "仅审测",
    description: "跳过规划，直接由审测引擎检查并按责任端定向返工修复",
    involvedRoles: ["reviewer", "frontend", "backend"]
  }
];

export const DEFAULT_ORCHESTRATION_PRESETS: OrchestrationPreset[] = [
  {
    id: "unified-implementation",
    name: "统一实现",
    description: "需求分析后由一个 Agent 在同一执行工作区完成所需改动，再进入只读审查验收（默认推荐）",
    implementationMode: "unified",
    roles: {
      planner: { harnessId: "antigravity" },
      frontend: { harnessId: "antigravity" },
      backend: { harnessId: "antigravity" },
      reviewer: { harnessId: "claude-code" }
    }
  },
  {
    id: "all-star",
    name: "全明星多引擎",
    description: "Antigravity 规划与前端 + Codex 后端 + Claude Code 只读审测",
    implementationMode: "standard",
    roles: {
      planner: { harnessId: "antigravity" },
      frontend: { harnessId: "antigravity" },
      backend: { harnessId: "codex" },
      reviewer: { harnessId: "claude-code" }
    }
  }
];

/** 默认全局编排配置（对应 unified-implementation 预设） */
export const DEFAULT_ORCHESTRATION_PROFILE: OrchestrationProfile = {
  presetId: "unified-implementation",
  implementationMode: "unified",
  roles: {
    planner: { harnessId: "antigravity", modelId: "", modelSource: "inherit", extraPrompt: "" },
    frontend: { harnessId: "antigravity", modelId: "", modelSource: "inherit", extraPrompt: "" },
    backend: { harnessId: "antigravity", modelId: "", modelSource: "inherit", extraPrompt: "" },
    reviewer: { harnessId: "claude-code", modelId: "", modelSource: "inherit", extraPrompt: "" }
  },
  requirePlanApproval: true,
  useWorktreeForParallel: true,
  maxReviewRounds: 3,
  haltOnContractConflict: true,
  haltOnRepeatedError: true,
  injectIntoMasterPrompt: true,
  autonomous: { ...DEFAULT_AUTONOMOUS_COLLABORATION_CONFIG }
};

/** 活跃态状态集合 */
const ACTIVE_WORKFLOW_STATUSES = new Set<WorkflowRunStatus>([
  "planning",
  "awaiting_approval",
  "implementing",
  "reviewing",
  "fixing"
]);

/** 解析 ISO 时间戳毫秒值 */
function parseTimeMs(iso: string | null | undefined): number {
  if (!iso) return 0;
  const ts = Date.parse(iso);
  return Number.isNaN(ts) ? 0 : ts;
}

/** 限制最大审测轮次在 1..5 范围内 */
export function clampMaxReviewRounds(value: number | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return DEFAULT_ORCHESTRATION_PROFILE.maxReviewRounds ?? 3;
  }
  return Math.max(1, Math.min(5, Math.round(value)));
}

/** 深拷贝编排配置对象 */
export function cloneOrchestrationProfile(profile: OrchestrationProfile): OrchestrationProfile {
  return {
    presetId: profile.presetId,
    ...(profile.implementationMode ? { implementationMode: profile.implementationMode } : {}),
    roles: {
      planner: { ...profile.roles.planner },
      frontend: { ...profile.roles.frontend },
      backend: { ...profile.roles.backend },
      reviewer: { ...profile.roles.reviewer }
    },
    requirePlanApproval: Boolean(profile.requirePlanApproval),
    useWorktreeForParallel: Boolean(profile.useWorktreeForParallel),
    maxReviewRounds: clampMaxReviewRounds(profile.maxReviewRounds),
    haltOnContractConflict: Boolean(profile.haltOnContractConflict),
    haltOnRepeatedError: Boolean(profile.haltOnRepeatedError),
    injectIntoMasterPrompt: Boolean(profile.injectIntoMasterPrompt),
    // 自主协同配置随档案一起深拷贝，设置页草稿不与已保存配置共享数组。
    autonomous: normalizeAutonomousConfig(profile.autonomous)
  };
}

/** 规范化补全编排配置（缺失字段按默认值兜底） */
export function normalizeOrchestrationProfile(
  raw?: Partial<OrchestrationProfile> | null
): OrchestrationProfile {
  const base = cloneOrchestrationProfile(DEFAULT_ORCHESTRATION_PROFILE);
  if (!raw) return base;

  const roles = { ...base.roles };
  for (const role of ORCHESTRATION_ROLE_ORDER) {
    const incoming = raw.roles?.[role];
    if (incoming) {
      const modelSource =
        incoming.modelSource === "native" || incoming.modelSource === "creaone"
          ? incoming.modelSource
          : incoming.sharedConnectionId
            ? "creaone"
            : "inherit";
      roles[role] = {
        harnessId:
          typeof incoming.harnessId === "string" && incoming.harnessId.trim()
            ? (incoming.harnessId.trim() as HarnessId)
            : base.roles[role].harnessId,
        modelId: typeof incoming.modelId === "string" ? incoming.modelId : base.roles[role].modelId,
        modelSource,
        ...(modelSource === "creaone" && typeof incoming.sharedConnectionId === "string"
          ? { sharedConnectionId: incoming.sharedConnectionId }
          : {}),
        extraPrompt:
          typeof incoming.extraPrompt === "string"
            ? incoming.extraPrompt
            : base.roles[role].extraPrompt
      };
    }
  }

  return {
    presetId:
      typeof raw.presetId === "string" && raw.presetId.trim()
        ? raw.presetId.trim()
        : base.presetId,
    implementationMode:
      raw.implementationMode === "standard" || raw.implementationMode === "unified"
        ? raw.implementationMode
        : raw.presetId === "unified-implementation"
          ? "unified"
          : raw.presetId
            ? "standard"
            : base.implementationMode,
    roles,
    requirePlanApproval:
      typeof raw.requirePlanApproval === "boolean"
        ? raw.requirePlanApproval
        : base.requirePlanApproval,
    useWorktreeForParallel:
      typeof raw.useWorktreeForParallel === "boolean"
        ? raw.useWorktreeForParallel
        : base.useWorktreeForParallel,
    maxReviewRounds: clampMaxReviewRounds(raw.maxReviewRounds),
    haltOnContractConflict:
      typeof raw.haltOnContractConflict === "boolean"
        ? raw.haltOnContractConflict
        : base.haltOnContractConflict,
    haltOnRepeatedError:
      typeof raw.haltOnRepeatedError === "boolean"
        ? raw.haltOnRepeatedError
        : base.haltOnRepeatedError,
    injectIntoMasterPrompt:
      typeof raw.injectIntoMasterPrompt === "boolean"
        ? raw.injectIntoMasterPrompt
        : base.injectIntoMasterPrompt,
    autonomous: normalizeAutonomousConfig(raw.autonomous)
  };
}

/** 校验编排配置是否合法 */
export function validateOrchestrationProfile(profile: OrchestrationProfile): {
  valid: boolean;
  errors: string[];
} {
  const errors: string[] = [];

  const autonomous = profile.autonomous;
  if (autonomous) {
    if (!Number.isInteger(autonomous.maxConcurrency) || autonomous.maxConcurrency < 1 || autonomous.maxConcurrency > 4) {
      errors.push("自主协同最大并发数必须为 1 到 4 之间的整数");
    }
    if (autonomous.harnessPolicy === "manual" && autonomous.enabledHarnesses.some((id) => !id.trim())) {
      errors.push("自主协同可用引擎列表含有空标识");
    }
    if (autonomous.enabledHarnesses.length > MAX_AUTONOMOUS_HARNESSES) {
      errors.push(`自主协同可用引擎最多 ${MAX_AUTONOMOUS_HARNESSES} 个`);
    }
  }

  if (
    profile.maxReviewRounds !== undefined &&
    (!Number.isInteger(profile.maxReviewRounds) ||
      profile.maxReviewRounds < 1 ||
      profile.maxReviewRounds > 5)
  ) {
    errors.push("最大审测返工轮次必须为 1 到 5 之间的整数");
  }

  for (const role of ORCHESTRATION_ROLE_ORDER) {
    const cfg: OrchestrationRoleConfig | undefined = profile.roles[role];
    if (!cfg || typeof cfg.harnessId !== "string" || !cfg.harnessId.trim()) {
      errors.push(`角色「${ORCHESTRATION_ROLE_META[role].label}」必须指定执行引擎`);
      continue;
    }
    const source = cfg.modelSource ?? (cfg.sharedConnectionId ? "creaone" : "inherit");
    if (source === "creaone" && !cfg.sharedConnectionId) {
      errors.push(`角色「${ORCHESTRATION_ROLE_META[role].label}」选择共享模型时必须指定连接`);
    }
    if (source === "creaone" && !cfg.modelId.trim()) {
      errors.push(`角色「${ORCHESTRATION_ROLE_META[role].label}」选择共享模型时必须指定模型`);
    }
  }

  return {
    valid: errors.length === 0,
    errors
  };
}

/** 判定当前编排配置匹配哪一套预设模板，未完整匹配任何预设时返回 "custom" */
export function resolveMatchingPresetId(
  profile: OrchestrationProfile,
  presets: readonly OrchestrationPreset[] = DEFAULT_ORCHESTRATION_PRESETS
): string {
  const profileMode = orchestrationImplementationMode(profile, presets);
  for (const preset of presets) {
    if ((preset.implementationMode ?? "standard") !== profileMode) continue;
    const matched = presetRoleIds(preset).every((role) => {
      const current = profile.roles[role];
      const expected = preset.roles[role];
      if (!current || !expected) return false;
      if (current.harnessId !== expected.harnessId) return false;
      if (expected.modelId && current.modelId.trim() !== expected.modelId.trim()) {
        return false;
      }
      return true;
    });
    if (matched) return preset.id;
  }
  return "custom";
}

/** 将指定预设的四角色配置一键填充到编排配置中 */
export function applyOrchestrationPreset(
  profile: OrchestrationProfile,
  preset: OrchestrationPreset
): OrchestrationProfile {
  const next = cloneOrchestrationProfile(profile);
  next.presetId = preset.id;
  next.implementationMode = preset.implementationMode ?? "standard";
  for (const role of presetRoleIds(preset)) {
    const presetRole = preset.roles[role];
    if (presetRole) {
      const modelSource = presetRole.modelSource ?? (presetRole.sharedConnectionId ? "creaone" : "inherit");
      next.roles[role] = {
        ...next.roles[role],
        harnessId: presetRole.harnessId,
        modelId: presetRole.modelId ?? "",
        modelSource,
        sharedConnectionId: modelSource === "creaone" ? presetRole.sharedConnectionId ?? "" : ""
      };
    }
  }
  return next;
}

/** 模板实际使用的配置槽；统一实现复用 frontend 槽承载唯一实现 Worker。 */
export function presetRoleIds(preset?: Pick<OrchestrationPreset, "implementationMode"> | null): OrchestrationRoleId[] {
  return preset?.implementationMode === "unified"
    ? ["planner", "frontend", "reviewer"]
    : [...ORCHESTRATION_ROLE_ORDER];
}

export function orchestrationImplementationMode(
  profile: Pick<OrchestrationProfile, "implementationMode" | "presetId">,
  presets: readonly OrchestrationPreset[] = DEFAULT_ORCHESTRATION_PRESETS
): WorkflowImplementationMode {
  if (profile.implementationMode) return profile.implementationMode;
  return presets.find(preset => preset.id === profile.presetId)?.implementationMode ?? "standard";
}

export function orchestrationRoleMeta(
  role: OrchestrationRoleId,
  mode: WorkflowImplementationMode
): (typeof ORCHESTRATION_ROLE_META)[OrchestrationRoleId] {
  if (mode !== "unified" || role !== "frontend") return ORCHESTRATION_ROLE_META[role];
  return {
    id: "frontend",
    label: "统一实现",
    shortLabel: "统一实现",
    icon: "🛠️",
    description: "由同一个 Agent 在同一执行工作区完成实际需要的前端、后端与联调改动",
    constraintTag: "同一执行工作区 / 读写"
  };
}

/** 获取指定流水线执行模式涉及的角色列表 */
export function resolveModeRequiredRoles(
  mode: WorkflowRunMode,
  implementationMode: WorkflowImplementationMode = "standard"
): OrchestrationRoleId[] {
  if (implementationMode === "unified") {
    return mode === "review_only"
      ? ["reviewer", "frontend"]
      : ["planner", "frontend", "reviewer"];
  }
  const found = WORKFLOW_MODE_OPTIONS.find((item) => item.id === mode);
  return found ? [...found.involvedRoles] : [...ORCHESTRATION_ROLE_ORDER];
}

/** 判断流水线状态是否处于活跃运行/挂起门禁中 */
export function isWorkflowRunActive(status: WorkflowRunStatus): boolean {
  return ACTIVE_WORKFLOW_STATUSES.has(status);
}

/** 按当前激活会话 ID 过滤流水线列表，避免跨会话串用卡片或活跃状态 */
export function filterWorkflowRunsBySession(
  runs: readonly WorkflowRun[],
  activeSessionId: string | null | undefined
): WorkflowRun[] {
  const sid = typeof activeSessionId === "string" ? activeSessionId.trim() : "";
  if (!sid) return [];
  return runs.filter((run) => run.sessionId === sid);
}

/** 判断指定会话（或当前列表）中是否存在正在运行或等待审批的流水线 */
export function hasActiveWorkflowRun(
  runs: readonly WorkflowRun[],
  activeSessionId?: string | null
): boolean {
  const targetRuns =
    activeSessionId !== undefined ? filterWorkflowRunsBySession(runs, activeSessionId) : runs;
  return targetRuns.some((run) => isWorkflowRunActive(run.status));
}

/** 将单个流水线更新增量归并至列表，并按创建时间倒序排列 */
export function upsertWorkflowRun(
  runs: readonly WorkflowRun[],
  nextRun: WorkflowRun
): WorkflowRun[] {
  const exists = runs.some((item) => item.id === nextRun.id);
  const current = runs.find((item) => item.id === nextRun.id);
  if (
    current &&
    current.sessionId !== nextRun.sessionId
  ) return [...runs];
  if (
    current &&
    current.revision !== undefined &&
    nextRun.revision !== undefined &&
    nextRun.revision < current.revision
  ) return [...runs];
  const merged = exists
    ? runs.map((item) => (item.id === nextRun.id ? nextRun : item))
    : [nextRun, ...runs];
  return [...merged].sort((a, b) => parseTimeMs(b.createdAt) - parseTimeMs(a.createdAt));
}

/** 全量回源也逐条按版本合并，旧快照不能覆盖已经先到的终态。 */
export function mergeWorkflowRunLists(
  current: readonly WorkflowRun[],
  incoming: readonly WorkflowRun[],
  sessionId: string | null | undefined
): WorkflowRun[] {
  if (!sessionId) return [];
  let merged = current.filter((run) => run.sessionId === sessionId);
  for (const run of incoming) {
    if (run.sessionId !== sessionId) continue;
    merged = upsertWorkflowRun(merged, run);
  }
  return merged;
}

/** 将轨迹增量合入当前运行；版本断档时由调用方回源完整列表，避免在旧快照上继续拼补。 */
export function applyWorkflowRunDelta(
  runs: readonly WorkflowRun[],
  payload: { runId: string; revision: number; stages: WorkflowStageRecord[] }
): { runs: WorkflowRun[]; gap: boolean } {
  const index = runs.findIndex(run => run.id === payload.runId);
  if (index < 0) return { runs: [...runs], gap: true };
  const current = runs[index];
  if (current.revision !== undefined && current.revision >= payload.revision) return { runs: [...runs], gap: false };
  if (current.revision === undefined || current.revision + 1 !== payload.revision) return { runs: [...runs], gap: true };
  const stageIndexes = new Map(current.stages.map((stage, stageIndex) => [stage.id, stageIndex]));
  if (payload.stages.some(stage => !stageIndexes.has(stage.id))) return { runs: [...runs], gap: true };
  const stages = [...current.stages];
  for (const stage of payload.stages) stages[stageIndexes.get(stage.id)!] = stage;
  const next = { ...current, revision: payload.revision, stages };
  return { runs: runs.map((run, runIndex) => runIndex === index ? next : run), gap: false };
}

/** 按创建时间正序排列流水线列表，用于对话时间线按顺序展示 */
export function sortWorkflowRunsForTimeline(runs: readonly WorkflowRun[]): WorkflowRun[] {
  return [...runs].sort((a, b) => parseTimeMs(a.createdAt) - parseTimeMs(b.createdAt));
}

/** 解析流水线状态中文标签与语义色调 */
export function resolveWorkflowStatusMeta(status: WorkflowRunStatus, haltReason?: WorkflowHaltReason | null): {
  label: string;
  tone: "running" | "approval" | "completed" | "halted" | "failed" | "cancelled";
  isActive: boolean;
} {
  switch (status) {
    case "planning":
      return { label: "规划架构中", tone: "running", isActive: true };
    case "awaiting_approval":
      return { label: "等待人工确认", tone: "approval", isActive: true };
    case "implementing":
      return { label: "编码实现中", tone: "running", isActive: true };
    case "reviewing":
      return { label: "只读审测中", tone: "running", isActive: true };
    case "fixing":
      return { label: "按责返工中", tone: "running", isActive: true };
    case "completed":
      return { label: "已完成交付", tone: "completed", isActive: false };
    case "halted":
      if (haltReason === "user_rejected") return { label: "已拒绝", tone: "cancelled", isActive: false };
      if (haltReason === "review_workspace_changed" || haltReason === "model_route_changed" || haltReason === "budget_exhausted") {
        return { label: haltReason === "budget_exhausted" ? "预算已暂停" : "已暂停待复查", tone: "halted", isActive: false };
      }
      return { label: "已触发熔断", tone: "halted", isActive: false };
    case "failed":
      return { label: "执行失败", tone: "failed", isActive: false };
    case "cancelled":
      return { label: "已中止取消", tone: "cancelled", isActive: false };
  }
}

/** 统一标题栏、右侧标签与侧栏的编排待审批提示口径。 */
export function resolveWorkflowApprovalAttention(
  run: Pick<WorkflowRun, "status"> | null | undefined,
  pendingApprovalCount = 0
): { active: boolean; label: string } {
  if (!run) return { active: false, label: "" };
  if (run.status === "awaiting_approval") {
    return { active: true, label: "待审批" };
  }
  const active = run.status === "planning" ||
    run.status === "implementing" ||
    run.status === "reviewing" ||
    run.status === "fixing";
  if (active && pendingApprovalCount > 0) {
    return { active: true, label: `待审批 ${pendingApprovalCount}` };
  }
  return { active: false, label: "" };
}

/** 解析熔断原因中文说明 */
export function resolveWorkflowHaltReasonLabel(reason: WorkflowHaltReason | null): string {
  switch (reason) {
    case "revision_limit":
      return "重新规划次数已用尽，任务已停止";
    case "route_blocked":
      return "本轮问题需要人工处理，已停止自动返工";
    case "review_workspace_changed":
      return "审测期间检测到工作区持续变化，已暂停交付，请完成编辑后重新审测";
    case "model_route_changed":
      return "模型连接的地址、协议或鉴权方式已变化，本次计划已暂停，请重新启动并确认模型来源";
    case "budget_exhausted":
      return "已达到用户设置的费用预算上限，已暂停后续请求并保留当前改动与恢复点；请追加或清除费用预算后继续";
    case "contract_conflict":
      return "审测发现跨端接口契约冲突，已自动熔断并交由人工裁决";
    case "repeated_error":
      return "连续两轮出现相同主要缺陷，为避免无效循环已自动熔断";
    case "max_rounds_exceeded":
      return "已达到最大审测返工轮次上限，请人工确认后续处置";
    case "merge_conflict":
      return "Worktree 自动合并至主工作区时发生文件冲突，已停止流水线并清理残留分支";
    case "user_rejected":
      return "用户已拒绝本次规划方案，流水线终止";
    case "plan_changed":
      return "规划已更新，原审测结论已作废，请重新确认计划后执行";
    default:
      return "";
  }
}

/** 解析执行模式中文名称 */
export function resolveWorkflowModeLabel(mode: WorkflowRunMode): string {
  return WORKFLOW_MODE_OPTIONS.find((item) => item.id === mode)?.label ?? mode;
}

/** 解析阶段记录中的阶段中文标签 */
export function resolveWorkflowPhaseLabel(phase: WorkflowStageRecord["phase"]): string {
  switch (phase) {
    case "planning":
      return "规划架构";
    case "implementing":
      return "编码实现";
    case "reviewing":
      return "只读审测";
    case "fixing":
      return "返工修复";
  }
}

/** 将后端 currentPhase 枚举或自定义文案映射为中文展示文本 */
export function resolveWorkflowCurrentPhaseLabel(
  currentPhase: string | null | undefined,
  fallbackStatus?: WorkflowRunStatus
): string {
  const raw = (currentPhase ?? "").trim();
  const key = raw || fallbackStatus || "";
  switch (key) {
    case "planning":
      return "规划架构中";
    case "awaiting_approval":
      return "等待人工确认规划方案";
    case "implementing":
      return "编码实现与隔离合并中";
    case "reviewing":
      return "只读审查与测试中";
    case "fixing":
      return "按责定向返工修复中";
    case "completed":
      return "已完成闭环交付";
    case "halted":
      return "已触发熔断暂停";
    case "failed":
      return "流水线执行异常";
    case "cancelled":
      return "流水线已中止取消";
    default:
      return raw;
  }
}

/** 解析阶段记录状态中文标签与色调 */
export function resolveStageStatusMeta(status: WorkflowStageRecord["status"]): {
  label: string;
  tone: "queued" | "running" | "completed" | "failed" | "cancelled";
} {
  switch (status) {
    case "queued":
      return { label: "排队中", tone: "queued" };
    case "running":
      return { label: "执行中", tone: "running" };
    case "completed":
      return { label: "已完成", tone: "completed" };
    case "failed":
      return { label: "失败", tone: "failed" };
    case "cancelled":
      return { label: "已取消", tone: "cancelled" };
  }
}

/** 解析审测问题严重度标签与色调 */
export function resolveWorkflowIssueSeverityMeta(severity: WorkflowReviewIssue["severity"]): {
  label: string;
  tone: "blocker" | "major" | "minor";
} {
  switch (severity) {
    case "blocker":
      return { label: "阻塞", tone: "blocker" };
    case "major":
      return { label: "严重", tone: "major" };
    case "minor":
      return { label: "轻微", tone: "minor" };
  }
}

/** 解析审测问题责任方中文标签 */
export function resolveWorkflowIssueOwnerMeta(owner: WorkflowReviewIssue["owner"]): {
  label: string;
  tone: "frontend" | "backend" | "contract";
} {
  switch (owner) {
    case "frontend":
      return { label: "前端负责", tone: "frontend" };
    case "backend":
      return { label: "后端负责", tone: "backend" };
    case "contract":
      return { label: "契约冲突", tone: "contract" };
  }
}

export type WorkflowPhaseStepState = "done" | "active" | "pending" | "warning" | "error" | "skipped";

export interface WorkflowPhaseStepItem {
  id: "planning" | "approval" | "implementing" | "reviewing" | "delivery";
  label: string;
  state: WorkflowPhaseStepState;
}

/** 根据流水线状态与历史阶段记录，投影顶部步骤条状态 */
export function resolveWorkflowPhaseSteps(run: WorkflowRun): WorkflowPhaseStepItem[] {
  const skipPlanning = run.mode === "review_only";
  const requireApproval = run.profileSnapshot.requirePlanApproval && !skipPlanning;

  const hasImplemented =
    run.stages.some((s) => s.phase === "implementing" && s.status === "completed") ||
    run.status === "reviewing" ||
    run.status === "fixing" ||
    run.reviews.length > 0 ||
    run.status === "completed";

  const hasReviewed =
    run.reviews.length > 0 ||
    run.stages.some((s) => s.phase === "reviewing" && s.status === "completed") ||
    run.status === "completed";

  const hasPlanned =
    !skipPlanning &&
    (Boolean(run.specMd.trim()) ||
      run.stages.some((s) => s.phase === "planning" && s.status === "completed") ||
      run.status === "awaiting_approval" ||
      hasImplemented);

  const terminalFailState: WorkflowPhaseStepState =
    run.status === "failed"
      ? "error"
      : run.status === "halted" || run.status === "cancelled"
        ? "warning"
        : "pending";

  // 1. 规划架构节点
  let planningState: WorkflowPhaseStepState = "pending";
  if (skipPlanning) {
    planningState = "skipped";
  } else if (run.status === "planning") {
    planningState = "active";
  } else if (hasPlanned) {
    planningState = "done";
  } else if (!isWorkflowRunActive(run.status)) {
    planningState = terminalFailState;
  }

  // 2. 人工门禁节点
  let approvalState: WorkflowPhaseStepState = "pending";
  if (skipPlanning || !requireApproval) {
    approvalState = "skipped";
  } else if (run.status === "awaiting_approval") {
    approvalState = "active";
  } else if (run.haltReason === "user_rejected" || run.haltReason === "revision_limit" ||
    run.haltReason === "plan_changed" || run.haltReason === "model_route_changed") {
    approvalState = "warning";
  } else if (hasImplemented || (hasPlanned && (run.status === "implementing" || run.status === "reviewing" || run.status === "fixing" || run.status === "completed"))) {
    approvalState = "done";
  } else if (!isWorkflowRunActive(run.status) && hasPlanned) {
    approvalState = terminalFailState;
  }

  // 3. 编码实现节点
  let implementingState: WorkflowPhaseStepState = "pending";
  if (run.mode === "review_only" && !run.stages.some((s) => s.phase === "fixing" || s.phase === "implementing")) {
    implementingState = "skipped";
  } else if (run.status === "implementing" || run.status === "fixing") {
    implementingState = "active";
  } else if (hasImplemented && (run.status === "reviewing" || run.status === "completed" || run.reviews.length > 0)) {
    implementingState = "done";
  } else if (run.haltReason === "merge_conflict") {
    implementingState = "error";
  } else if (!isWorkflowRunActive(run.status) && !hasReviewed && (hasPlanned || skipPlanning) &&
    run.haltReason !== "user_rejected" && run.haltReason !== "revision_limit" &&
    run.haltReason !== "plan_changed" && run.haltReason !== "model_route_changed") {
    implementingState = terminalFailState;
  }

  // 4. 只读审测节点
  let reviewingState: WorkflowPhaseStepState = "pending";
  if (run.status === "reviewing") {
    reviewingState = "active";
  } else if (run.status === "fixing") {
    reviewingState = "warning";
  } else if (run.status === "completed") {
    reviewingState = "done";
  } else if (
    run.status === "halted" &&
    (run.haltReason === "contract_conflict" ||
      run.haltReason === "repeated_error" ||
      run.haltReason === "route_blocked" || run.haltReason === "max_rounds_exceeded" ||
      run.haltReason === "review_workspace_changed" || run.haltReason === "model_route_changed")
  ) {
    reviewingState = "warning";
  } else if (hasReviewed && run.status === "failed") {
    reviewingState = "error";
  }

  // 5. 终审交付节点
  let deliveryState: WorkflowPhaseStepState = "pending";
  if (run.status === "completed") {
    deliveryState = "done";
  } else if (run.status === "halted" || run.status === "cancelled") {
    deliveryState = "warning";
  } else if (run.status === "failed") {
    deliveryState = "error";
  }

  return [
    { id: "planning", label: skipPlanning ? "跳过规划" : "规划架构", state: planningState },
    { id: "approval", label: requireApproval ? "人工门禁" : "自动放行", state: approvalState },
    { id: "implementing", label: run.status === "fixing" ? "按责返工" : "编码实现", state: implementingState },
    { id: "reviewing", label: "只读审测", state: reviewingState },
    { id: "delivery", label: "终审交付", state: deliveryState }
  ];
}

/** 解析 /orchestrate 斜杠命令 */
export function parseOrchestrateCommand(rawInput: string): {
  matched: boolean;
  prompt: string;
} {
  const trimmed = rawInput.trim();
  const match = trimmed.match(/^\/orchestrate(?:\s+([\s\S]*))?$/i);
  if (!match) {
    return { matched: false, prompt: "" };
  }
  return {
    matched: true,
    prompt: (match[1] ?? "").trim()
  };
}

/** 在浏览器中通过 Blob + a[download] 导出 Markdown 文件，绝不写入目标项目目录 */
export function triggerMarkdownDownload(filename: string, markdown: string): boolean {
  if (typeof document === "undefined" || typeof URL === "undefined") {
    return false;
  }
  const safeName = filename.trim() || `creaone-workflow-${Date.now()}.md`;
  const blob = new Blob([markdown], { type: "text/markdown;charset=utf-8" });
  const objectUrl = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = objectUrl;
  link.download = safeName.endsWith(".md") ? safeName : `${safeName}.md`;
  link.style.display = "none";
  document.body.appendChild(link);
  try {
    link.click();
    return true;
  } finally {
    document.body.removeChild(link);
    setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
  }
}

/** 单个流水线用于节流刷新 Checkpoints 的状态快照 */
export interface WorkflowCheckpointSyncState {
  checkpointSig: string;
  settledTerminal: boolean;
}

/** 构造流水线当前的 Checkpoint 同步签名与终态标记 */
export function buildWorkflowCheckpointSyncState(
  run: Pick<WorkflowRun, "checkpointIds" | "status">
): WorkflowCheckpointSyncState {
  const ids = Array.isArray(run.checkpointIds) ? run.checkpointIds : [];
  return {
    checkpointSig: `${ids.length}:${ids.join(",")}`,
    settledTerminal: !isWorkflowRunActive(run.status)
  };
}

/**
 * 判定收到 workflow_updated 推送时是否应拉取 GET /checkpoints：
 * 仅当 checkpointIds 数量/内容变化，或该运行实例首次进入终态（completed/halted/failed/cancelled）时触发，
 * 避免流式输出期间 250ms/500ms 高频重复请求
 */
export function shouldRefreshCheckpointsOnWorkflowUpdate(
  prev: WorkflowCheckpointSyncState | undefined,
  run: Pick<WorkflowRun, "checkpointIds" | "status">
): {
  shouldFetch: boolean;
  nextState: WorkflowCheckpointSyncState;
} {
  const current = buildWorkflowCheckpointSyncState(run);
  const ids = Array.isArray(run.checkpointIds) ? run.checkpointIds : [];

  if (!prev) {
    return {
      shouldFetch: ids.length > 0 || current.settledTerminal,
      nextState: current
    };
  }

  const changedCheckpoints = current.checkpointSig !== prev.checkpointSig;
  const enteredTerminal = current.settledTerminal && !prev.settledTerminal;
  return {
    shouldFetch: changedCheckpoints || enteredTerminal,
    nextState: {
      checkpointSig: current.checkpointSig,
      settledTerminal: prev.settledTerminal || current.settledTerminal
    }
  };
}
