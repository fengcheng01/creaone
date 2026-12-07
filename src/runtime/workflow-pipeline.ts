import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { NATIVE_HARNESS } from '../shared/contract.ts';
import type {
  AgentTaskRecord, HarnessId, OrchestrationPreflightInput, OrchestrationPreflightResult, OrchestrationPreflightRole,
  OrchestrationProfile, OrchestrationRoleId, Publish, WorkflowApproveInput, WorkflowHaltReason, WorkflowReviewIssue,
  WorkflowReviewRound, WorkflowRun, WorkflowRunMode, WorkflowStageRecord, WorkflowStartInput,
} from '../shared/contract.ts';
import { ApiError, apiError } from '../shared/errors.ts';
import { mapOrchestrationRoles, orchestrationRoleNames, orchestrationRoles } from '../shared/orchestration-profile.ts';
import type { Store, WorkflowRunPatch } from '../storage/db.ts';
import { detectGitRepo } from '../storage/git-checkpoints.ts';
import type { HarnessRegistry } from './harnesses/registry.ts';
import type { OrchestratorContext, OrchestratorEngine } from './orchestrator.ts';

export { DEFAULT_ORCHESTRATION_PROFILE, ORCHESTRATION_PRESETS } from '../shared/orchestration-profile.ts';

type ImplementationRole = 'frontend' | 'backend';
const implementationRoles: Record<WorkflowRunMode, ImplementationRole[]> = {
  full: ['frontend', 'backend'], frontend_only: ['frontend'], backend_only: ['backend'], review_only: ['frontend', 'backend'],
};

function participatingRoles(mode: WorkflowRunMode): OrchestrationRoleId[] {
  return mode === 'review_only' ? ['reviewer', ...implementationRoles[mode]] : ['planner', ...implementationRoles[mode], 'reviewer'];
}

const haltMessages: Record<WorkflowHaltReason, string> = {
  contract_conflict: '审测发现重大接口契约冲突',
  repeated_error: '连续两轮出现相同的主要问题',
  max_rounds_exceeded: '已达到审测轮次上限',
  merge_conflict: '合并工作树时发生冲突或错误',
  user_rejected: '用户拒绝了实施计划',
};

const now = () => new Date().toISOString();
const unresolved = (issue: WorkflowReviewIssue) => issue.severity !== 'minor';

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

function parsePlan(output: string) {
  const spec = /^#{1,6}\s+(?:\d+[.、]\s*)?(?:架构规格(?:书)?|规格说明|规格书|(?:spec(?:ification)?))(?:[：:].*)?\s*$/imu.exec(output);
  const tasks = /^#{1,6}\s+(?:\d+[.、]\s*)?(?:实施任务|任务拆解|任务清单|任务分解|(?:tasks?))(?:[：:].*)?\s*$/imu.exec(output);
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
    owner: z.enum(['frontend', 'backend', 'contract']), file: z.string().optional(),
    summary: z.string().trim().min(1), suggestion: z.string().optional(),
  })),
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

function parseReview(output: string, run: WorkflowRun): WorkflowReviewRound {
  const parsed = reviewJson(output) ?? {
    passed: false, summary: '审测输出格式无效',
    issues: [{
      id: 'invalid-review-output', severity: 'blocker', owner: run.mode === 'frontend_only' ? 'frontend' : 'backend',
      summary: '未找到有效的审测 JSON 结果', suggestion: '核对实现与测试，下一轮审测时按指定格式输出 JSON。',
    } satisfies WorkflowReviewIssue],
  };
  return { ...parsed, round: run.round, rawOutput: output, finishedAt: now() };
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
      (issue.file ? issue.file + ' · ' : '') + issue.summary + (issue.suggestion ? '。建议：' + issue.suggestion : '')),
  ].join('\n');
}

type RunEnd = { status: 'completed' | 'halted' | 'failed' | 'cancelled'; haltReason?: WorkflowHaltReason; errorMessage?: string };
type Execution = {
  run: WorkflowRun;
  context: OrchestratorContext;
  controller: AbortController;
  approval?: PromiseWithResolvers<WorkflowApproveInput | undefined>;
  done: PromiseWithResolvers<void>;
};

interface Options {
  store: Store;
  registry: HarnessRegistry;
  orchestrator: OrchestratorEngine;
  publish: Publish;
  assertSessionIdle(sessionId: string): void;
}

export class WorkflowPipelineEngine {
  private readonly options: Options;
  private readonly active = new Map<string, Execution>();
  private closed = false;

  constructor(options: Options) { this.options = options; }

  private get store() { return this.options.store; }
  private get orchestrator() { return this.options.orchestrator; }

  hasActiveRun(sessionId: string) { return this.active.has(sessionId); }
  activeTurnId(sessionId: string) { return this.active.get(sessionId)?.run.turnId; }
  isTurnActive(sessionId: string, turnId: string) {
    const execution = this.active.get(sessionId);
    return execution?.run.turnId === turnId && !execution.controller.signal.aborted;
  }

  usesHarness(id: HarnessId) {
    return [...this.active.values()].some(({ run }) =>
      participatingRoles(run.mode).some(role => run.profileSnapshot.roles[role].harnessId === id));
  }

  private async probe(id: HarnessId) {
    const { registry } = this.options;
    try {
      const info = await registry.probe(id, true);
      if (registry.has(id)) return { ...info, defaultModel: info.defaultModel || info.models?.find(model => model.isDefault)?.id || '' };
    } catch {
      if (registry.has(id)) return { name: registry.get(id).name, defaultModel: '', available: false,
        authenticated: false, reason: '引擎探测失败，请检查设置' };
    }
    return { name: id, defaultModel: '', available: false, authenticated: false, reason: '引擎未注册' };
  }

  private async resolveProfile(profile: OrchestrationProfile, mode: WorkflowRunMode): Promise<OrchestrationPreflightResult> {
    const ids = [...new Set(orchestrationRoles.map(role => profile.roles[role].harnessId))];
    const probes = new Map(await Promise.all(ids.map(async id => [id, await this.probe(id)] as const)));
    const resolvedRoles = mapOrchestrationRoles<OrchestrationPreflightRole>(role => {
      const { harnessId, modelId } = profile.roles[role];
      const info = probes.get(harnessId)!;
      const available = info.available && this.options.registry.has(harnessId);
      const authenticated = available && info.authenticated;
      const reason = available && authenticated ? null : info.reason || (available ? '引擎尚未认证' : '引擎不可用');
      return { role, harnessId, modelId: modelId || info.defaultModel, name: info.name, available, authenticated, reason };
    });
    const missing = participatingRoles(mode).flatMap(role => {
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
      return { ...saved, harnessId, modelId: override?.modelId ?? (harnessId === saved.harnessId ? saved.modelId : '') };
    }) };
  }

  preflight(input: OrchestrationPreflightInput) {
    return this.resolveProfile(this.configuredProfile(input), input.mode ?? 'full');
  }

  private assertIdle(sessionId: string) {
    this.store.session(sessionId);
    if (this.closed || this.hasActiveRun(sessionId)) throw new ApiError(40301, '该会话已有活跃流水线或运行时正在关闭');
    this.options.assertSessionIdle(sessionId);
  }

  async start(sessionId: string, input: WorkflowStartInput) {
    this.assertIdle(sessionId);
    const mode = input.mode ?? 'full';
    const profileSnapshot = this.configuredProfile(input);
    const { resolvedRoles, missing } = await this.resolveProfile(profileSnapshot, mode);
    this.assertIdle(sessionId);
    if (missing.length && !input.fallbackUnavailableToNative) {
      throw new ApiError(40001, '以下角色的引擎不可用：' + missing.map(role =>
        orchestrationRoleNames[role.role] + '（' + role.role + '，' + role.name + '）：' + role.reason).join('；'));
    }
    for (const role of orchestrationRoles) profileSnapshot.roles[role].modelId = resolvedRoles[role].modelId;
    if (missing.length) {
      const native = await this.probe(NATIVE_HARNESS);
      this.assertIdle(sessionId);
      if (!native.available || !native.authenticated) {
        throw new ApiError(40001, 'CreaOne 内置引擎无法用于回退：' + (native.reason || '请检查内置引擎设置'));
      }
      for (const { role } of missing) {
        profileSnapshot.roles[role] = { ...profileSnapshot.roles[role], harnessId: NATIVE_HARNESS, modelId: native.defaultModel };
      }
    }
    for (const role of participatingRoles(mode)) {
      if (!this.options.registry.has(profileSnapshot.roles[role].harnessId)) {
        throw new ApiError(40001, orchestrationRoleNames[role] + '引擎已被移除，请重新预检');
      }
    }
    const controller = new AbortController();
    const status = mode === 'review_only' ? 'reviewing' : 'planning';
    const turnId = randomUUID();
    const { workspaceId } = this.store.session(sessionId);
    const run = this.store.createWorkflowRun({
      sessionId, workspaceId, turnId, mode, prompt: input.prompt, status, currentPhase: status,
      maxRounds: profileSnapshot.maxReviewRounds, profileSnapshot,
    });
    const context = { sessionId, turnId, masterHarness: NATIVE_HARNESS, depth: 0, signal: controller.signal };
    const execution = { run, context, controller, done: Promise.withResolvers<void>() };
    this.active.set(sessionId, execution);
    this.publish(run);
    queueMicrotask(() => {
      void this.execute(execution).then(execution.done.resolve, execution.done.reject);
      void execution.done.promise.catch(() => {});
    });
    return run;
  }

  private publish(run: WorkflowRun) {
    this.options.publish('workflow_updated', { sessionId: run.sessionId, turnId: run.turnId, run });
  }

  private update(execution: Execution, patch: WorkflowRunPatch) {
    execution.run = this.store.updateWorkflowRun(execution.run.id, patch);
    this.publish(execution.run);
    return execution.run;
  }

  async approve(id: string, input: WorkflowApproveInput) {
    const run = this.store.workflowRun(id);
    const execution = this.active.get(run.sessionId);
    const approval = execution?.approval;
    if (run.status !== 'awaiting_approval' || execution?.run.id !== id || !approval || execution.controller.signal.aborted) {
      throw new ApiError(40301, '此流水线当前不在等待审批');
    }
    execution.approval = undefined;
    const status = input.decision === 'revise' ? 'planning' : 'implementing';
    if (input.decision !== 'reject') this.update(execution, { status, currentPhase: status });
    approval.resolve(input);
    if (input.decision === 'reject') await execution.done.promise;
    return execution.run;
  }

  async abort(id: string) {
    const run = this.store.workflowRun(id);
    const execution = this.active.get(run.sessionId);
    if (execution?.run.id !== id) return { aborted: false, run };
    const aborted = !execution.controller.signal.aborted;
    await this.stop(execution);
    return { aborted, run: this.store.workflowRun(id) };
  }

  async abortSessionRuns(sessionId: string) {
    const execution = this.active.get(sessionId);
    if (execution) await this.stop(execution);
  }

  async close() {
    this.closed = true;
    await Promise.allSettled([...this.active.values()].map(execution => this.stop(execution)));
  }

  private stop(execution: Execution) {
    execution.controller.abort();
    execution.approval?.resolve(undefined);
    return execution.done.promise;
  }

  private updateStage(execution: Execution, id: string, patch: Partial<WorkflowStageRecord>) {
    this.update(execution, { stages: execution.run.stages.map(stage => stage.id === id ? { ...stage, ...patch } : stage) });
  }

  taskRunning(task: AgentTaskRecord) {
    const execution = this.active.get(task.sessionId);
    if (execution?.run.turnId !== task.parentTurnId) return;
    const stage = execution.run.stages.find(item => item.taskId === task.id);
    if (stage?.status === 'queued') this.updateStage(execution, stage.id, { status: 'running', startedAt: task.startedAt ?? now() });
  }

  private async stage(execution: Execution, phase: WorkflowStageRecord['phase'], role: OrchestrationRoleId,
    instructions: string, useWorktree = false) {
    execution.controller.signal.throwIfAborted();
    const run = execution.run;
    const { harnessId, modelId, extraPrompt } = run.profileSnapshot.roles[role];
    const stage: WorkflowStageRecord = {
      id: randomUUID(), phase, role, round: run.round, harnessId, modelId, status: 'queued', summary: '',
    };
    this.update(execution, { stages: [...run.stages, stage] });
    let task: AgentTaskRecord | undefined;
    try {
      task = this.orchestrator.dispatchTask(execution.context, {
        workerHarness: harnessId, role,
        modelId, useWorktree, mode: phase === 'planning' || phase === 'reviewing' ? 'read_only' : 'workspace_write',
        taskPrompt: '[' + phase + '/' + role + '/' + run.round + ']\n' +
          '用户需求：\n' + run.prompt + '\n\n' + instructions + (extraPrompt ? '\n\n角色补充要求：\n' + extraPrompt : '') +
          '\n\n编排文档与审测报告通过回复提交，禁止在工作区创建 .orchestrator/ 或保存流水线产物。',
      });
      this.updateStage(execution, stage.id, { taskId: task.id });
      do {
        [task] = await this.orchestrator.waitTasks(execution.context, { taskIds: [task.id], timeoutMs: 120_000 });
      } while (task.status === 'queued' || task.status === 'running');
      execution.controller.signal.throwIfAborted();
      if (task.status !== 'completed') throw new ApiError(50001,
        orchestrationRoleNames[role] + '任务未完成：' + (task.errorMessage || task.status));
      this.updateStage(execution, stage.id, {
        status: 'completed', summary: task.summary?.slice(0, 2000) ?? '',
        startedAt: task.startedAt ?? undefined, finishedAt: task.finishedAt ?? now(),
      });
      return task;
    } catch (error) {
      const cancelled = execution.controller.signal.aborted || task?.status === 'cancelled';
      this.updateStage(execution, stage.id, {
        status: cancelled ? 'cancelled' : 'failed', summary: cancelled ? '任务已中止' : apiError(error).message, finishedAt: now(),
      });
      throw error;
    }
  }

  private async implement(execution: Execution, phase: 'implementing' | 'fixing', roles: ImplementationRole[],
    isolated: boolean, issues: WorkflowReviewIssue[] = []) {
    const run = execution.run;
    const dispatch = (role: ImplementationRole) => {
      const scope = role === 'frontend' ? '仅修改前端负责的文件' : '仅修改后端负责的文件';
      const findings = phase === 'fixing'
        ? '\n\n本轮分配给你的问题：\n' + JSON.stringify(issues.filter(issue => issue.owner === role || issue.owner === 'contract')).slice(0, 10_000)
        : '';
      return this.stage(execution, phase, role, scope + '，遵守规格和接口契约。完成必要的验证并汇报结果。\n\n' +
        this.planContext(run) + findings, isolated);
    };
    if (!isolated) {
      for (const role of roles) await dispatch(role);
      return;
    }
    const pending = roles.map(dispatch);
    let tasks: AgentTaskRecord[];
    try {
      tasks = await Promise.all(pending);
    } catch (error) {
      await this.orchestrator.abortSessionTasks(run.sessionId, run.turnId);
      await Promise.allSettled(pending);
      throw error;
    }
    for (const task of tasks) {
      execution.controller.signal.throwIfAborted();
      if (!task.worktreePath || !task.files.length) continue;
      let merged;
      try {
        merged = await this.orchestrator.mergeTask(run.sessionId, task.id);
      } catch (error) {
        return { status: 'halted', haltReason: 'merge_conflict', errorMessage: apiError(error).message } satisfies RunEnd;
      }
      if (merged.checkpointId) this.update(execution, { checkpointIds: [...execution.run.checkpointIds, merged.checkpointId] });
    }
  }

  private planContext(run: WorkflowRun) {
    return run.specMd || run.tasksMd ? '规格书：\n' + run.specMd + '\n\n任务拆解：\n' + run.tasksMd : '';
  }

  private async runPhases(execution: Execution): Promise<RunEnd> {
    const { mode, profileSnapshot: profile, maxRounds, workspaceId } = execution.run;
    const workspace = this.store.workspace(workspaceId);
    const isolated = profile.useWorktreeForParallel && workspace.kind === 'coding' && Boolean(detectGitRepo(workspace.rootPath));
    if (mode !== 'review_only') {
      let feedback: string | undefined;
      while (true) {
        const task = await this.stage(execution, 'planning', 'planner',
          '只读检查工作区，制定可实施的架构、接口契约、职责边界与验收方案。输出 Markdown，以「# 规格书」和「# 任务拆解」为一级标题。' +
          (feedback === undefined ? '' : '\n\n请修订上次方案。用户反馈：\n' + feedback + '\n\n' + this.planContext(execution.run)));
        if (!task.summary) throw new ApiError(50001, '规划代理未输出规格书');
        this.update(execution, parsePlan(task.summary));
        if (!profile.requirePlanApproval) break;
        const gate = Promise.withResolvers<WorkflowApproveInput | undefined>();
        execution.approval = gate;
        this.update(execution, { status: 'awaiting_approval', currentPhase: 'awaiting_approval' });
        const decision = await gate.promise;
        execution.approval = undefined;
        execution.controller.signal.throwIfAborted();
        if (decision?.decision === 'reject') return { status: 'halted', haltReason: 'user_rejected' };
        if (decision?.decision === 'approve') break;
        feedback = decision?.feedback ?? '';
      }
      if (execution.run.status !== 'implementing') this.update(execution, { status: 'implementing', currentPhase: 'implementing' });
      const outcome = await this.implement(execution, 'implementing', implementationRoles[mode], isolated);
      if (outcome) return outcome;
    }
    for (let round = 1; round <= maxRounds; round++) {
      this.update(execution, { status: 'reviewing', currentPhase: 'reviewing', round });
      const task = await this.stage(execution, 'reviewing', 'reviewer',
        '只读审查当前工作区代码与测试，核对用户需求和规格。按实际责任分配问题，跨端契约冲突使用 contract。' +
        '最后输出 JSON 对象，包含 passed（布尔值）、summary 和 issues（数组）。每个问题包含 id、' +
        'severity（blocker、major 或 minor）、owner（frontend、backend 或 contract）、summary，以及可选的 file 和 suggestion。\n\n' +
        this.planContext(execution.run));
      const previous = execution.run.reviews.at(-1);
      const review = parseReview(task.summary ?? '', execution.run);
      this.update(execution, { reviews: [...execution.run.reviews, review] });
      if (review.passed && !review.issues.some(unresolved)) return { status: 'completed' };
      if (profile.haltOnContractConflict && review.issues.some(issue => issue.owner === 'contract' && unresolved(issue))) {
        return { status: 'halted', haltReason: 'contract_conflict' };
      }
      const issuesKey = fingerprint(review);
      if (profile.haltOnRepeatedError && previous && issuesKey && issuesKey === fingerprint(previous)) {
        return { status: 'halted', haltReason: 'repeated_error' };
      }
      if (round === maxRounds) return { status: 'halted', haltReason: 'max_rounds_exceeded' };
      const roles = implementationRoles[mode].filter(role => review.issues.some(issue => issue.owner === role || issue.owner === 'contract'));
      if (roles.length) {
        this.update(execution, { status: 'fixing', currentPhase: 'fixing' });
        const outcome = await this.implement(execution, 'fixing', roles, isolated, review.issues);
        if (outcome) return outcome;
      }
    }
    return { status: 'halted', haltReason: 'max_rounds_exceeded' };
  }

  private async execute(execution: Execution) {
    const { sessionId, turnId } = execution.run;
    let outcome: RunEnd;
    try {
      outcome = await this.runPhases(execution);
    } catch (error) {
      outcome = execution.controller.signal.aborted ? { status: 'cancelled' } : { status: 'failed', errorMessage: apiError(error).message };
    }
    try {
      if (outcome.status !== 'completed' || execution.controller.signal.aborted) {
        try {
          await this.orchestrator.abortSessionTasks(sessionId, turnId);
          const disposable = this.store.agentTasks(sessionId).filter(task => task.parentTurnId === turnId &&
            task.worktreePath && task.status !== 'merged');
          const results = await Promise.allSettled(disposable.map(async task => this.orchestrator.discardTask(sessionId, task.id)));
          if (results.some(result => result.status === 'rejected')) throw new Error('工作树清理失败');
        } catch {
          outcome.errorMessage = [outcome.errorMessage, '部分工作树清理失败'].filter(Boolean).join('；');
        }
      }
      if (execution.controller.signal.aborted) outcome = { status: 'cancelled', errorMessage: outcome.errorMessage };
      const { status, haltReason = null, errorMessage = null } = outcome;
      const report = [
        '## 终审报告',
        status === 'completed' ? '流水线完成，审测通过。' : haltReason ? haltMessages[haltReason]
          : status === 'cancelled' ? '流水线已中止。' : '流水线执行失败。',
        errorMessage,
        execution.run.reviews.at(-1)?.summary,
        ...(execution.run.checkpointIds.length ? ['检查点：' + execution.run.checkpointIds.join('、')] : []),
      ].filter(Boolean).join('\n\n');
      this.active.delete(sessionId);
      this.update(execution, { status, currentPhase: status, haltReason, errorMessage, finalReportMd: report });
    } finally {
      this.active.delete(sessionId);
    }
  }

  exportMarkdown(id: string) {
    const run = this.store.workflowRun(id);
    const markdown = [
      '# 多 Agent 编排流水线', '## 用户需求\n\n' + run.prompt,
      '## 规格书\n\n' + (run.specMd || '暂无规格书'),
      '## 任务拆解\n\n' + (run.tasksMd || '暂无任务拆解'),
      '## 审测记录\n\n' + (run.reviews.map(reviewMarkdown).join('\n\n') || '暂无审测记录'),
      run.finalReportMd || '## 终审报告\n\n暂无终审报告',
    ].join('\n\n') + '\n';
    return { filename: 'workflow-' + run.id + '.md', markdown };
  }
}
