import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createKeychain } from '../../electron/keychain.ts';
import { stream } from '../../scripts/verify-smoke.mjs';
import { workflowDeliveryEvidence } from '../../common/workflow-delivery.ts';
import { startRuntime } from '../runtime-test-support.mjs';
import { WorkflowPipelineEngine } from '../../src/runtime/workflow-pipeline.ts';
import { PERSONAL_WORKSPACE_ID } from '../../src/shared/contract.ts';
import { ApiError } from '../../src/shared/errors.ts';
import { Store } from '../../src/storage/db.ts';
import { GitWorktrees } from '../../src/storage/git-worktrees.ts';
import { startFakeModel, writeToolCalls } from './fake-model.mjs';

export const issue = (owner, summary = '补齐校验', impact) => ({
  id: 'check', owner, severity: 'major', file: 'backend.txt',
  summary, ...(impact ? { impact } : {}),
});

export const review = (...issues) => '审测结果\n```json\n' + JSON.stringify({ passed: !issues.length, summary: '审测结果', issues }) + '\n```';

export const reviewWithoutChanges = (...roles) => '审测结果\n```json\n' + JSON.stringify({
  passed: true,
  summary: '审测结果',
  issues: [],
  roleReviews: roles.map(role => ({
    role,
    decision: 'no_change_required',
    reason: '本次实现范围已由其他角色完整覆盖',
  })),
}) + '\n```';

export const plan = '# 规格书\n实现工作流。\n\n# 任务拆解\n各端实现独立文件。';

export function sharedReviewHarness() {
  const calls = [];
  const capabilities = {
    canBeMaster: true, canInjectMcp: false, supportsResume: true, supportsApprovals: true,
    supportsStreaming: true, supportsOfficeAndBrowser: false, supportsSteering: false,
  };
  return {
    calls,
    adapter: {
      id: 'claude-code',
      name: 'Claude Code',
      kind: 'builtin',
      capabilities,
      async probe() {
        return {
          id: 'claude-code', name: 'Claude Code', kind: 'builtin', available: true, authenticated: false,
          version: 'test', executablePath: process.execPath, configuredPath: process.execPath,
          defaultModel: 'native-model', reason: '未检测到引擎登录态', models: [{ id: 'native-model', label: 'Native' }],
          capabilities, checkedAt: new Date().toISOString(),
        };
      },
      async run(request, callbacks) {
        calls.push({
          providerId: request.providerId,
          modelId: request.modelId,
          modelRoute: request.modelRoute ? { ...request.modelRoute } : undefined,
        });
        callbacks.bind('shared-review-session');
        callbacks.delivered?.();
        callbacks.emit('text_delta', { delta: review() });
      },
    },
  };
}

export async function fixture(t, respond = () => '已完成', options = {}) {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-workflow-')));
  const root = join(home, 'repo');
  const data = join(home, 'data');
  const islandBridgePath = options.bridge ? join(home, 'island.json') : null;
  mkdirSync(root);
  execFileSync('git', ['-C', root, 'init', '-q']);
  const workspaceRoot = options.subdir ? join(root, options.subdir) : root;
  if (options.subdir) mkdirSync(workspaceRoot);
  const fake = await startFakeModel({ async respond(context) {
    if (context.task.includes('中止测试') && context.task.startsWith('[implementing/')) return 'hold';
    const result = await respond(context);
    if (Array.isArray(result) && !context.toolCount) writeToolCalls(context.write, ...result);
    // 只把字符串当作正文：布尔等其他返回值不能写进流式分片，否则会被分片校验判为格式错误。
    else context.write({ content: Array.isArray(result) ? '已完成写入' : typeof result === 'string' ? result : '已完成' }, 'stop');
    return true;
  } });
  let runtime;
  let runtimeInstance = 0;
  let closingAt = null;
  const closeRuntime = async () => {
    if (!runtime) return;
    closingAt = Date.now();
    try {
      await runtime.close();
    } finally {
      closingAt = null;
    }
  };
  const start = async () => {
    runtimeInstance += 1;
    closingAt = null;
    runtime = await startRuntime({
      host: createKeychain(), home: data, externalHarnesses: options.externalHarnesses ?? [], islandBridgePath,
      ...(options.projectActionExecutor && { projectActionExecutor: options.projectActionExecutor }),
    });
  };
  t.after(async () => { await closeRuntime(); await fake.close(); rmSync(home, { recursive: true, force: true }); });
  await start();
  const api = async (path, method = 'GET', body) => {
    const startedAt = Date.now();
    const instance = runtimeInstance;
    const isClosing = closingAt !== null;
    let phase = 'fetch';
    let status = null;
    try {
      const response = await fetch(runtime.config.baseUrl + path, {
        method,
        headers: {
          Authorization: 'Bearer ' + runtime.config.token,
          'Content-Type': 'application/json',
          Connection: 'close',
        },
        body: JSON.stringify(body),
      });
      status = response.status;
      phase = 'json';
      return await response.json();
    } catch (error) {
      // 保留原始 cause，不吞错不重试，补充阶段、状态码、耗时与实例关闭上下文以定位 Windows CI ECONNRESET 根因。
      const elapsedMs = Date.now() - startedAt;
      const wrapped = new TypeError(
        `workflow-pipeline fixture 请求失败: ${method} ${path} (phase=${phase}, status=${status}, elapsedMs=${elapsedMs}, runtimeInstance=${instance}, closing=${isClosing}, closingNow=${closingAt !== null}): ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
      throw wrapped;
    }
  };
  // CI 未安装外部引擎，显式指向 Node，避免派单依赖本机 PATH 上的引擎程序。
  for (const { id } of options.externalHarnesses ?? []) {
    assert.equal((await api('/harnesses/' + id + '/config', 'PATCH', { executablePath: process.execPath })).code, 0);
  }
  assert.equal((await api('/models', 'POST', {
    name: '离线模型', apiType: 'openai-compatible', baseUrl: fake.baseUrl, apiKey: 'smoke-secret', models: ['primary'], isDefault: true,
  })).code, 0);
  const { data: workspace } = await api('/workspaces', 'POST', { name: '代码', kind: 'coding', rootPath: workspaceRoot });
  const { data: session } = await api('/sessions', 'POST', { workspaceId: workspace.id });
  const path = '/sessions/' + session.id;
  const workflow = '/workflows/';
  const configure = patch => api('/orchestration/profile', 'PATCH', { presetId: 'creaone-native-only', ...patch });
  const launch = (prompt, extra) => api(path + '/workflows', 'POST', { prompt, ...extra });
  const latest = async predicate => {
    const timeout = Date.now() + 45_000;
    let run;
    do {
      const response = await api(path + '/workflows');
      assert.equal(response.code, 0, response.message);
      run = response.data[0];
      if (run && predicate(run)) return run;
      await delay(25);
    } while (Date.now() < timeout);
    assert.fail(JSON.stringify(run));
  };
  const subscribe = async () => stream(await fetch(runtime.config.baseUrl + path + '/stream', {
    headers: { Authorization: 'Bearer ' + runtime.config.token }, signal: AbortSignal.timeout(60_000),
  }));
  return { root: workspaceRoot, data, workspace, api, path, workflow, configure, launch, latest, subscribe, fake, islandBridgePath,
    restart: async prepare => { await closeRuntime(); await prepare?.(); await start(); } };
}

export const terminal = run => ['completed', 'halted', 'failed', 'cancelled'].includes(run.status);

export const successfulProjectAction = async (_command, args) => {
  if (args.length === 1 && args[0] === '-version') {
    return {
      stdout: '', stderr: 'openjdk version "1.8.0_402"', exitCode: 0, timedOut: false,
      truncated: false, treeTerminated: null,
    };
  }
  if (args.at(-1) === '--version') {
    return {
      stdout: 'Apache Maven 3.9.9', stderr: '', exitCode: 0, timedOut: false,
      truncated: false, treeTerminated: null,
    };
  }
  return { stdout: '', stderr: '', exitCode: 0, timedOut: false, truncated: false, treeTerminated: null };
};

export async function saveRoute(f, rules = {}) {
  const { applyRouting } = await import('../../common/workflow-routing.ts');
  await f.configure({});
  const { graphs } = (await f.api('/orchestration/graphs')).data;
  const graph = graphs.find(item => item.id === 'creaone-native-only');
  const { nodes, edges, execution } = applyRouting(graph, {
    first: 'backend', frontend: true, backend: true, ...rules,
  });
  const result = await f.api('/orchestration/graphs/' + graph.id, 'PATCH', { nodes, edges, execution, activate: true });
  assert.equal(result.code, 0, result.message);
  return result.data;
}

export async function saveChecks(f) {
  const { withReviewChecks } = await import('../../common/workflow-routing.ts');
  const graph = await saveRoute(f);
  const { nodes, edges } = withReviewChecks(graph, ['文档检查', '性能审查'].map((title, index) => ({
    id: 'check-' + index, role: 'custom', type: 'role', title, icon: '🔎', prompt: '专项要求' + index, permission: 'read_only',
  })));
  const result = await f.api('/orchestration/graphs/' + graph.id, 'PATCH', { nodes, edges, activate: true });
  assert.equal(result.code, 0, result.message);
  return result.data;
}

export async function restoreInterruptedRun(f, snapshot, patch = {}) {
  await f.restart(async () => {
    const store = new Store(f.data);
    try {
      store.updateWorkflowRun(snapshot.id, {
        status: snapshot.status,
        currentPhase: snapshot.currentPhase,
        round: snapshot.round,
        maxRounds: snapshot.maxRounds,
        specMd: snapshot.specMd,
        tasksMd: snapshot.tasksMd,
        reviews: snapshot.reviews,
        stages: snapshot.stages,
        finalReportMd: '',
        haltReason: null,
        checkpointIds: snapshot.checkpointIds,
        errorMessage: null,
        activeEdgeIds: snapshot.activeEdgeIds ?? [],
        loopTriggered: snapshot.loopTriggered ?? false,
        ...patch
      });
    } finally {
      store.close();
    }
  });
}
