import { createHash, randomUUID } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { z } from 'zod';
import { NATIVE_HARNESS } from '../shared/contract.ts';
import type {
  AgentTaskDraft, AgentTaskRecord, AttachmentInput, HarnessId, OrchestrationPreflightInput, OrchestrationPreflightResult, OrchestrationPreflightRole,
  OrchestrationProfile, OrchestrationRoleId, Publish, WorkflowApproveInput, WorkflowHaltReason, WorkflowReviewIssue,
  WorkflowModelBinding,
  WorkflowFileFingerprint, WorkflowGraphEdgeKind, WorkflowRetryStageInput, WorkflowRetryStageResult,
  WorkflowRecoveryCheck, WorkflowRecoveryOutcome, WorkflowRecoveryRecord, WorkflowReviewRound,
  WorkflowReviewAttempt,
  WorkflowRun, WorkflowRunMode, WorkflowRunStatus, WorkflowStageRecord, WorkflowStageReviewResult, WorkflowStartInput,
  WorkflowStageHandoff, WorkflowStageReuseDependency,
  WorkflowTraceEntry, WorkflowWorkspaceFingerprint, WorkflowWorkspaceVerification, WorkflowAttachmentRef,
  WorkflowValidationResult, ProjectActionId,
} from '../shared/contract.ts';
import { ApiError, apiError, classifyDetailedErrorKind, classifyWorkflowFailure, parseRetryAfterMs } from '../shared/errors.ts';
import {
  effectiveOrchestrationModelSource, mapOrchestrationRoles, orchestrationRoleNames, orchestrationRoles,
} from '../shared/orchestration-profile.ts';
import {
  fixTargets, fixTargetsForIssues, implementationGroups, isUnifiedWorkflow, participants, remainingRevisions, reviewChecks,
  type Implementer as ImplementationRole,
} from '../../common/workflow-routing.ts';
import { workflowRunAuditMarkdown } from '../../common/workflow-diagnosis.ts';
import { workflowRoleEvidence, workflowValidationBlockers, workflowValidationEvidence } from '../../common/workflow-delivery.ts';
import { workflowRecoveryHistoryMarkdown, workflowRecoveryPlan } from '../../common/workflow-recovery.ts';
import { validateWorkflowGraph, workflowControlNode, workflowRoleNode } from '../shared/workflow-graph.ts';
import type { Store, WorkflowRunPatch } from '../storage/db.ts';
import { detectGitRepo } from '../storage/git-checkpoints.ts';
import { fileInfo, workspacePath } from '../platform/paths.ts';
import { normalizeAttachments, pathAttachment } from './attachment-prompt.ts';
import type { AttachmentStore } from './attachments.ts';
import type { HarnessRegistry } from './harnesses/registry.ts';
import type { OrchestratorContext, OrchestratorEngine } from './orchestrator.ts';
import type { IslandBridge } from './island-bridge.ts';
import { formatSessionTitleContext, SessionTitleService } from './session-title.ts';
import { deliverWorkflowChatResult, recoverWorkflowChatDeliveries } from './workflow-chat-delivery.ts';
import {
  executeProjectAction, isNpmProjectAction, npmProjectActionContext, projectActionPresets,
} from '../tools/project-actions.ts';
import type { ProjectActionExecutor } from '../tools/project-actions.ts';
import { createValidationGrants, validationGrantConfigDigest } from './validation-grant.ts';
import type { WorkerValidationGrant } from './worker-approval.ts';
import { ModelRouteChangedError } from './shared-model-router.ts';
import type { SharedModelRouter } from './shared-model-router.ts';
import { BudgetExhaustedError, type TaskBudgetLedger } from './task-budget.ts';
import { canReuseNativeSession, formatReworkMinimalContext, recordVisibleFragments, resolveIncrementalDelivery } from './task-context.ts';
import { contextBlockDigest, type ContextDeliveryTracker } from './context-delivery.ts';
import type { PromptCacheDiagnosticsStore } from './prompt-cache-diagnostics.ts';
import {
  captureGitWorkspaceFingerprint, captureWorkspaceFingerprint, digestRegularFile, type WorkspaceFingerprintCapture,
} from './workflow-workspace-fingerprint.ts';

export { DEFAULT_ORCHESTRATION_PROFILE, ORCHESTRATION_PRESETS } from '../shared/orchestration-profile.ts';

function participatingRoles(mode: WorkflowRunMode, graph?: WorkflowRun['graphSnapshot']): OrchestrationRoleId[] {
  if (mode !== 'review_only') return ['planner', ...participants(mode, graph), 'reviewer'];
  return ['reviewer', ...participants(mode, graph).filter(role => fixTargets(graph, mode, [role]) !== null)];
}

const haltMessages: Record<WorkflowHaltReason, string> = {
  contract_conflict: '审测发现重大接口契约冲突',
  repeated_error: '连续两轮出现相同的主要问题',
  max_rounds_exceeded: '已达到审测轮次上限',
  merge_conflict: '合并工作树时发生冲突',
  user_rejected: '用户拒绝了实施计划',
  revision_limit: '已达重新规划上限，未进入实现阶段',
  route_blocked: '当前执行规则或模式不允许自动处理本轮问题，请人工核对',
  review_workspace_changed: '审测期间工作区持续变化，已暂停交付；请完成编辑后重新审测',
  review_not_passed: '审测仍发现待处理问题，已暂停交付',
  plan_changed: '规划已更新，原审测结论已作废；请重新确认计划后执行',
  model_route_changed: '模型连接的地址、协议或鉴权方式已变更，本次计划已暂停；请重新启动任务并确认新路由',
  budget_exhausted: '已达到任务预算保护上限，已暂停后续请求并保留当前改动与检查点；请确认增加预算后继续',
};

const now = () => new Date().toISOString();
const unresolved = (issue: WorkflowReviewIssue) => issue.severity !== 'minor';
const taskPromptLimit = 63_800;

function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
  return new Promise<T>((resolvePromise, rejectPromise) => {
    const aborted = () => rejectPromise(signal.reason ?? new DOMException('Aborted', 'AbortError'));
    signal.addEventListener('abort', aborted, { once: true });
    promise.then(
      value => {
        signal.removeEventListener('abort', aborted);
        resolvePromise(value);
      },
      error => {
        signal.removeEventListener('abort', aborted);
        rejectPromise(error);
      },
    );
  });
}
const clearedMergeProgress = {
  mergeState: 'idle' as const, mergeCompleted: 0, mergeTotal: 0,
  mergeStartedAt: '', mergeFinishedAt: '',
};

async function readFilePrefix(target: string, size: number, limit = 8_192) {
  if (size <= 0) return Buffer.alloc(0);
  const handle = await open(target, 'r');
  try {
    const buffer = Buffer.alloc(Math.min(size, limit));
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    return buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

function workspaceFingerprintsEqual(left?: WorkflowWorkspaceFingerprint, right?: WorkflowWorkspaceFingerprint) {
  return Boolean(left && right && left.digest === right.digest && left.files === right.files && left.bytes === right.bytes);
}

/** 合并候选复验时的执行顺序：先装依赖，再构建、测试与编译。 */
function validationActionOrder(actionId: ProjectActionId) {
  switch (actionId) {
    case 'npm_ci': return 0;
    case 'npm_build': return 1;
    case 'npm_test': return 2;
    case 'compile': return 3;
    case 'test_class': return 4;
    default: return 5;
  }
}

const validationActionLabels: Record<ProjectActionId, string> = {
  compile: '编译（test-compile）',
  test_class: '运行指定测试类（test）',
  npm_ci: '安装依赖（npm ci）',
  npm_build: '构建（npm run build）',
  npm_test: '测试（npm run test）',
};

async function captureChangedFileFingerprint(
  rootPath: string | null,
  files: string[],
): Promise<WorkspaceFingerprintCapture> {
  const normalized = workspaceRelativeFiles(rootPath, files);
  if (!normalized?.length) return { reason: '本次运行没有可核验的文件改动' };
  const values = await Promise.all(normalized.sort().map(async filePath => ({
    filePath,
    value: await fingerprintWorkspaceFile(rootPath, filePath),
  })));
  if (values.some(item => !item.value)) return { reason: '本次改动文件中有路径越界或无法读取的文件' };
  const fingerprints = values.map(item => item.value!);
  return {
    fingerprint: {
      digest: createHash('sha256').update(JSON.stringify(fingerprints)).digest('hex'),
      files: fingerprints.length,
      bytes: fingerprints.reduce((total, item) => total + (item.size ?? 0), 0),
    }
  };
}

type ReviewWorkspaceSnapshot = {
  scope: WorkflowWorkspaceVerification['scope'];
  fingerprint?: WorkflowWorkspaceFingerprint;
  reason?: string;
};

async function captureReviewWorkspaceSnapshot(
  rootPath: string | null,
  changedFiles: string[],
  preferredScope?: 'workspace' | 'git-baseline' | 'changed-files',
): Promise<ReviewWorkspaceSnapshot> {
  if (preferredScope === 'changed-files') {
    const scoped = await captureChangedFileFingerprint(rootPath, changedFiles);
    return scoped.fingerprint
      ? { scope: 'changed-files', fingerprint: scoped.fingerprint }
      : { scope: 'none', reason: scoped.reason };
  }
  if (preferredScope === 'git-baseline') {
    const gitBaseline = await captureGitWorkspaceFingerprint(rootPath, { extraRequiredFiles: changedFiles });
    return gitBaseline.fingerprint
      ? { scope: 'git-baseline', fingerprint: gitBaseline.fingerprint }
      : { scope: 'none', reason: gitBaseline.reason };
  }
  const full = await captureWorkspaceFingerprint(rootPath);
  if (full.fingerprint) return { scope: 'workspace', fingerprint: full.fingerprint };
  if (preferredScope === 'workspace') return { scope: 'none', reason: full.reason };
  // 大型 Git 仓库超过全量扫描上限（如含 >256 MiB 的 target/build 构建产物）时，
  // 优先基于 Git 可信基线（HEAD + status/diff + 未跟踪业务文件 + 关键配置文件）构建可验证快照，
  // 不放宽扫描上限，也不把局部改动核验冒充全量验证。
  const gitBaseline = await captureGitWorkspaceFingerprint(rootPath, { extraRequiredFiles: changedFiles });
  if (gitBaseline.fingerprint) {
    return {
      scope: 'git-baseline',
      fingerprint: gitBaseline.fingerprint,
      reason: `全量目录扫描受限（${full.reason}），已使用 Git 基线与变更/配置摘要核验（${gitBaseline.fingerprint.files} 个文件）`,
    };
  }
  const scoped = await captureChangedFileFingerprint(rootPath, changedFiles);
  if (scoped.fingerprint) {
    return {
      scope: 'changed-files',
      fingerprint: scoped.fingerprint,
      reason: `全量工作区无法确认（${full.reason}；Git 基线：${gitBaseline.reason}），已改核验本次改动的 ${scoped.fingerprint.files} 个文件`,
    };
  }
  return { scope: 'none', reason: `${full.reason}；${gitBaseline.reason}；${scoped.reason}` };
}

function changedWorkspaceFiles(run: Pick<WorkflowRun, 'stages'>, rootPath: string | null) {
  // 无论阶段状态为 completed、failed 或 cancelled，只要记录了真实改动文件，都要纳入证据与核验范围。
  const files = [...run.stages]
    .reverse()
    .filter(stage => (stage.phase === 'implementing' || stage.phase === 'fixing') && (stage.files?.length ?? 0) > 0)
    .flatMap(stage => (stage.files ?? []).map(file => file.filePath));
  return workspaceRelativeFiles(rootPath, files) ?? [];
}

const reviewScopeFileLimit = 40;

/**
 * 把本轮实现阶段已经记录到的改动文件交给审测代理，减少它在大仓库里从头搜索的范围。
 * 这里只提供检查顺序提示，不限制代理在发现直接调用方或回归风险时继续扩大检查范围。
 */
function reviewScopeHint(files: readonly string[]) {
  if (!files.length) return '';
  const shown = files.slice(0, reviewScopeFileLimit).map(file =>
    file.replace(/[\r\n`]/g, ' ').trim().slice(0, 160));
  const remaining = files.length - shown.length;
  return '\n\n本次实现阶段记录的改动文件（共 ' + files.length + ' 个），请优先从这些文件及其直接调用方开始核对，' +
    '发现关联影响时再扩大范围：\n' + shown.map(file => '- `' + file + '`').join('\n') +
    (remaining > 0 ? '\n- 其余 ' + remaining + ' 个文件未列出，可结合工作区状态继续核对。' : '');
}

function workspaceVerification(
  start: ReviewWorkspaceSnapshot,
  end: ReviewWorkspaceSnapshot,
): WorkflowWorkspaceVerification {
  const scope = start.scope === end.scope ? start.scope : 'none';
  if (!start.fingerprint || !end.fingerprint || !scope || scope === 'none') {
    return {
      status: 'unverified', scope: 'none', files: 0, bytes: 0,
      reason: end.reason ?? start.reason ?? '审测前后工作区范围不一致',
    };
  }
  const status = workspaceFingerprintsEqual(start.fingerprint, end.fingerprint) ? 'consistent' : 'changed';
  return {
    status, scope,
    files: start.fingerprint.files, bytes: start.fingerprint.bytes,
    ...(start.reason ? { reason: start.reason } : {}),
  };
}

type ReviewReuseState = 'unchanged' | 'changed' | 'unverified';

function reviewRerunReason(state: Exclude<ReviewReuseState, 'unchanged'>) {
  return state === 'changed'
    ? '恢复审测 · 工作区在审测后已变化，重新只读检查'
    : '恢复审测 · 无法确认工作区未变化，重新只读检查';
}

function reviewRerunDetail(state: Exclude<ReviewReuseState, 'unchanged'>) {
  return state === 'changed'
    ? '审测后工作区已变化，保留当前文件并重新只读审测'
    : '无法确认审测后的工作区未变化，保守地重新只读审测';
}

function clipPromptSection(text: string, budget: number) {
  if (!text || budget <= 0) return '';
  if (text.length <= budget) return text;
  const omitted = text.length - budget;
  const marker = `\n…[本段已省略 ${omitted} 字符，原始内容可由编排记录按阶段回查]…\n`;
  if (budget <= marker.length + 8) return text.slice(0, budget);
  const keep = budget - marker.length;
  const head = Math.max(4, Math.floor(keep * 0.62));
  const tail = keep - head;
  return text.slice(0, head) + marker + (tail > 0 ? text.slice(-tail) : '');
}

/** 派单前按优先级装配提示：完整保留用户需求和首尾角色约束，先压缩附带资料，保证不超过协议上限。 */
function composeStagePrompt(input: {
  tag: string;
  requirement: string;
  roleInstructions: string;
  attachments: { manifest: string; excerpts: string };
  footer: string;
}) {
  const header = input.tag;
  const requirement = '用户需求：\n' + input.requirement;
  const roleFull = '角色要求与验收条件：\n' + input.roleInstructions;
  const footer = input.footer;
  const fixed = [header, requirement, footer].join('\n\n').length + 2;
  const remaining = taskPromptLimit - fixed;
  // 清单是附件的稳定身份，不能随正文一起从中部裁掉。清单本身放不下时明确拒绝，
  // 由上层减少附件后重试；文本摘录和角色说明才竞争剩余空间。
  const manifest = input.attachments.manifest;
  if (manifest.length + (manifest ? 2 : 0) > remaining) {
    throw new ApiError(40901, '附件清单超过单次派单上限，请减少附件数量后重新运行');
  }
  const afterManifest = Math.max(0, remaining - (manifest ? manifest.length + 2 : 0));
  const excerptBudget = input.attachments.excerpts
    ? Math.min(input.attachments.excerpts.length, Math.floor(afterManifest * 0.3)) : 0;
  const excerpts = clipPromptSection(input.attachments.excerpts, excerptBudget);
  const roleBudget = Math.max(0, afterManifest - (excerpts ? excerpts.length + 2 : 0));
  const role = clipPromptSection(roleFull, roleBudget);
  const attachments = [manifest, excerpts].filter(Boolean).join('\n\n');
  return {
    prompt: [header, requirement, role, attachments, footer].filter(Boolean).join('\n\n'),
    // 角色要求或附件摘录被裁剪时，线程实际看到的只是片段，投递确认须按片段记录。
    visible: {
      roleClipped: role !== roleFull,
      roleText: role,
      excerptsClipped: excerpts !== input.attachments.excerpts,
      attachmentsText: attachments,
    },
  };
}

async function fingerprintWorkspaceFile(rootPath: string | null, filePath: string): Promise<WorkflowFileFingerprint | null> {
  try {
    const target = workspacePath(rootPath, filePath, true);
    const info = fileInfo(target);
    if (!info) return { filePath, state: 'missing' };
    if (!info.isFile()) return null;
    const digest = await digestRegularFile(target, info.size);
    return digest ? { filePath, state: 'file', size: digest.size, sha256: digest.sha256 } : null;
  } catch {
    // 路径越界、链接或不可读文件都视为无法确认，不把旧阶段当作已安全落盘。
    return null;
  }
}

/** 编排任务返回的 Git 路径相对仓库根，而文件指纹始终相对当前工作区根。这里只转换一次并拒绝越界。 */
function workspaceRelativeFiles(rootPath: string | null, files: string[]) {
  if (!rootPath) return files.length ? undefined : [];
  const repo = detectGitRepo(rootPath);
  const normalized: string[] = [];
  for (const file of files.filter(Boolean)) {
    if (isAbsolute(file)) return undefined;
    const target = repo ? resolve(repo, file) : resolve(rootPath, file);
    const value = relative(rootPath, target);
    if (!value || value === '..' || value.startsWith('..' + sep) || isAbsolute(value)) return undefined;
    normalized.push(value.split(sep).join('/'));
  }
  return [...new Set(normalized)];
}

async function captureFileFingerprints(rootPath: string | null, files: string[]) {
  const unique = workspaceRelativeFiles(rootPath, files) ?? [];
  const values = await Promise.all(unique.map(filePath => fingerprintWorkspaceFile(rootPath, filePath)));
  return values.filter((value): value is WorkflowFileFingerprint => value !== null);
}

async function fingerprintsStillMatch(rootPath: string | null, expected: WorkflowFileFingerprint[]) {
  if (!expected.length) return false;
  const current = await Promise.all(expected.map(item => fingerprintWorkspaceFile(rootPath, item.filePath)));
  return current.every((value, index) => {
    const wanted = expected[index];
    if (!value || value.state !== wanted.state) return false;
    return value.state === 'missing' || (value.size === wanted.size && value.sha256 === wanted.sha256);
  });
}

function digestWorkflowValue(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

/** 计划版本和规划正文共同定义本轮契约；文件内容变化另由阶段产物摘要核对。 */
function workflowContractDigest(run: Pick<WorkflowRun, 'planVersion' | 'prompt' | 'specMd' | 'tasksMd'>) {
  return digestWorkflowValue({
    planVersion: run.planVersion ?? 0,
    prompt: run.prompt,
    specMd: run.specMd,
    tasksMd: run.tasksMd,
  });
}

function stageProductDigest(stage: Pick<WorkflowStageRecord,
  'phase' | 'status' | 'summary' | 'output' | 'files' | 'fileFingerprints' | 'changeApplied' |
  'reviewResult' | 'reviewPassed' | 'reviewWorkspaceFingerprint' | 'reviewWorkspaceVerification'>) {
  if (stage.phase === 'reviewing') {
    return digestWorkflowValue({
      phase: stage.phase,
      status: stage.status,
      summary: stage.summary,
      reviewPassed: stage.reviewPassed,
      reviewResult: stage.reviewResult,
      workspaceFingerprint: stage.reviewWorkspaceFingerprint,
      workspaceVerification: stage.reviewWorkspaceVerification,
    });
  }
  if (stage.phase === 'planning') {
    return digestWorkflowValue({
      phase: stage.phase,
      status: stage.status,
      summary: stage.summary,
    });
  }
  return digestWorkflowValue({
    phase: stage.phase,
    status: stage.status,
    summary: stage.summary,
    output: stage.output ?? '',
    changeApplied: stage.changeApplied,
    files: (stage.files ?? []).map(file => file.filePath),
    fileFingerprints: stage.fileFingerprints ?? [],
  });
}

function stageInputDigest(input: {
  phase: WorkflowStageRecord['phase'];
  role: OrchestrationRoleId;
  round: number;
  instructions: string;
  contractDigest: string;
  attachments: { manifest: string; excerpts: string };
}) {
  return digestWorkflowValue(input);
}

function stageInputContextDigest(input: {
  phase: WorkflowStageRecord['phase'];
  role: OrchestrationRoleId;
  round: number;
  extraPrompt: string;
  attachments: { manifest: string; excerpts: string };
}) {
  // 只包含恢复时可从当前运行重新得到的稳定输入；瞬时重试提示仍留在 inputDigest 中供追溯，
  // 但不作为无法重算的内容参与恢复比较。
  return digestWorkflowValue(input);
}

const activeWorkflowStatuses = new Set<WorkflowRunStatus>([
  'planning', 'awaiting_approval', 'implementing', 'reviewing', 'fixing',
]);

function refreshCompletedStageEvidence(stage: WorkflowStageRecord, capturedAt = now()): WorkflowStageRecord {
  if (!stage.reuseEvidence) return stage;
  return {
    ...stage,
    reuseEvidence: {
      ...stage.reuseEvidence,
      productDigest: stageProductDigest(stage),
      capturedAt,
    },
  };
}

function roleNodeId(run: WorkflowRun, role: OrchestrationRoleId) {
  return run.graphSnapshot && workflowRoleNode(run.graphSnapshot, role)?.id;
}

function implementationRoleLabel(run: WorkflowRun, role: ImplementationRole | OrchestrationRoleId) {
  if (isUnifiedWorkflow(run.graphSnapshot) && role === 'frontend') {
    return run.graphSnapshot?.nodes.find(node => node.id === 'n-unified')?.title
      ?? workflowRoleNode(run.graphSnapshot!, 'frontend')?.title
      ?? '统一实现';
  }
  return orchestrationRoleNames[role];
}

function implementationStageLabel(
  run: WorkflowRun,
  role: ImplementationRole | OrchestrationRoleId,
  phase: WorkflowStageRecord['phase'],
) {
  const name = implementationRoleLabel(run, role);
  if (phase === 'fixing') return name + '返工';
  return isUnifiedWorkflow(run.graphSnapshot) ? name : name + '实现';
}

function controlNodeId(run: WorkflowRun, role: Parameters<typeof workflowControlNode>[1]) {
  return run.graphSnapshot && workflowControlNode(run.graphSnapshot, role)?.id;
}

function edgeIds(run: WorkflowRun, kind: WorkflowGraphEdgeKind, from: (string | undefined)[], to: (string | undefined)[]) {
  return run.graphSnapshot?.edges.filter(edge => edge.kind === kind && from.includes(edge.from) && to.includes(edge.to))
    .map(edge => edge.id) ?? [];
}

/** 汇总指定阶段最近失败的工具调用记录，便于在代理空输出时透出真实根因。 */
function formatStageFailureDetail(run: WorkflowRun, stageId: string) {
  const stage = run.stages.find(item => item.id === stageId);
  const failed = stage?.traces?.filter(trace => trace.lane === 'tool' && trace.status === 'error').slice(-2) ?? [];
  if (!failed.length) return '';
  return failed
    .map(trace => '工具调用失败：' + trace.title + (trace.payload ? '（' + trace.payload.slice(0, 80) + '）' : ''))
    .join('；')
    .slice(0, 240);
}

class EmptyImplementationOutput extends ApiError {
  readonly detail: string;

  constructor(role: ImplementationRole, detail: string) {
    super(50001, orchestrationRoleNames[role] + '任务未产出有效回复或文件改动（' + detail + '）');
    this.detail = detail;
  }
}

const ignoredOverviewDirs = new Set(['node_modules', '.git', 'dist', '.orchestrator', '.vscode', '.idea', '.creaone']);

/** 扫描工作区顶层与二级目录条目（跳过构建与依赖目录），减少只读代理拼装复杂列目录命令的次数。 */
function workspaceDirectoryOverview(rootPath?: string | null) {
  if (!rootPath) return '';
  try {
    const entries: string[] = [];
    const topLevel = readdirSync(rootPath, { withFileTypes: true })
      .filter(entry => !ignoredOverviewDirs.has(entry.name))
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of topLevel) {
      entries.push(entry.isDirectory() ? entry.name + '/' : entry.name);
      if (entries.length >= 60) break;
      if (!entry.isDirectory()) continue;
      const children = readdirSync(join(rootPath, entry.name), { withFileTypes: true })
        .filter(child => !ignoredOverviewDirs.has(child.name))
        .sort((a, b) => a.name.localeCompare(b.name));
      for (const child of children) {
        entries.push(entry.name + '/' + (child.isDirectory() ? child.name + '/' : child.name));
        if (entries.length >= 60) break;
      }
      if (entries.length >= 60) break;
    }
    return entries.join('\n');
  } catch {
    return '';
  }
}

export function formatOrchestrationPrompt(profile: OrchestrationProfile) {
  if (!profile.injectIntoMasterPrompt) return '';
  return [
    '用户设置的多 Agent 编排规则：调用 dispatch_task（内置工具名 orchestrator_dispatch_task）时按下列分工设置 workerHarness、modelId 和 role。',
    ...orchestrationRoles.map(role => {
      const { harnessId, modelId, extraPrompt } = profile.roles[role];
      return '- ' + orchestrationRoleNames[role] + '（' + role + '）：workerHarness=' + harnessId +
        (modelId ? '，modelId=' + modelId : '，使用该引擎默认模型') +
        (extraPrompt ? '。补充要求：' + extraPrompt : '');
    }),
    '规划和审测使用 read_only。实现使用 workspace_write；引擎不可用时说明情况并请用户选择。',
  ].join('\n');
}

/** 规划提示词要求的两部分边界：显式标签优先，标题正则作为模型未按标签输出时的回退。 */
const planFormat = '输出完整的 Markdown：规格书放在 <spec></spec> 标签内、任务拆解放在 <tasks></tasks> 标签内，两部分分别以「# 规格书」和「# 任务拆解」为一级标题';
const planHeading = {
  spec: /^#{1,6}\s+(?:\d+[.、]\s*)?(?:架构规格(?:书)?|规格说明|规格书|(?:spec(?:ification)?))(?:[：:].*)?\s*$/imu,
  tasks: /^#{1,6}\s+(?:\d+[.、]\s*)?(?:实施任务|任务拆解|任务清单|任务分解|(?:tasks?))(?:[：:].*)?\s*$/imu,
};
const planTag = (name: 'spec' | 'tasks') => new RegExp('<' + name + '>\\s*([\\s\\S]*?)\\s*</' + name + '>', 'iu');
const planTags = { spec: planTag('spec'), tasks: planTag('tasks') };
const planSplitWarning = '⚠️ 规划输出中未识别到「任务拆解」分区，实现阶段将仅依据规格书开展工作';

/** 去掉分区正文开头与自身同名的标题行，使标签解析与标题回退两条路径的切分结果一致。 */
function planSection(name: keyof typeof planHeading, body: string) {
  const [heading, ...rest] = body.trim().split(/\r?\n/u);
  return planHeading[name].test(heading) ? rest.join('\n').trim() : body.trim();
}

function parsePlan(output: string) {
  const specTag = planTags.spec.exec(output);
  const tasksTag = planTags.tasks.exec(output);
  if (tasksTag) {
    return {
      specMd: planSection('spec', specTag ? specTag[1] : output.slice(0, tasksTag.index)),
      tasksMd: planSection('tasks', tasksTag[1]),
    };
  }
  if (specTag) return { specMd: planSection('spec', specTag[1]), tasksMd: '' };
  const spec = planHeading.spec.exec(output);
  const tasks = planHeading.tasks.exec(output);
  if (!tasks || (spec && spec.index >= tasks.index)) return { specMd: output.trim(), tasksMd: '' };
  return {
    specMd: output.slice(spec ? spec.index + spec[0].length : 0, tasks.index).trim(),
    tasksMd: output.slice(tasks.index + tasks[0].length).trim(),
  };
}

const reviewSchema = z.object({
  passed: z.boolean(),
  summary: z.string().trim().min(1),
  issues: z.array(z.object({
    id: z.string().trim().min(1), severity: z.enum(['blocker', 'major', 'minor']),
    owner: z.enum(['frontend', 'backend', 'contract']),
    impact: z.enum(['style', 'behavior', 'contract', 'unknown']).optional(), file: z.string().optional(),
    line: z.number().int().min(1).max(1_000_000).optional(),
    evidence: z.string().trim().max(2_000).optional(),
    summary: z.string().trim().min(1), suggestion: z.string().optional(),
  })),
  roleReviews: z.array(z.object({
    role: z.enum(['frontend', 'backend']),
    decision: z.enum(['change_required', 'no_change_required']),
    reason: z.string().trim().min(1),
  })).optional(),
});

function reviewJson(output: string) {
  const candidates = [...output.matchAll(/```(?:json)?[ \t]*\r?\n([\s\S]*?)```/giu)]
    .map(match => ({ start: match.index, text: match[1] }));
  let depth = 0;
  let start = 0;
  let quoted = false;
  for (let i = 0; i < output.length; i++) {
    const char = output[i];
    if (quoted) {
      if (char === '\\') i++;
      else if (char === '"') quoted = false;
    } else if (char === '"' && depth) quoted = true;
    else if (char === '{') {
      if (!depth) start = i;
      depth++;
    } else if (char === '}' && depth) {
      depth--;
      if (!depth) candidates.push({ start, text: output.slice(start, i + 1) });
    }
  }
  for (const { text } of candidates.sort((left, right) => right.start - left.start)) {
    try {
      const parsed = reviewSchema.safeParse(JSON.parse(text));
      if (parsed.success) return parsed.data;
    } catch { /* 继续查找有效的审测结果。 */ }
  }
}

const invalidReviewMessage = '审测代理未输出有效的审测 JSON 结果（需包含 passed、summary、issues，且字段取值符合约定）';

/** 审测输出中找不到符合约定结构的 JSON 时返回诊断信息，供只读阶段原地重试，不占用实现返工轮次。 */
function invalidReviewHint(output: string) {
  return reviewJson(output) ? undefined : invalidReviewMessage;
}

function parseReview(output: string, run: WorkflowRun): WorkflowReviewRound {
  const parsed = reviewJson(output);
  // 无效输出已由 invalidReviewHint 在原地重试中拦截；此处兜底直接报错，不伪装成某一端的实现缺陷派发返工。
  if (!parsed) throw new ApiError(50001, invalidReviewMessage);
  return { ...parsed, round: run.round, planVersion: run.planVersion ?? 0, rawOutput: output, finishedAt: now() };
}

function unresolvedRequiredRoles(run: WorkflowRun) {
  return workflowRoleEvidence(run).flatMap(evidence =>
    evidence.state === 'delivered' || evidence.state === 'reviewed-no-change' ? [] : [{
      role: evidence.role,
      summary: evidence.summary,
      files: evidence.files,
    }]);
}

/** 审测通过不能覆盖未完成的必要角色；只有明确复核且给出依据才能接受部分交付。 */
function enforceRequiredRoleReview(run: WorkflowRun, review: WorkflowReviewRound) {
  const unresolvedRoles = unresolvedRequiredRoles(run);
  if (!unresolvedRoles.length) return review;
  const decisions = new Map((review.roleReviews ?? []).map(item => [item.role, item]));
  const issues = [...review.issues];
  for (const item of unresolvedRoles) {
    const decision = decisions.get(item.role);
    if (decision?.decision === 'no_change_required' && decision.reason.trim()) continue;
    issues.push({
      id: 'required-role/' + item.role,
      severity: 'major',
      owner: item.role,
      summary: `${implementationStageLabel(run, item.role, 'implementing')}阶段未完成，且审测没有明确给出“无需变更”的复核结论：${item.summary.slice(0, 300)}`,
      suggestion: '重新运行该角色，或在审测 JSON 的 roleReviews 中逐项说明为何当前工作区已无需该角色变更。',
    });
  }
  return { ...review, passed: review.passed && issues.length === review.issues.length, issues };
}

function fingerprint(review: WorkflowReviewRound) {
  const entries = review.issues.filter(unresolved).map(issue =>
    [issue.owner, issue.severity, issue.file?.replaceAll('\\', '/').replace(/^\.\//u, '') ?? '', issue.summary]
      .map(value => value.normalize('NFKC').trim().toLowerCase().replace(/\s+/gu, ' ')));
  return [...new Set(entries.map(entry => JSON.stringify(entry)))].sort().join('\n');
}

function reviewMarkdown(review: WorkflowReviewRound) {
  return [
    '### 第 ' + review.round + ' 轮 · ' + (review.passed && !review.issues.some(unresolved) ? '通过' : '未通过'),
    review.summary,
    ...review.issues.map(issue => '- **' + issue.severity + ' / ' + issue.owner + '** ' +
      (issue.sourceTitle ? '【' + issue.sourceTitle + '】' : '') +
      (issue.file ? issue.file + (issue.line ? ':' + issue.line : '') + ' · ' : '') + issue.summary +
      (issue.evidence ? '。证据：' + issue.evidence : '') +
      (issue.suggestion ? '。建议：' + issue.suggestion : '')),
  ].join('\n');
}

function workflowMarkdown(run: WorkflowRun) {
  const triggers = run.stages.filter(stage => stage.trigger).map(stage => {
    const title = run.graphSnapshot?.nodes.find(node => node.id === stage.nodeId)?.title ?? orchestrationRoleNames[stage.role];
    return '- ' + title + ' · ' + stage.trigger;
  });
  const audit = workflowRunAuditMarkdown(run);
  const recoveryHistory = workflowRecoveryHistoryMarkdown(run);
  return [
    '# 多 Agent 编排流水线', '## 用户需求\n\n' + run.prompt,
    '## 规格书\n\n' + (run.specMd || '暂无规格书'),
    '## 任务拆解\n\n' + (run.tasksMd || '暂无任务拆解'),
    ...(triggers.length ? ['## 执行依据\n\n' + triggers.join('\n')] : []),
    ...(audit ? [audit] : []),
    ...(recoveryHistory ? [recoveryHistory] : []),
    '## 审测记录\n\n' + (run.reviews.map(reviewMarkdown).join('\n\n') || '暂无审测记录'),
    run.finalReportMd || '## 终审报告\n\n暂无终审报告',
  ].join('\n\n') + '\n';
}

function highestReviewRound(run: WorkflowRun) {
  return Math.max(0, ...run.reviews.map(item => item.round),
    ...(run.reviewAttempts ?? []).map(item => item.round));
}

function planDigest(run: WorkflowRun) {
  return createHash('sha256').update(run.specMd).update('\0').update(run.tasksMd).digest('hex');
}

function planIsApproved(run: WorkflowRun) {
  return run.mode === 'review_only' || !run.profileSnapshot.requirePlanApproval ||
    Boolean(run.planApproval && run.planApproval.version === (run.planVersion ?? 0) &&
      run.planApproval.digest === planDigest(run));
}

function deliveryBlockers(run: WorkflowRun, review?: WorkflowReviewRound) {
  const blockers: string[] = [];
  if (!planIsApproved(run)) blockers.push('当前实施计划尚未获得批准');
  for (const item of unresolvedRequiredRoles(run)) {
    blockers.push(orchestrationRoleNames[item.role] + '尚未交付可核验的实现结果（' + item.summary.slice(0, 120) + '）');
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
    const latestImplementation = run.stages.findLast(stage =>
      stage.phase === 'implementing' || stage.phase === 'fixing');
    if (latestImplementation?.finishedAt && review.finishedAt < latestImplementation.finishedAt) {
      blockers.push('实现阶段在本轮审测后发生了变化');
    }
  }
  blockers.push(...workflowValidationBlockers(run, review));
  return blockers;
}

type RunEnd = { status: 'completed' | 'halted' | 'failed' | 'cancelled'; haltReason?: WorkflowHaltReason; errorMessage?: string };
type ResolvedProfileRole = OrchestrationPreflightRole & { binding: WorkflowModelBinding };
type ResolvedProfile = Omit<OrchestrationPreflightResult, 'resolvedRoles'> & {
  resolvedRoles: Record<OrchestrationRoleId, ResolvedProfileRole>;
};
type InternalApprovalDecision = WorkflowApproveInput | { decision: 'model_route_changed'; message: string };
class ReviewWorkspaceChangedError extends Error {
  constructor(message = '审测期间工作区连续发生变化，已暂停交付；请完成编辑后重新审测') {
    super(message);
    this.name = 'ReviewWorkspaceChangedError';
  }
}

function failedRunEnd(error: unknown, aborted: boolean): RunEnd {
  if (aborted) return { status: 'cancelled' };
  if (error instanceof BudgetExhaustedError || classifyDetailedErrorKind(error) === 'task_budget_exhausted') {
    return { status: 'halted', haltReason: 'budget_exhausted', errorMessage: apiError(error).message };
  }
  if (error instanceof ModelRouteChangedError) {
    return { status: 'halted', haltReason: 'model_route_changed', errorMessage: error.message };
  }
  if (error instanceof ReviewWorkspaceChangedError) {
    return { status: 'halted', haltReason: 'review_workspace_changed', errorMessage: error.message };
  }
  return { status: 'failed', errorMessage: apiError(error).message };
}

function reviewDecision(run: WorkflowRun, review: WorkflowReviewRound, previous?: WorkflowReviewRound):
  { end: RunEnd } | { end?: undefined; roles: ImplementationRole[] } {
  const { graphSnapshot: graph, profileSnapshot: profile } = run;
  const issues = review.issues.filter(unresolved);
  if (review.passed && !issues.length) {
    const blockers = deliveryBlockers(run, review);
    return blockers.length
      ? { end: { status: 'halted', haltReason: 'review_not_passed', errorMessage: '无法交付：' + blockers.join('；') } }
      : { end: { status: 'completed' } };
  }
  if (graph && !graph.execution && workflowRoleNode(graph, 'reviewer')?.onFail === 'block' && issues.length) {
    return { end: { status: 'halted', haltReason: 'max_rounds_exceeded', errorMessage: '图审测策略配置为失败即阻断' } };
  }
  if (profile.haltOnContractConflict && issues.some(issue => issue.owner === 'contract')) {
    return { end: { status: 'halted', haltReason: 'contract_conflict' } };
  }
  const key = fingerprint(review);
  if (profile.haltOnRepeatedError && previous && key && key === fingerprint(previous)) {
    return { end: { status: 'halted', haltReason: 'repeated_error' } };
  }
  const roles = fixTargetsForIssues(graph, run.mode, issues);
  if (!roles || (graph?.execution && !roles.length)) return { end: { status: 'halted', haltReason: 'route_blocked' } };
  if (run.round >= run.maxRounds) {
    const detail = issues.slice(0, 4)
      .map(item => item.summary.replace(/\s+/gu, ' ').trim())
      .filter(Boolean)
      .join('；')
      .slice(0, 1_000);
    return {
      end: {
        status: 'halted', haltReason: 'max_rounds_exceeded',
        ...(detail && { errorMessage: '已达到审测轮次上限，仍需处理：' + detail }),
      },
    };
  }
  return { roles };
}

type SessionSlot = {
  token: symbol;
  controller: AbortController;
  done: PromiseWithResolvers<void>;
  runId?: string;
  execution?: Execution;
};

type Execution = {
  run: WorkflowRun;
  context: OrchestratorContext;
  controller: AbortController;
  done: PromiseWithResolvers<void>;
  slot?: SessionSlot;
  approval?: PromiseWithResolvers<InternalApprovalDecision | undefined>;
  /** 是否为真实 coding 工作区：为真时实现/返工阶段必须产生文件改动，否则视为空产出（避免零改动进入审测） */
  requireImplementationFiles?: boolean;
  traceFlushTimer?: ReturnType<typeof setTimeout>;
  lastTraceFlushAt?: number;
  dirtyTraceStages?: Set<string>;
  traceFlushRetries?: number;
  /** 恢复运行前核验通过、可以安全跳过的已应用阶段。 */
  verifiedAppliedStages?: Set<string>;
  /** 运行时退出前保存的中断阶段，恢复完成后不再使用。 */
  resumingPhase?: string;
  /** 当前恢复操作的审计记录标识。 */
  recoveryRecordId?: string;
  /** 本轮审测已有结论因子文件变化被作废，后续失败时不得恢复为原交付状态。 */
  reviewInvalidated?: boolean;
  /** 计划批准时选定，仅绑定当前执行实例；恢复、重试或结束后不继承。 */
  validationGrants?: WorkerValidationGrant[];
  /** 一次执行入口的不可复用标识，用来隔离手动重跑、继续和恢复产生的阶段。 */
  attemptId: string;
};

interface Options {
  store: Store;
  registry: HarnessRegistry;
  orchestrator: OrchestratorEngine;
  island?: IslandBridge;
  publish: Publish;
  attachments?: AttachmentStore;
  traceFlushIntervalMs?: number;
  /** 跨引擎统一的会话标题自动总结服务（缺省时自建降级实例） */
  titles?: SessionTitleService;
  sharedModels?: SharedModelRouter;
  /** 在合并候选上复验必需动作时使用的进程执行器；缺省走真实进程。 */
  projectActionExecutor?: ProjectActionExecutor;
  budgetLedger?: TaskBudgetLedger;
  contextDelivery?: ContextDeliveryTracker;
  prefixDiagnostics?: PromptCacheDiagnosticsStore;
  assertSessionIdle(sessionId: string, ignoreQueue?: boolean): void;
  /** 一次由队列自动推进的编排真正进入终态后通知队列。 */
  onSettled?(sessionId: string, status: WorkflowRunStatus): void;
}

export class WorkflowPipelineEngine {
  private readonly options: Options;
  private readonly active = new Map<string, Execution>();
  /** 从校验开始到运行真正结束占住会话，避免异步前置工作期间被另一入口再次启动。 */
  private readonly slots = new Map<string, SessionSlot>();
  private readonly titles: SessionTitleService;
  private closed = false;

  constructor(options: Options) {
    this.options = options;
    this.titles = options.titles ?? new SessionTitleService({ store: options.store, publish: options.publish });
  }

  private get store() { return this.options.store; }
  private get orchestrator() { return this.options.orchestrator; }

  hasActiveRun(sessionId: string) { return this.slots.has(sessionId); }
  /** 打开会话或启动时补偿未能写入时间线的编排总结。 */
  recoverWorkflowChatDeliveries(sessionId?: string, limit = 20) {
    if (this.closed) return 0;
    return recoverWorkflowChatDeliveries(this.store, id => this.exportMarkdown(id).markdown, sessionId, limit);
  }
  activeTurnId(sessionId: string) { return this.active.get(sessionId)?.run.turnId; }
  isTurnActive(sessionId: string, turnId: string) {
    const execution = this.active.get(sessionId);
    return execution?.run.turnId === turnId && !execution.controller.signal.aborted;
  }

  usesHarness(id: HarnessId) {
    return [...this.active.values()].some(({ run }) =>
      participatingRoles(run.mode, run.graphSnapshot).some(role => run.profileSnapshot.roles[role].harnessId === id));
  }

  private async probe(id: HarnessId) {
    const { registry } = this.options;
    try {
      // 优先使用本进程或持久化的探测缓存，避免每次预检/启动都对 ACP 引擎强制重连（ZCode 建会话可达 20s+）导致严重卡顿。
      const info = await registry.inspect(id);
      if (registry.has(id)) return { ...info, defaultModel: info.defaultModel || info.models?.find(model => model.isDefault)?.id || '' };
    } catch {
      if (registry.has(id)) return { name: registry.get(id).name, defaultModel: '', available: false,
        authenticated: false, nativeAuthenticated: false, reason: '引擎探测失败，请检查设置' };
    }
    return { name: id, defaultModel: '', available: false, authenticated: false, nativeAuthenticated: false, reason: '引擎未注册' };
  }

  private async resolveProfile(
    profile: OrchestrationProfile, mode: WorkflowRunMode, graph?: WorkflowRun['graphSnapshot'],
  ): Promise<ResolvedProfile> {
    const ids = [...new Set(orchestrationRoles.map(role => profile.roles[role].harnessId))];
    const probes = new Map(await Promise.all(ids.map(async id => [id, await this.probe(id)] as const)));
    const resolvedRoles = mapOrchestrationRoles<ResolvedProfileRole>(role => {
      const config = profile.roles[role];
      const { harnessId, modelId } = config;
      const info = probes.get(harnessId)!;
      const available = info.available && this.options.registry.has(harnessId);
      const requestedSource = effectiveOrchestrationModelSource(config);
      const harnessConfig = this.store.harnessConfig(harnessId) as { sharedConnectionId?: string; sharedModelId?: string } | undefined;
      const needsShared = requestedSource === 'creaone' ||
        (requestedSource === 'inherit' && Boolean(harnessConfig?.sharedConnectionId));
      const nativeModelIds = 'models' in info && Array.isArray(info.models) ? info.models.map(item => item.id) : undefined;
      const resolution = this.options.sharedModels
        ? this.options.sharedModels.resolveModelBinding(harnessId, config, info.defaultModel, { nativeModelIds })
        : needsShared
          ? { requestedSource, reason: '共享模型路由尚未初始化' }
          : { requestedSource, binding: { source: 'native' as const, modelId: modelId || info.defaultModel } };
      const binding: WorkflowModelBinding = resolution.binding ?? {
        source: requestedSource === 'creaone' ? 'creaone' : 'native',
        modelId: modelId || info.defaultModel,
        ...(requestedSource === 'creaone' && config.sharedConnectionId
          ? { connectionId: config.sharedConnectionId } : {}),
      };
      const authenticated = available && !resolution.reason && (
        binding.source === 'creaone'
          ? true
          : Boolean(info.nativeAuthenticated ?? info.authenticated)
      );
      const reason = available && authenticated
        ? null
        : resolution.reason || info.reason || (available ? '引擎尚未认证' : '引擎不可用');
      // 原生模式下「引擎已认证」并不等同于用户指定的模型在原生渠道上可用，显式标为待验证并提示核对。
      let warning: string | null = null;
      if (available && authenticated && binding.source === 'native' && harnessId !== NATIVE_HARNESS) {
        const nativeModels = 'models' in info && Array.isArray(info.models) ? info.models : [];
        const modelInNativeList = !binding.modelId || !nativeModels.length || nativeModels.some(item => item.id === binding.modelId);
        const sharedConnections = this.options.sharedModels?.publicConnections()
          .filter(conn => conn.supportedHarnesses.includes(harnessId)) ?? [];
        const existsInShared = Boolean(binding.modelId && sharedConnections.some(conn => conn.models.includes(binding.modelId)));
        if (binding.modelId && !modelInNativeList && existsInShared) {
          warning = `当前使用 Agent 原生配置，模型「${binding.modelId}」未在原生探测列表中确认；如需使用 CreaOne 厂商模型，请从「CreaOne 模型」分组重新选择`;
        } else if (binding.modelId && !modelInNativeList) {
          warning = `原生模型待验证：模型「${binding.modelId}」未在 ${info.name} 原生探测列表中出现，启动后将由原生渠道校验`;
        } else if (binding.modelId) {
          warning = `原生模型待验证：${info.name} 已认证，具体模型「${binding.modelId}」可用性由原生渠道决定`;
        } else {
          warning = `原生模型待验证：将使用 ${info.name} 原生默认配置`;
        }
      }
      const verificationState: OrchestrationPreflightRole['verificationState'] =
        available && authenticated
          ? (binding.source === 'native' && harnessId !== NATIVE_HARNESS ? 'native_unverified' : 'ready')
          : 'blocked';
      return {
        role, harnessId, modelId: binding.modelId || modelId || info.defaultModel,
        modelSource: binding.source,
        ...(binding.source === 'creaone' && binding.connectionId ? { sharedConnectionId: binding.connectionId } : {}),
        ...(binding.providerName ? { providerName: binding.providerName } : {}),
        ...(binding.connectionName ? { connectionName: binding.connectionName } : {}),
        ...(binding.protocol ? { protocol: binding.protocol } : {}),
        verificationState,
        warning,
        name: info.name, available, authenticated, reason, binding,
      };
    });
    const missing = participatingRoles(mode, graph).flatMap(role => {
      const { available, authenticated, harnessId, name, reason } = resolvedRoles[role];
      return available && authenticated ? [] : [{ role, harnessId, name, reason: reason || '引擎不可用' }];
    });
    return { ok: missing.length === 0, resolvedRoles, missing };
  }

  private configuredProfile({ roleOverrides }: OrchestrationPreflightInput) {
    const profile = this.store.orchestrationProfile();
    return { ...profile, roles: mapOrchestrationRoles(role => {
      const saved = profile.roles[role];
      const override = roleOverrides?.[role];
      const harnessId = override?.harnessId ?? saved.harnessId;
      const harnessChanged = harnessId !== saved.harnessId;
      const savedSource = effectiveOrchestrationModelSource(saved);
      let modelSource = override?.modelSource ?? (harnessChanged
        ? (savedSource === 'native' ? 'native' : 'inherit')
        : savedSource);
      if (override?.modelSource === undefined && override?.sharedConnectionId !== undefined) {
        modelSource = override.sharedConnectionId ? 'creaone' : 'inherit';
      }
      const sharedConnectionId = modelSource !== 'creaone'
        ? ''
        : override?.sharedConnectionId ?? (harnessChanged ? '' : saved.sharedConnectionId ?? '');
      const roleConfig = {
        ...saved, harnessId, modelSource,
        modelId: override?.modelId ?? (harnessChanged ? '' : saved.modelId),
        ...(sharedConnectionId ? { sharedConnectionId } : {}),
      };
      delete roleConfig.modelBinding;
      if (!sharedConnectionId) delete roleConfig.sharedConnectionId;
      return roleConfig;
    }) };
  }

  private activeGraph() {
    const { activeGraphId, graphs } = this.store.workflowGraphs();
    const graph = graphs.find(item => item.id === activeGraphId);
    if (graph?.execution) validateWorkflowGraph(graph);
    return graph;
  }

  async preflight(input: OrchestrationPreflightInput): Promise<OrchestrationPreflightResult> {
    const resolved = await this.resolveProfile(this.configuredProfile(input), input.mode ?? 'full', this.activeGraph());
    return {
      ...resolved,
      resolvedRoles: mapOrchestrationRoles(role => {
        const { binding: _binding, ...roleInfo } = resolved.resolvedRoles[role];
        return roleInfo;
      }),
    };
  }

  private assertIdle(sessionId: string, ignoreQueue = false) {
    this.store.session(sessionId);
    if (this.closed || this.slots.has(sessionId)) throw new ApiError(40301, '该会话已有活跃流水线或运行时正在关闭');
    this.options.assertSessionIdle(sessionId, ignoreQueue);
  }

  private reserveSlot(sessionId: string, ignoreQueue = false, runId?: string) {
    this.assertIdle(sessionId, ignoreQueue);
    const slot: SessionSlot = {
      token: Symbol('workflow-session'),
      controller: new AbortController(),
      done: Promise.withResolvers<void>(),
      ...(runId ? { runId } : {}),
    };
    slot.done.promise.catch(() => {});
    this.slots.set(sessionId, slot);
    return slot;
  }

  private releaseSlot(sessionId: string, slot: SessionSlot) {
    if (this.slots.get(sessionId) !== slot) return;
    this.slots.delete(sessionId);
    if (slot.execution && this.active.get(sessionId) === slot.execution) {
      this.active.delete(sessionId);
    }
    slot.done.resolve();
  }

  private clearExecution(execution: Execution) {
    if (this.active.get(execution.run.sessionId) === execution) {
      this.active.delete(execution.run.sessionId);
    }
  }

  private async withSlot<T>(sessionId: string, runId: string, work: (slot: SessionSlot) => Promise<T>) {
    const slot = this.reserveSlot(sessionId, false, runId);
    try {
      return await work(slot);
    } finally {
      this.releaseSlot(sessionId, slot);
    }
  }

  async start(sessionId: string, input: WorkflowStartInput) {
    return this.startRun(sessionId, input, false);
  }

  /** 由会话队列在空闲时启动；创建运行记录与消费队首由同一事务提交。 */
  async startQueued(sessionId: string, input: WorkflowStartInput, onRunCreated?: () => void) {
    return this.startRun(sessionId, input, true, onRunCreated);
  }

  private async startRun(
    sessionId: string, input: WorkflowStartInput, fromQueue: boolean, onRunCreated?: () => void
  ) {
    const slot = this.reserveSlot(sessionId, fromQueue);
    let launched = false;
    try {
      const mode = input.mode ?? 'full';
      const profileSnapshot = this.configuredProfile(input);
      const graphSnapshot = this.activeGraph();
      const { resolvedRoles, missing } = await abortable(
        this.resolveProfile(profileSnapshot, mode, graphSnapshot), slot.controller.signal,
      );
      slot.controller.signal.throwIfAborted();
      if (missing.length && !input.fallbackUnavailableToNative) {
        throw new ApiError(40001, '以下角色的引擎不可用：' + missing.map(role =>
          orchestrationRoleNames[role.role] + '（' + role.role + '，' + role.name + '）：' + role.reason).join('；'));
      }
      for (const role of orchestrationRoles) {
        const resolved = resolvedRoles[role];
        const binding = resolved.binding;
        profileSnapshot.roles[role] = {
          ...profileSnapshot.roles[role],
          modelId: resolved.modelId,
          modelSource: binding.source,
          modelBinding: binding,
          ...(binding.source === 'creaone' && binding.connectionId
            ? { sharedConnectionId: binding.connectionId } : {}),
        };
        if (binding.source !== 'creaone') delete profileSnapshot.roles[role].sharedConnectionId;
      }
      if (missing.length) {
        const native = await abortable(this.probe(NATIVE_HARNESS), slot.controller.signal);
        slot.controller.signal.throwIfAborted();
        if (!native.available || !native.authenticated) {
          throw new ApiError(40001, 'CreaOne 内置引擎无法用于回退：' + (native.reason || '请检查内置引擎设置'));
        }
        for (const { role } of missing) {
          profileSnapshot.roles[role] = {
            ...profileSnapshot.roles[role], harnessId: NATIVE_HARNESS, modelId: native.defaultModel,
            modelSource: 'native', modelBinding: { source: 'native', modelId: native.defaultModel },
          };
          delete profileSnapshot.roles[role].sharedConnectionId;
        }
      }
      for (const role of participatingRoles(mode, graphSnapshot)) {
        if (!this.options.registry.has(profileSnapshot.roles[role].harnessId)) {
          throw new ApiError(40001, orchestrationRoleNames[role] + '引擎已被移除，请重新预检');
        }
      }
      const status = mode === 'review_only' ? 'reviewing' : 'planning';
      const turnId = randomUUID();
      const { workspaceId } = this.store.session(sessionId);
      const attachments = this.captureWorkflowAttachments(sessionId, input.attachments);
      // 队列启动时把创建运行记录和消费队首放在同一事务中，提交后再发布和执行。
      // 若在两者之间退出，重启后不会同时看到原运行和残留队首而重复启动同一任务。
      const run = this.store.transaction(() => {
        const created = this.store.createWorkflowRun({
          sessionId, workspaceId, turnId, mode, prompt: input.prompt, status, currentPhase: status,
          maxRounds: profileSnapshot.maxReviewRounds, profileSnapshot, graphSnapshot, attachments,
          activeEdgeIds: [], loopTriggered: false,
        });
        onRunCreated?.();
        return created;
      });
      const context = {
        sessionId, turnId, masterHarness: NATIVE_HARNESS, depth: 0, signal: slot.controller.signal, captureWorkspaceDiff: true,
      };
      const execution: Execution = {
        run, context, controller: slot.controller, done: slot.done, slot,
        requireImplementationFiles: this.store.workspace(workspaceId).kind === 'coding', attemptId: randomUUID(),
      };
      slot.runId = run.id;
      slot.execution = execution;
      this.active.set(sessionId, execution);
      this.publish(run);
      // 默认「新会话」且用户未改名时，立即生成临时标题并异步提炼最终标题（失败保留本地标题）。
      void this.titles.prime(sessionId, {
        prompt: run.prompt,
        fallbackLabel: run.mode === 'review_only' ? '工作区代码审测' : '协同编排任务',
        context: formatSessionTitleContext(this.store.conversationEvents(sessionId), run.prompt),
      });
      queueMicrotask(() => {
        void this.execute(execution).then(execution.done.resolve, execution.done.reject);
        void execution.done.promise.catch(() => {});
      });
      launched = true;
      return run;
    } catch (error) {
      slot.controller.abort();
      if (slot.execution) {
        this.options.island?.clearWorkflowGate(slot.execution.run.id);
        this.store.updateWorkflowRun(slot.execution.run.id, {
          status: 'failed', errorMessage: apiError(error).message,
        });
      }
      throw error;
    } finally {
      if (!launched) this.releaseSlot(sessionId, slot);
    }
  }

  /**
   * 恢复运行时退出中断的流水线：核对已落盘文件、跳过仍可信的完成阶段，
   * 并从原中断位置继续。规划批准与工具权限会按原规则重新确认。
   */
  async resumeInterrupted(runId: string): Promise<WorkflowRun> {
    const original = this.store.workflowRun(runId);
    const recovery = workflowRecoveryPlan(original);
    if (!recovery) throw new ApiError(40001, '该运行不是运行时退出中断，或已经完成恢复处理');
    const sessionId = original.sessionId;
    // 恢复的是已出队的原运行；重启后保留的后续队列可以继续暂停，不能阻止原任务恢复。
    // 这里只忽略队列，仍会拒绝聊天轮次或其他协同任务正在占用同一会话的情况。
    const slot = this.reserveSlot(sessionId, true, original.id);
    let launched = false;
    try {
      if (original.graphSnapshot?.execution) validateWorkflowGraph(original.graphSnapshot);
      const routeProblem = this.workflowModelProblem(original);
      if (routeProblem) {
        const haltedRun = this.store.updateWorkflowRun(original.id, {
          status: 'halted',
          currentPhase: 'halted',
          haltReason: 'model_route_changed',
          errorMessage: routeProblem,
          activeEdgeIds: [],
          loopTriggered: false,
          finalReportMd: '## 终审报告\n\n' + routeProblem,
        });
        this.publish(haltedRun);
        throw new ApiError(40901, routeProblem);
      }
      const profile = JSON.parse(JSON.stringify(original.profileSnapshot)) as OrchestrationProfile;
      const workspace = this.store.workspace(original.workspaceId);
      const context: OrchestratorContext = {
        sessionId, turnId: original.turnId, masterHarness: NATIVE_HARNESS, depth: 0,
        signal: slot.controller.signal, captureWorkspaceDiff: true,
      };
      const execution: Execution = {
        run: { ...original, profileSnapshot: profile }, context, controller: slot.controller, done: slot.done, slot,
        requireImplementationFiles: workspace.kind === 'coding', resumingPhase: original.currentPhase, attemptId: randomUUID(),
      };
      const initialStatus: WorkflowRunStatus = recovery.action === 'implement' ? 'implementing'
        : recovery.action === 'fix' ? 'fixing'
          : recovery.action === 'review' || recovery.action === 'settle' ? 'reviewing' : 'planning';
      const recoveryStartedAt = now();
      const previousRecords = (original.recoveryRecords ?? []).map(record =>
        record.finishedAt && record.outcome
          ? record
          : { ...record, finishedAt: recoveryStartedAt, outcome: 'interrupted' as const });
      const recoveryRecord: WorkflowRecoveryRecord = {
        id: randomUUID(),
        startedAt: recoveryStartedAt,
        sourcePhase: original.currentPhase,
        sourcePhaseLabel: recovery.phaseLabel,
        action: recovery.action,
        actionLabel: recovery.actionLabel,
        summary: recovery.summary,
        warnings: [...recovery.warnings],
        checks: [],
      };
      execution.recoveryRecordId = recoveryRecord.id;
      slot.execution = execution;
      this.active.set(sessionId, execution);
      this.update(execution, {
        status: initialStatus, currentPhase: initialStatus, errorMessage: null, haltReason: null,
        finalReportMd: '', activeEdgeIds: [], loopTriggered: false,
        recoveryRecords: [...previousRecords, recoveryRecord].slice(-20),
      });
      queueMicrotask(() => {
        void this.resumeExecution(execution)
          .then(execution.done.resolve, execution.done.reject);
        void execution.done.promise.catch(() => {});
      });
      launched = true;
      return execution.run;
    } finally {
      if (!launched) {
        slot.controller.abort();
        this.active.delete(sessionId);
        this.releaseSlot(sessionId, slot);
      }
    }
  }

  /**
   * 对已停止的某次运行单独重跑某个阶段（可就地覆盖该阶段的引擎/模型/思考等级）。
   * 仅重跑目标阶段，成功则记录新阶段结果（实现阶段在隔离工作树下会合并改动），并把运行状态恢复到重跑前的终态，避免误把整条运行标记完成。
   * 重跑失败同样恢复到重跑前的终态，不改写原有的失败原因：这次重跑的失败原因随结果单独返回，供界面提示；阶段列表里保留失败的阶段记录。
   * 审测期间持续检测到工作区变化属于交付门槛，不恢复为原终态，而是撤销本轮结论并暂停交付。
   */
  async retryStage(runId: string, role: OrchestrationRoleId, override?: WorkflowRetryStageInput): Promise<WorkflowRetryStageResult> {
    const run = this.store.workflowRun(runId);
    const sessionId = run.sessionId;
    return this.withSlot(sessionId, run.id, slot => this.retryStageReserved(run, role, override, slot));
  }

  private async retryStageReserved(
    run: WorkflowRun,
    role: OrchestrationRoleId,
    override: WorkflowRetryStageInput | undefined,
    slot: SessionSlot,
  ): Promise<WorkflowRetryStageResult> {
    const sessionId = run.sessionId;
    if (!participatingRoles(run.mode, run.graphSnapshot).includes(role)) throw new ApiError(40001, '该阶段不属于本次运行，无法重跑');
    const profile = JSON.parse(JSON.stringify(run.profileSnapshot)) as OrchestrationProfile;
    let retryRouteProblem: string | undefined;
    if (override) {
      const previous = profile.roles[role];
      const nextHarnessId = override.harnessId ?? previous.harnessId;
      const harnessChanged = nextHarnessId !== previous.harnessId;
      const modelChanged = override.modelId !== undefined && override.modelId !== previous.modelId;
      const previousSource = previous.modelBinding?.source ?? effectiveOrchestrationModelSource(previous);
      const previousConnectionId = previous.modelBinding?.source === 'creaone'
        ? (previous.modelBinding.connectionId ?? '')
        : (previousSource === 'creaone' ? (previous.sharedConnectionId ?? '') : '');
      const explicitSourceOrConnProvided =
        override.modelSource !== undefined || override.sharedConnectionId !== undefined;
      const hasExplicitConnection = override.sharedConnectionId !== undefined && override.sharedConnectionId !== '';
      const nextSource = explicitSourceOrConnProvided
        ? (override.modelSource ?? (hasExplicitConnection ? 'creaone' : (override.sharedConnectionId === '' ? 'native' : previousSource)))
        : (harnessChanged ? (previousSource === 'native' ? 'native' : 'inherit') : previousSource);
      const nextSharedConnectionId = nextSource !== 'creaone'
        ? ''
        : (override.sharedConnectionId !== undefined
          ? override.sharedConnectionId
          : (harnessChanged ? '' : previousConnectionId));
      const sourceChanged = explicitSourceOrConnProvided && nextSource !== previousSource;
      const connectionChanged = explicitSourceOrConnProvided && nextSource === 'creaone' &&
        nextSharedConnectionId !== previousConnectionId;
      // 仅切换引擎、来源、连接 ID 或显式传 confirmRouteChange=true 才允许重绑新路由；
      // 仅改 reasoning / modelId 或原样回传原连接 ID 均保留原冻结版本并严格校验。
      const isExplicitNewRoute =
        harnessChanged || sourceChanged || connectionChanged || override.confirmRouteChange === true;
      if (isExplicitNewRoute) {
        const routeIdentityChanged =
          harnessChanged ||
          nextSource !== previousSource ||
          nextSharedConnectionId !== previousConnectionId;
        const nextModelId = override.modelId !== undefined
          ? override.modelId
          : (routeIdentityChanged ? '' : previous.modelId);
        const nextRoleConfig: OrchestrationProfile['roles'][OrchestrationRoleId] = {
          ...previous,
          harnessId: nextHarnessId,
          modelSource: nextSource,
          modelId: nextModelId,
          ...(nextSharedConnectionId ? { sharedConnectionId: nextSharedConnectionId } : {}),
          ...(override.reasoning ? { reasoning: override.reasoning } : {}),
        };
        delete nextRoleConfig.modelBinding;
        if (!nextSharedConnectionId) delete nextRoleConfig.sharedConnectionId;
        if (nextHarnessId !== NATIVE_HARNESS) {
          const info = await this.probe(nextHarnessId);
          if (!info.available || !this.options.registry.has(nextHarnessId)) {
            throw new ApiError(40001, `${info.name || nextHarnessId} 不可用：${info.reason || '请检查引擎设置'}`);
          }
          const needsShared = nextSource === 'creaone' ||
            (nextSource === 'inherit' && Boolean((this.store.harnessConfig(nextHarnessId) as { sharedConnectionId?: string } | undefined)?.sharedConnectionId));
          const nativeModelIds = 'models' in info && Array.isArray(info.models) ? info.models.map(item => item.id) : undefined;
          const resolved = this.options.sharedModels
            ? this.options.sharedModels.resolveModelBinding(nextHarnessId, nextRoleConfig, info.defaultModel, { nativeModelIds })
            : needsShared
              ? { requestedSource: nextSource, reason: '共享模型路由尚未初始化' }
              : { requestedSource: nextSource, binding: { source: 'native' as const, modelId: nextModelId || info.defaultModel } };
          if (!resolved.binding) {
            throw new ApiError(40001, resolved.reason || '无法解析新的模型路由，请检查模型来源与连接');
          }
          if (resolved.binding.source === 'native' && !(info.nativeAuthenticated ?? info.authenticated)) {
            throw new ApiError(40001, `${info.name || nextHarnessId} 原生渠道尚未认证，无法切换到原生模型；请选择 CreaOne 模型或完成引擎认证`);
          }
          nextRoleConfig.modelBinding = resolved.binding;
          nextRoleConfig.modelSource = resolved.binding.source;
          nextRoleConfig.modelId = resolved.binding.modelId;
          if (resolved.binding.source === 'creaone' && resolved.binding.connectionId) {
            nextRoleConfig.sharedConnectionId = resolved.binding.connectionId;
          } else {
            delete nextRoleConfig.sharedConnectionId;
          }
        } else {
          nextRoleConfig.modelSource = 'native';
          nextRoleConfig.modelBinding = { source: 'native', modelId: nextModelId };
          delete nextRoleConfig.sharedConnectionId;
        }
        profile.roles[role] = nextRoleConfig;
      } else {
        profile.roles[role] = {
          ...previous,
          ...(override.modelId !== undefined ? { modelId: override.modelId } : {}),
          ...(override.reasoning ? { reasoning: override.reasoning } : {}),
        };
        // 未确认新路由（含仅改思考等级/模型名或原样回传原连接 ID）时沿用原冻结连接版本，由后续校验阻断变更后的连接。
        const retainedBinding = modelChanged ? previous.modelBinding : undefined;
        if (retainedBinding) {
          const binding: WorkflowModelBinding = {
            ...retainedBinding,
            modelId: profile.roles[role].modelId,
          };
          profile.roles[role].modelBinding = binding;
          profile.roles[role].modelSource = binding.source;
          if (binding.source === 'creaone' && binding.connectionId) {
            profile.roles[role].sharedConnectionId = binding.connectionId;
          } else {
            delete profile.roles[role].sharedConnectionId;
          }
        } else if (modelChanged && previousSource !== 'native') {
          // 旧运行没有可核对的连接版本时，不能用当前配置补一个看似相等的绑定。
          retryRouteProblem = '原阶段缺少冻结的模型连接版本，无法只切换模型重跑；请显式选择模型来源与连接后再重跑';
        }
        const effectiveBinding = profile.roles[role].modelBinding;
        if (!retryRouteProblem && effectiveBinding?.source === 'creaone') {
          const problem = this.modelBindingProblem(profile.roles[role], effectiveBinding);
          if (problem) retryRouteProblem = problem;
        }
      }
    }
    const workspace = this.store.workspace(run.workspaceId);
    const isolated = profile.useWorktreeForParallel && workspace.kind === 'coding' && Boolean(detectGitRepo(workspace.rootPath));
    const phase: WorkflowStageRecord['phase'] = role === 'planner' ? 'planning' : role === 'reviewer' ? 'reviewing' : 'implementing';
    const controller = slot.controller;
    const context: OrchestratorContext = {
      sessionId, turnId: run.turnId, masterHarness: NATIVE_HARNESS, depth: 0,
      signal: slot.controller.signal, captureWorkspaceDiff: true,
    };
    if (run.graphSnapshot?.execution) validateWorkflowGraph(run.graphSnapshot);
    const runForExec: WorkflowRun = { ...run, profileSnapshot: profile };
    const execution: Execution = {
      run: runForExec, context, controller: slot.controller, done: slot.done, slot,
      requireImplementationFiles: workspace.kind === 'coding', attemptId: randomUUID(),
    };
    const priorStatus = run.status;
    const priorPhase = run.currentPhase;
    const activeEdgeIds = run.activeEdgeIds ?? [];
    slot.execution = execution;
    this.active.set(sessionId, execution);
    const runningStatus: WorkflowRunStatus = phase === 'planning' ? 'planning' : phase === 'reviewing' ? 'reviewing' : 'implementing';
    try {
      // 标记运行中与后续阶段执行同在清理块内：这里的写库一旦失败，也不能把会话留在「有活跃流水线」的状态。
      this.update(execution, {
        profileSnapshot: profile, status: runningStatus, currentPhase: runningStatus, loopTriggered: false,
      });
      if (retryRouteProblem) throw new ModelRouteChangedError(retryRouteProblem);
      if (role === 'frontend' || role === 'backend') {
        this.assertPlanApproved(execution.run);
        const outcome = await this.implement(execution, 'fixing', [role], isolated);
        if (outcome) {
          // 重跑留下的合并冲突需要用户处理新的工作树，属于新的终态，按实际结果记录。
          const status = outcome.status as WorkflowRunStatus;
          const report = '## 终审报告\n\n' + (outcome.haltReason ? haltMessages[outcome.haltReason]
            : outcome.errorMessage || (status === 'cancelled' ? '流水线已中止。' : '实现阶段重跑未完成。'));
          this.commitTerminalReport(execution, {
            status, currentPhase: status, haltReason: outcome.haltReason ?? null,
            errorMessage: outcome.errorMessage ?? null, finalReportMd: report, activeEdgeIds: [], loopTriggered: false,
          });
          return { run: execution.run, retryError: null };
        }
        // 实现已经发生变化，旧审测即使曾通过也不能继续作为交付依据。
        this.archiveCurrentReview(execution, '实现阶段已重跑，工作区内容发生变化，需要重新审测');
        const message = '实现阶段已重跑，原审测结论已作废；请继续流水线重新审测';
        this.commitTerminalReport(execution, {
          status: 'halted', currentPhase: 'halted', haltReason: 'review_not_passed',
          errorMessage: null, activeEdgeIds: [], loopTriggered: false,
          finalReportMd: '## 终审报告\n\n' + message,
        });
        return { run: execution.run, retryError: null };
      } else if (role === 'planner') {
        const task = await this.runReadOnlyStageWithRetry(execution, 'planning', 'planner',
          '重新执行规划阶段：请重新只读检查工作区，' + planFormat + '。\n\n' + this.planContext(execution.run),
          '规划代理未输出规格书', undefined, { trigger: '手动重跑规划' });
        if (this.applyPlan(execution, task)) {
          const message = haltMessages.plan_changed;
          this.commitTerminalReport(execution, {
            status: 'halted', currentPhase: 'halted', haltReason: 'plan_changed', errorMessage: null,
            activeEdgeIds: [], loopTriggered: false, finalReportMd: '## 终审报告\n\n' + message,
          });
          return { run: execution.run, retryError: null };
        }
      } else {
        const round = Math.max(1, highestReviewRound(run));
        const review = await this.reviewRound(execution, round, { manual: true, replaceExisting: true });
        const decision = reviewDecision(execution.run, review, execution.run.reviews.find(item => item.round === round - 1));
        const blockers = deliveryBlockers(execution.run, review);
        if (!review.passed || review.issues.some(unresolved) || blockers.length) {
          const specificHalt = decision.end?.haltReason === 'contract_conflict' || decision.end?.haltReason === 'repeated_error'
            ? decision.end.haltReason : undefined;
          const end = {
            status: 'halted' as const,
            haltReason: specificHalt ?? 'review_not_passed' as const,
            errorMessage: decision.end?.errorMessage ??
              (blockers.length ? '无法交付：' + blockers.join('；')
                : review.summary || '手动重跑审测仍未通过，已暂停交付'),
          };
          const haltMessage = haltMessages[end.haltReason];
          const report = '## 终审报告\n\n' + (haltMessage || '手动重跑审测仍未通过，已暂停交付') +
            (review.summary ? '\n\n' + review.summary : '');
          this.commitTerminalReport(execution, {
            status: end.status, currentPhase: end.status,
            haltReason: end.haltReason ?? 'review_not_passed', errorMessage: end.errorMessage ?? null,
            activeEdgeIds: [], loopTriggered: false,
            finalReportMd: report,
          });
          return { run: execution.run, retryError: null };
        }
      }
      // 成功重跑会按当前业务结论重新结算；审测通过只有明确通过时才可恢复交付。
      const restoredStatus: WorkflowRunStatus = phase === 'reviewing' ? 'completed'
        : priorStatus === 'failed' ? 'halted' : priorStatus;
      const restoredPhase = phase === 'reviewing' ? 'completed' : priorPhase;
      const finalReportMd = restoredStatus === 'completed'
        ? '## 终审报告\n\n流水线完成，审测通过。' +
          (execution.run.reviews.at(-1)?.summary ? '\n\n' + execution.run.reviews.at(-1)!.summary : '')
        : execution.run.finalReportMd;
      this.commitTerminalReport(execution, {
        status: restoredStatus, currentPhase: restoredPhase, activeEdgeIds, errorMessage: null, haltReason: null, finalReportMd,
      });
      return { run: execution.run, retryError: null };
    } catch (error) {
      if (!controller.signal.aborted && error instanceof ReviewWorkspaceChangedError) {
        const haltMessage = haltMessages.review_workspace_changed;
        this.commitTerminalReport(execution, {
          status: 'halted',
          currentPhase: 'halted',
          haltReason: 'review_workspace_changed',
          errorMessage: null,
          activeEdgeIds: [],
          loopTriggered: false,
          finalReportMd: '## 终审报告\n\n' + haltMessage,
        });
        return { run: execution.run, retryError: haltMessage };
      }
      if (!controller.signal.aborted && (error instanceof BudgetExhaustedError || classifyDetailedErrorKind(error) === 'task_budget_exhausted')) {
        const retryError = apiError(error).message;
        this.commitTerminalReport(execution, {
          status: 'halted', currentPhase: 'halted', haltReason: 'budget_exhausted',
          errorMessage: retryError, activeEdgeIds: [], loopTriggered: false,
          finalReportMd: '## 终审报告\n\n' + retryError,
        });
        return { run: execution.run, retryError };
      }
      if (!controller.signal.aborted && error instanceof ModelRouteChangedError) {
        const retryError = error.message;
        this.commitTerminalReport(execution, {
          status: 'halted', currentPhase: 'halted', haltReason: 'model_route_changed',
          errorMessage: retryError, activeEdgeIds: [], loopTriggered: false,
          finalReportMd: '## 终审报告\n\n' + retryError,
        });
        return { run: execution.run, retryError };
      }
      if (execution.reviewInvalidated) {
        const retryError = controller.signal.aborted ? '重跑已中止' : apiError(error).message;
        const detail = retryError + '；本轮审测结论已作废，请稳定工作区后重新审测';
        const status: WorkflowRunStatus = controller.signal.aborted ? 'cancelled' : 'failed';
        this.commitTerminalReport(execution, {
          status,
          currentPhase: status,
          haltReason: null,
          errorMessage: detail,
          activeEdgeIds: [],
          loopTriggered: false,
          finalReportMd: '## 终审报告\n\n' + detail,
        });
        return { run: execution.run, retryError };
      }
      // 重跑失败或被中止：运行回到重跑前的终态，原有的失败原因保持不变。
      const retryError = controller.signal.aborted ? '重跑已中止' : apiError(error).message;
      this.update(execution, { status: priorStatus, currentPhase: priorPhase, activeEdgeIds });
      return { run: execution.run, retryError };
    } finally {
      this.cleanupExecutionTimers(execution);
      if (controller.signal.aborted) await this.abortAttemptWorkers(execution);
      this.clearExecution(execution);
      this.releaseSlot(sessionId, slot);
      this.options.island?.clearWorkflowGate(run.id);
      this.options.onSettled?.(sessionId, this.store.workflowRun(run.id).status);
      // 中止与关闭流程会等待这次执行退出，重跑结束后必须给出信号。
      execution.done.resolve();
    }
  }

  /** 从当前进度继续流水线：基于已有规格直接进入「审测→返工→交付」循环（不重新规划/实现）。extraRounds>0 时先提高审测轮次上限。 */
  async continueRun(runId: string, extraRounds = 0): Promise<WorkflowRun> {
    const run = this.store.workflowRun(runId);
    return this.withSlot(run.sessionId, run.id, slot => this.continueRunReserved(run, extraRounds, slot));
  }

  private async continueRunReserved(
    initialRun: WorkflowRun,
    extraRounds: number,
    slot: SessionSlot,
  ): Promise<WorkflowRun> {
    let run = initialRun;
    const sessionId = run.sessionId;
    if (!run.specMd && !run.tasksMd && run.mode !== 'review_only') {
      throw new ApiError(40001, '该运行尚无规划产物（规格书/任务拆解），无法继续');
    }
    const extra = Math.max(0, Math.min(10, Math.floor(extraRounds) || 0));
    const raisedRounds = extra > 0 ? Math.min(12, run.maxRounds + extra) : run.maxRounds;
    // 继续不会执行任何阶段时明确报错，避免既不返工也不审测、却再落一份相同的终审报告。
    if (highestReviewRound(run) >= raisedRounds) {
      throw new ApiError(40001, raisedRounds >= 12 ? '审测轮次已达上限（12 轮），无法继续' : '审测轮次已用尽，请提高轮次后继续');
    }
    const profile = JSON.parse(JSON.stringify(run.profileSnapshot)) as OrchestrationProfile;
    const lastReview = run.reviews.at(-1);
    let pendingIssues = lastReview?.issues.filter(unresolved) ?? [];
    const plannedRun = extra > 0 ? { ...run, maxRounds: raisedRounds } : run;
    const workspace = this.store.workspace(plannedRun.workspaceId);
    const isolated = profile.useWorktreeForParallel && workspace.kind === 'coding' && Boolean(detectGitRepo(workspace.rootPath));
    const controller = slot.controller;
    const context: OrchestratorContext = {
      sessionId, turnId: run.turnId, masterHarness: NATIVE_HARNESS, depth: 0, signal: controller.signal, captureWorkspaceDiff: true,
    };
    const execution: Execution = {
      run: { ...plannedRun, profileSnapshot: profile }, context, controller, done: slot.done, slot,
      requireImplementationFiles: workspace.kind === 'coding', attemptId: randomUUID(),
    };
    let reviewReuseState: 'unchanged' | 'changed' | 'unverified' = 'unchanged';
    if (pendingIssues.length && lastReview) {
      try {
        reviewReuseState = await abortable(this.reviewReuseState(execution, lastReview), controller.signal);
      } catch {
        controller.signal.throwIfAborted();
        reviewReuseState = 'unverified';
      }
    }
    const reviewManualChanges = pendingIssues.length > 0 && reviewReuseState !== 'unchanged';
    if (run.haltReason === 'model_route_changed') {
      throw new ApiError(40001, '模型连接已变化，本次计划已暂停；请重新启动任务并确认新路由');
    }
    if (run.graphSnapshot?.execution) {
      validateWorkflowGraph(run.graphSnapshot);
      if (run.haltReason === 'revision_limit' || run.haltReason === 'user_rejected' || run.haltReason === 'plan_changed') {
        throw new ApiError(40001, '本次规划已变化或未通过确认，请重新启动任务并确认新计划');
      }
      if (!reviewManualChanges && pendingIssues.length &&
          !fixTargetsForIssues(run.graphSnapshot, run.mode, pendingIssues)) {
        throw new ApiError(40001, '本次执行规则已阻止自动返工，请人工修复并重跑审测');
      }
    }
    if (!reviewManualChanges && pendingIssues.some(issue => issue.owner === 'contract') && profile.haltOnContractConflict) {
      throw new ApiError(40001, '上一轮审测存在前后端契约冲突，请先人工裁决并重跑审测阶段');
    }
    if (extra > 0) {
      run = this.store.updateWorkflowRun(run.id, { maxRounds: raisedRounds });
      execution.run = { ...execution.run, maxRounds: run.maxRounds, revision: run.revision };
    }
    slot.execution = execution;
    this.active.set(sessionId, execution);
    const mode = run.mode;
    const maxRounds = run.maxRounds;
    let outcome: RunEnd | undefined;
    try {
      const graph = execution.run.graphSnapshot;
      if (reviewManualChanges && lastReview) {
        // 工作区在上一轮审测后发生变化：先复核用户已经做的修改，不把旧问题直接交给写 Worker。
        const review = await this.reviewRound(execution, Math.max(1, lastReview.round), {
          manual: true,
          replaceExisting: true,
          rerunReason: '继续前检测到工作区变化，先只读复核用户手工修改',
        });
        const previous = execution.run.reviews.find(item => item.round === review.round - 1);
        const decision = reviewDecision(execution.run, review, previous);
        if (decision.end) outcome = decision.end;
        else pendingIssues = review.issues.filter(unresolved);
      }
      const startRound = highestReviewRound(execution.run) + 1;
      // 每轮采用「先返工、再审测」：这样“继续/提高 N 轮”= 实打实 N 次修复机会（每轮先修上一轮遗留问题，再验证），
      // 不会把最后一轮浪费在“只测不修”上。
      for (let round = startRound; !outcome && round <= maxRounds; round++) {
        const r = execution.run;
        // 1) 先把上一轮遗留问题返工（每轮都有一次修复机会）
        if (pendingIssues.length) {
          this.assertPlanApproved(execution.run);
          const fixRoles = fixTargetsForIssues(graph, mode, pendingIssues);
          if (!fixRoles) { outcome = { status: 'halted', haltReason: 'route_blocked' }; break; }
          if (fixRoles.length) {
            this.invalidateReworkInputs(execution, fixRoles, pendingIssues,
              Math.max(1, execution.run.round, highestReviewRound(execution.run)));
            this.update(execution, { ...clearedMergeProgress, status: 'fixing', currentPhase: 'fixing', loopTriggered: true,
              activeEdgeIds: edgeIds(r, 'loop', [roleNodeId(r, 'reviewer')], implementationGroups(graph, fixRoles)[0].map(role => roleNodeId(r, role))) });
            const oc = await this.implement(execution, 'fixing', fixRoles, isolated, pendingIssues);
            if (oc) { outcome = oc; break; }
          }
        }
        // 2) 再审测本轮修复结果
        const previous = execution.run.reviews.at(-1);
        const review = await this.reviewRound(execution, round);
        const decision = reviewDecision(execution.run, review, previous);
        if (decision.end) { outcome = decision.end; break; }
        pendingIssues = review.issues.filter(unresolved);
      }
    } catch (error) {
      outcome = failedRunEnd(error, controller.signal.aborted);
    }
    outcome ??= { status: 'halted', haltReason: 'max_rounds_exceeded' };
    try {
      const { status, haltReason = null, errorMessage = null } = outcome;
      const haltMessage = haltReason === 'max_rounds_exceeded' && errorMessage ? errorMessage : haltReason && haltMessages[haltReason];
      const report = [
        '## 终审报告',
        status === 'completed' ? '流水线完成，审测通过。' : haltMessage ? haltMessage
          : status === 'cancelled' ? '流水线已中止。' : '流水线执行失败。',
        errorMessage === haltMessage ? null : errorMessage,
        ...(haltReason === 'review_workspace_changed' ? [] : [execution.run.reviews.at(-1)?.summary]),
        ...(execution.run.checkpointIds.length ? ['检查点：' + execution.run.checkpointIds.join('、')] : []),
      ].filter(Boolean).join('\n\n');
      const finalRun = execution.run;
      this.commitTerminalReport(execution, {
        status, currentPhase: status, haltReason, errorMessage, finalReportMd: report, loopTriggered: false,
        activeEdgeIds: status === 'completed'
          ? edgeIds(finalRun, 'normal', [roleNodeId(finalRun, 'reviewer')], [controlNodeId(finalRun, 'delivery')]) : [],
      });
      return execution.run;
    } finally {
      this.cleanupExecutionTimers(execution);
      if (controller.signal.aborted) await this.abortAttemptWorkers(execution);
      this.clearExecution(execution);
      this.releaseSlot(sessionId, slot);
      this.options.island?.clearWorkflowGate(run.id);
      this.options.onSettled?.(sessionId, this.store.workflowRun(run.id).status);
      // 中止与关闭流程会等待这次执行退出，继续结束后必须给出信号。
      execution.done.resolve();
    }
  }

  private cleanupExecutionTimers(execution: Execution) {
    if (execution.traceFlushTimer) {
      clearTimeout(execution.traceFlushTimer);
      execution.traceFlushTimer = undefined;
    }
    execution.dirtyTraceStages = undefined;
  }

  private publish(run: WorkflowRun) {
    if (this.options.budgetLedger) {
      const logicalTaskId = `workflow:${run.id}`;
      const isPaused = this.options.budgetLedger.isPaused(logicalTaskId) ||
        (run.status === 'halted' && run.haltReason === 'budget_exhausted');
      const state = isPaused
        ? 'paused'
        : run.status === 'completed'
          ? 'completed'
          : 'active';
      this.options.budgetLedger.bindSessionLogicalTask(run.sessionId, logicalTaskId, state, 'workflow');
    }
    this.options.publish('workflow_updated', { sessionId: run.sessionId, turnId: run.turnId, run });
  }

  private publishDelta(run: WorkflowRun, stages: WorkflowStageRecord[]) {
    this.options.publish('workflow_delta', {
      sessionId: run.sessionId, turnId: run.turnId, runId: run.id, revision: run.revision ?? 0, stages,
    });
  }

  private flushPendingTraces(execution: Execution) {
    if (execution.traceFlushTimer) {
      clearTimeout(execution.traceFlushTimer);
      execution.traceFlushTimer = undefined;
    }
    const dirty = execution.dirtyTraceStages;
    if (!dirty?.size) return;
    execution.lastTraceFlushAt = performance.now();
    const stages = execution.run.stages.filter(stage => dirty.has(stage.id));
    let revision: number;
    try {
      revision = this.store.updateWorkflowStages(execution.run.id, stages);
    } catch {
      const retries = (execution.traceFlushRetries ?? 0) + 1;
      execution.traceFlushRetries = retries;
      if (retries <= 3 && !this.closed) {
        const interval = this.options.traceFlushIntervalMs ?? 600;
        execution.traceFlushTimer = setTimeout(() => this.flushPendingTraces(execution),
          Math.max(20, Math.min(interval, 80 * 2 ** (retries - 1))));
        execution.traceFlushTimer.unref();
      }
      return;
    }
    execution.traceFlushRetries = 0;
    for (const id of dirty) execution.dirtyTraceStages?.delete(id);
    execution.run = { ...execution.run, revision };
    try {
      this.publishDelta(execution.run, stages);
    } catch {
      // 数据库已是权威状态；实时推送失败只影响本帧，前端下次同步会补全。
    }
  }

  private update(execution: Execution, patch: WorkflowRunPatch, persist?: (run: WorkflowRun) => void) {
    if (execution.traceFlushTimer) {
      clearTimeout(execution.traceFlushTimer);
      execution.traceFlushTimer = undefined;
    }
    if (execution.dirtyTraceStages?.size) {
      if (patch.stages === undefined) patch = { stages: execution.run.stages, ...patch };
      execution.lastTraceFlushAt = performance.now();
    }
    const previous = execution.run.status;
    execution.run = persist
      ? this.store.transaction(() => {
        const updated = this.store.updateWorkflowRun(execution.run.id, patch);
        persist(updated);
        return updated;
      })
      : this.store.updateWorkflowRun(execution.run.id, patch);
    if (execution.dirtyTraceStages?.size) execution.dirtyTraceStages.clear();
    const { id, status, workspaceId } = execution.run;
    if (status === 'awaiting_approval' && previous !== status && this.options.island) {
      this.options.island.setWorkflowGate(id, this.store.workspace(workspaceId).rootPath ?? undefined);
    } else if (previous === 'awaiting_approval' && status !== previous) {
      this.options.island?.clearWorkflowGate(id);
    }
    try {
      this.publish(execution.run);
    } catch {
      // 持久化已经成功；实时通知失败只能丢失一次界面推送，不能让审批或执行状态回滚。
    }
    return execution.run;
  }

  /**
   * 将终态、完整报告快照和待投递记录一起提交，再尝试写入会话时间线。
   * 任何会改变有效结论的手动重跑也走这里，确保接手 Agent 能看到最新更正。
   */
  private commitTerminalReport(execution: Execution, patch: WorkflowRunPatch) {
    const reportMd = workflowMarkdown({ ...execution.run, ...patch } as WorkflowRun);
    let committed: WorkflowRun | undefined;
    this.update(execution, patch, updated => {
      committed = updated;
      this.store.enqueueWorkflowChatDelivery({
        runId: updated.id,
        attemptId: execution.attemptId,
        sessionId: updated.sessionId,
        turnId: updated.turnId,
        reportMd,
        runRevision: updated.revision ?? 0,
      });
    });
    if (!committed) throw new ApiError(50001, '编排终态提交后未返回运行记录');
    deliverWorkflowChatResult(this.store, committed.id, execution.attemptId, id => this.exportMarkdown(id).markdown);
    return committed;
  }

  private assertPlanApproved(run: WorkflowRun) {
    if (!planIsApproved(run)) {
      throw new ApiError(40301, '当前实施计划尚未获得批准，不能写入工作区；请先确认或重新规划');
    }
  }

  /** 将当前有效结论移入历史尝试。逻辑轮次仍保留在 reviewAttempts 中，不会因手动重跑而增加返工机会。 */
  private archiveCurrentReview(execution: Execution, reason: string) {
    const current = execution.run.reviews.at(-1);
    if (!current) return;
    const attempt = (execution.run.reviewAttempts ?? []).filter(item => item.round === current.round).length + 1;
    const archived: WorkflowReviewAttempt = { ...current, attempt, archivedAt: now(), reason };
    this.update(execution, {
      reviews: execution.run.reviews.slice(0, -1),
      reviewAttempts: [...(execution.run.reviewAttempts ?? []), archived].slice(-60),
    });
  }

  private async abortAttemptWorkers(execution: Execution) {
    try {
      await this.orchestrator.abortSessionTasks(execution.run.sessionId, execution.run.turnId);
    } catch {
      // 停止请求不能因为某个引擎不支持优雅中止而卡住；状态仍会进入取消，后续清理由恢复流程接管。
    }
  }

  private noteRecoveryCheck(execution: Execution, check: Omit<WorkflowRecoveryCheck, 'id'>) {
    if (!execution.recoveryRecordId) return;
    const records = execution.run.recoveryRecords ?? [];
    const index = records.findLastIndex(record => record.id === execution.recoveryRecordId);
    if (index < 0) return;
    const record = records[index];
    const existingIndex = record.checks.findLastIndex(item => item.kind === check.kind && item.label === check.label);
    const existing = existingIndex >= 0 ? record.checks[existingIndex] : undefined;
    if (existing?.decision === check.decision && existing.detail === check.detail) return;
    const next = [...records];
    const checks = [...record.checks];
    if (existingIndex >= 0) checks[existingIndex] = { ...check, id: existing!.id };
    else checks.push({ ...check, id: randomUUID() });
    next[index] = { ...record, checks: checks.slice(-80) };
    this.update(execution, { recoveryRecords: next });
  }

  private closeRecoveryRecord(execution: Execution, outcome: WorkflowRecoveryOutcome) {
    if (!execution.recoveryRecordId) return undefined;
    const records = execution.run.recoveryRecords ?? [];
    const index = records.findLastIndex(record => record.id === execution.recoveryRecordId);
    if (index < 0) return undefined;
    const record = records[index];
    if (record.finishedAt && record.outcome) return undefined;
    const next = [...records];
    next[index] = { ...record, finishedAt: record.finishedAt ?? now(), outcome: record.outcome ?? outcome };
    return next;
  }

  async approve(id: string, input: WorkflowApproveInput) {
    const run = this.store.workflowRun(id);
    const execution = this.active.get(run.sessionId);
    const approval = execution?.approval;
    if (run.status !== 'awaiting_approval' || execution?.run.id !== id || !approval || execution.controller.signal.aborted) {
      throw new ApiError(40301, '此流水线当前不在等待审批');
    }
    if (input.decision === 'approve') {
      const problem = this.workflowModelProblem(execution.run);
      if (problem) {
        execution.approval = undefined;
        this.options.island?.clearWorkflowGate(id);
        approval.resolve({ decision: 'model_route_changed', message: problem });
        await execution.done.promise;
        return execution.run;
      }
    }
    const validationActions = input.decision === 'approve'
      ? [...new Set(input.validationActions ?? [])]
      : [];
    let validationGrants: WorkerValidationGrant[] = [];
    if (validationActions.length) {
      const workspace = this.store.workspace(run.workspaceId);
      const config = this.store.getWorkspaceProjectActions(run.workspaceId);
      const presets = projectActionPresets(config, workspace.rootPath);
      const disabled = validationActions.filter(id => !presets.some(preset => preset.id === id && preset.enabled));
      if (disabled.length) {
        throw new ApiError(40001, '所选验证动作尚未在项目设置中启用，请重新检查后再批准计划');
      }
      if (validationActions.some(action => !isNpmProjectAction(action)) && config.trusted !== true) {
        throw new ApiError(40001, '请先在项目设置中开启本机项目信任，再批准验证动作');
      }
      // 参数也随计划一起冻结，运行中修改项目验证配置不会扩大已经批准的授权。
      validationGrants = createValidationGrants(validationActions, config, workspace.rootPath);
    }
    const status = input.decision === 'revise' ? 'planning' : 'implementing';
    const exhausted = input.decision === 'revise' && remainingRevisions(run) === 0;
    // 先提交批准结果，再清除内存中的等待对象。写库失败时保留原审批，调用方可以原样重试或停止。
    if (input.decision === 'approve') {
      const approvedPlan = {
        version: execution.run.planVersion ?? 0,
        digest: planDigest(execution.run),
        approvedAt: now(),
        ...(validationActions.length ? { validationActions } : {}),
      };
      const targets = implementationGroups(run.graphSnapshot, participants(run.mode, run.graphSnapshot))[0];
      this.update(execution, {
        status, currentPhase: status, loopTriggered: false, planApproval: approvedPlan,
        activeEdgeIds: edgeIds(run, 'normal', [controlNodeId(run, 'gate')], targets.map(role => roleNodeId(run, role))),
        approvalWaitFinishedAt: now(),
      });
    } else if (input.decision === 'revise' && !exhausted) {
      this.update(execution, {
        status, currentPhase: status, loopTriggered: false, planApproval: null,
        activeEdgeIds: edgeIds(run, 'loop', [controlNodeId(run, 'gate')], [roleNodeId(run, 'planner')]),
        approvalWaitFinishedAt: now(),
      });
    } else if (input.decision === 'reject') {
      // 拒绝不进入实施；由 planningPhase 生成 user_rejected 终态。
      this.update(execution, { planApproval: null, approvalWaitFinishedAt: now() });
    }
    execution.validationGrants = validationGrants;
    execution.approval = undefined;
    this.options.island?.clearWorkflowGate(id);
    approval.resolve(input);
    if (input.decision === 'reject' || exhausted) await execution.done.promise;
    return execution.run;
  }

  private workflowModelProblem(run: WorkflowRun) {
    for (const role of participatingRoles(run.mode, run.graphSnapshot)) {
      const config = run.profileSnapshot.roles[role];
      const binding = this.roleModelBinding(config);
      const problem = this.modelBindingProblem(config, binding);
      if (problem) return orchestrationRoleNames[role] + '：' + problem;
    }
    return null;
  }

  async abort(id: string) {
    const run = this.store.workflowRun(id);
    const execution = this.active.get(run.sessionId);
    const slot = execution?.run.id === id
      ? execution.slot
      : [...this.slots.values()].find(item => item.runId === id || item.execution?.run.id === id);
    if (!slot) return { aborted: false, run };
    const aborted = !slot.controller.signal.aborted;
    await this.stop(slot);
    return { aborted, run: this.store.workflowRun(id) };
  }

  async abortSessionRuns(sessionId: string) {
    const slot = this.slots.get(sessionId);
    if (slot) await this.stop(slot);
  }

  async close() {
    this.closed = true;
    await Promise.allSettled([...this.slots.values()].map(slot => this.stop(slot)));
    await this.titles.waitIdle();
  }

  private stop(slot: SessionSlot) {
    slot.controller.abort();
    if (slot.execution) {
      this.options.island?.clearWorkflowGate(slot.execution.run.id);
      slot.execution.approval?.resolve(undefined);
    }
    return slot.done.promise;
  }

  private updateStage(execution: Execution, id: string, patch: Partial<WorkflowStageRecord>) {
    this.update(execution, { stages: execution.run.stages.map(stage => stage.id === id ? { ...stage, ...patch } : stage) });
  }

  taskRunning(task: AgentTaskRecord) {
    const execution = this.active.get(task.sessionId);
    if (execution?.run.turnId !== task.parentTurnId) return;
    const stage = execution.run.stages.find(item => item.taskId === task.id);
    if (stage?.status === 'queued' && this.isStageCurrent(execution, stage.id)) {
      this.updateStage(execution, stage.id, { status: 'running', startedAt: task.startedAt ?? now() });
    }
  }

  taskTrace(task: AgentTaskRecord, trace: WorkflowTraceEntry, output?: string) {
    const execution = this.active.get(task.sessionId);
    if (execution?.run.turnId !== task.parentTurnId) return;
    const stage = execution.run.stages.find(item => item.taskId === task.id);
    if (!stage || stage.invalidatedAt) return;
    const traces = [...stage.traces ?? []];
    const index = traces.findIndex(entry => entry.id === trace.id);
    if (index === -1) traces.push(trace);
    else traces[index] = trace;
    const nextStage: WorkflowStageRecord = {
      ...stage,
      lastActivityAt: now(),
      traces: traces.slice(-40),
      ...(output !== undefined && { output: output.slice(-16_000) }),
    };
    execution.run = {
      ...execution.run,
      stages: execution.run.stages.map(item => item.id === stage.id ? nextStage : item),
    };
    execution.dirtyTraceStages ??= new Set();
    execution.dirtyTraceStages.add(stage.id);
    const interval = this.options.traceFlushIntervalMs ?? 600;
    const elapsed = performance.now() - (execution.lastTraceFlushAt ?? -Infinity);
    // 新工具开始执行或阶段首次产生输出属于关键状态跃迁，立即推送避免在节流窗口内被后续完成态覆盖。
    const urgent = (index === -1 && trace.lane === 'tool' && trace.status === 'running')
      || (!stage.output && Boolean(output));
    if (interval <= 0 || urgent || elapsed >= interval) {
      this.flushPendingTraces(execution);
    } else if (!execution.traceFlushTimer) {
      execution.traceFlushTimer = setTimeout(() => this.flushPendingTraces(execution), Math.max(1, interval - elapsed));
      execution.traceFlushTimer.unref();
    }
  }

  /** 任务所属的编排运行；不是编排派出的任务没有对应运行。 */
  private owningRun(task: AgentTaskRecord) {
    return this.store.workflowRuns(task.sessionId).find(item => item.stages.some(stage => stage.taskId === task.id));
  }

  /** 所属运行尚未结算（执行中或等待审批）的任务不能送审：流水线随后可能直接采纳它的工作树。 */
  draftBlockers(task: AgentTaskRecord): string[] {
    const run = this.owningRun(task);
    if (run && activeWorkflowStatuses.has(run.status)) {
      return ['该任务所属的编排运行尚未结束，等运行结束或中止后再送审'];
    }
    return [];
  }

  /**
   * 试改送审后把新候选登记到所属阶段：文件清单换成候选内容，产物版本随之变化，
   * 旧候选上的验证结果全部移除，早于送审的审测结论不再对应当前实现。不重新派发实现 Agent。
   * 同一次送审只登记一次：之后重新执行得到的验证结果不会在重复提交时被清掉。
   */
  draftSubmitted(task: AgentTaskRecord, draft: AgentTaskDraft) {
    const run = this.owningRun(task);
    if (!run || this.active.get(run.sessionId)?.run.id === run.id) return;
    const stage = run.stages.find(item => item.taskId === task.id);
    if (!stage || stage.draftSubmittedAt === draft.submittedAt) return;
    const files = task.files.map(({ filePath, additions, deletions }) => ({ filePath, additions, deletions }));
    this.publish(this.store.updateWorkflowRun(run.id, {
      stages: run.stages.map(item => item.taskId !== task.id ? item : refreshCompletedStageEvidence({
        ...item, files, draftSubmittedAt: draft.submittedAt,
        // 旧候选上的验证与审测不对应试改后的内容。
        validationResults: [],
      }, draft.submittedAt)),
    }));
  }

  /** 用户在改动区采纳了任务工作树：把合并事实登记到所属阶段，验收卡不再把它算作待合并。 */
  async taskMerged(task: AgentTaskRecord, mergedFiles: string[]) {
    const run = this.owningRun(task);
    if (!run || this.active.get(run.sessionId)?.run.id === run.id) return;
    const stage = run.stages.find(item => item.taskId === task.id);
    if (!stage || stage.changeApplied === true) return;
    const fileFingerprints = await captureFileFingerprints(
      this.store.workspace(run.workspaceId).rootPath, mergedFiles);
    const stages = run.stages.map(item => item.taskId !== task.id ? item :
      refreshCompletedStageEvidence({ ...item, changeApplied: true, fileFingerprints }));
    const adoptable = (item: WorkflowStageRecord) => !item.invalidatedAt && item.status === 'completed' &&
      (item.phase === 'implementing' || item.phase === 'fixing') && Boolean(item.files?.length);
    const total = stages.filter(adoptable).length;
    const pending = stages.filter(item => adoptable(item) && item.changeApplied !== true).length;
    this.publish(this.store.updateWorkflowRun(run.id, {
      stages,
      // 运行因合并冲突或失败停下后由用户手动采纳：按阶段里的合并事实重算进度。
      ...(run.mergeState === 'conflict' || run.mergeState === 'failed' ? {
        mergeCompleted: total - pending, mergeTotal: total,
        ...(pending ? {} : { mergeState: 'completed', mergeFinishedAt: now() }),
      } : {}),
    }));
  }

  taskValidationResult(task: AgentTaskRecord, result: WorkflowValidationResult) {
    const execution = this.active.get(task.sessionId);
    if (execution?.run.turnId !== task.parentTurnId) return;
    const stage = execution.run.stages.find(item => item.taskId === task.id);
    if (!stage || stage.invalidatedAt || (stage.phase !== 'implementing' && stage.phase !== 'fixing')) return;
    // 试改送审后到达的旧结果属于之前的候选，不能写回新候选。
    if (stage.draftSubmittedAt && result.recordedAt && stage.draftSubmittedAt > result.recordedAt) return;
    const existing = stage.validationResults ?? [];
    const next: WorkflowValidationResult = {
      ...result,
      summary: result.summary.replace(/\s+/gu, ' ').trim().slice(0, 500),
    };
    // 同一 callId 的结果可能先以未绑定最终内容摘要的形式到达，随后再补上；以最新一次为准。
    const replacedIndex = result.callId
      ? existing.findIndex(item => item.callId === result.callId && item.actionId === result.actionId)
      : -1;
    const merged = replacedIndex >= 0
      ? existing.map((item, index) => index === replacedIndex ? next : item)
      : [...existing, next];
    this.updateStage(execution, stage.id, { validationResults: merged.slice(-24) });
  }

  /** 在创建运行记录前固化附件身份与内容摘要；后续恢复、继续和重跑只引用这份快照。 */
  private captureWorkflowAttachments(sessionId: string, refs?: AttachmentInput[]): WorkflowAttachmentRef[] {
    if (!refs?.length) return [];
    const store = this.options.attachments;
    const rootPath = this.store.workspace(this.store.session(sessionId).workspaceId).rootPath;
    return normalizeAttachments({ attachments: refs }).map(ref => {
      if ('path' in ref) {
        const target = workspacePath(rootPath, ref.path, false);
        const info = fileInfo(target);
        if (!info?.isFile()) throw new ApiError(40001, '编排附件必须是工作区内的普通文件：' + ref.path);
        const bytes = readFileSync(target);
        const meta = pathAttachment(ref.path, bytes.length);
        return {
          source: 'workspace', kind: 'file', name: ref.path, mime: meta.mime, size: bytes.length, path: ref.path,
          sha256: createHash('sha256').update(bytes).digest('hex'),
        };
      }
      if (!store) throw new ApiError(50001, '附件存储未初始化');
      const meta = store.readMeta(sessionId, ref.id);
      if (meta.kind !== ref.kind) throw new ApiError(40001, '编排附件类型不匹配：' + meta.name);
      const bytes = store.readBytes(sessionId, ref.id, meta);
      return {
        source: 'uploaded', kind: meta.kind, name: meta.name, mime: meta.mime, size: meta.size, id: meta.id,
        sha256: createHash('sha256').update(bytes).digest('hex'),
      };
    });
  }

  /** 每次阶段执行都验证明文未变并重新生成临时路径；缺失或变化时明确阻止发送，不静默漏读。 */
  private async buildAttachmentsContext(sessionId: string, refs?: WorkflowAttachmentRef[]) {
    if (!refs?.length) return { manifest: '', excerpts: '' };
    const store = this.options.attachments;
    const rootPath = this.store.workspace(this.store.session(sessionId).workspaceId).rootPath;
    const manifestLines: string[] = [];
    const excerptLines: string[] = [];
    const broken: string[] = [];
    let index = 0;
    for (const ref of refs) {
      index += 1;
      try {
        let abs: string;
        let width: number | undefined;
        let height: number | undefined;
        if (ref.source === 'uploaded') {
          if (!store || !ref.id) throw new Error('missing');
          const meta = store.readMeta(sessionId, ref.id);
          if (meta.kind !== ref.kind || meta.name !== ref.name || meta.mime !== ref.mime || meta.size !== ref.size) throw new Error('changed');
          width = meta.width;
          height = meta.height;
          abs = store.materializeTemp(sessionId, ref.id);
          // 上传附件按不可变内容寻址，元数据一致时复用已固化摘要，不再每个阶段读取整份文件。
        } else {
          if (!ref.path) throw new Error('missing');
          const target = workspacePath(rootPath, ref.path, false);
          const info = fileInfo(target);
          if (!info?.isFile()) throw new Error('missing');
          const digest = await digestRegularFile(target, info.size);
          if (!digest || digest.size !== ref.size || digest.sha256 !== ref.sha256) throw new Error('changed');
          abs = target;
        }
        const dims = width && height ? '，' + width + '×' + height : '';
        const line = '[附件 #' + index + '] ' + (ref.kind === 'image' ? '图片' : '文件') +
          '「' + ref.name + '」（' + ref.mime + dims + '），可读取路径: ' + abs;
        manifestLines.push(line);
        if (ref.kind === 'file' && ref.mime.startsWith('text/')) {
          const text = (await readFilePrefix(abs, ref.size)).toString('utf8');
          if (text.trim()) excerptLines.push('[附件 #' + index + '] 文本摘录（截断）：\n' + text.slice(0, 2000));
        }
      } catch {
        broken.push(ref.name);
      }
    }
    if (broken.length) {
      throw new ApiError(40901, '编排附件缺失或内容已变化：' + broken.join('、') + '。请重新提交附件后再继续');
    }
    return {
      manifest: '## 用户提供的附件（请结合参考）\n' + manifestLines.join('\n') +
        '\n\n说明：清单始终完整保留；图片可直接查看。文档/文本请按路径和编号用文件工具分段读取，' +
        '内置 Worker 也可调用 read_workflow_attachment(index, offset, limit)，每次读取都会复核原摘要。',
      excerpts: excerptLines.join('\n\n'),
    };
  }

  private roleModelBinding(config: OrchestrationProfile['roles'][OrchestrationRoleId]): WorkflowModelBinding {
    if (config.modelBinding) return config.modelBinding;
    if (config.harnessId === NATIVE_HARNESS) return { source: 'native', modelId: config.modelId };
    if (!this.options.sharedModels) {
      const harnessConfig = this.store.harnessConfig(config.harnessId) as { sharedConnectionId?: string } | undefined;
      if (effectiveOrchestrationModelSource(config) === 'inherit' && !harnessConfig?.sharedConnectionId) {
        return { source: 'native', modelId: config.modelId };
      }
      throw new ModelRouteChangedError('共享模型路由尚未初始化，无法确认本阶段的模型来源');
    }
    const resolved = this.options.sharedModels.resolveModelBinding(config.harnessId, config, config.modelId);
    if (!resolved.binding) throw new ModelRouteChangedError(resolved.reason || '无法解析本阶段的模型来源');
    return resolved.binding;
  }

  private modelBindingProblem(config: OrchestrationProfile['roles'][OrchestrationRoleId], binding: WorkflowModelBinding) {
    if (binding.source === 'native') return null;
    if (!this.options.sharedModels) return '共享模型路由尚未初始化，无法确认模型连接版本';
    return this.options.sharedModels.validateBinding(config.harnessId, binding);
  }

  private assertRoleModelBinding(config: OrchestrationProfile['roles'][OrchestrationRoleId], binding: WorkflowModelBinding) {
    const problem = this.modelBindingProblem(config, binding);
    if (problem) throw new ModelRouteChangedError(problem);
  }

  private isStageCurrent(execution: Execution, stageId: string) {
    if (this.active.get(execution.run.sessionId) !== execution || execution.controller.signal.aborted) return false;
    const stage = execution.run.stages.find(item => item.id === stageId);
    return Boolean(stage && stage.attemptId === execution.attemptId && !stage.invalidatedAt);
  }

  /** 同一阶段迟到返回时不能再写回已经被新尝试替代或作废的状态。 */
  private assertStageCurrent(execution: Execution, stageId: string) {
    if (!this.isStageCurrent(execution, stageId)) {
      throw new ApiError(40901, '阶段结果已过期或执行尝试已被替代');
    }
  }

  private implementationDependencies(run: WorkflowRun, role: OrchestrationRoleId) {
    if (role !== 'frontend' && role !== 'backend' || !run.graphSnapshot) return [];
    const target = workflowRoleNode(run.graphSnapshot, role)?.id;
    const byId = new Map(run.graphSnapshot.nodes.map(node => [node.id, node]));
    return run.graphSnapshot.edges.flatMap(edge => {
      if (edge.kind !== 'normal' || edge.to !== target) return [];
      const source = byId.get(edge.from)?.role;
      return source === 'frontend' || source === 'backend' ? [source] : [];
    });
  }

  private currentUpstreamEvidence(
    run: WorkflowRun,
    role: OrchestrationRoleId,
    phase: WorkflowStageRecord['phase'],
  ): WorkflowStageReuseDependency[] {
    const dependencies: ImplementationRole[] = phase === 'reviewing'
      ? participants(run.mode, run.graphSnapshot)
      : phase === 'implementing' || phase === 'fixing'
        ? this.implementationDependencies(run, role)
        : [];
    return dependencies.map(dependency => {
      const stage = [...run.stages].reverse().find(item =>
        item.role === dependency && (item.phase === 'implementing' || item.phase === 'fixing') &&
        item.status === 'completed' && !item.invalidatedAt);
      return {
        stageId: stage?.id ?? 'missing:' + dependency,
        productDigest: stage?.reuseEvidence?.productDigest ?? '',
      };
    });
  }

  private sameReuseDependencies(
    left: readonly WorkflowStageReuseDependency[],
    right: readonly WorkflowStageReuseDependency[],
  ) {
    return left.length === right.length && left.every((item, index) =>
      item.stageId === right[index]?.stageId && item.productDigest === right[index]?.productDigest);
  }

  /**
   * 同一判定同时服务普通恢复和返工恢复。旧记录、被替代阶段、契约变化、
   * 上游产物变化或落盘文件变化都会返回不可复用。
   */
  private async stageReuseVerified(
    execution: Execution,
    stage: WorkflowStageRecord,
    rootPath: string | null,
    isolated: boolean,
  ) {
    if (stage.status !== 'completed' || stage.invalidatedAt) return false;
    const evidence = stage.reuseEvidence;
    if (!evidence || evidence.version !== 1 ||
        !/^[a-f0-9]{64}$/u.test(evidence.inputDigest) ||
        !evidence.inputContextDigest ||
        !/^[a-f0-9]{64}$/u.test(evidence.inputContextDigest) ||
        !/^[a-f0-9]{64}$/u.test(evidence.productDigest) ||
        evidence.productDigest !== stageProductDigest(stage)) return false;
    if (stage.phase !== 'planning' &&
        evidence.contractDigest !== workflowContractDigest(execution.run)) return false;
    if (!this.sameReuseDependencies(
      evidence.upstream,
      this.currentUpstreamEvidence(execution.run, stage.role, stage.phase),
    )) return false;
    try {
      const attachments = await this.buildAttachmentsContext(execution.run.sessionId, execution.run.attachments);
      const currentInputContext = stageInputContextDigest({
        phase: stage.phase,
        role: stage.role,
        round: stage.round,
        extraPrompt: execution.run.profileSnapshot.roles[stage.role].extraPrompt ?? '',
        attachments,
      });
      if (currentInputContext !== evidence.inputContextDigest) return false;
    } catch {
      // 附件缺失、变化或无法核验时不能把旧阶段当成仍有效；后续实际重跑会给出具体错误。
      return false;
    }

    if (stage.phase === 'implementing' || stage.phase === 'fixing') {
      if (stage.changeApplied === false || (isolated && stage.changeApplied !== true)) return false;
      const files = [...new Set((stage.files ?? []).map(file => file.filePath).filter(Boolean))];
      if (!files.length) return stage.changeApplied === true;
      const workspaceFiles = workspaceRelativeFiles(rootPath, files);
      const expected = stage.fileFingerprints ?? [];
      const captured = new Set(expected.map(item => item.filePath));
      if (!workspaceFiles || !workspaceFiles.every(filePath => captured.has(filePath)) || !expected.length) return false;
      return fingerprintsStillMatch(rootPath, expected);
    }
    return true;
  }

  private async reviewStageEvidenceVerified(
    run: WorkflowRun,
    stage?: WorkflowStageRecord,
    requireCurrentUpstream = true,
  ) {
    const evidence = stage?.reuseEvidence;
    if (!(stage && stage.status === 'completed' && !stage.invalidatedAt && evidence &&
      evidence.version === 1 && evidence.contractDigest === workflowContractDigest(run) &&
      /^[a-f0-9]{64}$/u.test(evidence.inputDigest) &&
      evidence.inputContextDigest && /^[a-f0-9]{64}$/u.test(evidence.inputContextDigest) &&
      /^[a-f0-9]{64}$/u.test(evidence.productDigest) &&
      evidence.productDigest === stageProductDigest(stage) &&
      (!requireCurrentUpstream || this.sameReuseDependencies(
        evidence.upstream,
        this.currentUpstreamEvidence(run, stage.role, stage.phase),
      )))) return false;
    try {
      const attachments = await this.buildAttachmentsContext(run.sessionId, run.attachments);
      const current = stageInputContextDigest({
        phase: stage.phase,
        role: stage.role,
        round: stage.round,
        extraPrompt: run.profileSnapshot.roles[stage.role].extraPrompt ?? '',
        attachments,
      });
      return current === evidence.inputContextDigest;
    } catch {
      return false;
    }
  }

  private async planReuseVerified(run: WorkflowRun) {
    if (!run.specMd && !run.tasksMd) return false;
    const stage = [...run.stages].reverse().find(item =>
      item.phase === 'planning' && item.role === 'planner' && item.status === 'completed' && !item.invalidatedAt);
    const evidence = stage?.reuseEvidence;
    if (!(stage && evidence && evidence.version === 1 &&
      evidence.contractDigest === workflowContractDigest(run) &&
      evidence.productDigest === stageProductDigest(stage) &&
      /^[a-f0-9]{64}$/u.test(evidence.inputDigest) &&
      evidence.inputContextDigest &&
      /^[a-f0-9]{64}$/u.test(evidence.inputContextDigest))) return false;
    try {
      const attachments = await this.buildAttachmentsContext(run.sessionId, run.attachments);
      const current = stageInputContextDigest({
        phase: stage.phase,
        role: stage.role,
        round: stage.round,
        extraPrompt: run.profileSnapshot.roles[stage.role].extraPrompt ?? '',
        attachments,
      });
      return current === evidence.inputContextDigest;
    } catch {
      return false;
    }
  }

  private contractMaterial(run: WorkflowRun, limit = 1400) {
    const invariant = run.graphSnapshot && workflowControlNode(run.graphSnapshot, 'gate')?.invariant?.trim();
    const paragraphs = run.specMd
      .split(/\n\s*\n/u)
      .map(part => part.trim())
      .filter(Boolean);
    const relevant = paragraphs.filter(part =>
      /接口|契约|API|字段|错误码|类型|协议|边界|验收|不得|必须/u.test(part));
    const selected = relevant.length ? relevant.join('\n\n') : run.specMd.trim();
    return clipPromptSection(
      [invariant ? '门禁契约：' + invariant : '', selected].filter(Boolean).join('\n\n'),
      limit,
    );
  }

  private rolePlanContext(run: WorkflowRun, role: OrchestrationRoleId) {
    if (role === 'planner' || role === 'reviewer') return this.planContext(run);
    const unified = isUnifiedWorkflow(run.graphSnapshot);
    if (unified && role === 'frontend') {
      return [
        '## 与统一实现相关的材料',
        '可修改范围：根据实际需求修改前端、后端、接口联调及相关测试。只改实际需要的一侧或两处，不强制生成无关技术栈的文件。',
        this.contractMaterial(run) ? '### 接口与验收约定\n' + this.contractMaterial(run) : '',
        run.tasksMd.trim() ? '### 需求分析与任务\n' + run.tasksMd.trim() : '',
      ].filter(Boolean).join('\n\n');
    }
    const rolePattern = role === 'frontend' ? /前端|页面|界面|组件|样式|frontend|web|ui/iu : /后端|服务|接口|数据库|API|backend|server/iu;
    const otherPattern = role === 'frontend' ? /仅后端|后端负责|backend/iu : /仅前端|前端负责|frontend/iu;
    const taskLines = run.tasksMd.split(/\r?\n/u);
    const relevantTasks = taskLines.filter(line => {
      const normalized = line.trim();
      if (!normalized) return true;
      if (rolePattern.test(normalized)) return true;
      if (otherPattern.test(normalized)) return false;
      return /所有|两端|各端|公共|契约|验收|测试/u.test(normalized);
    });
    return [
      '## 与当前角色相关的材料',
      role === 'frontend'
        ? '可修改范围：前端页面、组件、样式及前端测试；接口或后端实现不得由前端自行改写。'
        : '可修改范围：后端服务、接口实现、数据结构及后端测试；不得借返工修改前端页面。',
      this.contractMaterial(run) ? '### 接口与验收约定\n' + this.contractMaterial(run) : '',
      relevantTasks.join('\n').trim() ? '### 本角色相关任务\n' + relevantTasks.join('\n').trim() : '',
    ].filter(Boolean).join('\n\n');
  }

  private reviewerEvidenceContext(run: WorkflowRun) {
    const recent = [...run.stages].reverse().filter(stage =>
      (stage.phase === 'implementing' || stage.phase === 'fixing') &&
      stage.status === 'completed' && !stage.invalidatedAt).slice(0, 4).reverse();
    if (!recent.length) return '';
    const lines: string[] = ['## 最近实现与实际验证记录（优先核对 Diff 与这些结果）'];
    for (const stage of recent) {
      const files = [...new Set((stage.files ?? []).map(file => file.filePath))].slice(0, 12);
      lines.push('- ' + implementationStageLabel(run, stage.role, stage.phase) + '：' +
        (stage.summary.trim().replace(/\s+/gu, ' ').slice(0, 360) || '未提供新增摘要'));
      if (files.length) lines.push('  - Diff 文件：' + files.map(file => '`' + file.replace(/`/gu, '') + '`').join('、'));
      for (const trace of (stage.traces ?? []).filter(item =>
        item.operationKind === 'install' || item.operationKind === 'build' ||
        item.operationKind === 'test' || item.status === 'error').slice(-8)) {
        const label = trace.operationKind === 'unknown' ? '验证/其他' : trace.operationKind ?? '验证';
        lines.push('  - ' + label + ' · ' + trace.status + ' · ' +
          trace.title.replace(/\s+/gu, ' ').slice(0, 180) +
          (trace.errorSummary ? ' · ' + trace.errorSummary.replace(/\s+/gu, ' ').slice(0, 240) : ''));
      }
    }
    return lines.join('\n');
  }

  private stageHandoff(execution: Execution, phase: WorkflowStageRecord['phase'], role: OrchestrationRoleId,
    instructions: string, trigger: string): WorkflowStageHandoff {
    const readOnly = phase === 'planning' || phase === 'reviewing';
    const unified = isUnifiedWorkflow(execution.run.graphSnapshot);
    const writeScope = readOnly
      ? '只读：不得修改工作区文件'
      : unified && role === 'frontend'
        ? '统一实现：在同一执行工作区内修改实际需要的前端、后端与联调文件，不强制改动无关技术栈'
        : role === 'frontend'
        ? '仅修改前端负责的文件；接口和后端实现不在本次修改范围内'
        : '仅修改后端负责的文件；前端页面不在本次修改范围内';
    const contract = role === 'reviewer'
      ? this.reviewerEvidenceContext(execution.run) || this.contractMaterial(execution.run)
      : this.contractMaterial(execution.run);
    const task = role === 'frontend' || role === 'backend'
      ? [trigger, this.rolePlanContext(execution.run, role)].filter(Boolean).join('\n\n')
      : trigger || instructions;
    return {
      task: task.replace(/\s+/gu, ' ').trim().slice(0, 1800),
      contract: contract.slice(0, 2000),
      writeScope,
      verificationCommands: [...new Set((execution.validationGrants ?? [])
        .map(grant => grant.command.trim()).filter(Boolean))].slice(0, 5),
    };
  }

  private async stage(execution: Execution, phase: WorkflowStageRecord['phase'], role: OrchestrationRoleId,
    instructions: string, useWorktree = false, previousToolFailure = '',
    meta: Pick<WorkflowStageRecord, 'nodeId' | 'trigger'> = {}) {
    execution.controller.signal.throwIfAborted();
    const run = execution.run;
    const roleConfig = run.profileSnapshot.roles[role];
    const { harnessId, extraPrompt, reasoning } = roleConfig;
    const binding = this.roleModelBinding(roleConfig);
    this.assertRoleModelBinding(roleConfig, binding);
    const modelId = binding.modelId || roleConfig.modelId;
    const contractDigest = workflowContractDigest(run);
    const upstream = this.currentUpstreamEvidence(run, role, phase);
    const stage: WorkflowStageRecord = {
      id: randomUUID(), attemptId: execution.attemptId, phase, role, round: run.round,
      harnessId, modelId,
      modelSource: binding.source,
      ...(binding.source === 'creaone' && binding.connectionId ? { sharedConnectionId: binding.connectionId } : {}),
      ...(binding.providerName ? { providerName: binding.providerName } : {}),
      ...(binding.connectionName ? { connectionName: binding.connectionName } : {}),
      ...(binding.protocol ? { protocol: binding.protocol } : {}),
      status: 'queued', summary: '', queuedAt: now(),
      nodeId: roleNodeId(run, role), ...meta,
    };
    this.update(execution, { stages: [...run.stages, stage] });
    let task: AgentTaskRecord | undefined;
    try {
      const attachmentsContext = await this.buildAttachmentsContext(run.sessionId, run.attachments);
      const roleInstructions = instructions + (extraPrompt ? '\n\n角色补充要求：\n' + extraPrompt : '');
      // 复用判定必须覆盖真正发送给 Worker 的完整输入，包括角色补充要求和附件清单/摘录。
      // 摘要若在这些内容组装前计算，后续修改可能错误复用旧阶段结果。
      const inputDigest = stageInputDigest({
        phase, role, round: run.round, instructions: roleInstructions, contractDigest,
        attachments: attachmentsContext,
      });
      const inputContextDigest = stageInputContextDigest({
        phase, role, round: run.round,
        extraPrompt: extraPrompt ?? '', attachments: attachmentsContext,
      });
      const handoff = this.stageHandoff(execution, phase, role, instructions, meta.trigger ?? '');
      const unified = isUnifiedWorkflow(run.graphSnapshot);
      const workerRole = unified && role === 'frontend' ? 'unified' : role;
      const isWritableWorker = (phase === 'implementing' || phase === 'fixing') && role !== 'planner' && role !== 'reviewer';
      const routeId = binding.source === 'creaone'
        ? (binding.connectionId ? `${binding.connectionId}:${modelId}` : modelId)
        : `native:${modelId}`;
      const workerCwd = this.store.workspace(run.workspaceId).rootPath ?? '';
      let reuseExternalSessionId: string | undefined;
      let reuseReason = 'new_worker_session';
      if (isWritableWorker && phase === 'fixing' && !useWorktree) {
        const prevBinding = this.store.loadWorkerSessionBinding(run.id, workerRole);
        if (prevBinding && canReuseNativeSession(
          {
            role: prevBinding.role,
            harnessId: prevBinding.harnessId,
            modelSource: prevBinding.modelSource,
            modelId: prevBinding.modelId,
            connectionIdentity: prevBinding.routeId,
            permissionCap: prevBinding.permissionCap,
            cwd: prevBinding.cwd,
          },
          {
            role: workerRole,
            harnessId,
            modelSource: binding.source,
            modelId,
            connectionIdentity: routeId,
            permissionCap: '',
            cwd: workerCwd,
          },
        )) {
          reuseExternalSessionId = prevBinding.externalSessionId;
          reuseReason = 'compatible_rework_reuse';
        } else if (prevBinding) {
          reuseReason = 'incompatible_binding_handoff';
        }
      }
      const deliveryScopeKey = `worker:${run.id}:${workerRole}`;
      let workerDeliveryPlan: ReturnType<ContextDeliveryTracker['planDelivery']> | undefined;
      const workerDeliveryScope = isWritableWorker && this.options.contextDelivery
        ? {
            scopeKey: deliveryScopeKey,
            sessionId: run.sessionId,
            harnessId,
            externalSessionId: reuseExternalSessionId,
            requireExternalSessionMatch: true,
            routeId,
            permissionCap: '',
            cwd: workerCwd,
            compactionCursor: 0,
          }
        : undefined;
      const workerDeliveryBlocks = isWritableWorker && this.options.contextDelivery
        ? [
            { key: 'requirement', content: run.prompt },
            { key: 'plan_context', content: roleInstructions },
            ...(attachmentsContext.manifest || attachmentsContext.excerpts
              ? [{ key: 'attachments', content: [attachmentsContext.manifest, attachmentsContext.excerpts].filter(Boolean).join('\n\n') }]
              : []),
          ]
        : [];
      if (workerDeliveryScope && this.options.contextDelivery) {
        workerDeliveryPlan = this.options.contextDelivery.planDelivery(workerDeliveryScope, workerDeliveryBlocks);
      }
      // 仅在明确确认复用同一个有效的原生会话且未发生失效重建时才允许跳过已投递块；
      // 新建 Worker（无 reuseExternalSessionId）必须完整接收需求、指令与附件摘要。
      const canReuseDelivered = Boolean(reuseExternalSessionId && workerDeliveryPlan && !workerDeliveryPlan.rebuilt);
      // 返工尝试复用旧原生会话时，预备完整的回退交接前缀：一旦引擎原生会话失效新建线程，
      // 立即补齐原始用户需求、完整角色要求/规划上下文及附件清单与摘录，绝不丢失上下文。
      const workerResumeFallbackPrefix = canReuseDelivered
        ? [
            '[原实现会话续接失败，已新开 Worker 线程并自动补齐完整任务上下文]',
            '【原始用户需求】\n' + run.prompt,
            '【完整角色要求与规划上下文】\n' + roleInstructions,
            ...(attachmentsContext.manifest ? ['【附件清单】\n' + attachmentsContext.manifest] : []),
            ...(attachmentsContext.excerpts ? ['【附件摘录】\n' + attachmentsContext.excerpts] : []),
          ].join('\n\n')
        : undefined;
      // 需求、规划与角色要求（含角色补充）、附件分别按各自的投递确认决定是否重发，不以需求未变推断其余。
      const incremental = resolveIncrementalDelivery({
        canReuseDelivered, skippedKeys: workerDeliveryPlan?.skippedKeys ?? [], roleInstructions,
      });
      const composed = composeStagePrompt({
        tag: '[' + phase + '/' + workerRole + '/' + run.round + ']',
        requirement: incremental.requirementSkipped ? '（延续原实现会话中的任务需求）' : run.prompt,
        roleInstructions: incremental.roleInstructions,
        attachments: incremental.attachmentsSkipped ? { manifest: '', excerpts: '' } : attachmentsContext,
        footer: '编排文档与审测报告通过回复提交，禁止在工作区创建 .orchestrator/ 或保存流水线产物。',
      });
      const taskPrompt = composed.prompt;
      if (workerDeliveryPlan) {
        // 只确认线程实际看到的片段：被派单上限裁剪的块按可见文本记哈希，下一轮仍会重发。
        workerDeliveryPlan = recordVisibleFragments(workerDeliveryPlan, composed.visible, contextBlockDigest);
      }
      this.options.prefixDiagnostics?.recordContinuity({
        at: now(),
        logicalTaskId: `workflow:${run.id}`,
        sessionId: run.sessionId,
        role: workerRole,
        harnessId,
        ...(reuseExternalSessionId ? { externalSessionId: reuseExternalSessionId } : {}),
        action: reuseExternalSessionId
          ? 'resumed'
          : reuseReason === 'incompatible_binding_handoff'
            ? 'fallback_handoff'
            : 'created',
        reason: reuseReason,
        modelSource: binding.source,
        connectionIdentity: routeId,
        ...(workerDeliveryPlan ? {
          skippedContextBlocks: canReuseDelivered ? workerDeliveryPlan.skippedKeys.length : 0,
          deliveredContextBlocks: canReuseDelivered
            ? workerDeliveryPlan.toDeliver.length
            : (workerDeliveryPlan.skippedKeys.length + workerDeliveryPlan.toDeliver.length),
          savedContextBytes: canReuseDelivered ? workerDeliveryPlan.savedBytes : 0,
        } : {}),
      });
      this.updateStage(execution, stage.id, { handoff });
      let boundWorkerSessionId = reuseExternalSessionId;
      let workerResumeFallbackTriggered = false;
      task = this.orchestrator.dispatchTask({
        ...execution.context,
        budgetContext: {
          logicalTaskId: `workflow:${run.id}`,
          kind: 'workflow',
          sessionId: run.sessionId,
          runId: run.id,
          rootTurnId: run.turnId,
          turnId: run.turnId,
          stageId: stage.id,
          phase,
          attempt: execution.run.stages.filter(item => item.phase === phase && item.role === role).length,
          harnessId,
          modelSource: binding.source,
          providerName: binding.providerName,
          modelId,
        },
      }, {
        workerHarness: harnessId, role: workerRole,
        modelId, useWorktree, mode: phase === 'planning' || phase === 'reviewing' ? 'read_only' : 'workspace_write',
        ...(reasoning ? { reasoning } : {}),
        taskPrompt,
      }, {
        validationGrants: execution.validationGrants,
        modelBinding: binding,
        ...(reuseExternalSessionId ? { externalSessionId: reuseExternalSessionId } : {}),
        ...(workerResumeFallbackPrefix ? { resumeFallbackPrefix: workerResumeFallbackPrefix } : {}),
        ...(reuseExternalSessionId ? {
          onResumeFallback: () => {
            workerResumeFallbackTriggered = true;
            // 原会话已失效：立即清掉旧绑定与旧投递指纹，按新会话重建全量待提交计划。
            boundWorkerSessionId = undefined;
            this.store.deleteWorkerSessionBinding(run.id, workerRole);
            this.options.contextDelivery?.invalidateScope(deliveryScopeKey);
            if (workerDeliveryScope && workerDeliveryBlocks.length && this.options.contextDelivery) {
              workerDeliveryPlan = this.options.contextDelivery.planDelivery(
                { ...workerDeliveryScope, externalSessionId: undefined },
                workerDeliveryBlocks,
              );
            }
            this.options.prefixDiagnostics?.recordContinuity({
              at: now(),
              logicalTaskId: `workflow:${run.id}`,
              sessionId: run.sessionId,
              role: workerRole,
              harnessId,
              action: 'fallback_handoff',
              reason: 'worker_resume_failed',
              modelSource: binding.source,
              connectionIdentity: routeId,
              skippedContextBlocks: 0,
              deliveredContextBlocks: workerDeliveryBlocks.length,
              savedContextBytes: 0,
            });
          },
        } : {}),
        ...(isWritableWorker && !useWorktree ? {
          persistNativeSession: true,
          onExternalSessionBound: (extId: string) => {
            boundWorkerSessionId = extId;
            this.store.saveWorkerSessionBinding({
              runId: run.id,
              role: workerRole,
              harnessId,
              modelSource: binding.source,
              modelId,
              routeId,
              permissionCap: '',
              cwd: workerCwd,
              externalSessionId: extId,
            });
          },
        } : {}),
      });
      this.updateStage(execution, stage.id, { taskId: task.id });
      do {
        [task] = await this.orchestrator.waitTasks(execution.context, { taskIds: [task.id], timeoutMs: 120_000 });
      } while (task.status === 'queued' || task.status === 'running');
      if (task.status === 'completed' && workerDeliveryPlan && this.options.contextDelivery) {
        if (!workerResumeFallbackTriggered || boundWorkerSessionId) {
          this.options.contextDelivery.commitDelivery(workerDeliveryPlan, boundWorkerSessionId);
        } else {
          this.options.contextDelivery.invalidateScope(deliveryScopeKey);
        }
      }
      execution.controller.signal.throwIfAborted();
      this.assertStageCurrent(execution, stage.id);
      const implementationPhase = (role === 'frontend' || role === 'backend') && (phase === 'implementing' || phase === 'fixing');
      // 隔离工作树下的初次实现必须产生真实文件改动，只回文字/计划视为空产出（重试1次后仍空则失败、不进审测）；
      // 非隔离(串行)或返工阶段沿用原判定（无文字且无改动才算空产出），避免误伤“经核对无需改动”等场景。
      const strictImplement = phase === 'implementing' && useWorktree;
      // 任务本身失败（如超时、引擎报错）时先透出真实原因，不被下方的空产出提示盖住；重试提示也因此带上真实原因。
      if (task.status !== 'completed') {
        const routeProblem = this.modelBindingProblem(roleConfig, binding);
        if (routeProblem) throw new ModelRouteChangedError(routeProblem);
        throw new ApiError(50001,
          implementationRoleLabel(run, role) + '任务未完成：' + (task.errorMessage || task.status));
      }
      const missingWork = implementationPhase && task.files.length === 0 &&
        (strictImplement || !task.summary?.trim());
      if (missingWork) {
        const detail = formatStageFailureDetail(execution.run, stage.id) || previousToolFailure;
        throw new EmptyImplementationOutput(role, detail || '未产生任何文件改动（请实际修改工作区文件，不要只汇报）');
      }
      const stageFiles = task.files.map(({ filePath, additions, deletions, diffText }) => ({ filePath, additions, deletions, diffText }));
      const appliedDirectly = implementationPhase && !useWorktree;
      const noFilesToMerge = implementationPhase && useWorktree && stageFiles.length === 0;
      const fileFingerprints = appliedDirectly && stageFiles.length
        ? await captureFileFingerprints(this.store.workspace(execution.run.workspaceId).rootPath,
          stageFiles.map(file => file.filePath))
        : undefined;
      const completed: WorkflowStageRecord = {
        ...(execution.run.stages.find(item => item.id === stage.id) ?? stage),
        status: 'completed', summary: task.summary?.slice(0, 2000) ?? '',
        startedAt: task.startedAt ?? undefined, finishedAt: task.finishedAt ?? now(),
        files: stageFiles,
        ...((appliedDirectly || noFilesToMerge) && { changeApplied: true }),
        ...(fileFingerprints !== undefined && { fileFingerprints }),
      };
      completed.reuseEvidence = {
        version: 1,
        inputDigest,
        inputContextDigest,
        contractDigest,
        upstream,
        productDigest: stageProductDigest(completed),
        capturedAt: completed.finishedAt ?? now(),
      };
      this.updateStage(execution, stage.id, completed);
      return task;
    } catch (error) {
      const cancelled = execution.controller.signal.aborted || task?.status === 'cancelled';
      const isBudgetPaused = error instanceof BudgetExhaustedError || classifyDetailedErrorKind(error) === 'task_budget_exhausted';
      const finishedAt = now();
      const preservedFiles = task?.files?.length
        ? task.files.map(({ filePath, additions, deletions, diffText }) => ({ filePath, additions, deletions, diffText }))
        : undefined;
      const implementationPhase = (role === 'frontend' || role === 'backend') && (phase === 'implementing' || phase === 'fixing');
      const preservedFingerprints = preservedFiles?.length && implementationPhase && !useWorktree
        ? await captureFileFingerprints(
            this.store.workspace(execution.run.workspaceId).rootPath,
            preservedFiles.map(file => file.filePath),
          ).catch(() => undefined)
        : undefined;
      if (this.isStageCurrent(execution, stage.id)) this.updateStage(execution, stage.id, {
        status: cancelled ? 'cancelled' : 'failed', summary: cancelled ? '任务已中止' : apiError(error).message, finishedAt,
        ...(!cancelled ? { failureCategory: classifyWorkflowFailure(error, task?.errorMessage ?? undefined) } : {}),
        ...(preservedFiles?.length ? {
          files: preservedFiles,
          changeSource: isBudgetPaused ? 'paused' as const : cancelled ? 'cancelled' as const : 'failed' as const,
          ...(!useWorktree ? { changeApplied: true } : {}),
          ...(preservedFingerprints?.length ? { fileFingerprints: preservedFingerprints } : {}),
        } : {}),
        traces: execution.run.stages.find(item => item.id === stage.id)?.traces?.map(trace => trace.status === 'running'
          ? { ...trace, status: 'error', finishedAt, durationMs: Math.max(trace.durationMs, Date.parse(finishedAt) - Date.parse(trace.startedAt)) }
          : trace),
      });
      throw error;
    }
  }

  private async implement(execution: Execution, phase: 'implementing' | 'fixing', roles: ImplementationRole[],
    isolated: boolean, issues: WorkflowReviewIssue[] = [], skipApplied = false) {
    this.assertPlanApproved(execution.run);
    const groups = implementationGroups(execution.run.graphSnapshot, roles);
    for (const [index, group] of groups.entries()) {
      const run = execution.run;
      if (index > 0) {
        // 上游完成且工作树合并成功后，才允许下游基于新状态创建工作树。
        this.update(execution, { activeEdgeIds: edgeIds(run, 'normal',
          [roleNodeId(run, groups[index - 1][0])], [roleNodeId(run, group[0])]) });
      }
      const targets = skipApplied
        ? group.filter(role => !this.stageApplied(execution, phase, role, execution.run.round))
        : group;
      if (!targets.length) continue;
      const outcome = await this.implementGroup(execution, phase, targets, isolated, issues, index > 0 ? groups[index - 1][0] : undefined);
      if (outcome) return outcome;
      if (skipApplied) {
        const previouslyVerified = execution.verifiedAppliedStages;
        const currentVerified = await this.verifyAppliedStages(execution, isolated);
        execution.verifiedAppliedStages = currentVerified;
        for (const role of participants(execution.run.mode, execution.run.graphSnapshot)) {
          const wasVerified = execution.run.stages.some(stage =>
            (stage.phase === 'implementing' || stage.phase === 'fixing') &&
            stage.role === role && stage.round === execution.run.round &&
            previouslyVerified?.has(stage.id) && !currentVerified.has(stage.id));
          if (wasVerified) {
            this.noteRecoveryCheck(execution, {
              kind: phase === 'fixing' ? 'fix' : 'implement',
              label: (phase === 'fixing' ? `第 ${execution.run.round} 轮` : '') +
                implementationStageLabel(execution.run, role, phase),
              decision: 'rerun',
              detail: '上游阶段已重新执行，原产物依赖不再匹配，本阶段一并重跑',
            });
          }
        }
      }
    }
  }

  private stageApplied(execution: Execution, phase: WorkflowStageRecord['phase'], role: WorkflowStageRecord['role'], round: number) {
    return execution.run.stages.some(item => item.phase === phase && item.role === role &&
      item.round === round && item.status === 'completed' && !item.invalidatedAt &&
      item.reuseEvidence && execution.verifiedAppliedStages?.has(item.id));
  }

  private async implementGroup(execution: Execution, phase: 'implementing' | 'fixing', roles: ImplementationRole[],
    isolated: boolean, issues: WorkflowReviewIssue[], upstream?: ImplementationRole) {
    const run = execution.run;
    // 新一轮编码或返工尚未产生可合并的工作树，不能沿用上一轮的完成状态。
    this.update(execution, clearedMergeProgress);
    // 普通单角色失败最多自动重试 1 次后继续推进；模型路由变化属于整轮暂停，必须立即向上抛出。
    const retryHint = (error: unknown) => {
      const detail = error instanceof EmptyImplementationOutput ? error.detail : apiError(error).message;
      return error instanceof EmptyImplementationOutput
        ? '\n\n上次尝试未产出任何文件改动（' + detail + '）。本次【必须真正修改工作区文件】（直接写入/替换文件，不要只做分析或口头汇报）；禁止使用复合命令或绝对路径，请用工作区相对路径完成实现与验证后再汇报结果。'
        : '\n\n上次执行未成功（' + detail + '）。如遇超时或工具受限，请精简步骤、优先完成核心改动并汇报结果，避免长耗时操作。';
    };
    const dispatch = async (role: ImplementationRole) => {
      const unified = isUnifiedWorkflow(run.graphSnapshot);
      const scope = unified
        ? '根据实际需求在同一执行工作区内修改所需的前端、后端和联调文件；只改实际需要的一侧或两处，不强制生成无关技术栈文件'
        : role === 'frontend' ? '仅修改前端负责的文件' : '仅修改后端负责的文件';
      const assigned = issues.filter(issue => unresolved(issue) &&
        (unified || issue.owner === role || issue.owner === 'contract'));
      const dependency = upstream ? implementationRoleLabel(run, upstream) + '已完成，依赖已满足。' : '';
      const trigger = dependency + (phase === 'fixing'
        ? assigned.length ? '返工依据 · ' + assigned.map(issue => (issue.sourceTitle ? issue.sourceTitle + ' · ' : '') + issue.summary).join('、').slice(0, 300)
          : '手动重跑实现'
        : run.profileSnapshot.requirePlanApproval ? '规划已获批准，开始实现' : '已关闭人工确认，按规划实现');
      const findings = phase === 'fixing'
        ? '\n\n' + (formatReworkMinimalContext({
            issues: assigned,
            changedFiles: changedWorkspaceFiles(run, this.store.workspace(run.workspaceId).rootPath),
            // 与交付门禁同源：必需验证只认当前候选、当前审测前的最新结论，历史通过项不再逐条列出。
            validationEvidence: workflowValidationEvidence(run),
            validationResults: run.stages.flatMap(s => s.validationResults ?? []),
          }) || ('本轮分配给你的问题：\n' + JSON.stringify(assigned).slice(0, 10_000)))
        : '';
      const base = scope + '，遵守规格和接口契约。**必须使用文件写入/编辑工具真正修改工作区文件并落盘**，不要只回复计划或分析；若确实无需改动，请说明可核对的依据。' +
        '本轮若含多个子任务：**按复杂度分批**——简单、耗时小的小改动一次性做完，不必再拆；较大/耗时任务先完成并落盘一个“最小可用且可合并”的子集，剩余子任务在回复中逐条列明（下一轮继续），避免单个会话过长超时。完成必要的验证并汇报结果。\n\n' +
        this.rolePlanContext(run, role) + findings;
      let lastError: unknown;
      for (let attempt = 1; attempt <= 2; attempt++) {
        const hint = attempt === 1 ? '' : retryHint(lastError);
        try {
          return await this.stage(execution, phase, role, base + hint, isolated,
            lastError instanceof EmptyImplementationOutput ? lastError.detail : '',
            { trigger: attempt > 1 ? '上次实现失败，自动重试。' + trigger : trigger });
        } catch (error) {
          execution.controller.signal.throwIfAborted();
          if (error instanceof ModelRouteChangedError || error instanceof BudgetExhaustedError) throw error;
          const failureKind = classifyWorkflowFailure(error);
          // 预算耗尽、本地票据上限、余额不足、鉴权失败、模型不匹配、协议不兼容禁止自动重试。
          if (['budget_exhausted', 'insufficient_balance', 'auth', 'model_mismatch', 'protocol_incompatible', 'connection_missing', 'route_changed'].includes(failureKind)) {
            throw error;
          }
          // 若本阶段已观测到真实文件改动（可能已产生副作用），禁止盲目从头自动重试，保留证据交给核对/审测。
          const lastStage = [...execution.run.stages].reverse().find(item => item.phase === phase && item.role === role);
          if ((lastStage?.files?.length ?? 0) > 0) {
            throw error;
          }
          lastError = error;
          if (attempt >= 2) throw error;
          if (failureKind === 'rate_limited') {
            const waitMs = parseRetryAfterMs(error instanceof Error ? error.message : String(error), 15_000) ?? 1_500;
            if (waitMs > 0) await abortable(new Promise(resolve => setTimeout(resolve, waitMs)), execution.controller.signal);
          }
        }
      }
      throw lastError;
    };
    const failures: unknown[] = [];
    let succeeded = 0;
    let completedMergeTasks = 0;
    const tasks: AgentTaskRecord[] = [];
    if (!isolated) {
      // 顺序实现：某角色失败不阻断其余角色，交由审测/返工继续处理。
      for (const role of roles) {
        try {
          const task = await dispatch(role);
          if (task) { tasks.push(task); succeeded++; }
        } catch (error) {
          execution.controller.signal.throwIfAborted();
          if (error instanceof ModelRouteChangedError || error instanceof BudgetExhaustedError) throw error;
          failures.push(error);
        }
      }
    } else {
      // 并行实现：等待全部角色各自完成（含自动重试），不做「一个失败全部中止」，保留成功角色的工作树用于合并。
      const settled = await Promise.allSettled(roles.map(role => dispatch(role)));
      execution.controller.signal.throwIfAborted();
      const routeOrBudgetError = settled.find(
        (result): result is PromiseRejectedResult =>
          result.status === 'rejected' &&
          (result.reason instanceof ModelRouteChangedError || result.reason instanceof BudgetExhaustedError));
      if (routeOrBudgetError) throw routeOrBudgetError.reason;
      for (const result of settled) {
        if (result.status === 'fulfilled' && result.value) { tasks.push(result.value); succeeded++; }
        else if (result.status === 'rejected') failures.push(result.reason);
      }
      const mergeTasks = tasks.filter(task => task.worktreePath && task.files.length);
      completedMergeTasks = mergeTasks.length;
      if (mergeTasks.length) {
        const from = roles.filter(role => mergeTasks.some(task =>
          task.role === role ||
          (isUnifiedWorkflow(run.graphSnapshot) && role === 'frontend' && task.role === 'unified')
        )).map(role => roleNodeId(run, role));
        this.update(execution, {
          activeEdgeIds: edgeIds(run, 'normal', from, [controlNodeId(run, 'merge')]),
          mergeState: 'merging',
          mergeCompleted: 0,
          mergeTotal: mergeTasks.length,
          mergeStartedAt: now(),
          mergeFinishedAt: '',
        });
      }
      let mergedCount = 0;
      const mergedFiles: string[] = [];
      const mergedStageIds: string[] = [];
      for (const task of mergeTasks) {
        execution.controller.signal.throwIfAborted();
        let merged;
        try {
          merged = await this.orchestrator.mergeTask(run.sessionId, task.id);
        } catch (error) {
          execution.controller.signal.throwIfAborted();
          const problem = apiError(error);
          if (problem.code !== 40901) {
            this.update(execution, {
              mergeState: 'failed',
              mergeCompleted: mergedCount,
              mergeTotal: mergeTasks.length,
              mergeFinishedAt: now(),
            });
            throw problem;
          }
          this.update(execution, {
            mergeState: 'conflict',
            mergeCompleted: mergedCount,
            mergeTotal: mergeTasks.length,
            mergeFinishedAt: now(),
          });
          return { status: 'halted', haltReason: 'merge_conflict', errorMessage: problem.message } satisfies RunEnd;
        }
        mergedCount += 1;
        this.update(execution, {
          ...(merged.checkpointId && { checkpointIds: [...execution.run.checkpointIds, merged.checkpointId] }),
          mergeState: 'merging',
          mergeCompleted: mergedCount,
          mergeTotal: mergeTasks.length,
        });
        const stage = execution.run.stages.find(item => item.taskId === task.id);
        if (stage) {
          const fileFingerprints = await captureFileFingerprints(
            this.store.workspace(execution.run.workspaceId).rootPath, merged.mergedFiles);
          this.updateStage(execution, stage.id, refreshCompletedStageEvidence({
            ...stage, changeApplied: true, fileFingerprints,
          }));
          mergedStageIds.push(stage.id);
          mergedFiles.push(...merged.mergedFiles);
        }
      }
      if (mergeTasks.length) {
        this.update(execution, {
          mergeState: 'completed',
          mergeCompleted: mergeTasks.length,
          mergeTotal: mergeTasks.length,
          mergeFinishedAt: now(),
        });
        // 前后端分开跑时，单个 Worktree 的验证并不等于合并后的交付版本：
        // 多个 Worktree 一起合入后，必需验证必须在合并候选上重新执行。
        const requiredActions = execution.run.planApproval?.validationActions ?? [];
        if (!isUnifiedWorkflow(execution.run.graphSnapshot) &&
            requiredActions.length > 0 && mergedFiles.length && mergedStageIds.length) {
          const reapproval = await this.revalidateMergedCandidate(execution, mergedFiles, mergedStageIds);
          if (reapproval) return reapproval;
        }
      }
    }
    if (succeeded > 0 && completedMergeTasks === 0) {
      // 未启用隔离时不创建 Worktree，编码结果直接留在工作区。
      this.update(execution, { mergeState: 'completed', mergeCompleted: 0, mergeTotal: 0 });
    }
    // 所有参与角色均未成功产出时，直接以首个错误判定失败，避免「实现全失败却被审测放行」而误报完成。
    if (succeeded === 0 && failures.length > 0) throw failures[0];
  }

  /**
   * 在合并后的交付候选上重新执行必需验证。前后端分开的工作树合并后，
   * 单个工作树里的通过结果不能代表合并结果，必须在真实合并内容上复验。
   * 结果绑定到执行时整个工作区的内容摘要（与 Worker 路径同一口径），不只是本次合并的文件：
   * 测试依赖的输入可能在合并文件之外，通过后又改动任何未被忽略的文件都会被判为过期。
   * 命令执行期间工作区有变化时（可能是它自己写出的构建产物，也可能是复验期间有人改了文件，两者无法区分），
   * 按变化后的内容再执行一次并以这一次为准；连续两次都在变化则保留结果，由交付门禁判为过期。
   * 复验沿用审批时冻结的验证快照：命令或配置在审批后变化、或恢复后拿不到快照时，
   * 暂停并要求重新审批，不用当前配置偷偷放大授权。
   */
  private async revalidateMergedCandidate(
    execution: Execution, changedFiles: string[], stageIds: string[],
  ): Promise<RunEnd | undefined> {
    const run = execution.run;
    const actions = [...new Set(run.planApproval?.validationActions ?? [])]
      .sort((left, right) => validationActionOrder(left) - validationActionOrder(right));
    if (!actions.length) return undefined;
    const rootPath = this.store.workspace(run.workspaceId).rootPath;
    if (!rootPath) return undefined;
    const grants = execution.validationGrants ?? [];
    const freshConfig = () => this.store.getWorkspaceProjectActions(run.workspaceId);
    const currentDigest = (actionId: ProjectActionId) => isNpmProjectAction(actionId)
      ? npmProjectActionContext(actionId, rootPath)?.configurationDigest
      : validationGrantConfigDigest(freshConfig());
    const driftReason = (actionId: ProjectActionId) => isNpmProjectAction(actionId)
      ? 'package.json 脚本或本机 Node/npm 已变化' : 'Maven 或 JDK 配置已变化';
    const reapproval = (actionId: ProjectActionId, reason: string): RunEnd => ({
      status: 'halted', haltReason: 'review_not_passed',
      errorMessage: `必需验证「${validationActionLabels[actionId]}」的授权在审批后不再有效（${reason}），` +
        '合并复验需要重新审批验证动作后再交付。',
    });
    const uniqueFiles = [...new Set(changedFiles)];
    // 测试依赖的输入不限于合并文件：优先记录整个工作区；工作区超出扫描上限时退回只核对合并改动文件，并如实标注范围。
    const captureContent = async (): Promise<{
      digest?: string; scope?: WorkflowValidationResult['contentScope']; reason?: string;
    }> => {
      const whole = await captureWorkspaceFingerprint(rootPath);
      if (whole.fingerprint) return { digest: whole.fingerprint.digest, scope: 'workspace' };
      const scoped = await captureChangedFileFingerprint(rootPath, uniqueFiles);
      return scoped.fingerprint
        ? { digest: scoped.fingerprint.digest, scope: 'changed-files', reason: whole.reason }
        : { reason: whole.reason + '；' + scoped.reason };
    };
    const results: WorkflowValidationResult[] = [];
    for (const actionId of actions) {
      execution.controller.signal.throwIfAborted();
      const grant = grants.find(item => item.actionId === actionId);
      // 每条命令启动前逐条核对审批快照：快照缺失（如恢复后）或已变化都不能执行。
      if (!grant || grant.unavailableReason || !grant.command || !grant.configurationDigest) {
        return reapproval(actionId, '未找到审批时冻结的验证快照');
      }
      const expected = grant.configurationDigest;
      if (currentDigest(actionId) !== expected) return reapproval(actionId, driftReason(actionId));
      // 交给执行器在真正启动前再核对一次，覆盖前一项耗时较长期间发生的配置变化。
      let drifted = false;
      const isCurrent = () => {
        if (currentDigest(actionId) !== expected) {
          drifted = true;
          return false;
        }
        return true;
      };
      let content = await captureContent();
      execution.controller.signal.throwIfAborted();
      let rerun = false;
      let output!: Awaited<ReturnType<typeof executeProjectAction>>;
      for (let attempt = 0; attempt < 2; attempt++) {
        output = await executeProjectAction(
          actionId, freshConfig(), rootPath, execution.controller.signal, this.options.projectActionExecutor, isCurrent);
        execution.controller.signal.throwIfAborted();
        // 启动前配置被改（含执行器在执行中途发现的变化）也暂停，不把新配置当结果。
        if (drifted || currentDigest(actionId) !== expected) return reapproval(actionId, driftReason(actionId));
        if (output.status !== 'passed' || attempt > 0) break;
        const after = await captureContent();
        execution.controller.signal.throwIfAborted();
        if (!content.digest || !after.digest || after.scope !== content.scope || after.digest === content.digest) break;
        content = after;
        rerun = true;
      }
      const notes = [
        ...(rerun ? ['命令执行期间工作区内容有变化，已按变化后的内容重新执行'] : []),
        ...(content.scope === 'changed-files'
          ? ['工作区无法整体核对（' + content.reason + '），内容核对只覆盖本次合并的文件'] : []),
      ];
      results.push({
        actionId, status: output.status,
        summary: output.summary + (notes.length ? '；' + notes.join('；') : ''),
        exitCode: output.exitCode ?? null,
        ...(output.commandPreview ? { commandPreview: output.commandPreview } : {}),
        ...(output.testStats ? { testStats: output.testStats } : {}),
        ...(content.digest ? { testedContentDigest: content.digest } : {}),
        ...(content.scope ? { contentScope: content.scope } : {}),
        executedAt: output.executedAt, recordedAt: now(),
      });
    }
    const finalContent = await captureContent();
    // 收尾摘要只与同一范围的结果对应：范围不同的摘要无从比较，留空后由交付门禁按未记录处理。
    if (finalContent.digest) {
      for (const result of results) {
        if (result.contentScope === finalContent.scope) result.finalContentDigest = finalContent.digest;
      }
    }
    // 合并候选上的结果才是交付依据：先移除本轮这些动作在单工作树里的旧结果，
    // 否则“工作树通过 + 合并失败”会被并列记录，无法明确交付判定。
    const revalidated = new Set(actions);
    for (const stageId of stageIds) {
      const stage = execution.run.stages.find(item => item.id === stageId);
      const existing = stage?.validationResults;
      if (!existing?.length) continue;
      const remaining = existing.filter(item => !revalidated.has(item.actionId));
      if (remaining.length !== existing.length) this.updateStage(execution, stageId, { validationResults: remaining });
    }
    const target = [...stageIds].reverse()
      .map(id => execution.run.stages.find(stage => stage.id === id))
      .find((stage): stage is WorkflowStageRecord => Boolean(stage));
    if (!target) return undefined;
    const existing = target.validationResults ?? [];
    this.updateStage(execution, target.id, {
      validationResults: [...existing, ...results].slice(-24),
    });
    return undefined;
  }

  private planContext(run: WorkflowRun) {
    return run.specMd || run.tasksMd ? '规格书：\n' + run.specMd + '\n\n任务拆解：\n' + run.tasksMd : '';
  }

  /** 切分规划产物并写回运行；未识别出「任务拆解」时在规划阶段摘要上显式告警，避免把空任务清单静默传给实现阶段。 */
  private applyPlan(execution: Execution, task: AgentTaskRecord) {
    const plan = parsePlan(task.summary!);
    const stageIndex = execution.run.stages.findIndex(item => item.taskId === task.id);
    const warningIndex = plan.tasksMd ? -1 : stageIndex;
    const changed = planDigest({ ...execution.run, ...plan }) !== planDigest(execution.run);
    const changedAt = now();
    const nextPlanVersion = changed ? (execution.run.planVersion ?? 0) + 1 : execution.run.planVersion ?? 0;
    const nextContractDigest = workflowContractDigest({
      ...execution.run, ...plan, planVersion: nextPlanVersion,
    });
    const stages = execution.run.stages.map((stage, at) => {
      let next = at === stageIndex ? refreshCompletedStageEvidence({
          ...stage,
          ...(at === warningIndex && {
            summary: planSplitWarning + (stage.summary ? '\n' + stage.summary : ''),
          }),
        }) : stage;
      if (at === stageIndex && next.reuseEvidence) {
        next = {
          ...next,
          reuseEvidence: { ...next.reuseEvidence, contractDigest: nextContractDigest },
        };
      }
      if (changed && next.phase !== 'planning' && next.status === 'completed' && !next.invalidatedAt) {
        next = {
          ...next,
          invalidatedAt: changedAt,
          invalidatedReason: '规划与接口契约已更新，旧实现和验证结果需要重新确认',
          invalidatedByRound: execution.run.round,
        };
      }
      return next;
    });
    if (!changed) {
      if (stageIndex >= 0) this.update(execution, { stages });
      return false;
    }
    const archivedAt = now();
    const archived = execution.run.reviews.map(review => ({
      ...review,
      attempt: (execution.run.reviewAttempts ?? []).filter(item => item.round === review.round).length + 1,
      archivedAt,
      reason: '规划已更新，旧审测结论作废',
    }));
    this.update(execution, {
      ...plan,
      ...clearedMergeProgress,
      planVersion: nextPlanVersion,
      planApproval: null,
      finalReportMd: '',
      ...(archived.length && {
        reviews: [],
        reviewAttempts: [...(execution.run.reviewAttempts ?? []), ...archived].slice(-60),
      }),
      stages,
    });
    return true;
  }

  // 将专项结果与综合审测合为一轮。任一节点未完成都不产生可交付的审测记录。
  private async reviewReuseState(execution: Execution, review?: WorkflowReviewRound): Promise<ReviewReuseState> {
    if (!review?.workspaceFingerprint || review.workspaceVerification?.status === 'changed' ||
        review.workspaceVerification?.status === 'unverified') return 'unverified';
    if (!await this.reviewHasReusableEvidence(execution.run, review)) return 'unverified';
    const rootPath = this.store.workspace(execution.run.workspaceId).rootPath;
    const scope = review.workspaceVerification?.scope ?? 'workspace';
    if (scope === 'none') return 'unverified';
    const current = await captureReviewWorkspaceSnapshot(
      rootPath,
      changedWorkspaceFiles(execution.run, rootPath),
      scope,
    );
    if (!current.fingerprint) return 'unverified';
    return workspaceFingerprintsEqual(current.fingerprint, review.workspaceFingerprint) ? 'unchanged' : 'changed';
  }

  private async reviewHasReusableEvidence(
    run: WorkflowRun,
    review: WorkflowReviewRound,
    requireCurrentUpstream = true,
  ) {
    const reviewerId = roleNodeId(run, 'reviewer') ?? 'reviewer';
    const expectedNodes = [...reviewChecks(run.graphSnapshot).map(check => check.id), reviewerId];
    for (const nodeId of expectedNodes) {
      const stage = [...run.stages].reverse().find(item =>
        item.phase === 'reviewing' && item.round === review.round && item.status === 'completed' &&
        (item.nodeId === nodeId || (!item.nodeId && nodeId === reviewerId)));
      if (!await this.reviewStageEvidenceVerified(run, stage, requireCurrentUpstream)) return false;
    }
    return true;
  }

  private async currentReviewForRecovery(execution: Execution, review: WorkflowReviewRound) {
    const state = await this.reviewReuseState(execution, review);
    if (state === 'unchanged') {
      this.noteRecoveryCheck(execution, {
        kind: 'review',
        label: '第 ' + review.round + ' 轮审测',
        decision: 'reused',
        detail: '审测后的工作区摘要未变，复用已保存结论',
      });
      return review;
    }
    this.noteRecoveryCheck(execution, {
      kind: 'review',
      label: '第 ' + review.round + ' 轮审测',
      decision: 'rerun',
      detail: reviewRerunDetail(state),
    });
    const staleIndex = execution.run.reviews.findLastIndex(item => item.round === review.round);
    if (staleIndex >= 0) {
      this.update(execution, {
        reviews: execution.run.reviews.filter((_, index) => index !== staleIndex)
      });
    }
    return this.reviewRound(execution, review.round, {
      rerunReason: reviewRerunReason(state),
    });
  }

  private async reviewRound(execution: Execution, round: number, options: {
    manual?: boolean;
    resume?: boolean;
    replaceExisting?: boolean;
    rerunReason?: string;
  } = {}): Promise<WorkflowReviewRound> {
    const { manual = false, resume = false, replaceExisting = false, rerunReason } = options;
    const run = execution.run;
    const rootPath = this.store.workspace(run.workspaceId).rootPath;
    const checks = reviewChecks(run.graphSnapshot);
    const reviewerId = roleNodeId(run, 'reviewer');
    const implemented = run.stages.some(stage => stage.phase === 'implementing' || stage.phase === 'fixing');
    let from = implemented ? controlNodeId(run, 'merge') : undefined;
    const requiredRoleNotice = unresolvedRequiredRoles(run);
    const requiredRoleContext = requiredRoleNotice.length
      ? '\n\n以下必要实现角色最近一次执行未完成。你必须核对当前工作区并逐项在 roleReviews 中给出结论；' +
        '只有确认当前成果已无需该角色变更，才可填 no_change_required 并说明具体依据，否则填 change_required：\n' +
        requiredRoleNotice.map(item => '- ' + implementationRoleLabel(run, item.role) + '：' + item.summary.slice(0, 500)).join('\n')
      : '';
    const unifiedImplementation = isUnifiedWorkflow(run.graphSnapshot);
    const ownershipInstructions = unifiedImplementation
      ? '按实际根因填写 owner（frontend、backend 或 contract）用于说明问题落在页面、服务或契约；本模板的所有非契约问题都会交给唯一统一实现 Worker 返工。contract 仍表示规格本身存在无法由单端裁决的矛盾。'
      : '按实际责任分配问题：若规格书已明确契约而某端未按规格落实、漏接或实现有误，必须归责给未落实方（frontend 或 backend）以触发自动返工；仅当规格书本身存在前后端契约矛盾、或双方对未约定契约产生冲突且无法由单端自行裁决时，才使用 contract（将触发人工熔断）。';
    const reviewInstructions =
        '只读审查当前工作区代码与测试，核对用户需求和规格。先用 git status / git diff 或 rg 聚焦本次改动文件，避免通读全仓无关模块，快速收敛并输出 JSON。' +
        ownershipInstructions +
        '最后输出 JSON 对象，包含 passed（布尔值）、summary 和 issues（数组）。每个问题包含 id、severity（blocker、major 或 minor；blocker 表示阻塞交付）、owner（frontend、backend 或 contract）、impact（style、behavior、contract 或 unknown）、summary，以及可选的 file、line（问题所在行号）、evidence（引用能证明问题真实存在的代码、日志或测试输出片段，不要转述）和 suggestion。只改视觉样式且接口不变时填 style；会影响运行时行为或接口消费时填 behavior；会改变接口字段、协议、错误码或兼容约束时填 contract。' +
        '若存在未完成的必要角色，还必须输出 roleReviews 数组，每项包含 role、decision（change_required 或 no_change_required）和 reason。' +
        requiredRoleContext + '\n\n' +
        this.reviewerEvidenceContext(execution.run) + '\n\n' +
        this.rolePlanContext(execution.run, 'reviewer');
    for (let attempt = 1; attempt <= 2; attempt++) {
      const changedFiles = changedWorkspaceFiles(execution.run, rootPath);
      const attemptReviewInstructions = reviewInstructions + reviewScopeHint(changedFiles);
      const startingSnapshot = await captureReviewWorkspaceSnapshot(rootPath, changedFiles);
      const startingFingerprint = startingSnapshot.fingerprint;
      if (!startingFingerprint || startingSnapshot.scope === 'none') {
        throw new ReviewWorkspaceChangedError(
          '无法确认审测开始时工作区是否稳定，已暂停交付：' + (startingSnapshot.reason ?? '工作区无法核验') +
          '。请缩小工作区规模或修复读取权限后重新审测');
      }
      const reports: WorkflowReviewRound[] = [];
      const attemptResults = new Map<string, WorkflowReviewRound>();
      const attemptStageIds: string[] = [];
      from = implemented ? controlNodeId(run, 'merge') : undefined;
      const automaticTrigger = attempt === 2
        ? '自动重试 · 审测期间工作区发生变化，重新只读检查' : undefined;
      for (let index = 0; index < checks.length + 1; index++) {
        const check = checks[index];
        const nodeId = check?.id ?? reviewerId;
        const title = check?.title ?? '综合审测';
        this.update(execution, { status: 'reviewing', currentPhase: 'reviewing', round, loopTriggered: false,
          activeEdgeIds: edgeIds(run, 'normal', [from], [nodeId]) });
        const previousStage = resume && !replaceExisting && attempt === 1
          ? [...execution.run.stages].reverse().find(item =>
            item.phase === 'reviewing' && item.round === round && item.role === 'reviewer' && item.status === 'completed' &&
            (item.nodeId === nodeId || (!item.nodeId && nodeId === reviewerId))) : undefined;
        const previousScope = previousStage?.reviewWorkspaceVerification?.scope ??
          (previousStage?.reviewWorkspaceFingerprint ? 'workspace' : 'none');
        const stageWorkspaceCurrent = previousScope === startingSnapshot.scope &&
          workspaceFingerprintsEqual(startingFingerprint, previousStage?.reviewWorkspaceFingerprint);
        const stageEvidenceCurrent = await this.reviewStageEvidenceVerified(execution.run, previousStage);
        const missingWorkspaceProof = previousStage &&
          (!previousStage.reviewWorkspaceFingerprint || !startingFingerprint || !stageEvidenceCurrent);
        const changedWorkspace = previousStage && previousStage.reviewWorkspaceFingerprint && startingFingerprint && !stageWorkspaceCurrent;
        const trigger = automaticTrigger ? automaticTrigger + ' · ' + title
          : rerunReason ?? (missingWorkspaceProof ? reviewRerunReason('unverified')
            : changedWorkspace ? reviewRerunReason('changed')
              : manual ? '手动重跑审测 · ' : resume && reports.length ? '恢复审测 · 已完成 ' + reports.length + ' 项'
                : reports.length ? checks[reports.length - 1].title + ' 已提交结果'
                  : manual || !implemented ? '直接审查当前工作区' : run.stages.at(-1)?.phase === 'fixing' ? '返工后复查工作区' : '实现阶段已结束，开始只读检查');
        let saved: WorkflowStageReviewResult | undefined = previousStage?.reviewResult &&
          stageWorkspaceCurrent && stageEvidenceCurrent
          ? {
              passed: previousStage.reviewResult.passed,
              summary: previousStage.reviewResult.summary,
              issues: previousStage.reviewResult.issues
            }
          : undefined;
        if (!saved && previousStage && !check && stageWorkspaceCurrent && stageEvidenceCurrent) {
          const parsed = reviewJson(previousStage.output ?? previousStage.summary ?? '');
          if (parsed) saved = { passed: parsed.passed, summary: parsed.summary, issues: parsed.issues };
        }
        if (resume && !replaceExisting && attempt === 1) {
          const label = '第 ' + round + ' 轮 · ' + title;
          if (saved) {
            this.noteRecoveryCheck(execution, {
              kind: 'review',
              label,
              decision: 'reused',
              detail: '工作区摘要未变，复用已完成结论',
            });
          } else if (previousStage) {
            this.noteRecoveryCheck(execution, {
              kind: 'review',
              label,
              decision: 'rerun',
              detail: missingWorkspaceProof ? reviewRerunDetail('unverified')
                : changedWorkspace ? reviewRerunDetail('changed') : '已保存结论不可复用，重新只读审测',
            });
          } else {
            this.noteRecoveryCheck(execution, {
              kind: 'review',
              label,
              decision: 'rerun',
              detail: '审测尚未完成，继续执行只读检查',
            });
          }
        }
        if (saved) {
          attemptStageIds.push(previousStage!.id);
          reports.push({ ...saved, round, finishedAt: previousStage?.finishedAt ?? now() });
          from = nodeId;
          continue;
        }
        const instructions = (check ? '只读专项审查【' + title + '】。只针对以下要求报告问题，禁止修改工作区。\n' +
          check.prompt + '\n\n' : '') + attemptReviewInstructions;
        let task;
        try {
          task = await this.runReadOnlyStageWithRetry(execution, 'reviewing', 'reviewer', instructions,
            '审测代理未输出审测结果', invalidReviewHint, { nodeId, trigger });
        } catch (error) {
          if (check) throw new ApiError(50001, title + '未完成：' + apiError(error).message);
          throw error;
        }
        const result = parseReview(task.summary!, execution.run);
        const missingRoleReview = unresolvedRequiredRoles(execution.run).some(item =>
          !(result.roleReviews ?? []).some(decision => decision.role === item.role && decision.decision === 'no_change_required' &&
            decision.reason.trim()));
        if (missingRoleReview) {
          result.passed = false;
          result.summary = '【未完成的必要角色尚无明确复核结论】' + result.summary;
        }
        const stage = execution.run.stages.findLast(item => item.taskId === task.id)!;
        if (checks.length) {
          result.passed = result.passed && !result.issues.some(unresolved);
          result.issues = result.issues.map((issue, index) => ({ ...issue, sourceNodeId: nodeId, sourceTitle: title,
            id: nodeId + '/' + index + '/' + issue.id }));
          result.summary = '【' + title + ' · ' + (result.passed ? '通过' : '未通过') + '】' + result.summary;
        }
        attemptStageIds.push(stage.id);
        attemptResults.set(stage.id, result);
        from = nodeId;
        reports.push(result);
      }
      const endingSnapshot = await captureReviewWorkspaceSnapshot(rootPath, changedFiles, startingSnapshot.scope);
      const verification = workspaceVerification(startingSnapshot, endingSnapshot);
      if (verification.status === 'unverified') {
        const detail = '本轮结论作废：无法确认审测期间工作区是否保持稳定，已暂停交付；' +
          (verification.reason ?? '请等工作区可读取后重新审测') + '。';
        this.invalidateReviewAttempt(execution, attemptStageIds, detail);
        const reviewsWithoutInvalidRound = execution.run.reviews.filter(item => item.round !== round);
        if (reviewsWithoutInvalidRound.length !== execution.run.reviews.length) {
          this.update(execution, { reviews: reviewsWithoutInvalidRound });
        }
        throw new ReviewWorkspaceChangedError(detail);
      }
      if (verification.status === 'changed') {
        const detail = attempt === 1
          ? '本轮结论作废：审测期间工作区发生变化，已保留当前文件并自动重新只读检查。'
          : '本轮结论作废：审测期间工作区再次发生变化，已暂停交付；请完成编辑后重新审测。';
        this.invalidateReviewAttempt(execution, attemptStageIds, detail);
        const reviewsWithoutInvalidRound = execution.run.reviews.filter(item => item.round !== round);
        if (reviewsWithoutInvalidRound.length !== execution.run.reviews.length) {
          this.update(execution, { reviews: reviewsWithoutInvalidRound });
        }
        if (attempt === 1) continue;
        throw new ReviewWorkspaceChangedError();
      }
      const workspaceFingerprint = endingSnapshot.fingerprint;
      const stages = execution.run.stages.map(stage => {
        const result = attemptResults.get(stage.id);
        if (!result) return stage;
        return refreshCompletedStageEvidence({
          ...stage,
          reviewPassed: checks.length ? result.passed : result.passed && !result.issues.some(unresolved),
          summary: result.summary.slice(0, 2000),
          reviewResult: { passed: result.passed, summary: result.summary, issues: result.issues },
          reviewWorkspaceFingerprint: startingFingerprint,
          reviewWorkspaceVerification: verification,
        });
      });
      if (attemptResults.size) this.update(execution, { stages });
      const combinedReview: WorkflowReviewRound = checks.length ? {
        round, planVersion: execution.run.planVersion ?? 0,
        passed: reports.every(item => item.passed), summary: reports.map(item => item.summary).join('\n'),
        issues: reports.flatMap(item => item.issues),
        roleReviews: reports.flatMap(item => item.roleReviews ?? []),
        workspaceFingerprint, workspaceVerification: verification, finishedAt: now(),
      } : { ...reports[0], workspaceFingerprint, workspaceVerification: verification };
      const review = enforceRequiredRoleReview(execution.run, combinedReview);
      const existing = replaceExisting ? execution.run.reviews.findLast(item => item.round === round) : undefined;
      const archived = existing ? {
        ...existing,
        attempt: (execution.run.reviewAttempts ?? []).filter(item => item.round === round).length + 1,
        archivedAt: now(), reason: rerunReason ?? '手动重跑审测，以新尝试替代旧结论',
      } satisfies WorkflowReviewAttempt : undefined;
      const reviews = existing
        ? [...execution.run.reviews.filter(item => item.round !== round), review]
        : [...execution.run.reviews, review];
      this.update(execution, {
        reviews, round,
        ...(archived && { reviewAttempts: [...(execution.run.reviewAttempts ?? []), archived].slice(-60) }),
      });
      return review;
    }
    throw new ApiError(50001, '审测期间工作区持续变化，无法生成可交付结论');
  }

  private invalidateReviewAttempt(execution: Execution, stageIds: string[], detail: string) {
    execution.reviewInvalidated = true;
    const targets = new Set(stageIds);
    if (!targets.size) return;
    this.update(execution, {
      stages: execution.run.stages.map(stage => {
        if (!targets.has(stage.id)) return stage;
        const summary = [stage.summary.trim(), detail].filter(Boolean).join('\n\n').slice(0, 2400);
        return {
          ...stage,
          reviewPassed: false,
          reviewInvalidated: true,
          invalidatedAt: now(),
          invalidatedReason: detail,
          reviewResult: undefined,
          reviewWorkspaceFingerprint: undefined,
          reviewWorkspaceVerification: undefined,
          summary
        };
      })
    });
  }

  /**
   * 只让本轮责任端以及受契约/依赖影响的下游旧结果失效。未受影响的角色继续保留，
   * 同轮尚未完成的返工不在此处作废，断点恢复仍可按同一份证据跳过已落盘分支。
   */
  private invalidateReworkInputs(
    execution: Execution,
    roles: ImplementationRole[],
    issues: WorkflowReviewIssue[],
    reworkRound: number,
  ) {
    const affected = new Set<ImplementationRole>(roles);
    if (!affected.size) return [];
    const invalidatedAt = now();
    const reason = '定向返工使旧输入失效：' + issues.filter(unresolved).slice(0, 4)
      .map(issue => issue.summary.replace(/\s+/gu, ' ').trim()).join('；').slice(0, 420);
    const invalidated: string[] = [];
    const stages = execution.run.stages.map(stage => {
      if (!affected.has(stage.role as ImplementationRole) ||
          (stage.phase !== 'implementing' && stage.phase !== 'fixing') ||
          stage.status !== 'completed' || stage.invalidatedAt || stage.round >= reworkRound) return stage;
      invalidated.push(stage.id);
      return {
        ...stage,
        invalidatedAt,
        invalidatedReason: reason || '该阶段被新的上游结果或契约版本替代',
        invalidatedByRound: reworkRound,
      };
    });
    if (invalidated.length) this.update(execution, { stages });
    return invalidated;
  }

  /**
   * 执行只读阶段并在空输出或输出不可用时带纠偏提示自动重试 1 次，仍失败则标记阶段失败并抛出诊断信息。
   * invalidOutput：输出非空但不可用（如审测 JSON 无效）时返回诊断信息；这类失败只原地重试，不计入实现返工轮次。
   */
  private async runReadOnlyStageWithRetry(
    execution: Execution,
    phase: 'planning' | 'reviewing',
    role: 'planner' | 'reviewer',
    baseInstructions: string,
    emptyLabel: string,
    invalidOutput?: (summary: string) => string | undefined,
    meta: Pick<WorkflowStageRecord, 'nodeId' | 'trigger'> = {},
  ) {
    let instructions = baseInstructions;
    for (let attempt = 1; attempt <= 2; attempt++) {
      let task;
      try {
        task = await this.stage(execution, phase, role, instructions, false, '', { ...meta,
          trigger: attempt > 1 ? '上次执行失败或输出无效，自动重试' : meta.trigger });
      } catch (error) {
        if (error instanceof BudgetExhaustedError || error instanceof ModelRouteChangedError) throw error;
        const failureKind = classifyWorkflowFailure(error);
        if (['budget_exhausted', 'insufficient_balance', 'auth', 'model_mismatch', 'protocol_incompatible', 'connection_missing', 'route_changed'].includes(failureKind)) {
          throw error;
        }
        // 审测/规划阶段遇超时等临时异常最多重试 1 次；真实 429 尊重 Retry-After。
        if (attempt === 2 || execution.controller.signal.aborted) throw error;
        if (failureKind === 'rate_limited') {
          const waitMs = parseRetryAfterMs(error instanceof Error ? error.message : String(error), 15_000) ?? 1_500;
          if (waitMs > 0) await abortable(new Promise(resolve => setTimeout(resolve, waitMs)), execution.controller.signal);
        }
        instructions = baseInstructions +
          '\n\n注意：上次执行未成功（' + apiError(error).message + '，如超时/被中止）。请精简步骤，优先基于已有信息尽快给出结论并输出完整结果。';
        continue;
      }
      const summary = task.summary?.trim() ?? '';
      const invalid = summary ? invalidOutput?.(summary) : undefined;
      if (summary && !invalid) return task;
      const stageId = execution.run.stages.findLast(item => item.taskId === task.id)?.id;
      const detail = stageId ? formatStageFailureDetail(execution.run, stageId) : '';
      const message = invalid ?? (detail ? emptyLabel + '（' + detail + '）' : emptyLabel);
      if (stageId) this.updateStage(execution, stageId, { status: 'failed', summary: message });
      if (attempt === 2 || execution.controller.signal.aborted) {
        throw new ApiError(50001, message);
      }
      instructions = baseInstructions + (invalid
        ? '\n\n注意：上次输出不可用（' + invalid + '）。以下是上次输出的开头，请据此严格按要求的格式重新输出，不要输出格式以外的内容：\n' +
          summary.slice(0, 12_000)
        : '\n\n注意：上次尝试未产出有效回复内容' + (detail ? '（' + detail + '）' : '') +
          '。本次严禁再次调用被拒命令或包含 ;、&&、||、重定向的复合命令；请仅使用 read_file 或单条简单工作区内只读命令（或基于已有信息）完成分析并务必输出完整结果。');
    }
    throw new ApiError(50001, emptyLabel);
  }

  private async planningPhase(execution: Execution, reuseExistingPlan: boolean): Promise<RunEnd | undefined> {
    const { mode, profileSnapshot: profile, workspaceId } = execution.run;
    if (mode === 'review_only') return undefined;
    const workspace = this.store.workspace(workspaceId);
    let feedback: string | undefined;
    let hasPlan = reuseExistingPlan && await this.planReuseVerified(execution.run);
    const overview = workspaceDirectoryOverview(workspace.rootPath);
    const scopeHint = mode === 'frontend_only'
      ? '当前执行模式：仅前端（重点规划前端改造与对现有后端接口的复用，不涉及大规模后端重构）。'
      : mode === 'backend_only'
        ? '当前执行模式：仅后端（重点规划后端实现与接口契约）。'
        : '当前执行模式：前后端全栈。';
    while (true) {
      if (!hasPlan) {
        const baseInstructions =
          (overview ? '工作区目录概览：\n' + overview + '\n\n' : '') +
          scopeHint + '\n' +
          '只读检查工作区，制定可实施的架构、接口契约、职责边界与验收方案。' +
          '在文档中引用文件时，文件引用和修改目标优先使用相对于工作区根目录的相对路径。' +
          '仅聚焦与需求直接相关的模块，先用 rg 定位关键文件与行号，按需分段读取核心片段，避免通读全仓无关文件；' +
          '拿到足够上下文后（通常 8~15 次读取内）立即收敛并' + planFormat + '。' +
          '任务拆解请**按复杂度决定粒度**：简单/小改动（预计很快即可完成）合并为同一任务，**不要过度拆分**；仅对耗时大、跨多个模块或需独立验证的任务再细分，并为每个任务标注负责端(frontend/backend)、涉及文件与验收点。' +
          (feedback === undefined ? '' : '\n\n请修订上次方案。用户反馈：\n' + feedback + '\n\n' + this.planContext(execution.run));
        const task = await this.runReadOnlyStageWithRetry(execution, 'planning', 'planner', baseInstructions, '规划代理未输出规格书', undefined,
          { trigger: feedback === undefined ? '根据任务需求制定方案' : '人工确认时要求修改方案' });
        this.applyPlan(execution, task);
        hasPlan = true;
      }
      if (!profile.requirePlanApproval) break;
      const gate = Promise.withResolvers<InternalApprovalDecision | undefined>();
      execution.approval = gate;
      this.update(execution, { status: 'awaiting_approval', currentPhase: 'awaiting_approval', loopTriggered: false,
        approvalWaitStartedAt: now(), approvalWaitFinishedAt: '',
        activeEdgeIds: edgeIds(execution.run, 'normal', [roleNodeId(execution.run, 'planner')], [controlNodeId(execution.run, 'gate')]) });
      this.noteRecoveryCheck(execution, {
        kind: 'approval',
        label: '规划确认',
        decision: 'approval',
        detail: '运行时退出使原批准失效，恢复后重新进入确认门禁',
      });
      const cancelled = Promise.withResolvers<undefined>();
      const onAbort = () => cancelled.resolve(undefined);
      execution.controller.signal.addEventListener('abort', onAbort, { once: true });
      if (execution.controller.signal.aborted) onAbort();
      let decision: InternalApprovalDecision | undefined;
      try {
        decision = await Promise.race([gate.promise, cancelled.promise.then(() => undefined)]);
      } finally {
        execution.controller.signal.removeEventListener('abort', onAbort);
      }
      execution.approval = undefined;
      if (!execution.run.approvalWaitFinishedAt) {
        this.update(execution, { approvalWaitFinishedAt: now() });
      }
      execution.controller.signal.throwIfAborted();
      if (decision?.decision === 'model_route_changed') {
        return { status: 'halted', haltReason: 'model_route_changed', errorMessage: decision.message };
      }
      if (decision?.decision === 'reject') return { status: 'halted', haltReason: 'user_rejected' };
      if (decision?.decision === 'approve') break;
      if (remainingRevisions(execution.run) === 0) return { status: 'halted', haltReason: 'revision_limit' };
      feedback = decision?.feedback ?? '';
      hasPlan = false;
    }
    const run = execution.run;
    this.update(execution, { ...clearedMergeProgress, status: 'implementing', currentPhase: 'implementing', loopTriggered: false,
      activeEdgeIds: edgeIds(run, 'normal', [controlNodeId(run, 'gate')],
        implementationGroups(run.graphSnapshot, participants(mode, run.graphSnapshot))[0].map(role => roleNodeId(run, role))) });
    return undefined;
  }

  private async verifyAppliedStages(execution: Execution, isolated: boolean) {
    const applied = new Set<string>();
    const rootPath = this.store.workspace(execution.run.workspaceId).rootPath;
    for (const stage of execution.run.stages) {
      if ((stage.phase !== 'implementing' && stage.phase !== 'fixing') || stage.status !== 'completed') continue;
      if (await this.stageReuseVerified(execution, stage, rootPath, isolated)) applied.add(stage.id);
    }
    return applied;
  }

  private async resumePhases(execution: Execution, interruptedPhase: string): Promise<RunEnd> {
    const { mode, profileSnapshot: profile, workspaceId } = execution.run;
    const workspace = this.store.workspace(workspaceId);
    const isolated = profile.useWorktreeForParallel && workspace.kind === 'coding' && Boolean(detectGitRepo(workspace.rootPath));
    execution.verifiedAppliedStages = await this.verifyAppliedStages(execution, isolated);
    if (mode !== 'review_only') {
      const hasPlan = await this.planReuseVerified(execution.run);
      if (interruptedPhase === 'planning' || interruptedPhase === 'awaiting_approval' || !hasPlan) {
        this.noteRecoveryCheck(execution, {
          kind: 'plan',
          label: hasPlan ? '规划产物' : '规划生成',
          decision: hasPlan ? 'reused' : 'rerun',
          detail: hasPlan ? '已保存规格书与任务拆解，沿用原规划' : '上次尚未保存规划产物，重新生成规格书与任务拆解',
        });
      }
      if (interruptedPhase === 'planning' || interruptedPhase === 'awaiting_approval') {
        const planned = await this.planningPhase(execution, true);
        if (planned) return planned;
      } else if (!hasPlan) {
        const planned = await this.planningPhase(execution, false);
        if (planned) return planned;
      }
      const initialRoles = participants(mode, execution.run.graphSnapshot);
      const alreadyImplemented = initialRoles.every(role => this.stageApplied(execution, 'implementing', role, 0));
      const resumeInitialImplementation = interruptedPhase === 'planning' || interruptedPhase === 'awaiting_approval' ||
        interruptedPhase === 'implementing';
      if (resumeInitialImplementation) {
        for (const role of initialRoles) {
          const reused = this.stageApplied(execution, 'implementing', role, 0);
          this.noteRecoveryCheck(execution, {
            kind: 'implement',
            label: implementationStageLabel(execution.run, role, 'implementing'),
            decision: reused ? 'reused' : 'rerun',
            detail: reused ? '文件摘要一致，跳过已完成实现' : '实现未完成、文件已变化或无法确认，重新执行',
          });
        }
      }
      if (resumeInitialImplementation && !alreadyImplemented) {
        const run = execution.run;
        this.update(execution, { ...clearedMergeProgress, status: 'implementing', currentPhase: 'implementing', loopTriggered: false,
          activeEdgeIds: edgeIds(run, 'normal', [controlNodeId(run, 'gate')],
            implementationGroups(run.graphSnapshot, initialRoles)[0].map(role => roleNodeId(run, role))) });
        const outcome = await this.implement(execution, 'implementing', initialRoles, isolated, [], true);
        if (outcome) return outcome;
      }
    }
    return this.resumeReviewLoop(execution, interruptedPhase, isolated);
  }

  private noteRecoveryFixChecks(execution: Execution, roles: ImplementationRole[], round: number) {
    for (const role of roles) {
      const reused = this.stageApplied(execution, 'fixing', role, round);
      this.noteRecoveryCheck(execution, {
        kind: 'fix',
        label: '第 ' + round + ' 轮' + implementationStageLabel(execution.run, role, 'fixing'),
        decision: reused ? 'reused' : 'rerun',
        detail: reused ? '文件摘要一致，跳过已完成返工' : '返工未完成、文件已变化或无法确认，重新执行',
      });
    }
  }

  private async resumeReviewLoop(execution: Execution, interruptedPhase: string, isolated: boolean): Promise<RunEnd> {
    const graph = execution.run.graphSnapshot;
    const maxRounds = execution.run.maxRounds;
    let nextRound = 1;
    if (interruptedPhase === 'fixing') {
      const saved = execution.run.reviews.at(-1);
      if (!saved) return { status: 'failed', errorMessage: '中断记录缺少返工依据，无法继续' };
      // 返工已经修改工作区时，待返工审测的工作区摘要必然与审测当时不同。
      // 这里只核验旧结论是否属于当前契约与当前审测节点，证据有效就保留问题清单；
      // 不能把这个正常变化误判成审测失效，否则恢复后会重新审测当前半成品并丢掉待修项。
      const evidenceCurrent = await this.reviewHasReusableEvidence(execution.run, saved, false);
      const last = evidenceCurrent ? saved : await this.currentReviewForRecovery(execution, saved);
      if (evidenceCurrent) {
        this.noteRecoveryCheck(execution, {
          kind: 'review',
          label: '第 ' + saved.round + ' 轮返工依据',
          decision: 'reused',
          detail: '契约与审测证据一致，沿用问题清单并继续核对已完成的返工分支',
        });
      }
      const previous = execution.run.reviews.find(item => item.round === last.round - 1);
      const decision = reviewDecision(execution.run, last, previous);
      if (decision.end) return decision.end;
      if (decision.roles.length) {
        this.noteRecoveryFixChecks(execution, decision.roles, last.round);
        this.invalidateReworkInputs(execution, decision.roles, last.issues, last.round);
        const run = execution.run;
        const targets = implementationGroups(graph, decision.roles)[0].map(role => roleNodeId(run, role));
        this.update(execution, { ...clearedMergeProgress, status: 'fixing', currentPhase: 'fixing', loopTriggered: true,
          activeEdgeIds: edgeIds(run, 'loop', [roleNodeId(run, 'reviewer')], targets) });
        const outcome = await this.implement(execution, 'fixing', decision.roles, isolated, last.issues, true);
        if (outcome) return outcome;
      }
      nextRound = last.round + 1;
    } else if (interruptedPhase === 'reviewing') {
      nextRound = Math.max(1, execution.run.round || execution.run.reviews.length + 1);
    } else {
      const saved = execution.run.reviews.at(-1);
      if (saved) {
        const last = await this.currentReviewForRecovery(execution, saved);
        const previous = execution.run.reviews.find(item => item.round === last.round - 1);
        const decision = reviewDecision(execution.run, last, previous);
        if (decision.end) return decision.end;
        if (decision.roles.length) this.noteRecoveryFixChecks(execution, decision.roles, last.round);
        if (decision.roles.length && !decision.roles.every(role => this.stageApplied(execution, 'fixing', role, last.round))) {
          const run = execution.run;
          this.invalidateReworkInputs(execution, decision.roles, last.issues, last.round);
          const targets = implementationGroups(graph, decision.roles)[0].map(role => roleNodeId(run, role));
          this.update(execution, { ...clearedMergeProgress, status: 'fixing', currentPhase: 'fixing', loopTriggered: true,
            activeEdgeIds: edgeIds(run, 'loop', [roleNodeId(run, 'reviewer')], targets) });
          const outcome = await this.implement(execution, 'fixing', decision.roles, isolated, last.issues, true);
          if (outcome) return outcome;
        }
        nextRound = last.round + 1;
      }
    }

    for (let round = nextRound; round <= maxRounds; round++) {
      const existing = execution.run.reviews.findLast(review => review.round === round);
      let review: WorkflowReviewRound;
      if (existing) {
        review = await this.currentReviewForRecovery(execution, existing);
      } else {
        review = await this.reviewRound(execution, round, { resume: true });
      }
      const previous = execution.run.reviews.find(item => item.round === round - 1);
      const decision = reviewDecision(execution.run, review, previous);
      if (decision.end) return decision.end;
      if (decision.roles.length) {
        const run = execution.run;
        this.invalidateReworkInputs(execution, decision.roles, review.issues, round);
        const targets = implementationGroups(graph, decision.roles)[0].map(role => roleNodeId(run, role));
        this.update(execution, { ...clearedMergeProgress, status: 'fixing', currentPhase: 'fixing', loopTriggered: true,
          activeEdgeIds: edgeIds(run, 'loop', [roleNodeId(run, 'reviewer')], targets) });
        const outcome = await this.implement(execution, 'fixing', decision.roles, isolated, review.issues, true);
        if (outcome) return outcome;
      }
    }
    return { status: 'halted', haltReason: 'max_rounds_exceeded' };
  }

  private async runPhases(execution: Execution): Promise<RunEnd> {
    const { mode, profileSnapshot: profile, maxRounds, workspaceId } = execution.run;
    const workspace = this.store.workspace(workspaceId);
    const isolated = profile.useWorktreeForParallel && workspace.kind === 'coding' && Boolean(detectGitRepo(workspace.rootPath));
    if (mode !== 'review_only') {
      const planned = await this.planningPhase(execution, false);
      if (planned) return planned;
      const outcome = await this.implement(execution, 'implementing', participants(mode, execution.run.graphSnapshot), isolated);
      if (outcome) return outcome;
    }
    const graph = execution.run.graphSnapshot;
    for (let round = 1; round <= maxRounds; round++) {
      const run = execution.run;
      const previous = execution.run.reviews.at(-1);
      const review = await this.reviewRound(execution, round);
      const decision = reviewDecision(execution.run, review, previous);
      if (decision.end) return decision.end;
      const roles = decision.roles;
      if (roles.length) {
        this.invalidateReworkInputs(execution, roles, review.issues, round);
        const targets = implementationGroups(graph, roles)[0].map(role => roleNodeId(run, role));
        this.update(execution, { ...clearedMergeProgress, status: 'fixing', currentPhase: 'fixing', loopTriggered: true,
          activeEdgeIds: edgeIds(run, 'loop', [roleNodeId(run, 'reviewer')], targets) });
        const outcome = await this.implement(execution, 'fixing', roles, isolated, review.issues);
        if (outcome) return outcome;
      }
    }
    return { status: 'halted', haltReason: 'max_rounds_exceeded' };
  }

  private async execute(execution: Execution) {
    let outcome: RunEnd;
    try {
      outcome = await this.runPhases(execution);
    } catch (error) {
      outcome = failedRunEnd(error, execution.controller.signal.aborted);
    }
    await this.finishExecution(execution, outcome);
  }

  private async resumeExecution(execution: Execution) {
    const interruptedPhase = execution.resumingPhase ?? execution.run.currentPhase;
    execution.resumingPhase = undefined;
    let outcome: RunEnd;
    try {
      outcome = await this.resumePhases(execution, interruptedPhase);
    } catch (error) {
      outcome = failedRunEnd(error, execution.controller.signal.aborted);
    }
    await this.finishExecution(execution, outcome);
  }

  private async finishExecution(execution: Execution, initialOutcome: RunEnd) {
    const { sessionId, turnId } = execution.run;
    let outcome = initialOutcome;
    let committedStatus: WorkflowRunStatus | undefined;
    try {
      if (outcome.status !== 'completed' || execution.controller.signal.aborted) {
        try {
          await this.orchestrator.abortSessionTasks(sessionId, turnId);
          const disposable = this.store.agentTasks(sessionId).filter(task => task.parentTurnId === turnId &&
            task.worktreePath && task.status !== 'merged' && !this.orchestrator.isTaskAwaitingWorkerExit(task.id));
          const results = await Promise.allSettled(disposable.map(async task => this.orchestrator.discardTask(sessionId, task.id)));
          if (results.some(result => result.status === 'rejected')) throw new Error('工作树清理失败');
        } catch {
          outcome.errorMessage = [outcome.errorMessage, '部分工作树清理失败'].filter(Boolean).join('；');
        }
      }
      if (execution.controller.signal.aborted) outcome = { status: 'cancelled', errorMessage: outcome.errorMessage };
      const { status, haltReason = null, errorMessage = null } = outcome;
      const haltMessage = haltReason === 'max_rounds_exceeded' && errorMessage ? errorMessage : haltReason && haltMessages[haltReason];
      const report = [
        '## 终审报告',
        status === 'completed' ? '流水线完成，审测通过。' : haltMessage ? haltMessage
          : status === 'cancelled' ? '流水线已中止。' : '流水线执行失败。',
        errorMessage === haltMessage ? null : errorMessage,
        ...(haltReason === 'review_workspace_changed' ? [] : [execution.run.reviews.at(-1)?.summary]),
        ...(execution.run.checkpointIds.length ? ['检查点：' + execution.run.checkpointIds.join('、')] : []),
      ].filter(Boolean).join('\n\n');
      this.clearExecution(execution);
      const run = execution.run;
      const recoveryRecords = this.closeRecoveryRecord(execution, status);
      const committed = this.commitTerminalReport(execution, {
        status, currentPhase: status, haltReason, errorMessage, finalReportMd: report, loopTriggered: false,
        activeEdgeIds: status === 'completed'
          ? edgeIds(run, 'normal', [roleNodeId(run, 'reviewer')], [controlNodeId(run, 'delivery')]) : [],
        ...(recoveryRecords && { recoveryRecords }),
      });
      // 终态与待投递记录在同一事务中成功提交后，队列才可据此推进。
      committedStatus = committed.status;
    } finally {
      this.cleanupExecutionTimers(execution);
      this.options.island?.clearWorkflowGate(execution.run.id);
      this.clearExecution(execution);
      if (execution.slot) this.releaseSlot(sessionId, execution.slot);
      // 终态事务失败时不能把内存中的成功结果交给队列，暂停后续任务并保留原记录供恢复核对。
      this.options.onSettled?.(sessionId, committedStatus ?? 'failed');
    }
  }

  exportMarkdown(id: string) {
    const run = this.store.workflowRun(id);
    return { filename: 'workflow-' + run.id + '.md', markdown: workflowMarkdown(run) };
  }
}
