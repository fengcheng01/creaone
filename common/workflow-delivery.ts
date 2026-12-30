import type {
  ProjectActionId, ProjectActionStatus, WorkflowReviewRound, WorkflowRun, WorkflowStageRecord, WorkflowValidationResult,
} from '../src/shared/contract.ts';
import { isUnifiedWorkflow, participants, type Implementer } from './workflow-routing.ts';

export type WorkflowRoleEvidenceState = 'delivered' | 'reviewed-no-change' | 'running' | 'unresolved';
/**
 * 验收状态只由持久化事实推导：实现阶段是否结束、必需验证与审测是否对应候选、工作树改动是否合入。
 * 未验证：实现已结束，但审测或必需验证缺失、过期或未通过；待合并：依据齐全、改动仍在工作树里。
 */
export type WorkflowAcceptanceState =
  | 'none' | 'implementing' | 'review-only' | 'unverified' | 'implemented'
  | 'pending-merge' | 'merging' | 'partially-merged' | 'merged';
export type WorkflowMergeEvidenceState =
  'not-needed' | 'pending' | 'merging' | 'partial' | 'conflict' | 'failed' | 'completed' | 'unknown';
export type WorkflowVerificationState = 'passed' | 'unverified' | 'not-selected';
export interface WorkflowChangeFile { path: string; additions: number; deletions: number }
export interface WorkflowChangeEvidence {
  role: Implementer;
  label: string;
  stageId: string;
  files: WorkflowChangeFile[];
  additions: number;
  deletions: number;
  /** applied：已在主工作区；pending：仍在隔离工作树里等待合并；unknown：没有记录。 */
  location: 'applied' | 'pending' | 'unknown';
}
export interface WorkflowExecutionEvidence {
  /** 当前候选上必需验证的执行次数，以及其中通过（用例全部被跳过不算）与未通过的次数。 */
  runs: number;
  passedRuns: number;
  failedRuns: number;
  /** 每个动作取最新一次结果的测试统计后求和；没有可解析的统计时为 null。 */
  tests: { run: number; failures: number; errors: number; skipped: number } | null;
}
export type WorkflowReviewEvidenceState = 'passed' | 'failed' | 'missing' | 'stale-plan' | 'unstable-workspace' | 'stale-implementation';
export type WorkflowDeliveryEvidenceState = 'ready' | 'in-progress' | 'blocked';

export interface WorkflowRoleEvidence {
  role: Implementer;
  label: string;
  state: WorkflowRoleEvidenceState;
  summary: string;
  reason: string;
  files: number;
  /** 升级前完成的旧阶段：没有保存可核对的证据，标为历史未记录而不是笼统的待补齐。 */
  legacy?: true;
  stageId?: string;
  nodeId?: string;
  finishedAt?: string;
}

export interface WorkflowPlanEvidence {
  state: 'approved' | 'pending' | 'not-required';
  label: string;
  version: number;
  approvedVersion?: number;
  approvedAt?: string;
  digest?: string;
  nodeId?: string;
}

export interface WorkflowReviewEvidence {
  state: WorkflowReviewEvidenceState;
  label: string;
  round?: number;
  planVersion?: number;
  passed?: boolean;
  issues: number;
  summary: string;
  nodeId?: string;
}

export interface WorkflowUnmergedEvidence {
  role: Implementer;
  label: string;
  files: number;
  summary: string;
  nodeId?: string;
}

export interface WorkflowValidationEvidence {
  actionId: ProjectActionId;
  label: string;
  /**
   * unrecorded：通过记录没有保存被测内容摘要（升级前的旧记录），不计入验收。
   * insufficient-scope：命令通过，但内容核对退回只覆盖合并改动文件（工作区无法整体核对），
   * 测试依赖的输入可能在合并文件之外，所以不作为交付通过依据；命令结果保留供排查。
   */
  state: 'passed' | 'failed' | 'missing' | 'stale' | 'expired' | 'unrecorded' | 'insufficient-scope';
  status?: ProjectActionStatus;
  summary: string;
  executedAt?: string;
  commandPreview?: string;
  exitCode?: number | null;
  testStats?: { run: number; failures: number; errors: number; skipped: number };
  /** 当前候选上该动作的执行次数。 */
  runs: number;
}

export interface WorkflowAcceptanceEvidence {
  state: WorkflowAcceptanceState;
  label: string;
  detail: string;
  merge: { state: WorkflowMergeEvidenceState; label: string; completed: number; total: number };
  verification: { state: WorkflowVerificationState; label: string };
}

export interface WorkflowDeliveryEvidence {
  state: WorkflowDeliveryEvidenceState;
  label: string;
  summary: string;
  /** 验收状态：实现完成、未验证、待合并、部分合并、已合并等，由下面的证据推导。 */
  acceptance: WorkflowAcceptanceEvidence;
  /** 当前候选的实际文件改动。 */
  changes: WorkflowChangeEvidence[];
  /** 必需验证的命令与测试执行统计。 */
  execution: WorkflowExecutionEvidence;
  plan: WorkflowPlanEvidence;
  roles: WorkflowRoleEvidence[];
  review: WorkflowReviewEvidence;
  unmerged: WorkflowUnmergedEvidence[];
  validations: WorkflowValidationEvidence[];
  blockers: string[];
}

const roleNames: Record<Implementer, string> = { frontend: '前端', backend: '后端' };
const validationActionNames: Record<ProjectActionId, string> = {
  compile: '编译（test-compile）',
  test_class: '运行指定测试类（test）',
  npm_ci: '安装依赖（npm ci）',
  npm_build: '构建（npm run build）',
  npm_test: '测试（npm run test）',
};
const validationStatusNames: Record<ProjectActionStatus, string> = {
  passed: '通过',
  failed: '失败',
  no_tests: '没有实际执行测试',
  dependencies_missing: '依赖未准备',
  env_error: '运行环境错误',
  rejected: '未获准执行',
  approval_timeout: '等待审批超时',
  timed_out: '执行超时',
  aborted: '执行被取消',
};
const terminalStatuses = new Set<WorkflowRun['status']>(['completed', 'halted', 'failed', 'cancelled']);

function currentPlanVersion(run: WorkflowRun) {
  return run.planVersion ?? 0;
}

function reviewBelongsToCurrentPlan(run: WorkflowRun, review: WorkflowReviewRound) {
  const current = currentPlanVersion(run);
  return review.planVersion === undefined ? current === 0 : review.planVersion === current;
}

function roleNodeId(run: WorkflowRun, role: Implementer) {
  return run.graphSnapshot?.nodes.find(node => node.role === role)?.id;
}

function roleLabel(run: WorkflowRun, role: Implementer) {
  if (isUnifiedWorkflow(run.graphSnapshot) && role === 'frontend') {
    return run.graphSnapshot?.nodes.find(node => node.role === 'frontend')?.title || '统一实现';
  }
  return roleNames[role];
}

function latestRoleStage(run: WorkflowRun, role: Implementer) {
  const stages = [...run.stages].reverse().filter(stage =>
    stage.role === role && (stage.phase === 'implementing' || stage.phase === 'fixing'));
  return stages.find(stage => !stage.invalidatedAt) ?? stages[0];
}

function implementationStages(run: WorkflowRun) {
  return run.stages.filter(stage => !stage.invalidatedAt && (stage.phase === 'implementing' || stage.phase === 'fixing'));
}

/** 实现或返工阶段的最后落定时间：试改送审晚于阶段结束时，以送审时间为准。 */
function implementationSettledAt(stage: WorkflowStageRecord) {
  return [stage.finishedAt, stage.draftSubmittedAt].filter((value): value is string => Boolean(value)).sort().at(-1) ?? '';
}

function latestImplementationFinish(run: WorkflowRun) {
  return implementationStages(run).map(implementationSettledAt).filter(Boolean).sort().at(-1);
}

/** 当前实现阶段里最晚的一次试改送审时间；没有送审过试改时为 undefined。 */
function latestDraftSubmission(run: WorkflowRun) {
  return implementationStages(run).map(stage => stage.draftSubmittedAt ?? '').filter(Boolean).sort().at(-1) || undefined;
}

function stageSummary(stage?: WorkflowStageRecord) {
  return stage
    ? stage.summary.trim() || stage.output?.trim() || '未产出可交付的实现结果'
    : '尚未执行实现阶段，没有可核验的落盘或合并记录';
}

function reviewWithoutChangeDecision(run: WorkflowRun, role: Implementer) {
  // 任意实现角色返工都会改变审测所依据的工作区。此前的“无需变更”只能留在历史里，
  // 不能继续替返工后尚未重新核对的角色放行。
  const latestFinished = latestImplementationFinish(run);
  for (const review of [...run.reviews].reverse()) {
    if (!reviewBelongsToCurrentPlan(run, review) ||
        (latestFinished && review.finishedAt < latestFinished)) continue;
    const decision = [...(review.roleReviews ?? [])].reverse().find(item =>
      item.role === role && item.decision === 'no_change_required' && item.reason.trim());
    if (decision) return { review, decision };
  }
  return undefined;
}

function reviewedWithoutChange(run: WorkflowRun, role: Implementer) {
  return Boolean(reviewWithoutChangeDecision(run, role));
}

function hasStaleReviewWithoutChange(run: WorkflowRun, role: Implementer) {
  return !reviewedWithoutChange(run, role) && run.reviews.some(review =>
    reviewBelongsToCurrentPlan(run, review) &&
    (review.roleReviews ?? []).some(decision =>
      decision.role === role && decision.decision === 'no_change_required' && decision.reason.trim()));
}

/** 按必要角色核对真实交付证据，前后端的交付门禁和运行抽屉共用这一份判断。 */
export function workflowRoleEvidence(run: WorkflowRun): WorkflowRoleEvidence[] {
  if (run.mode === 'review_only') return [];
  return participants(run.mode, run.graphSnapshot).map(role => {
    const stage = latestRoleStage(run, role);
    const files = stage?.files?.length ?? 0;
    const summary = stageSummary(stage);
    const nodeId = stage?.nodeId ?? roleNodeId(run, role);
    const base = {
      role, label: roleLabel(run, role), summary, files, nodeId,
      ...(stage?.id && { stageId: stage.id }),
      ...(stage?.finishedAt && { finishedAt: implementationSettledAt(stage) }),
    };
    const evidenceReady = Boolean(stage && !stage.invalidatedAt && stage.reuseEvidence?.version === 1 &&
      stage.reuseEvidence.inputContextDigest);
    const delivered = stage?.status === 'completed' && files > 0 && stage.changeApplied !== false && evidenceReady;
    if (delivered) {
      return {
        ...base,
        state: 'delivered' as const,
        reason: stage.changeApplied === true ? `${files} 个文件已应用或合入` : `${files} 个文件已形成可核验交付`,
      };
    }
    if (reviewedWithoutChange(run, role)) {
      const reason = reviewWithoutChangeDecision(run, role)?.decision.reason.trim() ?? '审测确认无需变更';
      return { ...base, state: 'reviewed-no-change' as const, reason };
    }
    if (stage?.status === 'running' || stage?.status === 'queued') {
      return { ...base, state: 'running' as const, reason: '该必要角色尚未执行结束' };
    }
    return {
      ...base,
      state: 'unresolved' as const,
      ...(stage?.status === 'completed' && files > 0 && !evidenceReady ? { legacy: true as const } : {}),
      reason: stage?.invalidatedAt
        ? `该阶段已被新的上游或契约版本作废：${stage.invalidatedReason || '需要重新执行'}`
        : stage?.status === 'completed' && files > 0 && !evidenceReady
          ? '历史未记录：旧阶段没有保存可核对的输入与产物版本，不计入交付依据'
          : stage?.changeApplied === false && files > 0
        ? `${files} 个文件尚未合入`
        : hasStaleReviewWithoutChange(run, role)
          ? '后续实现或返工改变了工作区，旧复核结论已失效，需要本轮重新确认无需变更'
          : '尚无落盘或无需变更的明确复核结论',
    };
  });
}

function workflowPlanEvidence(run: WorkflowRun): WorkflowPlanEvidence {
  const version = currentPlanVersion(run);
  const nodeId = run.graphSnapshot?.nodes.find(node => node.role === 'planner')?.id;
  if (run.mode === 'review_only' || !run.profileSnapshot.requirePlanApproval) {
    return { state: 'not-required', label: '无需人工批准', version, nodeId };
  }
  const approval = run.planApproval;
  if (approval && approval.version === version) {
    return {
      state: 'approved',
      label: `第 ${version} 版计划已批准`,
      version,
      approvedVersion: approval.version,
      approvedAt: approval.approvedAt,
      digest: approval.digest,
      nodeId,
    };
  }
  return {
    state: 'pending',
    label: approval ? '当前计划的批准已失效' : '当前计划尚未批准',
    version,
    ...(approval && { approvedVersion: approval.version }),
    nodeId,
  };
}

function latestReviewNodeId(run: WorkflowRun, review?: WorkflowReviewRound) {
  const reviewer = run.graphSnapshot?.nodes.find(node => node.role === 'reviewer')?.id;
  if (!review) return reviewer;
  return [...run.stages].reverse().find(stage =>
    stage.phase === 'reviewing' && stage.round === review.round)?.nodeId ?? reviewer;
}

export function workflowReviewEvidence(run: WorkflowRun): WorkflowReviewEvidence {
  const review = run.reviews.at(-1);
  if (!review) {
    return {
      state: 'missing',
      label: run.status === 'reviewing' ? '正在审测' : '尚无审测结论',
      issues: 0,
      summary: run.status === 'reviewing' ? '当前轮次尚未提交审测结果。' : '尚无可用于交付的审测结论。',
      nodeId: latestReviewNodeId(run),
    };
  }
  const currentVersion = currentPlanVersion(run);
  const nodeId = latestReviewNodeId(run, review);
  const base = {
    round: review.round,
    planVersion: review.planVersion,
    passed: review.passed,
    issues: review.issues.filter(issue => issue.severity !== 'minor').length,
    nodeId,
    summary: review.summary,
  };
  if (!reviewBelongsToCurrentPlan(run, review)) {
    return {
      ...base,
      state: 'stale-plan',
      label: '结论属于旧版计划',
      summary: `审测记录对应第 ${review.planVersion ?? '未知'} 版计划，当前为第 ${currentVersion} 版。`,
    };
  }
  if (review.workspaceVerification?.status === 'changed' || review.workspaceVerification?.status === 'unverified') {
    return {
      ...base,
      state: 'unstable-workspace',
      label: '工作区稳定性未通过',
      summary: review.workspaceVerification.reason ?? '无法确认审测期间工作区保持不变。',
    };
  }
  const latestSettled = latestImplementationFinish(run);
  const invalidatedAfterReview = run.stages.some(stage =>
    stage.invalidatedAt && stage.invalidatedAt >= review.finishedAt);
  if (invalidatedAfterReview || (latestSettled && review.finishedAt < latestSettled)) {
    const draftAt = latestDraftSubmission(run);
    const afterDraft = Boolean(draftAt && review.finishedAt < draftAt);
    return {
      ...base,
      state: 'stale-implementation',
      label: afterDraft ? '结论早于试改送审' : '结论早于最新实现',
      summary: afterDraft ? '试改送审后的候选尚未产生新的审测结论。' : '最新实现或返工结束后尚未产生新的审测结论。',
    };
  }
  if (!review.passed || base.issues > 0) {
    return {
      ...base,
      state: 'failed',
      label: base.issues ? `${base.issues} 个待处理问题` : '审测未通过',
    };
  }
  return { ...base, state: 'passed', label: '当前版本审测通过' };
}

function workflowUnmergedEvidence(run: WorkflowRun, roles: WorkflowRoleEvidence[]): WorkflowUnmergedEvidence[] {
  return roles.flatMap(evidence => {
    const stage = run.stages.find(stage => stage.id === evidence.stageId);
    if (!stage || stage.status !== 'completed' || stage.changeApplied !== false || !(stage.files?.length)) return [];
    const detail = stage.summary.trim();
    return [{
      role: evidence.role,
      label: evidence.label,
      files: stage.files.length,
      summary: (detail ? detail + ' · ' : '') + `${stage.files.length} 个文件尚未合入主工作区`,
      ...(evidence.nodeId && { nodeId: evidence.nodeId }),
    }];
  });
}

function currentImplementationCandidate(run: WorkflowRun) {
  const stages = run.stages.filter(stage =>
    !stage.invalidatedAt && (stage.phase === 'implementing' || stage.phase === 'fixing') &&
    stage.status === 'completed');
  const latest = stages.at(-1);
  if (!latest) return [];
  return stages.filter(stage => stage.round === latest.round &&
    (!stage.attemptId || !latest.attemptId || stage.attemptId === latest.attemptId));
}

/** 测试用例全部被跳过时，命令退出码为 0 也不算实际执行了测试。 */
function allTestsSkipped(stats?: WorkflowValidationEvidence['testStats']) {
  return Boolean(stats && stats.run > 0 && stats.run === stats.skipped);
}

/**
 * 绑定到整个主工作区的结果还要对得上交付时的内容：验证通过后、审测之前又有改动（包括审测暂停后
 * 手工修改再继续），同一条命令在最终工作区未必还能通过。审测只核对了改动文件或未能确认时无从对应，不臆断。
 */
function validatedContentSuperseded(result: WorkflowValidationResult, review?: WorkflowReviewRound) {
  if (result.contentScope !== 'workspace' || !review?.workspaceFingerprint) return false;
  if (review.workspaceVerification?.status !== 'consistent' || review.workspaceVerification.scope !== 'workspace') {
    return false;
  }
  return review.workspaceFingerprint.digest !== result.finalContentDigest;
}

/** 必需验证只认当前候选阶段中、当前审测前最后一次真实执行结果。 */
export function workflowValidationEvidence(
  run: WorkflowRun,
  review: WorkflowReviewRound | undefined = run.reviews.at(-1),
): WorkflowValidationEvidence[] {
  const actions = [...new Set(run.planApproval?.validationActions ?? [])];
  if (!actions.length) return [];
  const candidateStages = currentImplementationCandidate(run);
  const reviewTime = review ? Date.parse(review.finishedAt) : Number.POSITIVE_INFINITY;
  return actions.map(actionId => {
    const candidates = candidateStages.flatMap(stage => (stage.validationResults ?? [])
      .filter(result => result.actionId === actionId)
      .map((result, index) => ({ result, order: index })));
    const current = review
      ? candidates.filter(item => Number.isFinite(Date.parse(item.result.executedAt)) &&
        Date.parse(item.result.executedAt) <= reviewTime)
      : candidates;
    const latest = [...current].sort((left, right) =>
      Date.parse(left.result.executedAt) - Date.parse(right.result.executedAt) ||
      left.order - right.order).at(-1)?.result;
    const label = validationActionNames[actionId];
    const stats = latest ? {
      runs: current.length,
      ...(latest.commandPreview ? { commandPreview: latest.commandPreview } : {}),
      ...(latest.exitCode !== undefined && latest.exitCode !== null ? { exitCode: latest.exitCode } : {}),
      ...(latest.testStats ? { testStats: latest.testStats } : {}),
    } : { runs: 0 };
    if (!latest) {
      const old = run.stages.some(stage => (stage.validationResults ?? [])
        .some(result => result.actionId === actionId));
      return {
        actionId, label, state: old ? 'stale' as const : 'missing' as const,
        summary: old ? '已有结果不属于当前实现候选或当前审测' : '尚未在当前实现候选上执行',
        ...stats,
      };
    }
    if (allTestsSkipped(latest.testStats)) {
      return {
        actionId, label, state: 'failed' as const, status: 'no_tests',
        summary: '测试全部被跳过，没有实际执行测试（退出码为 0 也不算通过）',
        executedAt: latest.executedAt, ...stats,
      };
    }
    if (latest.status === 'passed') {
      // 结果必须绑定到最终交付内容：没有摘要的旧记录无从对应；两次摘要不一致说明通过后又改了文件，
      // 摘要对不上审测时的内容说明验证与交付之间工作区有变化。
      // 只核对合并文件的结果即使通过也不算交付依据：测试依赖的输入可能在合并文件之外。
      if (latest.contentScope === 'changed-files') {
        return {
          actionId, label, state: 'insufficient-scope' as const, status: latest.status,
          summary: '核验范围不足：工作区无法整体核对，本次结果只覆盖合并改动的文件，不作为交付通过依据；命令结果保留供排查',
          executedAt: latest.executedAt, ...stats,
        };
      }
      if (!latest.testedContentDigest || !latest.finalContentDigest) {
        return {
          actionId, label, state: 'unrecorded' as const, status: latest.status,
          summary: '历史未记录：这条通过结果没有保存被测内容摘要，无法对应到当前候选，不计入验收',
          executedAt: latest.executedAt, ...stats,
        };
      }
      if (latest.testedContentDigest !== latest.finalContentDigest || validatedContentSuperseded(latest, review)) {
        return {
          actionId, label, state: 'expired' as const, status: latest.status,
          summary: '验证通过后工作区内容又发生变化，验证已过期',
          executedAt: latest.executedAt, ...stats,
        };
      }
      return {
        actionId, label, state: 'passed' as const, status: latest.status,
        summary: latest.summary || '验证通过',
        executedAt: latest.executedAt, ...stats,
      };
    }
    return {
      actionId, label, state: 'failed' as const, status: latest.status,
      summary: validationStatusNames[latest.status] + (latest.summary ? '：' + latest.summary : ''),
      executedAt: latest.executedAt, ...stats,
    };
  });
}

export function workflowValidationBlockers(
  run: WorkflowRun,
  review: WorkflowReviewRound | undefined = run.reviews.at(-1),
) {
  return workflowValidationEvidence(run, review).flatMap(item => {
    if (item.state === 'passed') return [];
    if (item.state === 'missing') return [`必需验证「${item.label}」尚未在当前候选上执行`];
    if (item.state === 'stale') return [`必需验证「${item.label}」缺少属于当前候选和本轮审测的结果`];
    if (item.state === 'unrecorded') return [`必需验证「${item.label}」历史未记录被测内容，需重新执行`];
    if (item.state === 'expired') return [`必需验证「${item.label}」${item.summary}`];
    if (item.state === 'insufficient-scope') return [`必需验证「${item.label}」${item.summary}`];
    return [`必需验证「${item.label}」未通过（${item.summary}）`];
  });
}

/** 当前候选的实际文件改动：取最新一轮未作废的实现或返工阶段。 */
export function workflowChangeEvidence(run: WorkflowRun, roles: WorkflowRoleEvidence[]): WorkflowChangeEvidence[] {
  if (run.mode === 'review_only') return [];
  return currentImplementationCandidate(run).map(stage => {
    // 实现与返工阶段只属于必要实现角色；统一实现沿用角色证据里的节点标题。
    const role = stage.role as Implementer;
    const files = (stage.files ?? []).map(file => ({
      path: file.filePath, additions: file.additions, deletions: file.deletions,
    }));
    const label = roles.find(item => item.stageId === stage.id)?.label ?? roleLabel(run, role);
    return {
      role, label, stageId: stage.id, files,
      additions: files.reduce((sum, file) => sum + file.additions, 0),
      deletions: files.reduce((sum, file) => sum + file.deletions, 0),
      location: stage.changeApplied === true ? 'applied' : stage.changeApplied === false ? 'pending' : 'unknown',
    };
  });
}

/** 必需验证的命令与测试执行统计：按次数统计结果，测试数字按每个动作的最新一次结果汇总。 */
export function workflowExecutionEvidence(
  run: WorkflowRun,
  validations: WorkflowValidationEvidence[],
  review: WorkflowReviewRound | undefined = run.reviews.at(-1),
): WorkflowExecutionEvidence {
  // 与必需验证口径一致：只统计当前候选上、当前审测之前的结果。
  const reviewTime = review ? Date.parse(review.finishedAt) : Number.POSITIVE_INFINITY;
  const results = currentImplementationCandidate(run).flatMap(stage => (stage.validationResults ?? []))
    .filter(result => Number.isFinite(Date.parse(result.executedAt)) && Date.parse(result.executedAt) <= reviewTime);
  const passedRuns = results.filter(result => result.status === 'passed' && !allTestsSkipped(result.testStats)).length;
  const withStats = validations.filter(item => item.testStats);
  return {
    runs: results.length,
    passedRuns,
    failedRuns: results.length - passedRuns,
    tests: withStats.length ? withStats.reduce((total, item) => ({
      run: total.run + item.testStats!.run,
      failures: total.failures + item.testStats!.failures,
      errors: total.errors + item.testStats!.errors,
      skipped: total.skipped + item.testStats!.skipped,
    }), { run: 0, failures: 0, errors: 0, skipped: 0 }) : null,
  };
}

const acceptanceLabels: Record<WorkflowAcceptanceState, string> = {
  none: '尚未产生候选变更',
  implementing: '实现中',
  'review-only': '仅审测',
  unverified: '未验证',
  implemented: '实现完成',
  'pending-merge': '待合并',
  merging: '合并中',
  'partially-merged': '部分合并',
  merged: '已合并',
};

const mergeLabels: Record<WorkflowMergeEvidenceState, string> = {
  'not-needed': '无需合并', pending: '待合并', merging: '合并中', partial: '部分合并', conflict: '合并冲突',
  failed: '合并失败', completed: '已合并', unknown: '未记录',
};

type AcceptanceInput = Pick<WorkflowDeliveryEvidence, 'unmerged' | 'review' | 'validations'>;

/**
 * 验收状态由合并记录、验证与审测证据和实现阶段共同推导，每一步都对应持久化事实。
 * 标题取更保守的那个：已合入但验证或审测未通过的候选仍是「未验证」，合并情况作为并列字段如实显示。
 */
export function workflowAcceptanceEvidence(run: WorkflowRun, evidence: AcceptanceInput): WorkflowAcceptanceEvidence {
  const progress = `已完成 ${Math.max(0, run.mergeCompleted ?? 0)}/${Math.max(0, run.mergeTotal ?? 0)}`;
  const noMerge = { state: 'not-needed' as const, label: mergeLabels['not-needed'], completed: 0, total: 0 };
  if (run.mode === 'review_only') {
    return {
      state: 'review-only', label: acceptanceLabels['review-only'],
      detail: '本次运行只做审测，不产生候选变更。', merge: noMerge,
      verification: { state: 'not-selected', label: '未设必需验证' },
    };
  }
  if (!latestImplementationFinish(run)) {
    const ended = terminalStatuses.has(run.status);
    const state = ended ? 'none' as const : 'implementing' as const;
    return {
      state, label: acceptanceLabels[state],
      detail: ended ? '没有任何实现或返工阶段正常结束，没有可验收的候选变更。' : '实现或返工阶段尚未结束。',
      merge: noMerge, verification: { state: 'not-selected', label: '尚无候选可验证' },
    };
  }
  const unverified = evidence.review.state !== 'passed' || evidence.validations.some(item => item.state !== 'passed');
  const verification = {
    state: (evidence.validations.length === 0 ? 'not-selected' : unverified ? 'unverified' : 'passed') as WorkflowVerificationState,
    label: evidence.validations.length === 0 ? '未设必需验证'
      : unverified ? '验证或审测未通过' : '必需验证与审测通过',
  };
  const verificationFact = evidence.validations.length === 0
    ? '本次未设必需验证。'
    : unverified ? '验证或审测未通过，详见下方缺口。' : '必需验证与审测均对应当前候选。';
  const total = Math.max(0, run.mergeTotal ?? 0);
  const completed = Math.min(total, Math.max(0, run.mergeCompleted ?? 0));
  const pendingCount = Math.max(evidence.unmerged.length, total - completed);
  const withMerge = (
    state: WorkflowAcceptanceState, merge: WorkflowAcceptanceEvidence['merge'], mergeFact: string, unverifiedFact: string,
  ): WorkflowAcceptanceEvidence => ({
    state, label: acceptanceLabels[state], merge,
    detail: (unverified ? unverifiedFact : mergeFact) + ' ' + verificationFact,
    verification,
  });

  if (run.mergeState === 'merging') {
    return withMerge('merging',
      { state: 'merging', label: mergeLabels.merging, completed, total },
      `正在把工作树改动合入主工作区（${progress}）。`, `正在合并工作树改动（${progress}）。`);
  }
  if (run.mergeState === 'conflict' || run.mergeState === 'failed') {
    const kind = run.mergeState === 'conflict' ? '合并发生文件冲突' : '合并执行失败';
    const partial = completed > 0;
    const merge: WorkflowAcceptanceEvidence['merge'] = {
      state: partial ? 'partial' : run.mergeState, label: partial ? mergeLabels.partial : mergeLabels[run.mergeState],
      completed, total,
    };
    return withMerge(partial && !unverified ? 'partially-merged' : unverified ? 'unverified' : 'pending-merge', merge,
      `${kind}（${progress}），其余 ${pendingCount} 个角色的改动尚未合入主工作区。`,
      `${kind}（${progress}），${partial ? `已合入的部分` : '改动'}尚未通过验证或审测。`);
  }
  if (run.mergeState === 'completed' && !evidence.unmerged.length) {
    if (total > 0) {
      return withMerge(unverified ? 'unverified' : 'merged',
        { state: 'completed', label: mergeLabels.completed, completed, total },
        `${total} 个工作树的改动已全部合入主工作区（由真实合并事件记录）。`,
        `${total} 个工作树的改动已合入主工作区，但验证或审测未通过，不能视为已验收。`);
    }
    return withMerge(unverified ? 'unverified' : 'implemented', noMerge,
      '编码结果已直接落在工作区，没有需要合并的工作树改动。',
      '编码结果已直接落在工作区，但验证或审测未通过。');
  }
  if (evidence.unmerged.length) {
    return withMerge(unverified ? 'unverified' : 'pending-merge',
      { state: 'pending', label: mergeLabels.pending, completed, total: pendingCount },
      `${evidence.unmerged.length} 个角色的改动已在工作树里通过验证与审测，等待合入主工作区。`,
      `${evidence.unmerged.length} 个角色的改动仍在工作树里，尚未通过验证或审测。`);
  }
  return withMerge(unverified ? 'unverified' : 'implemented',
    { state: 'unknown', label: mergeLabels.unknown, completed, total },
    '实现已结束，验证与审测均对应当前候选。', '实现已结束，但验证或审测未通过。');
}

/** 汇总当前运行真正可用于交付核对的依据；历史尝试仍留作诊断，不参与这里。 */
export function workflowDeliveryEvidence(run: WorkflowRun): WorkflowDeliveryEvidence {
  const plan = workflowPlanEvidence(run);
  const roles = workflowRoleEvidence(run);
  const review = workflowReviewEvidence(run);
  const unmerged = workflowUnmergedEvidence(run, roles);
  const validations = workflowValidationEvidence(run);
  const acceptance = workflowAcceptanceEvidence(run, { unmerged, review, validations });
  const changes = workflowChangeEvidence(run, roles);
  const execution = workflowExecutionEvidence(run, validations);
  const blockers: string[] = [];
  if (plan.state === 'pending') blockers.push(plan.label);
  for (const role of roles) {
    if (role.state === 'unresolved' || role.state === 'running') {
      blockers.push(`${role.label}${role.legacy ? '历史未记录' : '尚未交付可核验结果'}`);
    }
  }
  if (review.state !== 'passed') blockers.push(review.label);
  blockers.push(...workflowValidationBlockers(run));
  const terminal = terminalStatuses.has(run.status);
  const state: WorkflowDeliveryEvidenceState = !terminal
    ? 'in-progress'
    : run.status === 'completed' && blockers.length === 0 ? 'ready' : 'blocked';
  const label = state === 'ready' ? '交付依据齐全'
    : state === 'in-progress' ? (blockers.length ? `正在补全 ${blockers.length} 项` : '等待运行结算')
      : run.status === 'completed' ? '完成状态与依据不一致' : '当前不能交付';
  const summary = state === 'ready'
    ? '当前计划、必要角色和审测结论均能对应本次交付。'
    : state === 'in-progress'
      ? blockers.length ? '运行结束后会再次核对下列依据；等待审批或阶段执行期间出现缺口属于正常过程。'
        : '当前可核对的依据已经齐全，等待运行完成最终结算。'
      : `尚有 ${blockers.length} 项依据不满足交付条件，先核对缺失阶段或重新审测。`;
  return { state, label, summary, acceptance, changes, execution, plan, roles, review, unmerged, validations, blockers };
}

function markdownCell(value: string) {
  return value.replace(/\|/gu, '\\|').replace(/\s+/gu, ' ').trim();
}

function deliveryStateLabel(state: WorkflowDeliveryEvidenceState) {
  switch (state) {
    case 'ready': return '交付依据齐全';
    case 'in-progress': return '形成中';
    default: return '有缺口';
  }
}

function roleStateLabel(state: WorkflowRoleEvidenceState) {
  switch (state) {
    case 'delivered': return '已交付';
    case 'reviewed-no-change': return '复核无需变更';
    case 'running': return '执行中';
    default: return '待补齐';
  }
}

/** 生成可随运行记录导出的交付核对；不写入凭证以外的审批内容。 */
export function workflowDeliveryMarkdown(evidence: WorkflowDeliveryEvidence) {
  const plan = evidence.plan.digest ? `${evidence.plan.label}（凭证 ${evidence.plan.digest}）` : evidence.plan.label;
  const review = [
    evidence.review.label,
    evidence.review.round === undefined ? '' : `第 ${evidence.review.round} 轮`,
    evidence.review.planVersion === undefined ? '' : `计划 v${evidence.review.planVersion}`,
    evidence.review.summary.replace(/\s+/gu, ' ').trim(),
  ].filter(Boolean).join(' · ');
  const tests = evidence.execution.tests;
  const lines = [
    '### 交付核对',
    `- 状态：${deliveryStateLabel(evidence.state)}`,
    `- 验收：${evidence.acceptance.label}（合并：${evidence.acceptance.merge.label} · 验证：${evidence.acceptance.verification.label}）`,
    `- 结论：${evidence.summary}`,
    `- 实施计划：${plan}`,
    `- 有效审测：${review}`,
  ];
  if (evidence.changes.length) {
    lines.push('', '#### 候选变更', ...evidence.changes.map(change =>
      `- ${change.label}：${change.files.length} 个文件 · +${change.additions} / -${change.deletions} · `
      + (change.location === 'applied' ? '已在主工作区' : change.location === 'pending' ? '待合并' : '未记录')));
  }
  if (evidence.validations.length) {
    lines.push('', `- 必需验证执行：共 ${evidence.execution.runs} 次 · 其中通过 ${evidence.execution.passedRuns} 次、未通过 ${evidence.execution.failedRuns} 次`
      + (tests ? ` · 用例 ${tests.run}（失败 ${tests.failures}、错误 ${tests.errors}、跳过 ${tests.skipped}）` : ' · 未解析到测试统计'));
  }
  if (evidence.roles.length) {
    lines.push(
      '',
      '| 必要角色 | 核对结果 | 依据 | 文件数 |',
      '| --- | --- | --- | ---: |',
      ...evidence.roles.map(role =>
        `| ${role.label} | ${roleStateLabel(role.state)} | ${markdownCell(role.reason)} | ${role.files} |`)
    );
  }
  if (evidence.validations.length) {
    lines.push('', '**必需验证**', ...evidence.validations.map(item => {
      const state = item.state === 'passed' ? '通过'
        : item.state === 'missing' ? '尚未执行'
          : item.state === 'stale' ? '旧候选结果，不计入本轮'
            : item.state === 'unrecorded' ? '历史未记录，不计入验收'
              : item.state === 'expired' ? '验证已过期'
                : item.state === 'insufficient-scope' ? '核验范围不足，不作为交付通过依据' : '未通过';
      return `- ${item.label}：${state}${item.summary ? ' · ' + markdownCell(item.summary) : ''}`;
    }));
  }
  if (evidence.unmerged.length) {
    lines.push(
      '',
      '#### 尚未合入的改动',
      ...evidence.unmerged.map(item =>
        `- ${item.label}：${item.files} 个文件 · ${item.summary.replace(/\s+/gu, ' ').trim()}`)
    );
  }
  if (evidence.blockers.length) {
    lines.push('', '#### 交付缺口', ...evidence.blockers.map(blocker => `- ${blocker}`));
  }
  return lines.join('\n');
}
