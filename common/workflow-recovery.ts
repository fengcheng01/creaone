import {
  type WorkflowRecoveryAction,
  type WorkflowRecoveryDecision,
  type WorkflowRecoveryRecord,
  type WorkflowReviewIssue,
  type WorkflowRun,
  type WorkflowStageRecord
} from '../src/shared/contract.ts';
import { fixTargetsForIssues, isUnifiedWorkflow, participants, reviewChecks, type Implementer } from './workflow-routing.ts';

export type { WorkflowRecoveryAction };
export type WorkflowRecoveryItemState = 'completed' | 'pending';
export const WORKFLOW_INTERRUPTED_MESSAGE = '运行时退出，流水线已中止';

export interface WorkflowRecoveryItem {
  id: string;
  label: string;
  detail: string;
  state: WorkflowRecoveryItemState;
}

export interface WorkflowRecoveryArtifacts {
  spec: boolean;
  tasks: boolean;
  files: string[];
  checkpoints: string[];
}

export interface WorkflowRecoveryPlan {
  action: WorkflowRecoveryAction;
  actionLabel: string;
  phase: string;
  phaseLabel: string;
  summary: string;
  completed: WorkflowRecoveryItem[];
  pending: WorkflowRecoveryItem[];
  artifacts: WorkflowRecoveryArtifacts;
  warnings: string[];
  requiresApproval: boolean;
}

export function workflowRecoveryDecisionLabel(decision: WorkflowRecoveryDecision) {
  if (decision === 'reused') return '复用';
  if (decision === 'rerun') return '重新执行';
  return '重新确认';
}

export function workflowRecoveryOutcomeLabel(record: WorkflowRecoveryRecord) {
  switch (record.outcome) {
    case 'completed': return '已完成';
    case 'halted': return '已停止';
    case 'failed': return '失败';
    case 'cancelled': return '已取消';
    case 'interrupted': return '再次中断';
    default: return '进行中';
  }
}

/** 将已持久化的恢复决策导出为可核对的 Markdown，不包含工作区绝对路径或模型原文。 */
export function workflowRecoveryHistoryMarkdown(run: WorkflowRun) {
  const records = run.recoveryRecords ?? [];
  if (!records.length) return '';
  const blocks = records.map(record => {
    const lines = [
      '### ' + record.startedAt + ' · ' + record.actionLabel,
      '- 中断阶段：' + record.sourcePhaseLabel,
      '- 结果：' + workflowRecoveryOutcomeLabel(record),
      '- 清单：' + record.summary,
    ];
    for (const check of record.checks) {
      lines.push('- ' + workflowRecoveryDecisionLabel(check.decision) + ' · ' + check.label + '：' + check.detail);
    }
    for (const warning of record.warnings) lines.push('- 提示：' + warning);
    return lines.join('\n');
  });
  return '## 恢复记录\n\n' + blocks.join('\n\n');
}

const roleLabels: Record<Implementer, string> = { frontend: '前端', backend: '后端' };

function roleLabel(run: WorkflowRun, role: Implementer) {
  if (isUnifiedWorkflow(run.graphSnapshot) && role === 'frontend') {
    return run.graphSnapshot?.nodes.find(node => node.role === 'frontend')?.title || '统一实现';
  }
  return roleLabels[role];
}
const phaseLabels: Record<string, string> = {
  planning: '规划',
  awaiting_approval: '等待规划确认',
  implementing: '代码实现',
  reviewing: '只读审测',
  fixing: '返工修复'
};

function unresolved(issue: WorkflowReviewIssue) {
  return issue.severity !== 'minor';
}

function reviewFingerprint(issues: WorkflowReviewIssue[]) {
  const entries = issues.filter(unresolved).map(issue =>
    [issue.owner, issue.severity, issue.file?.replaceAll('\\', '/').replace(/^\.\//u, '') ?? '', issue.summary]
      .map(value => value.normalize('NFKC').trim().toLowerCase().replace(/\s+/gu, ' ')));
  return [...new Set(entries.map(entry => JSON.stringify(entry)))].sort().join('\n');
}

function completedStage(stage?: WorkflowStageRecord) {
  return stage?.status === 'completed';
}

function appliedStage(run: WorkflowRun, stage?: WorkflowStageRecord) {
  if (!completedStage(stage) || stage?.changeApplied === false || !stage?.reuseEvidence ||
      !stage.reuseEvidence.inputContextDigest || stage.invalidatedAt) return false;
  if (run.profileSnapshot.useWorktreeForParallel && stage?.files?.length && stage.changeApplied !== true) return false;
  return true;
}

function latestStage(run: WorkflowRun, predicate: (stage: WorkflowStageRecord) => boolean) {
  return [...run.stages].reverse().find(predicate);
}

function stageFiles(stage?: WorkflowStageRecord) {
  return stage?.files?.length ?? 0;
}

function phaseLabel(phase: string) {
  return phaseLabels[phase] ?? phase;
}

/** 仅识别由运行时退出触发、仍保留原中断阶段的运行。 */
export function workflowRunInterrupted(run: WorkflowRun) {
  return run.status === 'cancelled' && run.errorMessage === WORKFLOW_INTERRUPTED_MESSAGE;
}

/**
 * 从冻结的编排记录推导恢复清单，不读取磁盘也不触发写操作。
 * 实际恢复前由后端继续核对文件指纹，并把需要确认的审批重新交给用户。
 */
export function workflowRecoveryPlan(run: WorkflowRun): WorkflowRecoveryPlan | null {
  if (!workflowRunInterrupted(run)) return null;

  const completed: WorkflowRecoveryItem[] = [];
  const pending: WorkflowRecoveryItem[] = [];
  const warnings: string[] = [];
  const phase = run.currentPhase;
  const hasPlan = Boolean(run.specMd.trim() || run.tasksMd.trim());
  const activeImplementation = run.stages.some(stage => stage.phase === 'implementing');
  const reachedReview = run.reviews.length > 0 || run.stages.some(stage => stage.phase === 'reviewing' || stage.phase === 'fixing');
  const acceptedPlan = activeImplementation || reachedReview ||
    ['implementing', 'reviewing', 'fixing', 'completed', 'halted', 'failed'].includes(phase);
  let action: WorkflowRecoveryAction | undefined;

  if (run.mode !== 'review_only') {
    if (hasPlan) {
      completed.push({
        id: 'planning',
        label: '规划产物',
        detail: run.specMd && run.tasksMd ? '规格书与任务拆解均已保存' :
          run.specMd ? '已保存规格书，任务拆解待补充' : '已保存任务拆解',
        state: 'completed'
      });
    } else {
      pending.push({
        id: 'planning',
        label: '重新规划',
        detail: '上次尚未保存规划产物，将重新生成规格书与任务拆解',
        state: 'pending'
      });
      action = 'plan';
      warnings.push('上次未保存规划产物，恢复后会重新规划。');
    }

    if (run.profileSnapshot.requirePlanApproval) {
      if (acceptedPlan) {
        completed.push({
          id: 'approval',
          label: '规划确认',
          detail: '中断前已确认规划，继续沿用原规格',
          state: 'completed'
        });
      } else if (hasPlan) {
        pending.push({
          id: 'approval',
          label: '重新确认规划',
          detail: '原等待中的批准已失效，需要重新确认后再开始实现',
          state: 'pending'
        });
        action ??= 'approval';
        warnings.push('原规划批准已随进程退出失效，恢复后会重新显示确认门禁；已完成规划不会重跑。');
      }
    }
  }

  const initialRoles = participants(run.mode, run.graphSnapshot);
  if (run.mode !== 'review_only' && !reachedReview) {
    const missingRoles: Implementer[] = [];
    for (const role of initialRoles) {
      const stage = latestStage(run, item => item.phase === 'implementing' && item.role === role);
      if (appliedStage(run, stage)) {
        completed.push({
          id: 'implementing-' + role,
          label: roleLabel(run, role) + (isUnifiedWorkflow(run.graphSnapshot) ? '' : '实现'),
          detail: stageFiles(stage) ? `已完成并记录 ${stageFiles(stage)} 个文件` : '已完成且无需记录文件',
          state: 'completed'
        });
        if (stage?.changeApplied === undefined && stageFiles(stage)) {
          warnings.push(roleLabel(run, role) + '来自旧版记录，恢复前会核对文件摘要，无法确认时会重新执行该阶段。');
        }
      } else {
        missingRoles.push(role);
        pending.push({
          id: 'implementing-' + role,
          label: roleLabel(run, role) + (isUnifiedWorkflow(run.graphSnapshot) ? '' : '实现'),
          detail: stage?.status === 'completed'
            ? '中断时尚未确认改动合入，需要重新执行以生成可用改动'
            : '尚未完成或未通过文件状态核对',
          state: 'pending'
        });
      }
    }
    if (missingRoles.length && !action) action = 'implement';
    if (run.profileSnapshot.useWorktreeForParallel && run.stages.some(stage =>
      stage.phase === 'implementing' && stage.status === 'completed' && stage.changeApplied === undefined && stageFiles(stage))) {
      warnings.push('旧版隔离工作树阶段缺少合入标记，恢复时会重新核对，无法确认的改动会重新执行。');
    }
  }

  const lastReview = run.reviews.at(-1);
  const previousReview = run.reviews.at(-2);
  const movedPastLastReview = lastReview !== undefined && (run.reviews.length > lastReview.round ||
    run.round > lastReview.round ||
    run.stages.some(stage => stage.phase === 'reviewing' && stage.round > lastReview.round));
  if (lastReview && !movedPastLastReview) {
    const verification = lastReview.workspaceVerification;
    warnings.push(!lastReview.workspaceFingerprint
      ? `第 ${lastReview.round} 轮审测来自旧记录，缺少工作区摘要，恢复时会先重新只读审测。`
      : verification?.scope === 'changed-files'
        ? `第 ${lastReview.round} 轮审测仅核验本次改动的 ${verification.files} 个文件；恢复时按相同范围复核，发生变化或无法确认会重新只读审测。`
        : `第 ${lastReview.round} 轮审测会先核对工作区摘要；工作区未变时复用，发生变化或无法确认时重新只读审测。`);
  }
  const lastIssues = lastReview?.issues.filter(unresolved) ?? [];
  let fixRoles: Implementer[] | null = null;
  let settlementLabel = '';
  let settlementDetail = '';
  if (lastReview && !movedPastLastReview) {
    const graph = run.graphSnapshot;
    const reviewerBlocked = Boolean(graph && !graph.execution &&
      graph.nodes.find(node => node.role === 'reviewer')?.onFail === 'block' && lastIssues.length);
    const contractStopped = run.profileSnapshot.haltOnContractConflict &&
      lastIssues.some(issue => issue.owner === 'contract');
    const repeatedStopped = run.profileSnapshot.haltOnRepeatedError && previousReview !== undefined &&
      Boolean(reviewFingerprint(lastIssues)) && reviewFingerprint(lastIssues) === reviewFingerprint(previousReview.issues);
    const targets = fixTargetsForIssues(graph, run.mode, lastIssues);
    const routeBlocked = targets === null || Boolean(graph?.execution && targets.length === 0);
    const passed = lastReview.passed && lastIssues.length === 0;
    const canAttemptFix = !passed && !reviewerBlocked && !contractStopped && !repeatedStopped && !routeBlocked &&
      lastReview.round < run.maxRounds;
    if (canAttemptFix) {
      fixRoles = targets;
    } else {
      settlementLabel = passed ? '结算并交付' : '结算本轮审测结果';
      settlementDetail = passed
        ? !lastReview.workspaceFingerprint
          ? `第 ${lastReview.round} 轮审测旧记录缺少工作区摘要，恢复时会先重新只读审测，再决定是否交付`
          : lastReview.workspaceVerification?.scope === 'changed-files'
            ? `第 ${lastReview.round} 轮审测已通过；恢复时复核其覆盖的 ${lastReview.workspaceVerification.files} 个改动文件，一致就复用结论，有变化或无法确认会重新只读审测`
            : `第 ${lastReview.round} 轮审测已通过；恢复时先核对工作区，未变化就复用结论并交付，有变化或无法确认会重新只读审测`
        : reviewerBlocked ? '图审测策略配置为失败即阻断，恢复后将停止并保留现有产物'
          : contractStopped ? '审测发现契约冲突，恢复后将按停止策略熔断'
            : repeatedStopped ? '连续两轮出现相同的主要问题，恢复后将按停止策略熔断'
              : lastReview.round >= run.maxRounds ? `第 ${lastReview.round} 轮已达审测上限，恢复后将停止并保留现有产物`
                : routeBlocked ? '当前执行规则不允许自动返工，恢复后将停止等待人工处理'
                  : '恢复后将按本轮审测结论结算本次运行';
      if (!action) action = 'settle';
      pending.push({
        id: `settle-${lastReview.round}`,
        label: settlementLabel,
        detail: settlementDetail,
        state: 'pending'
      });
    }
  }
  if (fixRoles && lastReview) {
    let missingFix = false;
    for (const role of fixRoles) {
      const stage = latestStage(run, item => item.phase === 'fixing' && item.role === role && item.round === lastReview.round);
      if (appliedStage(run, stage)) {
        completed.push({
          id: `fixing-${lastReview.round}-${role}`,
          label: `第 ${lastReview.round} 轮${roleLabel(run, role)}返工`,
          detail: stageFiles(stage) ? `已完成并记录 ${stageFiles(stage)} 个文件` : '已完成且无需记录文件',
          state: 'completed'
        });
      } else {
        missingFix = true;
        pending.push({
          id: `fixing-${lastReview.round}-${role}`,
          label: `第 ${lastReview.round} 轮${roleLabel(run, role)}返工`,
          detail: '按上一轮审测责任继续修复，已完成的其他角色不会重复执行',
          state: 'pending'
        });
      }
    }
    if (missingFix && !action) action = 'fix';
  }

  const reviewRound = phase === 'reviewing' && run.round > 0
    ? run.round
    : lastReview ? lastReview.round + 1 : 1;
  const checks = reviewChecks(run.graphSnapshot);
  const reviewerNodeId = run.graphSnapshot?.nodes.find(node => node.role === 'reviewer')?.id;
  const expectedReviews: Array<{ id: string; label: string; detail: string; custom: boolean }> = [
    ...checks.map(node => ({
      id: node.id,
      label: node.title,
      detail: '只读专项审查',
      custom: true
    })),
    {
      id: reviewerNodeId ?? 'reviewer',
      label: '综合审测',
      detail: '核对规格、代码与测试',
      custom: false
    }
  ];
  const roundSettled = run.reviews.some(review => review.round === reviewRound);
  let missingReview = false;
  for (const expected of expectedReviews) {
    const stage = latestStage(run, item => item.phase === 'reviewing' && item.round === reviewRound &&
      (item.nodeId === expected.id || (!item.nodeId && expected.id === (reviewerNodeId ?? 'reviewer'))));
    const reusable = expected.custom ? Boolean(stage?.reviewResult) : completedStage(stage);
    if (expected.custom && completedStage(stage) && !stage?.reviewResult) {
      warnings.push(`旧记录中的「${expected.label}」缺少可恢复结论，恢复时会重新执行该专项。`);
    }
    if (roundSettled || reusable) {
      completed.push({
        id: `${reviewRound}-${expected.id}`,
        label: `第 ${reviewRound} 轮 · ${expected.label}`,
        detail: expected.detail + (roundSettled ? '已完成（恢复时复核工作区，未变则复用）' : '已完成'),
        state: 'completed'
      });
    } else {
      missingReview = true;
      pending.push({
        id: `${reviewRound}-${expected.id}`,
        label: `第 ${reviewRound} 轮 · ${expected.label}`,
        detail: expected.detail + '尚未完成',
        state: 'pending'
      });
    }
  }
  if (!roundSettled && missingReview && !action) action = 'review';

  const files = [...new Set(run.stages
    .filter(stage => (stage.phase === 'implementing' || stage.phase === 'fixing') && appliedStage(run, stage))
    .flatMap(stage => stage.files?.map(file => file.filePath) ?? []))].sort((left, right) => left.localeCompare(right));
  action ??= 'review';
  const labels: Record<WorkflowRecoveryAction, string> = {
    plan: '重新规划并继续',
    approval: '重新确认规划',
    implement: '继续未完成实现',
    fix: '继续定向返工',
    review: '继续只读审测',
    settle: '结算审测结果'
  };
  return {
    action,
    actionLabel: labels[action],
    phase,
    phaseLabel: phaseLabel(phase),
    summary: `上次运行在「${phaseLabel(phase)}」阶段中断，已保留 ${completed.length} 项进度，仍有 ${pending.length} 项待完成。`,
    completed,
    pending,
    artifacts: {
      spec: Boolean(run.specMd.trim()),
      tasks: Boolean(run.tasksMd.trim()),
      files,
      checkpoints: [...run.checkpointIds]
    },
    warnings,
    requiresApproval: run.mode !== 'review_only' && run.profileSnapshot.requirePlanApproval
  };
}
