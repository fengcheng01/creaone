import { createHash, randomUUID } from 'node:crypto';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { z } from 'zod';
import {
  composeDagPrompt, dagApprovalTargetId, invalidatedByRework, matchDagTrigger, parseStructuredJson,
  validateAssignments, validateDag, validateDagModule,
  type DagDecisionInput, type DagMergeCredential, type DagMergedFileState, type DagModule,
  type DagNode, type DagRetryNodeInput, type DagRolePreset, type DagRunState,
  type DagWorkflow, type DagWorkflowReadinessBlocker, type DagWorkflowReadinessWarning, type DagWorkflowRecord, type DagWorkflowRun,
  type StartDagWorkflowInput,
} from '../shared/workflow-dag.ts';
import {
  DAG_BUILTIN_MODULES, DAG_BUILTIN_ROLES, DAG_BUILTIN_TEMPLATES,
} from '../shared/workflow-dag-builtins.ts';
import { ApiError, classifyWorkflowFailure } from '../shared/errors.ts';
import {
  NATIVE_HARNESS, type AgentTaskRecord, type HarnessId, type ProjectActionId, type Publish,
  type WorkflowModelBinding,
} from '../shared/contract.ts';
import { fileInfo, workspacePath } from '../platform/paths.ts';
import { detectGitRepo } from '../storage/git-checkpoints.ts';
import { redactSensitiveText } from '../shared/redaction.ts';
import type { Store } from '../storage/db.ts';
import type { OrchestratorEngine, OrchestratorContext } from './orchestrator.ts';
import {
  executeProjectAction, isNpmProjectAction, npmProjectActionContext, projectActionPresets,
} from '../tools/project-actions.ts';
import type { ProjectActionExecutor } from '../tools/project-actions.ts';
import {
  createValidationGrants, validationGrantConfigDigest,
} from './validation-grant.ts';
import type { WorkerValidationGrant } from './worker-approval.ts';
import {
  captureWorkspaceDependencyDigest,
  captureWorkspaceFingerprint,
  digestRegularFile,
  digestScopedWorkspaceFiles,
  scanWorkspaceFileStates,
  type WorkspaceEntryState,
} from './workflow-workspace-fingerprint.ts';

const now = () => new Date().toISOString();
const BUILTIN_TEMPLATE_IDS = ['analysis', 'cross-review', 'product-team'];

const customModuleSchema = z.array(z.unknown());

type CreateRoleInput = Omit<DagRolePreset, 'revision' | 'origin'> & { revision?: number; origin?: 'builtin' | 'custom' };
type CreateModuleInput = Omit<DagModule, 'revision' | 'origin'> & { revision?: number; origin?: 'builtin' | 'custom' };

interface MergeArtifactIssue {
  path: string;
  mergeNodeId: string;
  reason: string;
}

interface ExpectedMergeArtifact extends DagMergedFileState {
  mergeNodeId: string;
  sequence?: number;
  mergedAt: string;
}

function executionHash(workflow: DagWorkflow) {
  const executable = {
    ...workflow,
    nodes: workflow.nodes.map(({ x: _x, y: _y, ...node }) => node),
  };
  return createHash('sha256').update(JSON.stringify(executable)).digest('hex');
}

function digest(value: string) {
  return createHash('sha256').update(value).digest('hex');
}

function initialState(
  workflow: DagWorkflow,
  bindings?: DagRunState['bindings'],
): DagRunState {
  return {
    nodes: Object.fromEntries(workflow.nodes.map(node => [node.id, { nodeId: node.id, status: 'waiting', attempts: [] }])),
    assignments: {}, ...(bindings ? { bindings } : {}), reworkCounts: {}, decisions: [], validations: [],
    nextMergeSequence: 1, nextAttempt: 1,
  };
}

interface RunRow {
  id: string; sessionId: string; workspaceId: string; turnId: string; graphId: string; graphRevision: number;
  workflowJson: string; prompt: string; triggerSource: DagWorkflowRun['triggerSource']; triggerReason: string;
  status: DagWorkflowRun['status']; stateJson: string; error?: string;
  revision: number; createdAt: string; updatedAt: string;
}

interface VersionRow {
  graphId: string; revision: number; workflowJson: string; executionHash: string; createdAt: string;
}

const runColumns = `id, session_id AS sessionId, workspace_id AS workspaceId, turn_id AS turnId,
  graph_id AS graphId, graph_revision AS graphRevision, graph_snapshot_json AS workflowJson,
  prompt, trigger_source AS triggerSource, trigger_reason AS triggerReason, status, state_json AS stateJson, error,
  revision, created_at AS createdAt, updated_at AS updatedAt`;

interface Options {
  store: Store;
  orchestrator: OrchestratorEngine;
  publish: Publish;
  assertCanStart: (sessionId: string) => void;
  resolveModelBinding?: (
    harnessId: string,
    node: Pick<DagNode, 'modelSource' | 'sharedConnectionId' | 'modelId'>,
    sessionId: string,
    nativeModelIds?: readonly string[],
  ) => { binding?: WorkflowModelBinding; reason?: string };
  validateModelBinding?: (harnessId: HarnessId, binding: WorkflowModelBinding) => string | null;
  checkNativeModel?: (modelId: string, sessionId: string) => { ok: boolean; reason?: string };
  probeHarness?: (harnessId: HarnessId) => Promise<{
    name: string;
    available: boolean;
    authenticated: boolean;
    nativeAuthenticated?: boolean;
    reason?: string | null;
    nativeModelIds?: string[];
  }>;
  onSettled?: (sessionId: string, status: DagWorkflowRun['status']) => void;
  projectActionExecutor?: ProjectActionExecutor;
  budgetLedger?: import('./task-budget.ts').TaskBudgetLedger;
  /** 第五轮 P1-2：按节点冻结的模型解析可用输入 token 预算（未知窗口时返回 undefined，不固定截断）。 */
  resolvePromptBudget?: (ctx: {
    sessionId: string;
    harnessId: HarnessId;
    modelBinding?: WorkflowModelBinding;
    node: DagNode;
  }) => { maxInputTokens?: number } | undefined;
}

/**
 * 自由图的持久化调度器。一次只由一个进程持有一个运行的调度锁；每个节点尝试、
 * 人工决定和返工额度先落盘再派发，因此在多个上游同时完成时也只会认领一次。
 */
export class DagWorkflowEngine {
  private readonly options: Options;
  private readonly pumping = new Map<string, Promise<void>>();
  private readonly pumpRequested = new Set<string>();
  private readonly watching = new Set<string>();
  /** P1-3：串行写入尝试派发前的磁盘状态快照，用于在缺少显式文件列表时精确提取本尝试自身改动路径。 */
  private readonly serialBeforeStates = new Map<string, Map<string, WorkspaceEntryState>>();
  private readonly mergingRuns = new Set<string>();
  private readonly controllers = new Map<string, AbortController>();
  private readonly runControllers = new Map<string, AbortController>();
  private readonly validationGrants = new Map<string, WorkerValidationGrant[]>();
  private readonly startingSessions = new Set<string>();
  private closed = false;

  constructor(options: Options) { this.options = options; }

  private runController(runId: string) {
    let controller = this.runControllers.get(runId);
    if (!controller) {
      controller = new AbortController();
      this.runControllers.set(runId, controller);
    }
    return controller;
  }

  private get store() { return this.options.store; }

  private resolveModelBinding(
    harnessId: string,
    node: Pick<DagNode, 'modelSource' | 'sharedConnectionId' | 'modelId'>,
    sessionId: string,
    nativeModelIds?: readonly string[],
  ) {
    if (this.options.resolveModelBinding) {
      return this.options.resolveModelBinding(harnessId, node, sessionId, nativeModelIds);
    }
    return { binding: { source: 'native' as const, modelId: node.modelId } };
  }

  private setting<T>(key: string, fallback: T, schema?: z.ZodType<T>): T {
    const row = this.store.get<{ value: string }>('SELECT value_json AS value FROM app_settings WHERE key=?', key);
    if (!row) return fallback;
    try {
      const parsed: unknown = JSON.parse(row.value);
      return schema ? schema.parse(parsed) : parsed as T;
    } catch { return fallback; }
  }

  private saveSetting(key: string, value: unknown) {
    this.store.run(`INSERT INTO app_settings VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json`,
      key, JSON.stringify(value));
  }

  roles(): DagRolePreset[] {
    const custom = this.setting<Array<Record<string, unknown>>>('dag_custom_roles', []);
    const overrides = this.setting<Record<string, Partial<DagRolePreset>>>('dag_role_overrides', {});
    const builtins = DAG_BUILTIN_ROLES.map(role => ({ ...role, ...overrides[role.roleId], roleId: role.roleId, origin: role.origin }));
    return [...builtins, ...custom as unknown as DagRolePreset[]]
      .sort((left, right) => Number(right.origin === 'custom') - Number(left.origin === 'custom') || left.name.localeCompare(right.name));
  }

  saveRole(input: CreateRoleInput): DagRolePreset {
    const current = this.roles().find(role => role.roleId === input.roleId);
    const role = {
      ...input, origin: current?.origin === 'builtin' ? 'builtin' as const : 'custom' as const,
      revision: current?.origin === 'builtin' ? current.revision : (current?.revision ?? 0) + 1,
    } as DagRolePreset;
    if (!role.name.trim() || !role.defaultPrompt.trim()) throw new ApiError(40001, '角色名称和默认提示词不能为空');
    if (current?.origin === 'builtin') {
      const overrides = this.setting<Record<string, DagRolePreset>>('dag_role_overrides', {});
      overrides[role.roleId] = { ...role, revision: current.revision + 1 };
      this.saveSetting('dag_role_overrides', overrides);
      return overrides[role.roleId];
    }
    const custom = this.roles().filter(item => item.origin === 'custom').filter(item => item.roleId !== role.roleId);
    this.saveSetting('dag_custom_roles', [...custom, role]);
    return role;
  }

  resetRole(roleId: string) {
    const overrides = this.setting<Record<string, DagRolePreset>>('dag_role_overrides', {});
    delete overrides[roleId];
    this.saveSetting('dag_role_overrides', overrides);
    const role = this.roles().find(item => item.roleId === roleId);
    if (!role) throw new ApiError(40401, '角色不存在');
    return role;
  }

  deleteRole(roleId: string) {
    if (DAG_BUILTIN_ROLES.some(role => role.roleId === roleId)) throw new ApiError(40001, '内置角色只能恢复默认值，不能删除');
    this.saveSetting('dag_custom_roles', this.roles().filter(item => item.origin === 'custom' && item.roleId !== roleId));
    return { deleted: true as const };
  }

  modules(): DagModule[] {
    const custom = this.setting<DagModule[]>('dag_custom_modules', [], customModuleSchema as unknown as z.ZodType<DagModule[]>);
    return [...DAG_BUILTIN_MODULES, ...custom];
  }

  saveModule(input: CreateModuleInput): DagModule {
    const current = this.modules().find(module => module.moduleId === input.moduleId);
    if (current?.origin === 'builtin') throw new ApiError(40001, '内置模块请复制后另存为自定义模块');
    const module = { ...input, origin: 'custom' as const, revision: (current?.revision ?? 0) + 1 } as DagModule;
    const validation = validateDagModule(module);
    if (!validation.ok) throw new ApiError(40001, validation.issues.map(issue => issue.message).join('；'));
    this.saveSetting('dag_custom_modules', [
      ...this.modules().filter(item => item.origin === 'custom' && item.moduleId !== module.moduleId), module,
    ]);
    return module;
  }

  deleteModule(moduleId: string) {
    if (DAG_BUILTIN_MODULES.some(module => module.moduleId === moduleId)) {
      throw new ApiError(40001, '内置模块不能删除');
    }
    this.saveSetting('dag_custom_modules', this.modules().filter(item => item.origin === 'custom' && item.moduleId !== moduleId));
    return { deleted: true as const };
  }

  private seedBuiltins() {
    DAG_BUILTIN_TEMPLATES.forEach((workflow, index) => {
      const graphId = BUILTIN_TEMPLATE_IDS[index];
      const existing = this.store.get<{ revision: number }>(
        'SELECT MAX(revision) AS revision FROM dag_workflow_versions WHERE graph_id=?', graphId);
      if (!existing?.revision) this.saveVersion(workflow, graphId);
    });
  }

  private versions(graphId?: string) {
    const rows = graphId
      ? this.store.all<VersionRow>(`SELECT graph_id AS graphId, revision, workflow_json AS workflowJson,
          execution_hash AS executionHash, created_at AS createdAt FROM dag_workflow_versions
          WHERE graph_id=? ORDER BY revision DESC`, graphId)
      : this.store.all<VersionRow>(`SELECT graph_id AS graphId, revision, workflow_json AS workflowJson,
          execution_hash AS executionHash, created_at AS createdAt FROM dag_workflow_versions
          ORDER BY graph_id, revision DESC`);
    return rows.map((row): DagWorkflowRecord => ({
      graphId: row.graphId, revision: row.revision, workflow: JSON.parse(row.workflowJson),
      executionHash: row.executionHash, createdAt: row.createdAt,
    }));
  }

  templates() {
    this.seedBuiltins();
    const latest = new Map<string, DagWorkflowRecord>();
    for (const record of this.versions()) if (!latest.has(record.graphId)) latest.set(record.graphId, record);
    return [...latest.values()].sort((left, right) =>
      Number(BUILTIN_TEMPLATE_IDS.includes(right.graphId)) - Number(BUILTIN_TEMPLATE_IDS.includes(left.graphId)) ||
      left.workflow.name.localeCompare(right.workflow.name));
  }

  template(graphId: string, revision?: number): DagWorkflowRecord {
    this.seedBuiltins();
    const records = this.versions(graphId);
    const record = revision === undefined ? records[0] : records.find(item => item.revision === revision);
    if (!record) throw new ApiError(40401, '编排模板或版本不存在');
    return record;
  }

  preview(workflow: DagWorkflow, userTask = '') {
    const validation = validateDag(workflow);
    const level = new Map<string, number>();
    for (const nodeId of validation.order) {
      const parents = workflow.edges.filter(edge => edge.to === nodeId).map(edge => edge.from);
      level.set(nodeId, parents.length ? Math.max(...parents.map(parent => level.get(parent) ?? 0)) + 1 : 0);
    }
    return {
      ok: validation.ok,
      issues: validation.issues,
      executionHash: executionHash(workflow),
      plan: validation.order.map(nodeId => ({
        nodeId,
        level: level.get(nodeId) ?? 0,
        title: workflow.nodes.find(node => node.id === nodeId)?.title ?? nodeId,
      })),
      parallelGroups: [...new Set(level.values())].sort((a, b) => a - b)
        .map(value => [...level].filter(([, item]) => item === value).map(([nodeId]) => nodeId)),
      inputs: workflow.nodes.filter(node => node.kind === 'agent').map(node => {
        const parents = workflow.edges.filter(edge => edge.to === node.id).map(edge => {
          const parent = workflow.nodes.find(item => item.id === edge.from)!;
          return { nodeId: parent.id, title: parent.title, output: '（运行到这里时填入该节点本轮的实际结果）' };
        });
        const assigned = workflow.nodes.some(item =>
          item.outputMode === 'assignments' && item.assignmentTargets.includes(node.id));
        const composed = composeDagPrompt({
          globalPrompt: workflow.globalPrompt,
          modulePrompt: node.modulePrompt,
          nodePrompt: node.prompt,
          userTask: userTask.trim() || '（启动前填写本次任务，只用于这一次运行）',
          assignedTask: assigned ? '（上游分工节点运行时生成的专属任务）' : undefined,
          acceptance: assigned ? ['（上游分工节点运行时生成的验收标准）'] : undefined,
          upstream: parents,
          outputFormat: node.outputFormat,
        });
        return {
          nodeId: node.id, title: node.title, prompt: composed.prompt,
          characters: composed.prompt.length, truncated: composed.truncated, overflowed: composed.overflowed,
        };
      }),
    };
  }

  /**
   * 启动前预检与试运行共用。结构校验之外，再按实际派单路径解析每个 Agent 的
   * 模型连接和引擎状态；缺少可用模型时不会创建一条注定失败的运行记录。
   */
  async preflight(workflow: DagWorkflow, userTask = '', sessionId = '') {
    const base = this.preview(workflow, userTask);
    const warnings: DagWorkflowReadinessWarning[] = [];
    const blockers = (await Promise.all(workflow.nodes
      .filter(node => node.kind === 'agent')
      .map(async (node): Promise<DagWorkflowReadinessBlocker[]> => {
        const harness = node.harnessId !== NATIVE_HARNESS && this.options.probeHarness
          ? await this.options.probeHarness(node.harnessId as HarnessId)
          : undefined;
        // 先获取引擎探测到的原生模型列表再解析继承来源，确保与前端统一识别跨渠道/同名歧义并阻断启动。
        const resolved = this.resolveModelBinding(node.harnessId, node, sessionId, harness?.nativeModelIds);
        if (!resolved.binding) {
          const reason = resolved.reason ?? '请检查模型来源和连接';
          const code: DagWorkflowReadinessBlocker['code'] =
            /连接不存在|连接已删除|供应商已删除/u.test(reason) ? 'connection_missing'
              : /协议|不支持.*转换/u.test(reason) ? 'protocol_incompatible'
                : /不在.*模型列表中/u.test(reason) ? 'model_not_allowed'
                  : 'model_binding';
          return [{
            nodeId: node.id, nodeTitle: node.title, harnessId: node.harnessId,
            modelId: node.modelId, code,
            message: `${node.title} 的模型来源无法解析：${reason}`,
            settingsTab: 'models',
          }];
        }
        const binding = resolved.binding;
        if (node.harnessId === NATIVE_HARNESS) {
          const checked = this.options.checkNativeModel?.(binding.modelId ?? '', sessionId);
          return checked && !checked.ok ? [{
            nodeId: node.id, nodeTitle: node.title, harnessId: node.harnessId,
            modelId: binding.modelId ?? '', code: 'model_unavailable',
            message: `${node.title} 没有可用模型：${checked.reason ?? '请先在设置中添加模型'}`,
            settingsTab: 'models',
          }] : [];
        }
        if (!harness) return [];
        const name = harness.name || node.harnessId;
        if (!harness.available) {
          return [{
            nodeId: node.id, nodeTitle: node.title, harnessId: node.harnessId,
            modelId: binding.modelId ?? '', code: 'engine_unavailable',
            message: `${node.title} 使用的 ${name} 不可用：${harness.reason ?? '请检查命令、路径和引擎配置'}`,
            settingsTab: 'harnesses',
          }];
        }
        const authenticated = binding.source === 'creaone' ||
          Boolean(harness.nativeAuthenticated ?? harness.authenticated);
        if (!authenticated) {
          return [{
            nodeId: node.id, nodeTitle: node.title, harnessId: node.harnessId,
            modelId: binding.modelId ?? '', code: 'engine_unauthenticated',
            message: `${node.title} 使用的 ${name} 尚未认证，或没有可用的原生模型`,
            settingsTab: 'harnesses',
          }];
        }
        if (binding.source === 'native') {
          warnings.push({
            nodeId: node.id,
            nodeTitle: node.title,
            harnessId: node.harnessId,
            modelId: binding.modelId ?? '',
            code: 'native_model_unverified',
            message: binding.modelId
              ? `${node.title} 使用 ${name} 原生配置，模型「${binding.modelId}」待验证（引擎已认证不代表该模型在原生渠道可用）`
              : `${node.title} 使用 ${name} 原生默认配置，具体模型待验证`,
          });
        }
        return [];
      })))
      .flat();
    return {
      ...base,
      ok: base.ok && blockers.length === 0,
      blockers,
      warnings,
    };
  }

  async assertRunnable(sessionId: string, input: StartDagWorkflowInput) {
    const record = this.template(input.graphId, input.revision);
    const checked = await this.preflight(record.workflow, input.prompt, sessionId);
    if (!checked.ok) {
      throw new ApiError(40001, [
        ...checked.issues.map(issue => issue.message),
        ...checked.blockers.map(blocker => blocker.message),
      ].join('；') || '编排预检未通过');
    }
    return record;
  }

  private saveVersion(workflow: DagWorkflow, graphId = 'dag-' + randomUUID(), expectedRevision?: number) {
    const validation = validateDag(workflow);
    if (!validation.ok) throw new ApiError(40001, validation.issues.map(issue => issue.message).join('；'));
    if (workflow.trigger.mode === 'auto' &&
        (!workflow.trigger.includeGroups.length || !workflow.trigger.workspaceIds.length)) {
      throw new ApiError(40001, '自动触发模板必须同时指定适用工作区和至少一组正向包含词，不能空条件匹配所有请求');
    }
    const current = this.versions(graphId)[0];
    if (expectedRevision !== undefined && (current?.revision ?? 0) !== expectedRevision) {
      throw new ApiError(40901, '模板已被修改，请重新加载后再保存');
    }
    const revision = (current?.revision ?? 0) + 1;
    const createdAt = now(), hash = executionHash(workflow);
    this.store.run(`INSERT INTO dag_workflow_versions(graph_id,revision,workflow_json,execution_hash,created_at)
      VALUES(?,?,?,?,?)`, graphId, revision, JSON.stringify(workflow), hash, createdAt);
    return { graphId, revision, workflow, executionHash: hash, createdAt } satisfies DagWorkflowRecord;
  }

  createTemplate(input: DagWorkflow, expectedRevision?: number) {
    return this.saveVersion(input, undefined, expectedRevision);
  }

  updateTemplate(graphId: string, expectedRevision: number, workflow: DagWorkflow) {
    return this.saveVersion(workflow, graphId, expectedRevision);
  }

  deleteTemplate(graphId: string) {
    if (BUILTIN_TEMPLATE_IDS.includes(graphId)) throw new ApiError(40001, '内置模板不能删除');
    const active = this.store.get<{ count: number }>(`SELECT COUNT(*) AS count FROM dag_workflow_runs
      WHERE graph_id=? AND status IN ('queued','running','awaiting_approval')`, graphId);
    if (active?.count) throw new ApiError(40901, '模板仍有活动运行，不能删除');
    this.store.run('DELETE FROM dag_workflow_versions WHERE graph_id=?', graphId);
    return { deleted: true as const };
  }

  private rowToRun(row: RunRow): DagWorkflowRun {
    const { workflowJson: _workflowJson, stateJson: _stateJson, ...visible } = row;
    return {
      ...visible, error: visible.error ?? undefined,
      workflow: JSON.parse(row.workflowJson), state: JSON.parse(row.stateJson),
    };
  }

  runs(sessionId?: string) {
    const rows = sessionId
      ? this.store.all<RunRow>(`SELECT ${runColumns} FROM dag_workflow_runs WHERE session_id=? ORDER BY created_at DESC`, sessionId)
      : this.store.all<RunRow>(`SELECT ${runColumns} FROM dag_workflow_runs ORDER BY created_at DESC`);
    return rows.map(row => this.rowToRun(row));
  }

  /** 返回当前可处理的人工确认目标，ID 绑定具体运行、节点和尝试。 */
  pendingApprovalTargets() {
    const rows = this.store.all<{
      dagRunId: string;
      sessionId: string;
      dagNodeId: string;
      attemptId: string | null;
      nodeTitle: string | null;
    }>(`SELECT r.id AS dagRunId, r.session_id AS sessionId, node.key AS dagNodeId,
          json_extract(node.value, '$.attempts[#-1].id') AS attemptId,
          (SELECT json_extract(wn.value, '$.title') FROM json_each(r.graph_snapshot_json, '$.nodes') wn WHERE json_extract(wn.value, '$.id') = node.key LIMIT 1) AS nodeTitle
        FROM dag_workflow_runs r, json_each(r.state_json, '$.nodes') node
        WHERE r.status='awaiting_approval'
          AND json_extract(node.value, '$.status')='awaiting_approval'
        ORDER BY r.updated_at DESC`);
    return rows.flatMap(row => row.attemptId ? [{
      approvalId: dagApprovalTargetId(row.dagRunId, row.dagNodeId, row.attemptId),
      sessionId: row.sessionId,
      dagRunId: row.dagRunId,
      dagNodeId: row.dagNodeId,
      ...(row.nodeTitle ? { label: row.nodeTitle } : {}),
    }] : []);
  }

  /** 仅查询仍处于活跃/排队状态的运行，避免全量反序列化历史终态记录。 */
  private activeRuns(sessionId?: string) {
    const rows = sessionId
      ? this.store.all<RunRow>(`SELECT ${runColumns} FROM dag_workflow_runs
          WHERE session_id=? AND status IN ('queued','running','awaiting_approval') ORDER BY updated_at DESC`, sessionId)
      : this.store.all<RunRow>(`SELECT ${runColumns} FROM dag_workflow_runs
          WHERE status IN ('queued','running','awaiting_approval') ORDER BY updated_at DESC`);
    return rows.map(row => this.rowToRun(row));
  }

  run(id: string) {
    const row = this.store.get<RunRow>(`SELECT ${runColumns} FROM dag_workflow_runs WHERE id=?`, id);
    if (!row) throw new ApiError(40401, '自由编排运行不存在');
    return this.rowToRun(row);
  }

  triggerMatches(text: string, workspaceId: string) {
    const lowered = text.toLocaleLowerCase();
    return this.templates().flatMap(record => {
      if (record.workflow.trigger.mode === 'manual') return [];
      const exact = matchDagTrigger(record.workflow.trigger, { text, workspaceId });
      if (exact.matched) return [{ record, mode: record.workflow.trigger.mode, reason: exact.reason, explicit: true }];
      if (record.workflow.trigger.mode !== 'recommend' || record.workflow.trigger.includeGroups.length) return [];
      const candidates = [
        record.workflow.name,
        ...record.workflow.trigger.examples,
        ...record.workflow.trigger.useWhen.split(/[，。；：、,.!:：]/u).map(value => value.trim()),
      ].filter(value => value.length >= 2);
      const matched = candidates.find(value => lowered.includes(value.toLocaleLowerCase()));
      return matched ? [{ record, mode: record.workflow.trigger.mode, reason: `匹配模板描述：${matched}`, explicit: false }] : [];
    });
  }

  triggerClaim(sessionId: string, messageId: string) {
    const row = this.store.get<{ runId: string }>(
      'SELECT run_id AS runId FROM dag_trigger_claims WHERE session_id=? AND message_id=?', sessionId, messageId);
    return row ? this.run(row.runId) : undefined;
  }

  claimTrigger(sessionId: string, messageId: string, runId: string) {
    const result = this.store.run(`INSERT OR IGNORE INTO dag_trigger_claims(session_id,message_id,run_id,created_at)
      VALUES(?,?,?,?)`, sessionId, messageId, runId, now());
    if (Number(result.changes) !== 1) throw new ApiError(40901, '这条消息已经确定了编排去向，不能重复启动');
    return this.run(runId);
  }

  private save(run: DagWorkflowRun, notify = true) {
    const expectedRevision = run.revision;
    const nextRevision = expectedRevision + 1;
    const updatedAt = now();
    const result = this.store.run(
      `UPDATE dag_workflow_runs SET status=?,state_json=?,error=?,revision=?,updated_at=? WHERE id=? AND revision=?`,
      run.status, JSON.stringify(run.state), run.error ?? null, nextRevision, updatedAt, run.id, expectedRevision,
    );
    if (Number(result.changes) !== 1) {
      throw new ApiError(40901, '自由编排运行状态已变化，请刷新后重试');
    }
    run.revision = nextRevision;
    run.updatedAt = updatedAt;
    if (this.options.budgetLedger) {
      const logicalTaskId = `dag:${run.id}`;
      const state = run.status === 'completed' ? 'completed' : 'active';
      this.options.budgetLedger.bindSessionLogicalTask(run.sessionId, logicalTaskId, state, 'dag');
    }
    if (notify) this.publishRun(run);
    return run;
  }

  private publishRun(run: DagWorkflowRun) {
    this.options.publish('dag_workflow_updated', { sessionId: run.sessionId, run: structuredClone(run) }, run.turnId);
  }

  private reportContent(run: DagWorkflowRun) {
    // 报告由程序汇总既有产物，不再增加一次模型调用。保留最近的有效 Agent 结论，
    // 完整的逐节点输入和输出仍可在运行详情查看。
    const reportNodes = run.workflow.nodes.filter(node =>
      node.kind === 'agent' && run.state.nodes[node.id]?.status === 'completed').slice(-8);
    const sections = reportNodes.flatMap(node => {
      const output = run.state.nodes[node.id]?.output?.trim();
      return output ? [`### ${node.title}\n\n${output.slice(-2500)}`] : [];
    });
    const validations = run.state.validations?.length
      ? '\n\n### 最终候选验证\n' + run.state.validations.map(result =>
        `- ${result.actionId}：${result.status === 'passed' ? '通过' : result.status} · ${result.summary}`).join('\n')
      : '';
    const report = `自由编排 **${run.workflow.name}** 已完成（版本 v${run.graphRevision}）。\n\n` +
      `${sections.join('\n\n') || '各节点已完成，没有额外文字产物。'}${validations}`;
    return report;
  }

  private queueReport(run: DagWorkflowRun, report: string) {
    const at = now();
    this.store.run(`INSERT INTO dag_report_deliveries(run_id,session_id,turn_id,content,status,attempts,created_at,updated_at)
      VALUES(?,?,?,?,'pending',0,?,?) ON CONFLICT(run_id) DO NOTHING`,
    run.id, run.sessionId, run.turnId, report, at, at);
  }

  /** 事件与投递状态同事务提交；从这里崩溃后，下次启动会补投待处理报告。 */
  private deliverReports(runId?: string) {
    const rows = this.store.all<{
      runId: string; sessionId: string; turnId: string; content: string;
    }>(`SELECT run_id AS runId,session_id AS sessionId,turn_id AS turnId,content
      FROM dag_report_deliveries WHERE status='pending'${runId ? ' AND run_id=?' : ''}
      ORDER BY created_at`, ...(runId ? [runId] : []));
    for (const row of rows) {
      let appended = false;
      let terminalEventId: string | undefined;
      let terminalCreatedAt: string | undefined;
      try {
        const run = this.run(row.runId);
        const stats = this.store.session(row.sessionId).stats;
        this.store.transaction(() => {
          const pending = this.store.get<{ found: number }>(
            `SELECT 1 AS found FROM dag_report_deliveries WHERE run_id=? AND status='pending'`, row.runId);
          if (!pending) return;
          const existing = this.store.get<{ found: number }>(
            `SELECT 1 AS found FROM events WHERE session_id=? AND type='assistant_message'
             AND json_extract(payload_json,'$.dagRunId')=? LIMIT 1`, row.sessionId, row.runId);
          if (!existing) {
            this.store.append(row.sessionId, 'assistant', 'assistant_message', {
              turnId: row.turnId, content: row.content, sourceKind: 'dag_workflow',
              dagRunId: row.runId, dagRunRevision: run.revision,
            });
            appended = true;
          }
          const ended = this.store.get<{ id: string; createdAt: string }>(
            `SELECT id, created_at AS createdAt FROM events
             WHERE session_id=? AND type='turn_completed' AND json_extract(payload_json,'$.turnId')=?
             ORDER BY seq DESC LIMIT 1`, row.sessionId, row.turnId);
          const terminal = {
            sessionId: row.sessionId, turnId: row.turnId,
            stats, finishReason: 'stop' as const,
          };
          if (ended) {
            terminalEventId = ended.id;
            terminalCreatedAt = ended.createdAt;
          } else {
            terminalCreatedAt = now();
            terminalEventId = this.store.append(row.sessionId, 'system', 'turn_completed',
              { ...terminal, createdAt: terminalCreatedAt }, undefined, terminalCreatedAt);
          }
          const at = now();
          this.store.run(`UPDATE dag_report_deliveries SET status='delivered',attempts=attempts+1,
            updated_at=?,delivered_at=? WHERE run_id=? AND status='pending'`, at, at, row.runId);
        });
      } catch {
        const at = now();
        this.store.run(`UPDATE dag_report_deliveries SET attempts=attempts+1,updated_at=?
          WHERE run_id=? AND status='pending'`, at, row.runId);
        continue;
      }
      if (appended) {
        this.options.publish('text_delta', {
          sessionId: row.sessionId, turnId: row.turnId, delta: row.content,
        }, row.turnId);
      }
      this.options.publish('turn_completed', {
        sessionId: row.sessionId, turnId: row.turnId,
        stats: this.store.session(row.sessionId).stats, finishReason: 'stop',
      }, row.turnId, terminalEventId, terminalCreatedAt);
    }
  }

  private buildRun(input: StartDagWorkflowInput, sessionId: string, queued: boolean) {
    const record = this.template(input.graphId, input.revision);
    const session = this.store.session(sessionId);
    const bindings: NonNullable<DagRunState['bindings']> = {};
    for (const node of record.workflow.nodes) {
      if (node.kind !== 'agent') continue;
      const resolved = this.resolveModelBinding(node.harnessId, node, sessionId);
      if (!resolved.binding) {
        throw new ApiError(40001, `${node.title} 的模型无法解析：${resolved.reason ?? '请检查模型来源和连接'}`);
      }
      if (node.harnessId === NATIVE_HARNESS) {
        const checked = this.options.checkNativeModel?.(resolved.binding.modelId ?? '', sessionId);
        if (checked && !checked.ok) {
          throw new ApiError(40001, `${node.title} 没有可用模型：${checked.reason ?? '请先在设置中添加模型'}`);
        }
      }
      bindings[node.id] = { harnessId: node.harnessId, modelBinding: resolved.binding };
    }
    return {
      id: randomUUID(), sessionId, workspaceId: session.workspaceId, turnId: randomUUID(),
      graphId: record.graphId, graphRevision: record.revision, workflow: structuredClone(record.workflow),
      prompt: input.prompt, triggerSource: input.triggerSource, triggerReason: input.triggerReason,
      status: queued ? 'queued' : 'running', state: initialState(record.workflow, bindings),
      revision: 1, createdAt: now(), updatedAt: now(),
    } satisfies DagWorkflowRun;
  }

  private persistNewRun(run: DagWorkflowRun) {
    this.store.run(`INSERT INTO dag_workflow_runs(id,session_id,workspace_id,turn_id,graph_id,graph_revision,
      graph_snapshot_json,prompt,trigger_source,trigger_reason,status,state_json,error,revision,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    run.id, run.sessionId, run.workspaceId, run.turnId, run.graphId, run.graphRevision, JSON.stringify(run.workflow),
    run.prompt, run.triggerSource, run.triggerReason, run.status, JSON.stringify(run.state), run.error ?? null,
    run.revision, run.createdAt, run.updatedAt);
    this.store.append(run.sessionId, 'user', 'user_message', {
      turnId: run.turnId, content: run.prompt, attachedFiles: [], attachments: [],
      sourceKind: 'dag_workflow', dagRunId: run.id,
    });
  }

  private announceNewRun(run: DagWorkflowRun) {
    this.options.publish('user_message', {
      sessionId: run.sessionId, turnId: run.turnId, content: run.prompt, attachedFiles: [], attachments: [],
    }, run.turnId);
    this.options.publish('dag_workflow_updated', { sessionId: run.sessionId, run: structuredClone(run) }, run.turnId);
    return run;
  }

  async start(
    sessionId: string,
    input: StartDagWorkflowInput,
    beforeCommit?: (runId: string) => void,
  ) {
    if (this.startingSessions.has(sessionId)) {
      throw new ApiError(40901, '该会话正在启动自由编排，请稍候');
    }
    this.startingSessions.add(sessionId);
    try {
      this.options.assertCanStart(sessionId);
      await this.assertRunnable(sessionId, input);
      // 异步探活返回后在事务前再次确认会话可用性，避免并发启动多个活跃运行。
      this.options.assertCanStart(sessionId);
      const run = this.buildRun(input, sessionId, false);
      this.store.transaction(() => {
        this.persistNewRun(run);
        beforeCommit?.(run.id);
      });
      this.announceNewRun(run);
      void this.pump(run.id);
      return run;
    } finally {
      this.startingSessions.delete(sessionId);
    }
  }

  /** 入队时已经写入不可变图快照；出队只恢复同一运行，不重新查询模板。 */
  queue(sessionId: string, input: StartDagWorkflowInput, beforeCommit?: (runId: string) => void) {
    const run = this.buildRun(input, sessionId, true);
    this.store.transaction(() => {
      this.persistNewRun(run);
      beforeCommit?.(run.id);
    });
    this.announceNewRun(run);
    return run;
  }

  startQueued(runId: string, beforeCommit?: () => void) {
    const run = this.run(runId);
    if (run.status !== 'queued') {
      beforeCommit?.();
      return run;
    }
    this.options.assertCanStart(run.sessionId);
    run.status = 'running';
    this.store.transaction(() => {
      this.save(run, false);
      beforeCommit?.();
    });
    this.publishRun(run);
    void this.pump(run.id);
    return run;
  }

  /**
   * 改写尚未出队的自由编排需求。队列编辑器会在自身事务里调用，提交成功后再执行返回的广播函数；
   * 需求、历史正文或写入任一步失败都整体回滚，避免实际执行内容与用户看到的不一致。
   */
  editQueuedPrompt(runId: string, prompt: string) {
    const run = this.run(runId);
    if (run.status !== 'queued') throw new ApiError(40901, '该运行已出队，不能再修改需求');
    const nextRevision = run.revision + 1;
    const updatedAt = now();
    this.store.transaction(() => {
      const updated = this.store.run(
        `UPDATE dag_workflow_runs SET prompt=?,revision=?,updated_at=? WHERE id=? AND status='queued'`,
        prompt, nextRevision, updatedAt, run.id,
      );
      if (updated.changes === 0) throw new ApiError(40901, '该运行已出队，不能再修改需求');
      // 同步更新入队时写入的用户消息事件正文，避免重新加载历史与执行内容不一致。
      const row = this.store.get<{ id: string; payload_json: string }>(
        `SELECT id, payload_json FROM events
         WHERE session_id=? AND type='user_message' AND json_valid(payload_json)
           AND json_extract(payload_json, '$.turnId')=?
         ORDER BY seq DESC LIMIT 1`,
        run.sessionId, run.turnId,
      );
      if (!row) throw new ApiError(40901, '找不到入队时的用户消息，无法同步修改需求，请撤回后重新入队');
      let payload: unknown;
      try {
        payload = JSON.parse(row.payload_json);
      } catch {
        throw new ApiError(40901, '入队时的用户消息已损坏，无法同步修改需求');
      }
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        throw new ApiError(40901, '入队时的用户消息已损坏，无法同步修改需求');
      }
      const changed = this.store.run(`UPDATE events SET payload_json=? WHERE id=?`,
        JSON.stringify({ ...(payload as Record<string, unknown>), content: prompt }), row.id);
      if (Number(changed.changes) !== 1) throw new ApiError(40901, '更新入队时的用户消息失败，请重试');
    });
    run.prompt = prompt;
    run.revision = nextRevision;
    run.updatedAt = updatedAt;
    return () => this.publishRun(run);
  }

  private cleanupRunResources(runId: string) {
    this.validationGrants.delete(runId);
    this.runControllers.delete(runId);
  }

  /** 在调用方事务内将尚未出队的自由编排标记为 cancelled；提交后再执行返回回调清理资源并广播。 */
  cancelQueuedInTransaction(runId: string): (() => void) | undefined {
    const run = this.run(runId);
    if (run.status !== 'queued') return undefined;
    const nextRevision = run.revision + 1;
    const updatedAt = now();
    const result = this.store.run(
      `UPDATE dag_workflow_runs SET status='cancelled',revision=?,updated_at=? WHERE id=? AND revision=? AND status='queued'`,
      nextRevision, updatedAt, run.id, run.revision,
    );
    if (Number(result.changes) !== 1) {
      throw new ApiError(40901, '自由编排运行状态已变化，请刷新后重试');
    }
    run.status = 'cancelled';
    run.revision = nextRevision;
    run.updatedAt = updatedAt;
    return () => {
      this.cleanupRunResources(runId);
      this.publishRun(run);
    };
  }

  cancelQueued(runId: string) {
    const finalize = this.store.transaction(() => this.cancelQueuedInTransaction(runId));
    finalize?.();
    return this.run(runId);
  }

  activeTurnId(sessionId: string) {
    return this.store.get<{ turnId: string }>(`SELECT turn_id AS turnId FROM dag_workflow_runs
      WHERE session_id=? AND status IN ('running','awaiting_approval') ORDER BY created_at DESC LIMIT 1`, sessionId)?.turnId;
  }

  isTurnActive(sessionId: string, turnId: string) {
    return Boolean(this.store.get<{ found: number }>(`SELECT 1 AS found FROM dag_workflow_runs
      WHERE session_id=? AND turn_id=? AND status IN ('running','awaiting_approval') LIMIT 1`, sessionId, turnId));
  }

  hasActiveRun(sessionId: string) {
    return Boolean(this.store.get<{ found: number }>(`SELECT 1 AS found FROM dag_workflow_runs
      WHERE session_id=? AND status IN ('running','awaiting_approval') LIMIT 1`, sessionId));
  }

  usesHarness(id: string) {
    return this.activeRuns().some(run => ['running', 'awaiting_approval'].includes(run.status) &&
      run.workflow.nodes.some(node => node.kind === 'agent' && node.harnessId === id));
  }

  /** 自由编排尚未结束时，任务工作树可能被后续合并或重试直接使用，不允许从改动区单独换候选。 */
  draftBlockers(task: Pick<AgentTaskRecord, 'id' | 'sessionId'>) {
    const run = this.runs(task.sessionId).find(item =>
      !['completed', 'failed', 'cancelled'].includes(item.status) &&
      Object.values(item.state.nodes).some(node =>
        node.attempts.some(attempt => attempt.taskId === task.id)));
    return run ? ['该任务所属的自由编排运行尚未结束，等运行结束或中止后再送审'] : [];
  }

  private context(run: DagWorkflowRun, signal?: AbortSignal): OrchestratorContext {
    return { sessionId: run.sessionId, turnId: run.turnId, masterHarness: 'creaone-native', depth: 0, signal };
  }

  private continuableStatus(run: DagWorkflowRun): DagWorkflowRun['status'] {
    if (Object.values(run.state.nodes).some(node => node.status === 'awaiting_approval')) return 'awaiting_approval';
    if (Object.values(run.state.nodes).some(node => node.status === 'failed' || node.status === 'blocked')) return 'blocked';
    return 'running';
  }

  private markContinuable(run: DagWorkflowRun) {
    run.status = this.continuableStatus(run);
    if (run.status !== 'blocked') run.error = undefined;
  }

  private buildPromptContext(
    run: DagWorkflowRun,
    node: DagNode,
    state: DagRunState,
    reworkFeedback?: string,
  ): import('../shared/workflow-dag.ts').DagPromptContext {
    const parents = run.workflow.edges.filter(edge => edge.to === node.id).map(edge => edge.from);
    const assignment = state.assignments[node.id];
    const assigned = assignment?.items.find(item => item.targetId === node.id);
    // 先构建结构化协议段，在预算计量前统一并入核心段，避免裁后追加又触发超限。
    let protocolSection: string | undefined;
    if (node.outputMode === 'assignments') {
      const targets = node.assignmentTargets.map(targetId => {
        const target = run.workflow.nodes.find(item => item.id === targetId)!;
        return `- ${targetId}：${target.title}（${target.access}）`;
      }).join('\n');
      protocolSection = `## 系统提供的分配目标\n只能给下列节点各生成一份任务，不能增加或改写目标 ID：\n${targets}\n\n` +
        '只输出 JSON：{"summary":"公共方案","assignments":[{"targetId":"目标 ID","task":"任务","acceptance":["可验证标准"]}]}';
    }
    if (node.outputMode === 'review') {
      const targets = run.workflow.reworkRules.filter(rule => rule.from === node.id)
        .map(rule => `- ${rule.to}：${run.workflow.nodes.find(item => item.id === rule.to)?.title ?? rule.to}`)
        .join('\n');
      protocolSection = `## 系统允许的审查结论\n只输出 JSON：` +
        '{"decision":"pass|rework|block","targetId":"仅 rework 时填写允许目标","reason":"依据"}。' +
        (targets ? `\n可返工目标：\n${targets}` : '\n此节点没有自动返工目标；发现问题时只能 pass 或 block。');
    }
    return {
      globalPrompt: run.workflow.globalPrompt,
      modulePrompt: node.modulePrompt,
      nodePrompt: node.prompt,
      userTask: run.prompt,
      assignedTask: assigned ? `公共方案：\n${assignment!.summary}\n\n本节点任务：\n${assigned.task}` : undefined,
      acceptance: assigned?.acceptance,
      upstream: parents.flatMap(nodeId => {
        const parent = state.nodes[nodeId], workflowNode = run.workflow.nodes.find(item => item.id === nodeId);
        if (!workflowNode || !parent?.output) return [];
        const latestAttempt = [...parent.attempts].reverse().find(item => item.status === 'completed' && !item.invalidatedAt);
        const taskId = latestAttempt?.taskId;
        const outputRef = taskId ? this.options.orchestrator.getTaskOutputRef?.(run.sessionId, taskId) : undefined;
        let fullOutput = parent.output;
        if (taskId && typeof this.options.orchestrator.readTaskOutput === 'function') {
          if (outputRef) {
            // 第六轮 P1-2：已落盘上游读取或校验失败必须立即阻断依赖节点，严禁静默降级为预览摘要。
            try {
              fullOutput = this.options.orchestrator.readTaskOutput(run.sessionId, taskId);
            } catch (error) {
              const message = error instanceof Error ? error.message : String(error);
              throw new ApiError(50001, `上游节点「${workflowNode.title}」(${nodeId}) 正式输出读取或校验失败，已阻止派发：${message}`);
            }
          } else {
            try {
              fullOutput = this.options.orchestrator.readTaskOutput(run.sessionId, taskId);
            } catch (error) {
              // 仅在简化单测未在 store 创建任务记录（40401）时回退 parent.output；任何完整性错误必须抛错。
              if (!(error instanceof ApiError && error.code === 40401)) {
                const message = error instanceof Error ? error.message : String(error);
                throw new ApiError(50001, `上游节点「${workflowNode.title}」(${nodeId}) 正式输出读取或校验失败，已阻止派发：${message}`);
              }
            }
          }
        }
        return [{
          nodeId,
          title: workflowNode.title,
          output: fullOutput,
          ...(outputRef ? { fullOutputRef: outputRef.path } : {}),
        }];
      }),
      reworkFeedback,
      outputFormat: node.outputFormat,
      protocolSection,
    };
  }

  private resolvePromptInput(
    run: DagWorkflowRun,
    node: DagNode,
    state: DagRunState,
    reworkFeedback?: string,
    frozen?: { harnessId: string; modelBinding: WorkflowModelBinding },
  ) {
    const promptInput = this.buildPromptContext(run, node, state, reworkFeedback);
    const resolvedBudget = frozen && this.options.resolvePromptBudget
      ? this.options.resolvePromptBudget({
        sessionId: run.sessionId,
        harnessId: frozen.harnessId as HarnessId,
        modelBinding: frozen.modelBinding,
        node,
      })
      : undefined;
    const composedResult = composeDagPrompt({
      ...promptInput,
      ...(resolvedBudget?.maxInputTokens ? { maxTokens: resolvedBudget.maxInputTokens } : {}),
    });
    if (composedResult.overflowed) {
      throw new Error(
        composedResult.overflowReason
          ? `输入超出目标模型单次可用窗口：${composedResult.overflowReason}`
          : '全局要求、节点提示词、结构化协议和本次任务的必要内容超过目标模型单次可用输入窗口，请精简提示词或切换更大窗口模型后再试',
      );
    }
    return { promptInput, prompt: composedResult.prompt };
  }

  private schedule(runId: string) {
    if (this.closed) return Promise.resolve();
    if (this.pumping.has(runId)) {
      this.pumpRequested.add(runId);
      return this.pumping.get(runId)!;
    }
    const job = Promise.resolve().then(() => this.pumpNow(runId)).finally(() => {
      this.pumping.delete(runId);
      if (this.pumpRequested.delete(runId)) void this.schedule(runId);
    });
    this.pumping.set(runId, job);
    return job;
  }

  private async pump(runId: string) { await this.schedule(runId); }

  private async pumpNow(runId: string) {
    const run = this.run(runId);
    const runController = this.runController(runId);
    if (runController.signal.aborted) return;
    if (run.status !== 'running') return;
    const validation = validateDag(run.workflow);
    if (!validation.ok) {
      run.status = 'blocked';
      run.error = validation.issues.map(issue => issue.message).join('；');
      this.save(run);
      this.options.onSettled?.(run.sessionId, run.status);
      return;
    }
    if (run.workflow.nodes.every(node => run.state.nodes[node.id]?.status === 'completed')) {
      try {
        const initialIssues = await this.verifyMergedArtifacts(runId);
        if (this.run(runId).status !== 'running' || runController.signal.aborted) return;
        if (initialIssues.length) {
          this.blockForMergeVerification(runId, initialIssues);
          return;
        }
        const validated = await this.validateFinalCandidate(run, runController.signal);
        // 最终验证期间用户可能已经停止运行。终态和报告只能由仍有效的这次运行提交。
        if (this.run(runId).status !== 'running' || runController.signal.aborted) return;
        if (validated === 'needs_approval') {
          const decisionNodeIds = [...run.state.decisions].reverse()
            .filter(item => item.validationActions?.length)
            .map(item => item.nodeId);
          const candidateNodeId = decisionNodeIds.find(id => run.workflow.nodes.some(node => node.id === id && node.kind === 'approval'))
            ?? [...run.workflow.nodes].reverse().find(node => node.kind === 'approval' && run.state.nodes[node.id]?.status === 'completed')?.id;
          if (candidateNodeId) {
            const nodeState = run.state.nodes[candidateNodeId];
            if (nodeState) {
              nodeState.status = 'awaiting_approval';
              nodeState.attempts.push({
                id: randomUUID(), number: nodeState.attempts.length + 1,
                status: 'running', startedAt: now(),
              });
              run.status = 'awaiting_approval';
              run.error = undefined;
              this.save(run);
              this.options.onSettled?.(run.sessionId, run.status);
              return;
            }
          }
          run.status = 'blocked';
        } else {
          if ((run.workflow.requiredActions?.length ?? 0) > 0) {
            // 项目验证可能执行任意脚本，结束前再核对一次，防止通过验证后产物被改写。
            const finalIssues = await this.verifyMergedArtifacts(runId);
            if (this.run(runId).status !== 'running' || runController.signal.aborted) return;
            if (finalIssues.length) {
              this.blockForMergeVerification(runId, finalIssues);
              return;
            }
          }
          run.status = validated === 'passed' ? 'completed' : 'blocked';
        }
      } catch (error) {
        if (this.run(runId).status !== 'running' || runController.signal.aborted) return;
        run.status = 'blocked';
        run.error = `最终验证无法完成：${error instanceof Error ? error.message : String(error)}`;
      }
      if (run.status === 'completed') {
        const report = this.reportContent(run);
        this.store.transaction(() => {
          this.save(run, false);
          this.queueReport(run, report);
        });
        this.publishRun(run);
        this.deliverReports(run.id);
        this.cleanupRunResources(runId);
      } else {
        this.save(run);
      }
      this.options.onSettled?.(run.sessionId, run.status);
      return;
    }
    let workerSlots = Math.max(1, run.workflow.execution.maxConcurrency) - run.workflow.nodes.filter(node =>
      node.kind === 'agent' && run.state.nodes[node.id]?.status === 'running').length;
    const criticalPath = new Map<string, number>();
    for (const nodeId of [...validation.order].reverse()) {
      const children = run.workflow.edges.filter(edge => edge.from === nodeId)
        .map(edge => criticalPath.get(edge.to) ?? 0);
      criticalPath.set(nodeId, 1 + Math.max(0, ...children));
    }
    const candidates = [...run.workflow.nodes].sort((left, right) =>
      (criticalPath.get(right.id) ?? 0) - (criticalPath.get(left.id) ?? 0) ||
      left.y - right.y || left.x - right.x || left.id.localeCompare(right.id));
    const launches: Array<
      | { kind: 'agent'; nodeId: string; attemptId: string }
      | { kind: 'merge'; nodeId: string; attemptId: string; resuming: boolean }
    > = [];
    let mergeClaimed = this.mergingRuns.has(run.id);
    let changed = false;
    for (const node of candidates) {
      const nodeState = run.state.nodes[node.id];
      if (nodeState.status !== 'waiting') continue;
      const parents = run.workflow.edges.filter(edge => edge.to === node.id).map(edge => edge.from);
      if (!parents.every(parent => run.state.nodes[parent]?.status === 'completed')) continue;
      if (node.kind === 'approval') {
        const attemptId = `approval-${run.state.nextAttempt++}`;
        nodeState.status = 'awaiting_approval';
        nodeState.attempts.push({ id: attemptId, number: nodeState.attempts.length + 1, status: 'running', startedAt: now() });
        changed = true;
        continue;
      }
      if (node.kind === 'merge') {
        if (mergeClaimed) continue;
        mergeClaimed = true;
        const previousAttempt = nodeState.attempts.at(-1);
        const resuming = previousAttempt?.status === 'paused' && !previousAttempt.invalidatedAt;
        const attempt = resuming
          ? previousAttempt
          : { id: randomUUID(), number: nodeState.attempts.length + 1, status: 'running' as const, startedAt: now() };
        attempt.status = 'running';
        if (!resuming) nodeState.attempts.push(attempt);
        nodeState.status = 'running';
        nodeState.error = undefined;
        launches.push({ kind: 'merge', nodeId: node.id, attemptId: attempt.id, resuming });
        changed = true;
        continue;
      }
      if (workerSlots <= 0) continue;
      workerSlots--;
      const attemptId = randomUUID();
      nodeState.status = 'running';
      nodeState.attempts.push({
        id: attemptId, number: nodeState.attempts.length + 1, status: 'running', startedAt: now(),
      });
      nodeState.error = undefined;
      launches.push({ kind: 'agent', nodeId: node.id, attemptId });
      changed = true;
    }
    if (changed) {
      this.markContinuable(run);
      this.save(run);
      for (const launch of launches) {
        if (launch.kind === 'merge') {
          void this.mergeNode(run.id, launch.nodeId, launch.attemptId, launch.resuming);
        } else {
          void this.dispatchNode(run.id, launch.nodeId, launch.attemptId);
        }
      }
    }
  }

  /**
   * 项目验证只针对所有节点停止写入后的最终候选执行一次。审批时冻结命令和配置摘要，
   * 每条通过结果都必须绑定到同一份最终内容。后续验证改变工作区时，用原审批复验受影响的旧结果；
   * 单条命令连续两次仍改变内容、复验失败或无法收敛都会阻断，不把更早的通过结果记到最终内容上。
   */
  private async validateFinalCandidate(run: DagWorkflowRun, signal: AbortSignal): Promise<'passed' | 'blocked' | 'needs_approval'> {
    run.state.validations ??= [];
    const required = [...new Set(run.workflow.requiredActions ?? [])] as ProjectActionId[];
    if (!required.length) return 'passed';
    if (signal.aborted) return 'blocked';
    const rootPath = this.store.workspace(run.workspaceId).rootPath;
    if (!rootPath) {
      run.error = '模板声明了必需项目验证，但当前工作区没有可用目录';
      return 'blocked';
    }
    const grants = this.validationGrants.get(run.id) ?? [];
    const freshConfig = () => this.store.getWorkspaceProjectActions(run.workspaceId);
    const currentDigest = (actionId: ProjectActionId) => isNpmProjectAction(actionId)
      ? npmProjectActionContext(actionId, rootPath)?.configurationDigest
      : validationGrantConfigDigest(freshConfig());
    const captureContent = async (phase: string) => {
      const capture = await captureWorkspaceFingerprint(rootPath);
      if (signal.aborted) return undefined;
      const digest = capture.fingerprint?.digest;
      if (!digest) run.error = `无法核对${phase}：${capture.reason ?? '工作区摘要不可用'}`;
      return digest;
    };
    type ValidationRecord = DagRunState['validations'][number];
    const results = new Map<ProjectActionId, ValidationRecord>();
    for (const actionId of required) {
      const existing = [...run.state.validations].reverse().find(item => item.actionId === actionId);
      if (existing) results.set(actionId, existing);
    }
    const record = (actionId: ProjectActionId, result: ValidationRecord) => {
      results.set(actionId, result);
      run.state.validations = [...run.state.validations.filter(item => item.actionId !== actionId), result];
    };
    let contentDigest = await captureContent('最终交付内容');
    if (signal.aborted) return 'blocked';
    if (!contentDigest) return 'blocked';

    // 每轮只复验与当前内容不一致的结果；有界重试防止多条命令反复改写工作区时无限执行。
    for (let pass = 0; pass <= required.length; pass++) {
      for (const actionId of required) {
        if (signal.aborted) return 'blocked';
        const configurationDigest = currentDigest(actionId);
        const previous = results.get(actionId);
        if (previous?.status === 'passed' && previous.contentDigest === contentDigest &&
            configurationDigest && previous.configDigest === configurationDigest) continue;
        const grant = grants.find(item => item.actionId === actionId);
        if (!grant) {
          run.error = `必需验证 ${actionId} 还没有得到人工批准，不能继续交付`;
          return 'needs_approval';
        }
        if (!grant.configurationDigest || configurationDigest !== grant.configurationDigest) {
          run.error = `必需验证 ${actionId} 的命令或运行配置在批准后发生变化，需要重新确认`;
          return 'needs_approval';
        }
        const staleRerun = previous?.status === 'passed' && previous.contentDigest !== contentDigest;
        let rerun = false;
        let testedDigest: string = contentDigest;
        let output!: Awaited<ReturnType<typeof executeProjectAction>>;
        for (let attempt = 0; attempt < 2; attempt++) {
          if (signal.aborted) return 'blocked';
          output = await executeProjectAction(
            actionId, freshConfig(), rootPath, signal, this.options.projectActionExecutor, () =>
              !signal.aborted && currentDigest(actionId) === grant.configurationDigest,
          );
          if (signal.aborted) return 'blocked';
          if (currentDigest(actionId) !== grant.configurationDigest) {
            run.error = `必需验证 ${actionId} 执行期间配置发生变化，结果已作废`;
            return 'needs_approval';
          }
          const after = await captureContent(`必需验证 ${actionId} 后的工作区内容`);
          if (signal.aborted) return 'blocked';
          if (!after) return 'blocked';
          if (output.status !== 'passed') {
            contentDigest = after;
            record(actionId, {
              actionId, status: output.status, summary: output.summary,
              configDigest: grant.configurationDigest, contentDigest: testedDigest, executedAt: output.executedAt,
            });
            run.error = `必需验证 ${actionId} 未通过：${output.summary}`;
            return 'blocked';
          }
          if (after === testedDigest) {
            contentDigest = after;
            break;
          }
          if (attempt === 0) {
            contentDigest = after;
            testedDigest = after;
            rerun = true;
            continue;
          }
          contentDigest = after;
          record(actionId, {
            actionId, status: output.status, summary: output.summary,
            configDigest: grant.configurationDigest, contentDigest: testedDigest, executedAt: output.executedAt,
          });
          run.error = `必需验证 ${actionId} 连续两次执行后工作区内容发生变化，结果已过期，禁止交付`;
          return 'blocked';
        }
        const notes = [
          ...(rerun ? ['命令执行期间工作区内容有变化，已按变化后的内容重新执行'] : []),
          ...(staleRerun ? ['后续验证更新了最终内容，已按原审批重新执行'] : []),
        ];
        record(actionId, {
          actionId, status: output.status,
          summary: output.summary + (notes.length ? '；' + notes.join('；') : ''),
          configDigest: grant.configurationDigest, contentDigest: testedDigest, executedAt: output.executedAt,
        });
        contentDigest = testedDigest;
      }
      const finalContentDigest = await captureContent('最终交付内容');
      if (signal.aborted) return 'blocked';
      if (!finalContentDigest) return 'blocked';
      contentDigest = finalContentDigest;
      if (required.every(actionId => {
        const result = results.get(actionId);
        return result?.status === 'passed' && result.contentDigest === finalContentDigest;
      })) {
        run.state.validations = run.state.validations.map(item => {
          const actionId = item.actionId as ProjectActionId;
          const result = results.get(actionId);
          return result ? { ...result, finalContentDigest } : item;
        });
        return 'passed';
      }
    }
    const stale = required.filter(actionId => {
      const result = results.get(actionId);
      return result?.status !== 'passed' || result.contentDigest !== contentDigest;
    });
    run.state.validations = run.state.validations.map(item =>
      required.includes(item.actionId as ProjectActionId) ? { ...item, finalContentDigest: undefined } : item);
    run.error = stale.length
      ? `必需验证 ${stale.join('、')} 的结果没有绑定到同一份最终内容，已过期，禁止交付`
      : '必需验证结果未能在稳定工作区上全部通过，已过期，禁止交付';
    return 'blocked';
  }

  private async dispatchNode(runId: string, nodeId: string, attemptId: string) {
    const run = this.run(runId);
    const node = run.workflow.nodes.find(item => item.id === nodeId);
    const nodeState = run.state.nodes[nodeId];
    const attempt = nodeState?.attempts.find(item => item.id === attemptId);
    if (!node || !nodeState || !attempt || nodeState.status !== 'running' ||
        attempt.status !== 'running' || attempt.invalidatedAt || ['cancelled', 'completed'].includes(run.status)) return;
    const controller = new AbortController();
    this.controllers.set(attemptId, controller);
    try {
      if (!run.state.bindings) run.state.bindings = {};
      let frozen = run.state.bindings[nodeId];
      if (!frozen) {
        const resolved = this.resolveModelBinding(node.harnessId, node, run.sessionId);
        if (!resolved.binding) throw new Error(`模型无法解析：${resolved.reason ?? '请检查模型来源和连接'}`);
        frozen = run.state.bindings[nodeId] = { harnessId: node.harnessId, modelBinding: resolved.binding };
      } else if (frozen.modelBinding.source === 'creaone' && this.options.validateModelBinding) {
        const problem = this.options.validateModelBinding(frozen.harnessId, frozen.modelBinding);
        if (problem) throw new ApiError(40901, problem);
      }
      const { promptInput, prompt } = this.resolvePromptInput(run, node, run.state, nodeState.reworkFeedback, frozen);
      attempt.inputDigest = digest(prompt);
      const safePrompt = redactSensitiveText(prompt);
      attempt.inputPreview = safePrompt.length <= 8000
        ? safePrompt
        : `${safePrompt.slice(0, 4000)}\n\n…（中间内容已省略）…\n\n${safePrompt.slice(-4000)}`;
      attempt.harnessId = frozen.harnessId;
      attempt.modelId = frozen.modelBinding.modelId;
      attempt.modelSource = frozen.modelBinding.source;
      if (frozen.modelBinding.source === 'creaone' && frozen.modelBinding.connectionId) {
        attempt.sharedConnectionId = frozen.modelBinding.connectionId;
      }
      if (frozen.modelBinding.providerName) attempt.providerName = frozen.modelBinding.providerName;
      if (frozen.modelBinding.connectionName) attempt.connectionName = frozen.modelBinding.connectionName;
      this.save(run);
      // 第四轮 P1-2：串行写入必须在派发 Worker 之前取得磁盘基线，避免快速写入漏拍或把派发后变化误判。
      if (node.access === 'serial_write') {
        const rootPath = this.store.workspace(run.workspaceId).rootPath;
        if (rootPath) {
          const before = await scanWorkspaceFileStates(rootPath, { ignoreRuntimeDb: true });
          if (controller.signal.aborted) {
            this.serialBeforeStates.delete(attemptId);
            this.controllers.delete(attemptId);
            return;
          }
          const latestRun = this.run(runId);
          const latestNodeState = latestRun.state.nodes[nodeId];
          const latestAttempt = latestNodeState?.attempts.find(item => item.id === attemptId);
          if (['cancelled', 'completed'].includes(latestRun.status) || !latestAttempt ||
              latestAttempt.invalidatedAt || latestNodeState.status !== 'running' || latestAttempt.status !== 'running') {
            this.serialBeforeStates.delete(attemptId);
            this.controllers.delete(attemptId);
            return;
          }
          if (before.states) {
            this.serialBeforeStates.set(attemptId, before.states);
          } else {
            this.serialBeforeStates.delete(attemptId);
          }
        }
      }
      const logicalTaskId = `dag:${run.id}`;
      const dagProviderId = frozen.modelBinding.source === 'creaone' ? frozen.modelBinding.connectionId : undefined;
      const dagBudgetContext: import('./task-budget.ts').TaskBudgetContext = {
        logicalTaskId,
        kind: 'workflow_free',
        sessionId: run.sessionId,
        runId: run.id,
        rootTurnId: run.turnId,
        turnId: run.turnId,
        stageId: node.id,
        phase: node.access === 'read_only' ? 'reviewing' : 'implementing',
        attempt: nodeState.attempts.length,
        harnessId: frozen.harnessId,
        modelSource: frozen.modelBinding.source,
        providerName: frozen.modelBinding.providerName,
        modelId: frozen.modelBinding.modelId || undefined,
        controlMode: dagProviderId ? 'enforced_pre_request' : 'advisory_stream',
      };
      const task = this.options.orchestrator.dispatchTask({
        ...this.context(run, controller.signal),
        budgetContext: dagBudgetContext,
      }, {
        workerHarness: frozen.harnessId, role: node.title, taskPrompt: prompt,
        mode: node.access === 'read_only' ? 'read_only' : 'workspace_write',
        modelId: frozen.modelBinding.modelId || undefined,
        useWorktree: node.access === 'worktree_write',
        ...(node.reasoning ? { reasoning: node.reasoning } : {}),
      }, {
        ...(dagProviderId ? { modelConnectionId: dagProviderId } : {}),
        modelBinding: frozen.modelBinding,
        recomposePrompt: (maxPromptTokens: number) => {
          const recomposed = composeDagPrompt({ ...promptInput, maxTokens: maxPromptTokens });
          return { prompt: recomposed.prompt, overflowed: recomposed.overflowed, reason: recomposed.overflowReason };
        },
      });
      const afterDispatch = this.run(runId);
      const afterNodeState = afterDispatch.state.nodes[nodeId];
      const afterAttempt = afterNodeState?.attempts.find(item => item.id === attemptId);
      if (afterAttempt) {
        afterAttempt.taskId = task.id;
        this.save(afterDispatch);
      }
      void this.watchTask(runId, nodeId, attemptId, task.id);
    } catch (error) {
      this.serialBeforeStates.delete(attemptId);
      this.controllers.delete(attemptId);
      const latestRun = this.run(runId);
      const latestNodeState = latestRun.state.nodes[nodeId];
      const latestAttempt = latestNodeState?.attempts.find(item => item.id === attemptId);
      if (latestAttempt && !latestAttempt.invalidatedAt && !['cancelled', 'completed'].includes(latestRun.status)) {
        latestAttempt.status = 'failed';
        latestAttempt.error = error instanceof Error ? error.message : String(error);
        latestAttempt.failureCategory = classifyWorkflowFailure(error);
        latestAttempt.finishedAt = now();
        latestNodeState.status = 'failed';
        latestNodeState.error = latestAttempt.error;
        latestRun.status = 'blocked';
        latestRun.error = `${node.title} 无法派发：${latestAttempt.error}`;
        this.save(latestRun);
        this.options.onSettled?.(latestRun.sessionId, latestRun.status);
      }
    }
  }

  private async waitTask(run: DagWorkflowRun, taskId: string, signal: AbortSignal) {
    const ctx = this.context(run, signal);
    for (;;) {
      if (signal.aborted) throw new Error('任务已取消');
      const [task] = await this.options.orchestrator.waitTasks(ctx, { taskIds: [taskId], timeoutMs: 1000 });
      if (!['queued', 'running'].includes(task.status)) return task;
    }
  }

  private async watchTask(runId: string, nodeId: string, attemptId: string, taskId: string) {
    const watchKey = `${runId}:${attemptId}`;
    if (this.watching.has(watchKey)) return;
    this.watching.add(watchKey);
    try {
      const initial = this.run(runId);
      const task = await this.waitTask(initial, taskId, this.controllers.get(attemptId)?.signal ?? new AbortController().signal);
      let run = this.run(runId);
      // blocked 只停止新派单。已经派出的兄弟分支仍要收录结果，否则重试失败分支后会永远等不到它们。
      // 取消、完成或已失效的尝试才不能写入终态。
      if (['cancelled', 'completed'].includes(run.status)) return;
      let nodeState = run.state.nodes[nodeId];
      let attempt = nodeState.attempts.find(item => item.id === attemptId);
      if (!attempt || attempt.invalidatedAt || nodeState.status !== 'running') return;
      // 第四轮 P2-1：暂存待保存字段到局部变量，在最后一次重读并验证尝试有效后统一赋值保存。
      const finishedAt = now();
      if (task.status !== 'completed') {
        attempt.finishedAt = finishedAt;
        attempt.status = task.status === 'cancelled' ? 'cancelled' : 'failed';
        attempt.error = task.errorMessage ?? task.summary ?? `Worker 状态：${task.status}`;
        if (attempt.status === 'failed') {
          attempt.failureCategory = classifyWorkflowFailure(new Error(attempt.error));
        }
        nodeState.status = attempt.status === 'cancelled' ? 'blocked' : 'failed';
        nodeState.error = attempt.error;
        run.status = 'blocked';
        run.error = `${run.workflow.nodes.find(node => node.id === nodeId)?.title ?? nodeId}：${attempt.error}`;
        this.save(run);
        this.options.onSettled?.(run.sessionId, run.status);
        return;
      }
      let output: string;
      try {
        output = this.options.orchestrator.readTaskOutput?.(run.sessionId, task.id) ?? (task.summary ?? '');
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        attempt.finishedAt = finishedAt;
        attempt.status = 'failed';
        attempt.error = `正式输出读取或校验失败：${message}`;
        attempt.failureCategory = classifyWorkflowFailure(error);
        nodeState.status = 'failed';
        nodeState.error = attempt.error;
        run.status = 'blocked';
        run.error = `${run.workflow.nodes.find(node => node.id === nodeId)?.title ?? nodeId}：${attempt.error}`;
        this.save(run);
        this.options.onSettled?.(run.sessionId, run.status);
        return;
      }
      // 若任务正式输出已分块落盘，DAG 状态仅保留有界预览摘要，下游派发时通过 outputRef 校验回读完整正文。
      const persistedOutput = task.summary ?? output;
      // 展示层仅保留前 100 项文件变更摘要；进展判定必须依赖真实可核验内容证据，绝不依赖本字段。
      const displayFiles = task.files.slice(0, 100).map(file => ({
        path: file.filePath, additions: file.additions, deletions: file.deletions,
      }));
      const node = run.workflow.nodes.find(item => item.id === nodeId)!;
      const beforeStates = this.serialBeforeStates.get(attemptId);
      const attemptStartedAt = attempt.startedAt;
      let computedArtifactPaths: string[] | undefined;
      let computedEvidenceStatus: 'verified' | 'confirmed_unchanged' | 'unverified' | undefined;
      let computedEvidenceReason: string | undefined;
      let computedUnverifiedPaths: string[] | undefined;
      if (node.access === 'serial_write') {
        const verifiedPaths = new Set<string>();
        // 1) 完整任务报告的改动路径（不截断 100）。
        for (const file of task.files) {
          if (file.filePath) verifiedPaths.add(file.filePath.replaceAll('\\', '/').replace(/^\.\/+/u, ''));
        }
        // 2) 归属本尝试的真实写入日志（file_writes 中 status='applied'）。
        try {
          const writeRows = this.store.all<{ filePath: string }>(
            `SELECT DISTINCT file_path AS filePath FROM file_writes
             WHERE session_id=? AND status='applied'
               AND (turn_id=? OR (turn_id=? AND created_at>=?))`,
            run.sessionId, task.id, run.turnId, attemptStartedAt,
          );
          for (const row of writeRows) {
            if (row.filePath) verifiedPaths.add(row.filePath.replaceAll('\\', '/').replace(/^\.\/+/u, ''));
          }
        } catch {
          // 简化测试夹具无写入日志时继续走基线差集核对。
        }
        if (verifiedPaths.size > 0) {
          computedEvidenceStatus = 'verified';
          computedArtifactPaths = [...verifiedPaths].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
        } else if (!beforeStates) {
          computedEvidenceStatus = 'unverified';
          computedArtifactPaths = [];
          computedEvidenceReason = '缺少串行写入执行前基线，无法核验产物归属';
        } else {
          const rootPath = this.store.workspace(run.workspaceId).rootPath;
          const after = rootPath ? await scanWorkspaceFileStates(rootPath, { ignoreRuntimeDb: true }) : { reason: '未配置工作区目录' };
          if (!after.states) {
            computedEvidenceStatus = 'unverified';
            computedArtifactPaths = [];
            computedEvidenceReason = after.reason || '无法读取串行写入执行后工作区快照';
          } else {
            const windowDiffPaths: string[] = [];
            const allKeys = new Set([...beforeStates.keys(), ...after.states.keys()]);
            for (const key of allKeys) {
              const prev = beforeStates.get(key);
              const curr = after.states.get(key);
              if (!prev || !curr || prev.kind !== curr.kind ||
                  (prev.kind === 'file' && curr.kind === 'file' &&
                    (prev.sha256 !== curr.sha256 || prev.size !== curr.size || prev.mode !== curr.mode)) ||
                  (prev.kind === 'link' && curr.kind === 'link' && prev.target !== curr.target)) {
                windowDiffPaths.push(key);
              }
            }
            windowDiffPaths.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
            if (windowDiffPaths.length === 0) {
              computedEvidenceStatus = 'confirmed_unchanged';
              computedArtifactPaths = [];
            } else {
              // 仅凭同期变化无法证明归属，绝不把 windowDiffPaths 写入 trackedArtifactPaths。
              computedEvidenceStatus = 'unverified';
              computedArtifactPaths = [];
              computedUnverifiedPaths = windowDiffPaths;
              computedEvidenceReason = `任务未提供可核验的写入记录，执行期间仅检测到同期工作区变更（${windowDiffPaths.slice(0, 10).join('、')}），无法确认产物归属`;
            }
          }
        }
      // 第五轮 P2-1：统一封装当前尝试待持久化字段，确保重读运行态后的所有出口（含 rework 三个出口）都不丢文件摘要与归属证据。
      }
      const applyCurrentAttemptState = (
        targetNodeState: DagRunState['nodes'][string],
        targetAttempt: DagRunState['nodes'][string]['attempts'][number],
      ) => {
        targetAttempt.finishedAt = finishedAt;
        targetAttempt.files = displayFiles;
        if (node.access === 'serial_write') {
          targetAttempt.artifactPaths = computedArtifactPaths;
          targetAttempt.artifactEvidenceStatus = computedEvidenceStatus;
          targetAttempt.artifactEvidenceReason = computedEvidenceReason;
          targetAttempt.unverifiedArtifactPaths = computedUnverifiedPaths;
          if (computedEvidenceStatus === 'verified' && computedArtifactPaths?.length) {
            const mergedTracked = new Set([...(targetNodeState.trackedArtifactPaths ?? []), ...computedArtifactPaths]);
            targetNodeState.trackedArtifactPaths = [...mergedTracked].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
          }
        }
      };
      if (node.access === 'serial_write') {
        // await 后重新读取以保证乐观锁 revision 一致，并统一回写暂存字段。
        run = this.run(runId);
        if (['cancelled', 'completed'].includes(run.status)) return;
        nodeState = run.state.nodes[nodeId];
        attempt = nodeState.attempts.find(item => item.id === attemptId);
        if (!attempt || attempt.invalidatedAt || nodeState.status !== 'running') return;
      }
      applyCurrentAttemptState(nodeState, attempt);
      if (!output.trim()) {
        attempt.status = 'failed';
        attempt.error = 'Worker 已完成但没有返回可交付结果';
        nodeState.status = 'failed';
        nodeState.error = attempt.error;
        run.status = 'blocked';
        run.error = attempt.error;
        this.save(run);
        this.options.onSettled?.(run.sessionId, run.status);
        return;
      }
      if (node.outputMode === 'assignments') {
        const parsed = validateAssignments(node, parseStructuredJson(output));
        if (!parsed.ok) {
          attempt.status = 'failed';
          attempt.error = parsed.message;
          attempt.finishedAt = now();
          nodeState.status = 'failed';
          nodeState.error = parsed.message;
          run.status = 'blocked';
          run.error = `${node.title} 的分工无法执行：${parsed.message}`;
          this.save(run);
          this.options.onSettled?.(run.sessionId, run.status);
          return;
        }
        for (const assignment of parsed.assignments) {
          run.state.assignments[assignment.targetId] = {
            sourceNodeId: nodeId, sourceAttemptId: attemptId, summary: parsed.summary,
            items: [assignment],
          };
        }
      }
      if (node.outputMode === 'review') {
        const parsed = parseStructuredJson(output) as { decision?: unknown; targetId?: unknown; reason?: unknown } | undefined;
        if (!parsed || !['pass', 'rework', 'block'].includes(String(parsed.decision))) {
          attempt.status = 'failed';
          attempt.error = '审查结果必须包含 decision=pass|rework|block';
          attempt.finishedAt = now();
          nodeState.status = 'failed';
          nodeState.error = attempt.error;
          run.status = 'blocked';
          run.error = `${node.title}：${attempt.error}`;
          this.save(run);
          this.options.onSettled?.(run.sessionId, run.status);
          return;
        }
        const decision = parsed.decision as 'pass' | 'rework' | 'block';
        attempt.reviewDecision = decision;
        if (decision === 'block') {
          attempt.status = 'completed';
          attempt.output = output;
          nodeState.output = output;
          nodeState.status = 'blocked';
          nodeState.error = typeof parsed.reason === 'string' ? parsed.reason : '审查阻断';
          run.status = 'blocked';
          run.error = `${node.title}：${nodeState.error}`;
          this.save(run);
          this.options.onSettled?.(run.sessionId, run.status);
          return;
        }
        if (decision === 'rework') {
          const targetId = typeof parsed.targetId === 'string' ? parsed.targetId : '';
          const rule = run.workflow.reworkRules.find(item => item.from === nodeId && item.to === targetId);
          if (!rule) {
            attempt.status = 'failed';
            attempt.error = '审查选择了未授权或不存在的返工目标';
            attempt.finishedAt = now();
            nodeState.status = 'blocked';
            nodeState.error = attempt.error;
            run.status = 'blocked';
            run.error = `${node.title}：${attempt.error}`;
            this.save(run);
            this.options.onSettled?.(run.sessionId, run.status);
            return;
          }
          const feedback = typeof parsed.reason === 'string' && parsed.reason.trim() ? parsed.reason.trim() : '审查要求修改';
          const targetNode = run.workflow.nodes.find(item => item.id === targetId);
          const targetState = run.state.nodes[targetId];
          const targetAttempt = [...(targetState?.attempts ?? [])].reverse().find(item => !item.invalidatedAt);
          const evidence = await this.collectReworkArtifactEvidence(run, targetNode, targetAttempt);
          // await 期间 run 状态可能已变更，重新读取以保持乐观锁 revision 一致，并统一合并当前审查节点自身的文件与归属证据。
          run = this.run(runId);
          if (['cancelled', 'completed'].includes(run.status)) return;
          nodeState = run.state.nodes[nodeId];
          attempt = nodeState.attempts.find(item => item.id === attemptId);
          if (!attempt || attempt.invalidatedAt || nodeState.status !== 'running') return;
          applyCurrentAttemptState(nodeState, attempt);
          attempt.reviewDecision = decision;
          attempt.finishedAt = now();
          if (!evidence.verifiable) {
            // 证据缺失时明确暂停待核对，禁止据此宣称“未变化”或自动通过。
            attempt.status = 'completed';
            attempt.output = output;
            attempt.reworkTargetId = targetId;
            nodeState.status = 'blocked';
            nodeState.error = `产物证据缺失或无法核验，已暂停等待人工处理：${evidence.reason}`;
            run.status = 'blocked';
            run.error = `${node.title}：${nodeState.error}`;
            this.save(run);
            this.options.onSettled?.(run.sessionId, run.status);
            return;
          }
          const signature = this.reworkSignature(run, rule.id, targetId, feedback, evidence.digest);
          const previousSignature = run.state.reworkSignatures?.[rule.id];
          if (previousSignature === signature) {
            // 相同目标、意见、有效输入、真实产物证据与验证结果：无实际进展，保留证据并暂停等待人工处理。
            attempt.status = 'completed';
            attempt.output = output;
            attempt.reworkTargetId = targetId;
            nodeState.status = 'blocked';
            nodeState.error = '审查要求同一返工，但目标输入、产物与验证结果均未发生变化，已暂停等待人工处理';
            run.status = 'blocked';
            run.error = `${node.title}：${nodeState.error}`;
            this.save(run);
            this.options.onSettled?.(run.sessionId, run.status);
            return;
          }
          run.state.reworkSignatures ??= {};
          run.state.reworkSignatures[rule.id] = signature;
          attempt.status = 'completed';
          attempt.output = output;
          attempt.reworkTargetId = targetId;
          run.state.reworkCounts[rule.id] = (run.state.reworkCounts[rule.id] ?? 0) + 1;
          this.invalidateAndResume(
            run, targetId, feedback,
            `${node.title} 要求 ${run.workflow.nodes.find(item => item.id === targetId)?.title ?? targetId} 返工`,
          );
          return;
        }
      }
      attempt.status = 'completed';
      attempt.output = persistedOutput;
      nodeState.output = persistedOutput;
      nodeState.status = 'completed';
      nodeState.error = undefined;
      this.markContinuable(run);
      this.save(run);
      void this.pump(runId);
    } catch (error) {
      const run = this.run(runId);
      if (['cancelled', 'completed'].includes(run.status)) return;
      const nodeState = run.state.nodes[nodeId];
      const attempt = nodeState.attempts.find(item => item.id === attemptId);
      if (attempt && !attempt.invalidatedAt && nodeState.status === 'running') {
        attempt.status = 'failed';
        attempt.error = error instanceof Error ? error.message : String(error);
        attempt.failureCategory = classifyWorkflowFailure(error);
        attempt.finishedAt = now();
        nodeState.status = 'failed';
        nodeState.error = attempt.error;
        run.status = 'blocked';
        run.error = `${run.workflow.nodes.find(node => node.id === nodeId)?.title ?? nodeId}：${attempt.error}`;
        this.save(run);
        this.options.onSettled?.(run.sessionId, run.status);
      }
    } finally {
      this.serialBeforeStates.delete(attemptId);
      this.controllers.delete(attemptId);
      this.watching.delete(watchKey);
    }
  }

  private async mergeNode(runId: string, nodeId: string, attemptId: string, resuming: boolean) {
    // 主工作区的实际写入本来就串行执行，编排侧也一次只跑一个合并节点。
    // 这样凭证序号与真实落盘顺序一致，核对时不会遇到另一个尚未记账的合法合并。
    if (this.mergingRuns.has(runId)) return;
    this.mergingRuns.add(runId);
    try {
      await this.runMergeNode(runId, nodeId, attemptId, resuming);
    } finally {
      this.mergingRuns.delete(runId);
      void this.pump(runId);
    }
  }

  private async runMergeNode(runId: string, nodeId: string, attemptId: string, resuming: boolean) {
    let run = this.run(runId);
    const nodeState = run.state.nodes[nodeId];
    const attempt = nodeState?.attempts.find(item => item.id === attemptId);
    if (!nodeState || !attempt || nodeState.status !== 'running' || attempt.status !== 'running' ||
        attempt.invalidatedAt || ['cancelled', 'completed'].includes(run.status)) return;
    if (!['running', 'awaiting_approval'].includes(run.status)) return this.pauseMerge(runId, nodeId, attempt.id);
    try {
      if (resuming) {
        // 自动续跑前先确认暂停期间已合入的产物没被删除或改写。冲突后的显式重试会继续处理
        // 尚未合入的补丁，让合并器按原来的基线检查处理冲突，不能把手工修复再次覆盖。
        const priorIssues = await this.verifyMergedArtifacts(runId);
        if (['cancelled', 'completed'].includes(this.run(runId).status)) return;
        if (priorIssues.length) {
          this.blockInFlightMerge(runId, nodeId, attempt.id, priorIssues);
          return;
        }
      }
      const sources = run.workflow.edges.filter(edge => edge.to === nodeId).map(edge => edge.from);
      // 暂停后继续的是同一次合并尝试，保留这次尝试此前已经确认的文件。
      const merged = new Set(resuming
        ? (attempt.mergeCredentials ?? []).flatMap(credential => credential.files)
        : []);
      for (const source of sources) {
        run = this.run(runId);
        let currentState = run.state.nodes[nodeId];
        let currentAttempt = currentState?.attempts.find(item => item.id === attempt.id);
        if (['cancelled', 'completed'].includes(run.status) || !currentAttempt ||
          currentAttempt.invalidatedAt || currentState.status !== 'running') return;
        const sourceState = run.state.nodes[source];
        const sourceNode = run.workflow.nodes.find(item => item.id === source)!;
        if (sourceNode.access !== 'worktree_write') continue;
        const taskId = sourceState.attempts.filter(item => item.status === 'completed').at(-1)?.taskId;
        if (!taskId) throw new Error(`${sourceNode.title} 缺少已完成的写入任务`);
        if (this.findMergeCredential(run, nodeId, source, taskId)) continue;
        const task = this.store.agentTask(taskId);
        if (task?.status === 'merged') {
          // 合并器先提交任务状态，再返回给编排器。若两者之间阻塞或应用退出，以任务状态补记凭证。
          const storedStates = this.taskMergedFileStates(run, taskId);
          this.recordMergeCredential(run, nodeId, attempt.id, {
            taskId, sourceNodeId: source,
            files: task.files.map(file => file.filePath),
            fileStates: storedStates ?? task.files.map(file => ({
              path: file.filePath, state: 'unverified' as const,
              reason: '旧合并记录没有保存合入时的文件状态，无法证明产物未被修改',
            })),
            mergedAt: task.mergedAt ?? now(),
          });
          const reconciledIssues = await this.verifyMergedArtifacts(runId);
          if (['cancelled', 'completed'].includes(this.run(runId).status)) return;
          if (reconciledIssues.length) {
            this.blockInFlightMerge(runId, nodeId, attempt.id, reconciledIssues);
            return;
          }
          continue;
        }
        if (!['running', 'awaiting_approval'].includes(run.status)) return this.pauseMerge(runId, nodeId, attempt.id);
        const result = await this.options.orchestrator.mergeTask(run.sessionId, taskId);
        run = this.run(runId);
        currentState = run.state.nodes[nodeId];
        currentAttempt = currentState?.attempts.find(item => item.id === attempt.id);
        const credential = {
          taskId, sourceNodeId: source, files: [...new Set(result.mergedFiles)],
          fileStates: this.normalizeMergeFileStates(run,
            result.mergedFileStates ?? result.mergedFiles.map(path => ({
              path, state: 'unverified' as const,
              reason: '合并器没有返回落盘后的文件状态，无法证明产物未被修改',
            }))),
          mergedAt: result.task.mergedAt ?? now(),
        };
        if (currentAttempt) {
          // 即使运行已取消/已完成或当前尝试已失效，也要先将真实合入结果补证在原尝试下作审计，
          // 绝不复活终态，也不记功到新尝试。若遇并发 abort()/retry() 乐观锁冲突则重读重试一次。
          try {
            this.recordMergeCredential(run, nodeId, attempt.id, credential, { allowInvalidated: true });
          } catch (error) {
            if (error instanceof ApiError && error.code === 40901) {
              run = this.run(runId);
              currentState = run.state.nodes[nodeId];
              currentAttempt = currentState?.attempts.find(item => item.id === attempt.id);
              if (currentAttempt) {
                this.recordMergeCredential(run, nodeId, attempt.id, credential, { allowInvalidated: true });
              }
            } else {
              throw error;
            }
          }
        }
        if (['cancelled', 'completed'].includes(run.status) || !currentAttempt ||
          currentAttempt.invalidatedAt) return;
        for (const file of credential.files) merged.add(file);
      }
      run = this.run(runId);
      const currentState = run.state.nodes[nodeId];
      const currentAttempt = currentState?.attempts.find(item => item.id === attempt.id);
      if (['cancelled', 'completed'].includes(run.status) || !currentAttempt ||
        currentAttempt.invalidatedAt) return;
      if (!merged.size) {
        // 只做恢复核对的重试不会再调用合并器。节点完成前直接复核一次，避免界面短暂显示完成。
        const issues = await this.verifyMergedArtifacts(runId);
        if (['cancelled', 'completed'].includes(this.run(runId).status)) return;
        if (issues.length) {
          this.blockInFlightMerge(runId, nodeId, attempt.id, issues);
          return;
        }
      }
      currentAttempt.status = 'completed';
      currentAttempt.finishedAt = now();
      const verifiedFiles = new Set(currentState.attempts.filter(item => !item.invalidatedAt)
        .flatMap(item => item.mergeCredentials ?? []).flatMap(credential => credential.files));
      currentAttempt.output = merged.size
        ? `已合并文件：\n${[...merged].join('\n')}`
        : verifiedFiles.size ? `已核对合并文件：\n${[...verifiedFiles].join('\n')}` : '无需合并文件';
      currentState.output = currentAttempt.output;
      currentState.status = 'completed';
      this.markContinuable(run);
      this.save(run);
    } catch (error) {
      const current = this.run(runId);
      const currentState = current.state.nodes[nodeId];
      const currentAttempt = currentState?.attempts.find(item => item.id === attempt.id);
      if (['cancelled', 'completed'].includes(current.status) || !currentAttempt ||
        currentAttempt.invalidatedAt || currentState.status !== 'running') return;
      currentAttempt.status = 'failed';
      currentAttempt.error = error instanceof Error ? error.message : String(error);
      currentAttempt.finishedAt = now();
      currentState.status = 'failed';
      currentState.error = currentAttempt.error;
      current.status = 'blocked';
      current.error = `合并冲突或无法核对，已暂停：${currentAttempt.error}`;
      this.save(current);
      this.options.onSettled?.(current.sessionId, current.status);
    }
  }

  /**
   * 合并流程已经取得一个补丁的有效结果后，如果整图因其他分支阻塞，就只暂停后续补丁。
   * 已合入的任务和凭证均已落盘；阻塞解除后由普通调度继续同一次尝试。
   */
  private pauseMerge(runId: string, nodeId: string, attemptId: string) {
    const run = this.run(runId);
    if (['cancelled', 'completed'].includes(run.status)) return;
    const nodeState = run.state.nodes[nodeId];
    const attempt = nodeState?.attempts.find(item => item.id === attemptId);
    if (!nodeState || !attempt || attempt.invalidatedAt || nodeState.status !== 'running') return;
    attempt.status = 'paused';
    nodeState.status = 'waiting';
    nodeState.error = '其他分支阻塞，已保存已合入凭证并暂停后续合并；恢复后只处理剩余补丁';
    this.save(run);
  }

  private findMergeCredential(run: DagWorkflowRun, nodeId: string, sourceNodeId: string, taskId: string) {
    return run.state.nodes[nodeId]?.attempts
      .filter(attempt => !attempt.invalidatedAt)
      .flatMap(attempt => attempt.mergeCredentials ?? [])
      .find(credential => credential.sourceNodeId === sourceNodeId && credential.taskId === taskId);
  }

  private recordMergeCredential(
    run: DagWorkflowRun,
    nodeId: string,
    attemptId: string,
    credential: Omit<DagMergeCredential, 'sequence'>,
    options?: { allowInvalidated?: boolean; skipSave?: boolean },
  ): boolean {
    const attempt = run.state.nodes[nodeId]?.attempts.find(item => item.id === attemptId);
    if (!attempt) return false;
    if (attempt.invalidatedAt && !options?.allowInvalidated) return false;
    // 以 (run.id, nodeId, attemptId, sourceNodeId, taskId) 作为幂等去重键；
    // 对有效尝试还沿用既有跨有效尝试查重，防止同一补丁重复记账。
    const duplicateInAttempt = (attempt.mergeCredentials ?? []).some(
      item => item.sourceNodeId === credential.sourceNodeId && item.taskId === credential.taskId,
    );
    if (duplicateInAttempt) return false;
    if (!attempt.invalidatedAt && this.findMergeCredential(run, nodeId, credential.sourceNodeId, credential.taskId)) {
      return false;
    }
    const existingSequence = Math.max(0, ...Object.values(run.state.nodes).flatMap(nodeState =>
      nodeState.attempts.flatMap(item => (item.mergeCredentials ?? []).map(value => value.sequence ?? 0))));
    const sequence = Math.max(run.state.nextMergeSequence ?? 1, existingSequence + 1);
    run.state.nextMergeSequence = sequence + 1;
    const fileStates = credential.fileStates.length || !credential.files.length
      ? credential.fileStates
      : credential.files.map(path => ({
        path, state: 'unverified' as const,
        reason: '合并凭证没有保存落盘后的文件状态，无法证明产物未被修改',
      }));
    attempt.mergeCredentials = [...(attempt.mergeCredentials ?? []), {
      ...credential, files: [...new Set(credential.files)], fileStates, sequence,
    }];
    if (!options?.skipSave) this.save(run);
    return true;
  }

  /** 按 task_merged 事件扫描并补齐尚未落盘的合并凭证，仅记在原合并尝试下作审计。 */
  private reconcileMergedCredentialsFromEvents(run: DagWorkflowRun): boolean {
    let changed = false;
    for (const node of run.workflow.nodes) {
      if (node.kind !== 'merge') continue;
      const mergeState = run.state.nodes[node.id];
      const attempts = mergeState?.attempts ?? [];
      if (!attempts.length) continue;
      const sources = run.workflow.edges.filter(edge => edge.to === node.id).map(edge => edge.from);
      for (const source of sources) {
        const sourceNode = run.workflow.nodes.find(item => item.id === source);
        if (sourceNode?.access !== 'worktree_write') continue;
        const sourceTaskId = run.state.nodes[source]?.attempts.filter(item => item.status === 'completed').at(-1)?.taskId;
        if (!sourceTaskId) continue;
        // 查重覆盖全部尝试（含已失效尝试），避免对同一 (source, sourceTaskId) 重复补证。
        const alreadyRecorded = attempts.some(attempt =>
          (attempt.mergeCredentials ?? []).some(
            credential => credential.sourceNodeId === source && credential.taskId === sourceTaskId,
          ));
        if (alreadyRecorded) continue;
        const row = this.store.get<{ payloadJson: string; createdAt: string }>(
          `SELECT payload_json AS payloadJson, created_at AS createdAt FROM events
           WHERE session_id=? AND type='task_merged' AND json_extract(payload_json,'$.taskId')=?
           ORDER BY seq DESC LIMIT 1`, run.sessionId, sourceTaskId);
        if (!row) continue;
        const task = this.store.agentTask(sourceTaskId);
        let mergedFiles = task?.files.map(file => file.filePath) ?? [];
        let mergedAt = task?.mergedAt ?? row.createdAt ?? now();
        try {
          const payload = JSON.parse(row.payloadJson) as { mergedFiles?: unknown; task?: { mergedAt?: unknown } };
          if (Array.isArray(payload.mergedFiles)) {
            const files = payload.mergedFiles.filter((value): value is string => typeof value === 'string');
            if (files.length) mergedFiles = files;
          }
          if (typeof payload.task?.mergedAt === 'string') mergedAt = payload.task.mergedAt;
        } catch {
          // 忽略损坏的附加字段，回退到任务记录。
        }
        // 按 mergedAt 匹配归属的原尝试：绝不记功到 startedAt > mergedAt 的新尝试。
        const mergedMs = Date.parse(mergedAt);
        let targetAttempt = undefined;
        if (Number.isFinite(mergedMs)) {
          for (let i = attempts.length - 1; i >= 0; i--) {
            const startedMs = Date.parse(attempts[i].startedAt ?? '');
            if (Number.isFinite(startedMs) && startedMs <= mergedMs) {
              targetAttempt = attempts[i];
              break;
            }
          }
          // 若所有候选尝试的 startedAt 都晚于 mergedAt（均为后续新尝试），跳过补证以免张冠李戴。
          if (!targetAttempt && attempts.every(item => Number.isFinite(Date.parse(item.startedAt ?? '')))) {
            continue;
          }
        }
        if (!targetAttempt) {
          targetAttempt = attempts.find(item => item.status === 'running') ?? attempts[0];
        }
        const storedStates = this.taskMergedFileStates(run, sourceTaskId);
        const recorded = this.recordMergeCredential(run, node.id, targetAttempt.id, {
          taskId: sourceTaskId,
          sourceNodeId: source,
          files: mergedFiles,
          fileStates: storedStates ?? mergedFiles.map(path => ({
            path, state: 'unverified' as const,
            reason: '恢复补证时缺少完整合并文件状态，无法证明产物未被修改',
          })),
          mergedAt,
        }, { allowInvalidated: true, skipSave: true });
        if (recorded) changed = true;
      }
    }
    return changed;
  }

  private normalizeMergeFileStates(
    run: DagWorkflowRun,
    states: readonly DagMergedFileState[],
  ): DagMergedFileState[] {
    const rootPath = this.store.workspace(run.workspaceId).rootPath;
    const repoRoot = rootPath ? detectGitRepo(rootPath) ?? rootPath : null;
    return states.map(state => {
      if (state.state === 'unverified') return { ...state };
      if (state.state === 'file' && (!Number.isSafeInteger(state.size) || state.size! < 0 ||
          !/^[a-f0-9]{64}$/u.test(state.sha256 ?? ''))) {
        return { path: state.path, state: 'unverified', reason: '合并文件状态格式不完整' };
      }
      try {
        if (!rootPath || !repoRoot || isAbsolute(state.path)) throw new Error('路径不是工作区相对路径');
        const workspaceRelative = relative(rootPath, resolve(repoRoot, state.path));
        if (!workspaceRelative || workspaceRelative === '..' || workspaceRelative.startsWith('..' + sep) ||
            isAbsolute(workspaceRelative)) throw new Error('产物位于已授权工作区之外');
        const normalized = workspaceRelative.split(sep).join('/');
        workspacePath(rootPath, normalized, true);
        return { ...state, path: normalized };
      } catch {
        return {
          path: state.path, state: 'unverified',
          reason: '无法把合并产物定位到当前运行工作区，未自动按当前目录猜测',
        };
      }
    });
  }

  private taskMergedFileStates(run: DagWorkflowRun, taskId: string): DagMergedFileState[] | undefined {
    const row = this.store.get<{ payloadJson: string }>(
      `SELECT payload_json AS payloadJson FROM events
       WHERE session_id=? AND type='task_merged' AND json_extract(payload_json,'$.taskId')=?
       ORDER BY seq DESC LIMIT 1`, run.sessionId, taskId);
    if (!row) return undefined;
    try {
      const payload = JSON.parse(row.payloadJson) as { mergedFileStates?: unknown };
      if (!Array.isArray(payload.mergedFileStates) || !payload.mergedFileStates.length) return undefined;
      const states = payload.mergedFileStates as Array<Record<string, unknown>>;
      if (!states.every(state => typeof state.path === 'string' &&
          (state.state === 'missing' || state.state === 'file' && typeof state.size === 'number' &&
            typeof state.sha256 === 'string'))) return undefined;
      return this.normalizeMergeFileStates(run, states as unknown as DagMergedFileState[]);
    } catch {
      return undefined;
    }
  }

  private expectedMergeArtifacts(run: DagWorkflowRun): ExpectedMergeArtifact[] {
    const values: ExpectedMergeArtifact[] = [];
    for (const [mergeNodeId, nodeState] of Object.entries(run.state.nodes)) {
      if (run.workflow.nodes.find(node => node.id === mergeNodeId)?.kind !== 'merge') continue;
      for (const attempt of nodeState.attempts.filter(item => !item.invalidatedAt)) {
        for (const credential of attempt.mergeCredentials ?? []) {
          const fileStates = Array.isArray(credential.fileStates) && credential.fileStates.length
            ? credential.fileStates
            : credential.files.map(path => ({
              path, state: 'unverified' as const,
              reason: '旧合并凭证没有保存合入时的文件状态，无法证明产物未被修改',
            }));
          for (const state of fileStates) {
            values.push({
              ...state, mergeNodeId,
              sequence: Number.isFinite(credential.sequence) ? credential.sequence : undefined,
              mergedAt: credential.mergedAt,
            });
          }
        }
      }
    }
    values.sort((left, right) => {
      if (left.sequence !== undefined && right.sequence !== undefined && left.sequence !== right.sequence) {
        return left.sequence - right.sequence;
      }
      if ((left.sequence === undefined) !== (right.sequence === undefined)) return left.sequence === undefined ? -1 : 1;
      return left.mergedAt.localeCompare(right.mergedAt);
    });
    const latest = new Map<string, ExpectedMergeArtifact>();
    for (const value of values) latest.set(value.path, value);
    return [...latest.values()];
  }

  private async verifyMergedArtifacts(runId: string): Promise<MergeArtifactIssue[]> {
    const run = this.run(runId);
    const expected = this.expectedMergeArtifacts(run);
    if (!expected.length) return [];
    const rootPath = this.store.workspace(run.workspaceId).rootPath;
    if (!rootPath) {
      return expected.map(item => ({
        path: item.path, mergeNodeId: item.mergeNodeId,
        reason: '当前运行的工作区目录不可用，无法核对重试产物',
      }));
    }
    const issues = await Promise.all(expected.map(async item => {
      if (item.state === 'unverified') {
        return {
          path: item.path, mergeNodeId: item.mergeNodeId,
          reason: item.reason ?? '无法确认合入时的文件状态',
        };
      }
      let target: string;
      try {
        target = workspacePath(rootPath, item.path, true);
      } catch {
        return {
          path: item.path, mergeNodeId: item.mergeNodeId,
          reason: '路径已越界、变为链接或无法安全读取',
        };
      }
      const currentInfo = fileInfo(target);
      if (!currentInfo) {
        return item.state === 'missing' ? undefined : {
          path: item.path, mergeNodeId: item.mergeNodeId, reason: '文件已被删除',
        };
      }
      if (!currentInfo.isFile()) {
        return {
          path: item.path, mergeNodeId: item.mergeNodeId,
          reason: item.state === 'missing' ? '预期已删除，但当前路径重新出现其他类型文件' : '不再是可以核对的普通文件',
        };
      }
      if (item.state === 'missing') {
        return {
          path: item.path, mergeNodeId: item.mergeNodeId,
          reason: '预期已删除，但当前文件重新出现',
        };
      }
      const digest = await digestRegularFile(target);
      if (!digest) {
        return {
          path: item.path, mergeNodeId: item.mergeNodeId,
          reason: '当前文件无法读取或在核对期间持续变化',
        };
      }
      if (digest.size !== item.size) {
        return {
          path: item.path, mergeNodeId: item.mergeNodeId,
          reason: `文件大小已变化（预期 ${item.size} 字节，当前 ${digest.size} 字节）`,
        };
      }
      if (digest.sha256 !== item.sha256) {
        return {
          path: item.path, mergeNodeId: item.mergeNodeId,
          reason: '文件内容已变化',
        };
      }
      if (process.platform !== 'win32' && item.mode !== undefined && (digest.mode & 0o777) !== (item.mode & 0o777)) {
        return {
          path: item.path, mergeNodeId: item.mergeNodeId,
          reason: `文件权限已变化（预期 ${(item.mode & 0o777).toString(8)}，当前 ${(digest.mode & 0o777).toString(8)}）`,
        };
      }
      return undefined;
    }));
    return issues.filter((issue): issue is MergeArtifactIssue => Boolean(issue));
  }

  private mergeArtifactSummary(issues: readonly MergeArtifactIssue[]) {
    return issues.map(issue => `${issue.path}（${issue.reason}）`).join('；');
  }

  /** 交付前核对失败只阻断运行，保留用户当前文件，不把旧补丁再次覆盖上去。 */
  private blockForMergeVerification(runId: string, issues: readonly MergeArtifactIssue[]) {
    const run = this.run(runId);
    if (['cancelled', 'completed'].includes(run.status)) return;
    const grouped = new Map<string, MergeArtifactIssue[]>();
    for (const issue of issues) grouped.set(issue.mergeNodeId, [...grouped.get(issue.mergeNodeId) ?? [], issue]);
    for (const [nodeId, nodeIssues] of grouped) {
      const nodeState = run.state.nodes[nodeId];
      if (!nodeState) continue;
      nodeState.status = 'blocked';
      nodeState.error = `合并产物核对未通过：${this.mergeArtifactSummary(nodeIssues)}。当前文件未被覆盖，请恢复预期产物后显式重试`;
    }
    run.status = 'blocked';
    run.error = `合并产物核对未通过，已暂停且未覆盖当前文件：${this.mergeArtifactSummary(issues)}`;
    this.save(run);
    this.options.onSettled?.(run.sessionId, run.status);
  }

  private blockInFlightMerge(
    runId: string,
    nodeId: string,
    attemptId: string,
    issues: readonly MergeArtifactIssue[],
  ) {
    const run = this.run(runId);
    if (['cancelled', 'completed'].includes(run.status)) return;
    const nodeState = run.state.nodes[nodeId];
    const attempt = nodeState?.attempts.find(item => item.id === attemptId);
    if (!nodeState || !attempt || attempt.invalidatedAt) return;
    const detail = this.mergeArtifactSummary(issues);
    attempt.status = 'failed';
    attempt.finishedAt = now();
    attempt.error = `合并产物核对未通过：${detail}`;
    nodeState.status = 'blocked';
    nodeState.error = `${attempt.error}。当前文件未被覆盖，请恢复预期产物后显式重试`;
    run.status = 'blocked';
    run.error = `合并产物核对未通过，已暂停且未覆盖当前文件：${detail}`;
    this.save(run);
    this.options.onSettled?.(run.sessionId, run.status);
  }

  /**
   * 先把失效状态落盘，再等待被取消的 Worker 真正退出。只有全部退出后才允许
   * 调度器派发新尝试，避免旧 Worker 在返工提交后继续写入。
   */
  private invalidateAndResume(run: DagWorkflowRun, targetId: string, feedback: string, reason: string) {
    const affected = invalidatedByRework(run.workflow, targetId);
    const at = now();
    const cancellations: Array<Promise<{ cancelled: boolean; task: { status: string } }>> = [];
    for (const affectedId of affected) {
      const affectedNode = run.state.nodes[affectedId];
      if (!affectedNode) continue;
      for (const old of affectedNode.attempts) {
        if (old.status === 'running') {
          this.controllers.get(old.id)?.abort();
          if (old.taskId) {
            cancellations.push(this.options.orchestrator.cancelSessionTask(run.sessionId, old.taskId));
          }
        }
        old.invalidatedAt ??= at;
        old.invalidatedReason ??= reason;
      }
      affectedNode.status = 'waiting';
      affectedNode.output = undefined;
      affectedNode.error = undefined;
      delete affectedNode.approvedAt;
      delete affectedNode.approvedBy;
      if (affectedId === targetId) affectedNode.reworkFeedback = feedback;
    }
    for (const target of Object.keys(run.state.assignments)) {
      if (affected.has(target)) delete run.state.assignments[target];
    }
    run.state.validations = [];
    run.error = undefined;
    this.markContinuable(run);
    this.save(run);
    if (!cancellations.length) {
      void this.pump(run.id);
      return run;
    }
    void Promise.allSettled(cancellations).then(results => {
      const stillRunning = results.some(result => result.status === 'rejected' ||
        (result.status === 'fulfilled' && ['queued', 'running'].includes(result.value.task.status)));
      if (stillRunning) {
        const current = this.run(run.id);
        if (!['running', 'awaiting_approval'].includes(current.status)) return;
        current.status = 'blocked';
        current.error = '旧 Worker 尚未确认退出，系统已暂停，不能同时启动新的写入尝试';
        this.save(current);
        this.options.onSettled?.(current.sessionId, current.status);
        return;
      }
      return this.pump(run.id);
    });
    return run;
  }

  /**
   * 仅归一化明显运行噪声（轮次号、UUID、ISO 时间戳、毫秒耗时），保留代码与结构化内容中有语义的空白。
   */
  private normalizeRuntimeNoise(text: string): string {
    return text
      .replace(/第\s*\d+\s*轮/gu, '第 N 轮')
      .replace(/\bround\s*[:#]?\s*\d+\b/giu, 'round N')
      .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/giu, '<uuid>')
      .replace(/\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z\b/gu, '<ts>')
      .replace(/\b\d+(?:\.\d+)?\s*ms\b/giu, '<ms>')
      .trim();
  }

  /**
   * P1-2：按节点类型收集真实可核验的产物内容证据。
   * - serial_write：全工作区真实文件内容摘要（不截断 100 文件，不纳入自由文本摘要）；
   * - worktree_write：任务候选树或已核验合并文件状态（不纳入自由文本摘要）；
   * - read_only / 文本交付节点：归一化运行噪声但保留语义空白的有效输出。
   */
  private async collectReworkArtifactEvidence(
    run: DagWorkflowRun,
    node: DagNode | undefined,
    attempt: DagRunState['nodes'][string]['attempts'][number] | undefined,
  ): Promise<{ verifiable: true; digest: string } | { verifiable: false; reason: string }> {
    if (!node || !attempt) {
      return { verifiable: false, reason: '缺少目标节点或有效执行尝试记录' };
    }
    if (node.access === 'serial_write') {
      const rootPath = this.store.workspace(run.workspaceId).rootPath;
      if (!rootPath) return { verifiable: false, reason: '当前工作空间未绑定目录，无法核验磁盘文件变化' };
      const nodeState = run.state.nodes[node.id];
      const scopedSet = new Set<string>([
        ...(nodeState?.trackedArtifactPaths ?? []),
        ...(attempt.artifactPaths ?? []),
      ]);
      // 第四轮 P1-2：归属未核验或缺少基线时明确暂停等待人工核实，绝不当成进展或确定无变化。
      if (attempt.artifactEvidenceStatus === 'unverified') {
        return { verifiable: false, reason: attempt.artifactEvidenceReason || '串行写入缺少可核验的产物归属证据' };
      }
      if (!attempt.artifactEvidenceStatus && scopedSet.size === 0) {
        return { verifiable: false, reason: '串行写入尝试缺少基线或可核验的产物归属证据' };
      }
      const dep = await captureWorkspaceDependencyDigest(rootPath);
      if (!dep.ok) {
        return { verifiable: false, reason: dep.reason || '无法核验工作区关键依赖配置' };
      }
      if (scopedSet.size > 0) {
        const scoped = await digestScopedWorkspaceFiles(rootPath, [...scopedSet]);
        if (!scoped.ok) {
          return { verifiable: false, reason: scoped.reason || '无法读取归属目标产物文件' };
        }
        return {
          verifiable: true,
          digest: createHash('sha256').update(JSON.stringify({
            kind: 'serial_write_scoped',
            pathsDigest: scoped.digest,
            dependencyDigest: dep.digest,
          })).digest('hex'),
        };
      }
      // 已通过执行前后完整基线对比确认无改动（confirmed_unchanged）。
      return {
        verifiable: true,
        digest: createHash('sha256').update(JSON.stringify({
          kind: 'serial_write_confirmed_unchanged',
          dependencyDigest: dep.digest,
        })).digest('hex'),
      };
    }
    if (node.access === 'worktree_write') {
      const task = attempt.taskId ? this.store.agentTask(attempt.taskId) : undefined;
      const candidateTree = task?.draft?.candidateTree;
      if (candidateTree) {
        return {
          verifiable: true,
          digest: createHash('sha256').update(JSON.stringify({
            kind: 'worktree_candidate_tree',
            candidateTree,
            overrides: task?.draft?.overrides ?? [],
          })).digest('hex'),
        };
      }
      const mergedCredentials = Object.values(run.state.nodes)
        .flatMap(state => state.attempts.filter(item => !item.invalidatedAt))
        .flatMap(item => item.mergeCredentials ?? [])
        .filter(cred => cred.sourceNodeId === node.id && (!attempt.taskId || cred.taskId === attempt.taskId));
      if (mergedCredentials.length) {
        const states = mergedCredentials
          .flatMap(cred => cred.fileStates.map(s => ({
            path: s.path, state: s.state, size: s.size ?? null, sha256: s.sha256 ?? null,
          })))
          .sort((a, b) => a.path.localeCompare(b.path));
        if (states.length > 0 && states.every(item => item.state !== 'unverified')) {
          return {
            verifiable: true,
            digest: createHash('sha256').update(JSON.stringify({ kind: 'worktree_merged_states', states })).digest('hex'),
          };
        }
      }
      // 隔离工作树尚未产出任何可核验凭证或候选树时，明确视为无法核验而非空变更。
      return {
        verifiable: false,
        reason: task?.files?.length
          ? '隔离工作树任务缺少候选树与已核验合并文件状态'
          : '隔离工作树尝试缺少可复核的文件状态或候选树证据',
      };
    }
    // 只读 / 文本交付节点：比较归一化运行噪声但保留有语义空白的有效输出。
    return {
      verifiable: true,
      digest: createHash('sha256').update(JSON.stringify({
        kind: 'text_output',
        output: this.normalizeRuntimeNoise(attempt.output ?? ''),
      })).digest('hex'),
    };
  }

  /** 生成自动返工进度指纹：排除时间戳、请求 ID、轮次号等噪声，只保留可验证输入、真实产物证据与验证结果。 */
  private reworkSignature(
    run: DagWorkflowRun,
    ruleId: string,
    targetId: string,
    feedback: string,
    artifactDigest: string,
  ) {
    const node = run.workflow.nodes.find(item => item.id === targetId);
    const upstream = run.workflow.edges
      .filter(edge => edge.to === targetId)
      .map(edge => edge.from)
      .sort()
      .map(id => ({
        id,
        status: run.state.nodes[id]?.status ?? null,
        output: this.normalizeRuntimeNoise(run.state.nodes[id]?.output ?? ''),
      }));
    const payload = {
      ruleId,
      targetId,
      feedback: this.normalizeRuntimeNoise(feedback),
      input: {
        workflowPrompt: run.workflow.globalPrompt ?? '',
        nodePrompt: node?.prompt ?? '',
        modulePrompt: node?.modulePrompt ?? '',
        upstream,
        assignment: run.state.assignments[targetId] ?? null,
      },
      artifactDigest,
      validations: run.state.validations.map(validation => ({
        actionId: validation.actionId,
        status: validation.status,
        summary: this.normalizeRuntimeNoise(validation.summary ?? ''),
        configDigest: validation.configDigest,
        contentDigest: validation.contentDigest ?? null,
        finalContentDigest: validation.finalContentDigest ?? null,
      })),
    };
    return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
  }

  decide(runId: string, input: DagDecisionInput) {
    const run = this.run(runId);
    if (run.revision !== input.expectedRevision) throw new ApiError(40901, '运行已变化，请刷新后重试');
    const nodeState = run.state.nodes[input.nodeId];
    const node = run.workflow.nodes.find(item => item.id === input.nodeId);
    const current = nodeState?.attempts.at(-1);
    if (!node || !nodeState || !current || current.id !== input.attemptId || nodeState.status !== 'awaiting_approval') {
      throw new ApiError(40901, '该确认已处理或已失效');
    }
    const validationActions = input.decision === 'approve' ? [...new Set(input.validationActions ?? [])] : [];
    const requiredActions = run.workflow.requiredActions ?? [];
    if (input.decision === 'approve' && requiredActions.length) {
      const missing = requiredActions.filter(action => !validationActions.includes(action));
      if (missing.length) throw new ApiError(40001, `批准方案时还需要明确勾选必需验证：${missing.join('、')}`);
      const workspace = this.store.workspace(run.workspaceId);
      const config = this.store.getWorkspaceProjectActions(run.workspaceId);
      const enabled = new Set(projectActionPresets(config, workspace.rootPath).filter(preset => preset.enabled).map(preset => preset.id));
      const disabled = validationActions.filter(action => !enabled.has(action));
      if (disabled.length) throw new ApiError(40001, `以下项目验证尚未启用：${disabled.join('、')}`);
      if (validationActions.some(action => !isNpmProjectAction(action)) && config.trusted !== true) {
        throw new ApiError(40001, '请先在项目设置中开启本机项目信任，再批准项目验证');
      }
      this.validationGrants.set(run.id, createValidationGrants(validationActions, config, workspace.rootPath));
    }
    run.state.decisions.push({
      id: randomUUID(), nodeId: input.nodeId, attemptId: input.attemptId,
      decision: input.decision, feedback: input.feedback, actor: 'user', createdAt: now(),
      ...(validationActions.length ? { validationActions } : {}),
    });
    if (input.decision === 'reject') {
      current.status = 'cancelled';
      current.finishedAt = now();
      nodeState.status = 'blocked';
      nodeState.error = input.feedback || '用户拒绝继续';
      run.status = 'blocked';
      run.error = `${node.title}：${nodeState.error}`;
      this.save(run);
      this.options.onSettled?.(run.sessionId, run.status);
      return run;
    }
    current.status = 'completed';
    current.finishedAt = now();
    if (input.decision === 'approve') {
      nodeState.status = 'completed';
      nodeState.approvedAt = now();
      nodeState.approvedBy = 'user';
      nodeState.output = `已由用户批准${input.feedback ? `：${input.feedback}` : ''}`;
      this.markContinuable(run);
      this.save(run);
      void this.pump(run.id);
      return run;
    }
    if (!input.targetId) throw new ApiError(40001, '要求修改时请指定上游返工目标');
    if (!validateDag(run.workflow).ancestors[input.nodeId]?.includes(input.targetId)) {
      throw new ApiError(40001, '返工目标不在当前节点的普通上游路径中');
    }
    return this.invalidateAndResume(
      run, input.targetId, input.feedback || '用户要求修改方案', `${node.title} 要求上游返工`,
    );
  }

  retry(
    runId: string,
    nodeId: string,
    expectedRevision: number,
    optionsOrFeedback: string | Partial<Omit<DagRetryNodeInput, 'nodeId' | 'expectedRevision'>> = '',
  ): DagWorkflowRun | Promise<DagWorkflowRun> {
    const run = this.run(runId);
    if (run.revision !== expectedRevision) throw new ApiError(40901, '运行已变化，请刷新后重试');
    if (['completed', 'cancelled'].includes(run.status)) {
      throw new ApiError(40901, run.status === 'cancelled'
        ? '运行已停止，不能重试；请重新发起一次运行'
        : '运行已经完成，不能重试节点');
    }
    const state = run.state.nodes[nodeId];
    const node = run.workflow.nodes.find(item => item.id === nodeId);
    if (!state || !node) throw new ApiError(40001, '节点不存在');
    const options = typeof optionsOrFeedback === 'string'
      ? { feedback: optionsOrFeedback }
      : optionsOrFeedback;
    const feedback = options.feedback ?? '';
    const frozen = run.state.bindings?.[nodeId];
    const prevHarnessId = frozen?.harnessId ?? node.harnessId;
    const prevSource = frozen?.modelBinding.source ?? node.modelSource;
    const prevConnectionId = frozen?.modelBinding.source === 'creaone'
      ? (frozen.modelBinding.connectionId ?? '')
      : (node.modelSource === 'creaone' ? (node.sharedConnectionId ?? '') : '');
    const prevModelId = frozen?.modelBinding.modelId ?? node.modelId;

    const nextHarnessId = options.harnessId ?? prevHarnessId;
    const harnessChanged = nextHarnessId !== prevHarnessId;
    const explicitSourceOrConnProvided =
      options.modelSource !== undefined || options.sharedConnectionId !== undefined;
    const hasExplicitConnection = options.sharedConnectionId !== undefined && options.sharedConnectionId !== '';
    const nextSource = explicitSourceOrConnProvided
      ? (options.modelSource ?? (
        hasExplicitConnection
          ? 'creaone'
          : options.sharedConnectionId === ''
            ? 'native'
            : (harnessChanged ? (prevSource === 'native' ? 'native' : 'inherit') : prevSource)
      ))
      : (harnessChanged ? (prevSource === 'native' ? 'native' : 'inherit') : prevSource);
    const nextSharedConnectionId = nextSource !== 'creaone'
      ? undefined
      : (options.sharedConnectionId !== undefined
        ? options.sharedConnectionId
        : (harnessChanged ? undefined : (prevConnectionId || undefined)));
    const sourceChanged = explicitSourceOrConnProvided && nextSource !== prevSource;
    const connectionChanged = explicitSourceOrConnProvided && nextSource === 'creaone' &&
      (nextSharedConnectionId ?? '') !== prevConnectionId;
    // 只有明确切换引擎、来源、连接 ID 或显式传 confirmRouteChange=true 才允许重绑新连接；
    // 只改 reasoning、只改 modelId 或原样回传原连接 ID 均保留原冻结版本并严格校验。
    const isExplicitNewRoute =
      harnessChanged || sourceChanged || connectionChanged || options.confirmRouteChange === true;
    const modelChanged = options.modelId !== undefined && options.modelId !== prevModelId;
    const reasoningProvided = options.reasoning !== undefined;

    const applyResolvedRoute = (
      targetRun: DagWorkflowRun,
      resolvedHarnessId: string,
      binding: WorkflowModelBinding,
    ) => {
      const targetNode = targetRun.workflow.nodes.find(item => item.id === nodeId)!;
      if (!targetRun.state.bindings) targetRun.state.bindings = {};
      targetRun.state.bindings[nodeId] = { harnessId: resolvedHarnessId, modelBinding: binding };
      // 仅更新当前运行快照中的目标节点路由，绝不改动原模板或节点权限/工作目录。
      targetNode.harnessId = resolvedHarnessId;
      targetNode.modelSource = binding.source;
      targetNode.modelId = binding.modelId;
      if (binding.source === 'creaone' && binding.connectionId) {
        targetNode.sharedConnectionId = binding.connectionId;
      } else {
        delete targetNode.sharedConnectionId;
      }
      if (options.reasoning === 'auto') delete targetNode.reasoning;
      else if (options.reasoning) targetNode.reasoning = options.reasoning;
    };
    const commitRetry = (targetRun: DagWorkflowRun) => {
      const targetState = targetRun.state.nodes[nodeId];
      const targetNode = targetRun.workflow.nodes.find(item => item.id === nodeId)!;
      if (!['failed', 'blocked'].includes(targetState.status)) {
        if (!(targetRun.status === 'blocked' && targetState.status === 'completed' && targetNode.kind === 'agent')) {
          throw new ApiError(40001, '当前节点不需要重试');
        }
        this.invalidateAndResume(
          targetRun, nodeId, feedback || '请核对阻塞原因并重新完成该节点',
          feedback || '用户基于最终验证或阻塞原因要求重新执行',
        );
      } else {
        targetState.status = 'waiting';
        targetState.error = undefined;
        if (feedback) targetState.reworkFeedback = feedback;
        this.markContinuable(targetRun);
        this.save(targetRun);
        void this.pump(runId);
      }
      return targetRun;
    };
    if (isExplicitNewRoute) {
      if (node.kind !== 'agent') throw new ApiError(40001, '只有 Agent 节点支持切换模型或引擎重试');
      const routeIdentityChanged =
        harnessChanged ||
        nextSource !== prevSource ||
        (nextSharedConnectionId ?? '') !== prevConnectionId;
      const nextModelId = options.modelId !== undefined
        ? options.modelId
        : (routeIdentityChanged ? '' : prevModelId);
      const candidateNode: Pick<DagNode, 'modelSource' | 'sharedConnectionId' | 'modelId'> = {
        modelSource: nextSource,
        ...(nextSharedConnectionId ? { sharedConnectionId: nextSharedConnectionId } : {}),
        modelId: nextModelId,
      };
      if (nextHarnessId === NATIVE_HARNESS) {
        const checked = this.options.checkNativeModel?.(nextModelId, run.sessionId);
        if (checked && !checked.ok) {
          throw new ApiError(40001, checked.reason ?? '所选内置模型不可用');
        }
        const resolved = this.resolveModelBinding(nextHarnessId, candidateNode, run.sessionId);
        if (!resolved.binding) {
          throw new ApiError(40001, resolved.reason ?? '无法解析新的模型来源和连接');
        }
        applyResolvedRoute(run, nextHarnessId, resolved.binding);
        return commitRetry(run);
      }
      if (this.options.probeHarness) {
        return this.options.probeHarness(nextHarnessId as HarnessId).then(harness => {
          // 异步探测返回后重新读取最新运行状态并校验 revision 与终态，防止探测期间取消后被复活。
          const latest = this.run(runId);
          if (['completed', 'cancelled'].includes(latest.status)) {
            throw new ApiError(40901, latest.status === 'cancelled'
              ? '运行已停止，不能重试；请重新发起一次运行'
              : '运行已经完成，不能重试节点');
          }
          if (latest.revision !== expectedRevision) {
            throw new ApiError(40901, '运行已变化，请刷新后重试');
          }
          if (!harness.available) {
            throw new ApiError(40001, `${harness.name || nextHarnessId} 不可用：${harness.reason ?? '请检查引擎设置'}`);
          }
          const resolved = this.resolveModelBinding(
            nextHarnessId, candidateNode, latest.sessionId, harness.nativeModelIds,
          );
          if (!resolved.binding) {
            throw new ApiError(40001, resolved.reason ?? '无法解析新的模型来源和连接');
          }
          if (resolved.binding.source === 'native' && !(harness.nativeAuthenticated ?? harness.authenticated)) {
            throw new ApiError(40001, `${harness.name || nextHarnessId} 原生渠道尚未认证，无法切换到原生模型`);
          }
          applyResolvedRoute(latest, nextHarnessId, resolved.binding);
          return commitRetry(latest);
        });
      }
      const resolved = this.resolveModelBinding(nextHarnessId, candidateNode, run.sessionId);
      if (!resolved.binding) {
        throw new ApiError(40001, resolved.reason ?? '无法解析新的模型来源和连接');
      }
      applyResolvedRoute(run, nextHarnessId, resolved.binding);
      return commitRetry(run);
    }
    // 路径 B：未确认新路由（含仅改思考等级、仅改模型名或原样回传原连接 ID），绝不重新解析连接。
    if (reasoningProvided || modelChanged) {
      if (node.kind !== 'agent') throw new ApiError(40001, '只有 Agent 节点支持调整模型或思考等级重试');
    }
    if (node.kind === 'agent' && frozen) {
      const candidateBinding: WorkflowModelBinding = modelChanged
        ? { ...frozen.modelBinding, modelId: options.modelId! }
        : frozen.modelBinding;
      if (candidateBinding.source === 'creaone' && this.options.validateModelBinding) {
        const problem = this.options.validateModelBinding(frozen.harnessId, candidateBinding);
        if (problem) throw new ApiError(40901, `${problem}；请在节点重试面板确认或选择新的模型与连接后重试`);
      }
      if (modelChanged) {
        frozen.modelBinding = candidateBinding;
        node.modelId = candidateBinding.modelId;
      }
      if (reasoningProvided) {
        if (options.reasoning === 'auto') delete node.reasoning;
        else if (options.reasoning) node.reasoning = options.reasoning;
      }
    } else if (node.kind === 'agent') {
      if (modelChanged && prevSource !== 'native') {
        throw new ApiError(40901, '原节点缺少冻结的模型连接版本，请显式选择模型来源与连接后重试');
      }
      if (modelChanged) node.modelId = options.modelId!;
      if (reasoningProvided) {
        if (options.reasoning === 'auto') delete node.reasoning;
        else if (options.reasoning) node.reasoning = options.reasoning;
      }
    }
    return commitRetry(run);
  }

  async abort(runId: string) {
    const run = this.run(runId);
    if (['completed', 'cancelled'].includes(run.status)) return run;
    this.runControllers.get(runId)?.abort(new Error('自由编排已停止'));
    const cancellations: Array<Promise<{ cancelled: boolean; task: { status: string } }>> = [];
    for (const node of Object.values(run.state.nodes)) {
      for (const attempt of node.attempts) {
        if (attempt.status === 'running' && attempt.taskId) {
          this.controllers.get(attempt.id)?.abort();
          const taskId = attempt.taskId;
          cancellations.push(Promise.resolve().then(() =>
            this.options.orchestrator.cancelSessionTask(run.sessionId, taskId)));
        }
      }
      const current = node.attempts.at(-1);
      if (current?.status === 'running') {
        current.status = 'cancelled';
        current.finishedAt = now();
        if (node.status === 'running' || node.status === 'awaiting_approval') node.status = 'blocked';
      }
    }
    run.status = 'cancelled';
    run.error = undefined;
    this.reconcileMergedCredentialsFromEvents(run);
    this.cleanupRunResources(runId);
    this.save(run);
    this.options.onSettled?.(run.sessionId, run.status);
    // 先把不可交付的终态落盘，再等待任务真正退出。迟到的 Worker 或验证回调会重新读取状态并退出。
    await Promise.allSettled(cancellations);
    const settledRun = this.run(runId);
    if (this.reconcileMergedCredentialsFromEvents(settledRun)) this.save(settledRun);
    return settledRun;
  }

  async abortSessionRuns(sessionId: string) {
    const active = this.activeRuns(sessionId);
    await Promise.all(active.map(run => this.abort(run.id)));
  }

  /** 重启时不在未知写入状态下自动重派。恢复接口核对证据后才应重新调用 retry。 */
  recoverInterrupted() {
    let paused = 0;
    for (const run of this.activeRuns()) {
      if (!['running', 'awaiting_approval'].includes(run.status)) continue;
      let blockedNonApproval = false;
      for (const node of run.workflow.nodes) {
        if (node.kind === 'approval') continue;
        const state = run.state.nodes[node.id];
        if (!state || !['running', 'awaiting_approval'].includes(state.status)) continue;
        for (const attempt of state.attempts) {
          if (attempt.status !== 'running') continue;
          attempt.status = 'cancelled';
          attempt.finishedAt = now();
          attempt.error = '应用重启，Worker 结果和写入状态尚未确认';
        }
        state.status = 'blocked';
        state.error = '应用重启时该步骤尚未结束，请核对输入、工作树和合并凭证后显式重试';
        blockedNonApproval = true;
      }
      const reconciled = this.reconcileMergedCredentialsFromEvents(run);
      // 仅停留在人工确认节点的运行不强制变为阻塞态，允许用户重启后直接继续审批。
      if (run.status === 'awaiting_approval' && !blockedNonApproval) {
        if (reconciled) this.save(run);
        continue;
      }
      run.status = 'blocked';
      run.error = '应用重启时运行尚未结束。请核对节点和文件状态后显式重试，系统不会自动重派写入。';
      this.save(run);
      paused++;
    }
    this.deliverReports();
    return { paused };
  }

  recoveryPreview(runId: string) {
    const run = this.run(runId);
    return {
      runId,
      status: run.status,
      // 恢复只展示证据；真正执行仍必须走已有的人工决定或显式重试。
      nodes: run.workflow.nodes.flatMap(node => {
        const state = run.state.nodes[node.id];
        if (!state) return [];
        const retryCompleted = run.status === 'blocked' && state.status === 'completed' && node.kind === 'agent';
        if (!retryCompleted && !['failed', 'blocked', 'awaiting_approval'].includes(state.status)) return [];
        const attempt = state.attempts.at(-1);
        const task = attempt?.taskId ? this.store.agentTask(attempt.taskId) : undefined;
        return [{
          nodeId: node.id, title: node.title, access: node.access, status: state.status,
          action: state.status === 'awaiting_approval' ? 'review_approval' as const : 'explicit_retry' as const,
          canResume: node.kind === 'agent' || node.kind === 'merge',
          reason: state.error ?? run.error ?? '',
          evidence: {
            inputDigest: attempt?.inputDigest,
            taskStatus: task?.status,
            hasWorktree: Boolean(task?.worktreePath),
            merged: task?.status === 'merged',
            lastOutput: state.output?.slice(-500),
          },
        }];
      }),
    };
  }

  /** 大段 Diff 单独按需读取，常规运行轮询只传状态和文件统计。 */
  runEvidence(runId: string) {
    const run = this.run(runId);
    let remaining = 240_000;
    let truncated = false;
    const nodes = run.workflow.nodes.flatMap(node => {
      const state = run.state.nodes[node.id];
      if (!state) return [];
      const attempts = state.attempts.flatMap(attempt => {
        const task = attempt.taskId ? this.store.agentTask(attempt.taskId) : undefined;
        if (!task?.files.length) return [];
        const files = task.files.slice(0, 200).flatMap(file => {
          if (remaining <= 0) {
            truncated = true;
            return [];
          }
          const safe = redactSensitiveText(file.diffText ?? '');
          const limit = Math.min(24_000, remaining);
          if (safe.length > limit) truncated = true;
          const diffText = safe.slice(0, limit);
          remaining -= diffText.length;
          return [{
            path: file.filePath, isNew: file.isNew, isDeleted: file.isDeleted,
            additions: file.additions, deletions: file.deletions, diffText,
            diffTruncated: diffText.length < safe.length,
          }];
        });
        return [{
          attemptId: attempt.id, number: attempt.number, status: attempt.status,
          taskStatus: task.status, files,
        }];
      });
      return attempts.length ? [{ nodeId: node.id, title: node.title, attempts }] : [];
    });
    return { runId, revision: run.revision, truncated, nodes };
  }

  close() {
    this.closed = true;
    for (const controller of this.controllers.values()) controller.abort();
    for (const controller of this.runControllers.values()) controller.abort();
  }
}
