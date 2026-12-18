import type {
  ProjectActionId, ProjectActionStatus, WorkflowReviewRound, WorkflowRun, WorkflowStageRecord,
} from '../src/shared/contract.ts';
import { isUnifiedWorkflow, participants, type Implementer } from './workflow-routing.ts';

export type WorkflowRoleEvidenceState = 'delivered' | 'reviewed-no-change' | 'running' | 'unresolved';
export type WorkflowReviewEvidenceState = 'passed' | 'failed' | 'missing' | 'stale-plan' | 'unstable-workspace' | 'stale-implementation';
export type WorkflowDeliveryEvidenceState = 'ready' | 'in-progress' | 'blocked';

export interface WorkflowRoleEvidence {
  role: Implementer;
  label: string;
  state: WorkflowRoleEvidenceState;
  summary: string;
  reason: string;
  files: number;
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
  state: 'passed' | 'failed' | 'missing' | 'stale' | 'expired';
  status?: ProjectActionStatus;
  summary: string;
  executedAt?: string;
}

export interface WorkflowDeliveryEvidence {
  state: WorkflowDeliveryEvidenceState;
  label: string;
  summary: string;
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

function latestImplementationFinish(run: WorkflowRun) {
  return [...run.stages].reverse().find(stage =>
    !stage.invalidatedAt && (stage.phase === 'implementing' || stage.phase === 'fixing') && stage.finishedAt)?.finishedAt;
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
      ...(stage?.finishedAt && { finishedAt: stage.finishedAt }),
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
      reason: stage?.invalidatedAt
        ? `该阶段已被新的上游或契约版本作废：${stage.invalidatedReason || '需要重新执行'}`
        : stage?.status === 'completed' && files > 0 && !evidenceReady
          ? '旧阶段缺少可核对的输入与产物版本，不能继续放行交付'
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

function workflowReviewEvidence(run: WorkflowRun): WorkflowReviewEvidence {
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
  const latestImplementation = [...run.stages].reverse().find(stage =>
    !stage.invalidatedAt && (stage.phase === 'implementing' || stage.phase === 'fixing'));
  const invalidatedAfterReview = run.stages.some(stage =>
    stage.invalidatedAt && stage.invalidatedAt >= review.finishedAt);
  if (invalidatedAfterReview ||
      (latestImplementation?.finishedAt && review.finishedAt < latestImplementation.finishedAt)) {
    return {
      ...base,
      state: 'stale-implementation',
      label: '结论早于最新实现',
      summary: '最新实现或返工结束后尚未产生新的审测结论。',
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
    if (!latest) {
      const old = run.stages.some(stage => (stage.validationResults ?? [])
        .some(result => result.actionId === actionId));
      return {
        actionId, label, state: old ? 'stale' as const : 'missing' as const,
        summary: old ? '已有结果不属于当前实现候选或当前审测' : '尚未在当前实现候选上执行',
      };
    }
    if (latest.status === 'passed') {
      // 结果必须绑定到最终交付内容：测试启动前与 Worker 收尾时的摘要需一致，
      // 否则说明通过后又改了文件，旧结论不再适用。
      if (!latest.testedContentDigest || !latest.finalContentDigest) {
        return {
          actionId, label, state: 'expired' as const, status: latest.status,
          summary: '无法确认验证结果对应最终交付内容，需重新执行',
          executedAt: latest.executedAt,
        };
      }
      if (latest.testedContentDigest !== latest.finalContentDigest) {
        return {
          actionId, label, state: 'expired' as const, status: latest.status,
          summary: '验证通过后工作区内容又发生变化，验证已过期',
          executedAt: latest.executedAt,
        };
      }
      return {
        actionId, label, state: 'passed' as const, status: latest.status,
        summary: latest.summary || '验证通过',
        executedAt: latest.executedAt,
      };
    }
    return {
      actionId, label, state: 'failed' as const, status: latest.status,
      summary: validationStatusNames[latest.status] + (latest.summary ? '：' + latest.summary : ''),
      executedAt: latest.executedAt,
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
    if (item.state === 'expired') return [`必需验证「${item.label}」${item.summary}`];
    return [`必需验证「${item.label}」未通过（${item.summary}）`];
  });
}

/** 汇总当前运行真正可用于交付核对的依据；历史尝试仍留作诊断，不参与这里。 */
export function workflowDeliveryEvidence(run: WorkflowRun): WorkflowDeliveryEvidence {
  const plan = workflowPlanEvidence(run);
  const roles = workflowRoleEvidence(run);
  const review = workflowReviewEvidence(run);
  const unmerged = workflowUnmergedEvidence(run, roles);
  const validations = workflowValidationEvidence(run);
  const blockers: string[] = [];
  if (plan.state === 'pending') blockers.push(plan.label);
  for (const role of roles) {
    if (role.state === 'unresolved' || role.state === 'running') {
      blockers.push(`${role.label}尚未交付可核验结果`);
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
  return { state, label, summary, plan, roles, review, unmerged, validations, blockers };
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
  const lines = [
    '### 交付核对',
    `- 状态：${deliveryStateLabel(evidence.state)}`,
    `- 结论：${evidence.summary}`,
    `- 实施计划：${plan}`,
    `- 有效审测：${review}`,
  ];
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
            : item.state === 'expired' ? '验证已过期' : '未通过';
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
