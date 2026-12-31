import type {
  WorkflowHaltReason, WorkflowReviewIssue, WorkflowReviewRound, WorkflowRun,
} from '../src/shared/contract.ts';
import { workflowRoleEvidence, workflowValidationBlockers } from './workflow-delivery.ts';
import { fixTargetsForIssues, type Implementer } from './workflow-routing.ts';
import { sha256Hex } from './sha256.ts';

const roleNames: Record<string, string> = {
  planner: '规划与架构', frontend: '前端实现', backend: '后端实现', reviewer: '只读审测',
};

export type WorkflowReviewDecision =
  | { kind: 'complete' }
  | { kind: 'halt'; haltReason: WorkflowHaltReason; errorMessage?: string }
  | { kind: 'fix'; roles: Implementer[] };

function unresolved(issue: WorkflowReviewIssue) {
  return issue.severity !== 'minor';
}

function issueFingerprint(issues: readonly WorkflowReviewIssue[]) {
  const entries = issues.filter(unresolved).map(issue =>
    [issue.owner, issue.severity, issue.file?.replaceAll('\\', '/').replace(/^\.\//u, '') ?? '', issue.summary]
      .map(value => value.normalize('NFKC').trim().toLowerCase().replace(/\s+/gu, ' ')));
  return [...new Set(entries.map(entry => JSON.stringify(entry)))].sort().join('\n');
}

export function workflowPlanDigest(run: WorkflowRun) {
  return sha256Hex(run.specMd + '\0' + run.tasksMd);
}

export function workflowPlanIsApproved(run: WorkflowRun) {
  return run.mode === 'review_only' || !run.profileSnapshot.requirePlanApproval ||
    Boolean(run.planApproval && run.planApproval.version === (run.planVersion ?? 0) &&
      run.planApproval.digest === workflowPlanDigest(run));
}

export function unresolvedWorkflowRequiredRoles(run: WorkflowRun) {
  return workflowRoleEvidence(run).flatMap(evidence =>
    evidence.state === 'delivered' || evidence.state === 'reviewed-no-change' ? [] : [{
      role: evidence.role,
      summary: evidence.summary,
      files: evidence.files,
    }]);
}

export function workflowDeliveryBlockers(run: WorkflowRun, review?: WorkflowReviewRound) {
  const blockers: string[] = [];
  if (!workflowPlanIsApproved(run)) blockers.push('当前实施计划尚未获得批准');
  for (const item of unresolvedWorkflowRequiredRoles(run)) {
    blockers.push((roleNames[item.role] ?? item.role) + '尚未交付可核验的实现结果（' + item.summary.slice(0, 120) + '）');
  }
  if (review) {
    const currentPlanVersion = run.planVersion ?? 0;
    if (review.planVersion !== undefined && review.planVersion !== currentPlanVersion) {
      blockers.push('当前审测结论属于旧版计划');
    } else if (review.planVersion === undefined && currentPlanVersion > 0) {
      blockers.push('审测结论缺少计划版本，无法确认仍对应当前计划');
    }
    if (review.workspaceVerification?.status === 'changed' || review.workspaceVerification?.status === 'unverified') {
      blockers.push('审测工作区状态未通过稳定性核验');
    }
    const latestImplementation = [...run.stages].reverse().find(stage =>
      stage.phase === 'implementing' || stage.phase === 'fixing');
    if (latestImplementation?.finishedAt && review.finishedAt < latestImplementation.finishedAt) {
      blockers.push('实现阶段在本轮审测后发生了变化');
    }
  }
  blockers.push(...workflowValidationBlockers(run, review));
  return blockers;
}

/**
 * 只依据冻结快照判断审测结论是否仍能直接复用；实际恢复前还会核对磁盘摘要和阶段证据。
 * 缺少摘要、旧计划版本或已作废的工作区结论一律先重新只读审测。
 */
export function workflowReviewEvidenceIsCurrent(run: WorkflowRun, review: WorkflowReviewRound) {
  if (!review.workspaceFingerprint || review.workspaceVerification?.status !== 'consistent') return false;
  const currentPlanVersion = run.planVersion ?? 0;
  return review.planVersion === undefined
    ? currentPlanVersion === 0
    : review.planVersion === currentPlanVersion;
}

/**
 * 恢复预览和实际执行共用的审测分支判定。调用方在复用已保存结论前负责核验工作区证据；
 * 此处保留审测通过后的交付证据检查，以及契约、阻断策略、重复问题和返工授权判定。
 */
export function workflowReviewDecision(
  run: WorkflowRun,
  review: WorkflowReviewRound,
): WorkflowReviewDecision {
  const issues = review.issues.filter(unresolved);
  if (review.passed && !issues.length) {
    const blockers = workflowDeliveryBlockers(run, review);
    return blockers.length
      ? { kind: 'halt', haltReason: 'review_not_passed', errorMessage: '无法交付：' + blockers.join('；') }
      : { kind: 'complete' };
  }
  const reviewer = run.graphSnapshot?.nodes.find(node => node.role === 'reviewer');
  if (reviewer?.onFail === 'block' && issues.length) {
    return { kind: 'halt', haltReason: 'route_blocked', errorMessage: '图审测策略配置为失败即阻断' };
  }
  if (run.profileSnapshot.haltOnContractConflict && issues.some(issue => issue.owner === 'contract')) {
    return { kind: 'halt', haltReason: 'contract_conflict' };
  }
  const previous = [...run.reviews].reverse().find(item => item.round === review.round - 1);
  const currentFingerprint = issueFingerprint(review.issues);
  if (run.profileSnapshot.haltOnRepeatedError && previous &&
      currentFingerprint && currentFingerprint === issueFingerprint(previous.issues)) {
    return { kind: 'halt', haltReason: 'repeated_error' };
  }
  const roles = fixTargetsForIssues(run.graphSnapshot, run.mode, issues);
  if (!roles || (run.graphSnapshot?.execution && !roles.length)) {
    return { kind: 'halt', haltReason: 'route_blocked' };
  }
  return { kind: 'fix', roles };
}
