import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createKeychain } from '../electron/keychain.ts';
import { stream } from '../scripts/verify-smoke.mjs';
import { workflowDeliveryEvidence } from '../common/workflow-delivery.ts';
import { startRuntime } from '../src/runtime/server.ts';
import { WorkflowPipelineEngine } from '../src/runtime/workflow-pipeline.ts';
import { PERSONAL_WORKSPACE_ID } from '../src/shared/contract.ts';
import { ApiError } from '../src/shared/errors.ts';
import { Store } from '../src/storage/db.ts';
import { GitWorktrees } from '../src/storage/git-worktrees.ts';
import { startFakeModel, writeToolCalls } from './fixtures/fake-model.mjs';

const issue = (owner, summary = '补齐校验', impact) => ({
  id: 'check', owner, severity: 'major', file: 'backend.txt',
  summary, ...(impact ? { impact } : {}),
});
const review = (...issues) => '审测结果\n```json\n' + JSON.stringify({ passed: !issues.length, summary: '审测结果', issues }) + '\n```';
const reviewWithoutChanges = (...roles) => '审测结果\n```json\n' + JSON.stringify({
  passed: true,
  summary: '审测结果',
  issues: [],
  roleReviews: roles.map(role => ({
    role,
    decision: 'no_change_required',
    reason: '本次实现范围已由其他角色完整覆盖',
  })),
}) + '\n```';
const plan = '# 规格书\n实现工作流。\n\n# 任务拆解\n各端实现独立文件。';

function sharedReviewHarness() {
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

async function fixture(t, respond = () => '已完成', options = {}) {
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
    else context.write({ content: Array.isArray(result) ? '已完成写入' : result }, 'stop');
    return true;
  } });
  let runtime;
  const start = async () => {
    runtime = await startRuntime({
      host: createKeychain(), home: data, externalHarnesses: options.externalHarnesses ?? [], islandBridgePath,
      ...(options.projectActionExecutor && { projectActionExecutor: options.projectActionExecutor }),
    });
  };
  t.after(async () => { await runtime?.close(); await fake.close(); rmSync(home, { recursive: true, force: true }); });
  await start();
  const api = async (path, method = 'GET', body) => (await fetch(runtime.config.baseUrl + path, {
    method, headers: { Authorization: 'Bearer ' + runtime.config.token, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })).json();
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
    restart: async prepare => { await runtime.close(); await prepare?.(); await start(); } };
}

const terminal = run => ['completed', 'halted', 'failed', 'cancelled'].includes(run.status);
const successfulProjectAction = async (_command, args) => {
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

test('编排预设、配置校验与持久化，预检按模式拦截并仅对本次运行回退', async t => {
  const f = await fixture(t, ({ task }) => task.startsWith('[planning/') ? plan : review(), { bridge: true });
  assert.deepEqual((await f.api('/orchestration/presets')).data?.map(p => p.id),
    ['unified-implementation', 'all-star', 'claude-codex', 'deepseek-opencode', 'creaone-native-only']);
  assert.equal((await f.api('/orchestration/profile')).data.presetId, 'unified-implementation');
  assert.equal((await f.configure({ maxReviewRounds: 6 })).code, 40001);
  assert.equal((await f.configure({ roles: { backend: { harnessId: ' ' } } })).code, 40001);
  const overrides = { frontend: { harnessId: 'creaone-native' }, reviewer: { harnessId: 'creaone-native' } };
  const preflight = await f.api('/orchestration/preflight', 'POST', { mode: 'frontend_only', roleOverrides: overrides });
  assert.deepEqual(preflight.data.missing.map(r => r.role), ['planner']);
  assert.equal(Object.keys(preflight.data.resolvedRoles).length, 4);
  assert.equal((await f.launch('验证', { mode: 'frontend_only', roleOverrides: overrides })).code, 40001);
  const accepted = await f.launch('验证回退', { mode: 'frontend_only', roleOverrides: overrides, fallbackUnavailableToNative: true });
  assert.equal(accepted.code, 0, accepted.message);
  assert.equal(accepted.data.profileSnapshot.roles.planner.harnessId, 'creaone-native');
  assert.equal(accepted.data.profileSnapshot.roles.planner.modelId, 'primary');
  assert.equal(accepted.data.profileSnapshot.roles.backend.harnessId, 'antigravity');
  const gate = await f.latest(run => run.status === 'awaiting_approval');
  const readIsland = () => JSON.parse(readFileSync(f.islandBridgePath, 'utf8')).agents;
  assert.ok(readIsland().some(agent => agent.id === 'gate-' + gate.id && agent.phase === 'waiting' && agent.needsApproval));
  await f.api(f.workflow + gate.id + '/abort', 'POST', {});
  assert.ok(readIsland().every(agent => agent.id !== 'gate-' + gate.id));
  assert.equal((await f.api('/orchestration/profile')).data.roles.planner.harnessId, 'antigravity');
  assert.equal((await f.configure({ maxReviewRounds: 2, roles: { planner: { extraPrompt: '补充规则' } } })).code, 0);
  await f.restart();
  const config = (await f.api('/orchestration/profile')).data;
  assert.equal(config.maxReviewRounds, 2);
  assert.equal(config.roles.planner.extraPrompt, '补充规则');
});

test('编排预检按角色模型来源判断认证，显式共享连接不要求 Agent 原生登录', async t => {
  const harness = sharedReviewHarness();
  const f = await fixture(t, ({ task }) => task.startsWith('[planning/') ? plan : review(), {
    externalHarnesses: [harness.adapter],
  });
  assert.equal((await f.configure({})).code, 0);
  const provider = await f.api('/models', 'POST', {
    name: '角色共享上游', apiType: 'anthropic', baseUrl: 'http://127.0.0.1:9/v1',
    apiKey: 'sk-shared-preflight', models: ['shared-model'],
  });
  assert.equal(provider.code, 0, provider.message);
  const connection = await f.api('/agent-model-connections', 'POST', {
    providerId: provider.data.id, name: '审测共享连接', protocol: 'anthropic-messages',
    baseUrl: 'http://127.0.0.1:9/v1', authMode: 'x-api-key',
  });
  assert.equal(connection.code, 0, connection.message);

  const shared = await f.api('/orchestration/preflight', 'POST', {
    mode: 'review_only',
    roleOverrides: {
      reviewer: {
        harnessId: 'claude-code', modelSource: 'creaone',
        sharedConnectionId: connection.data.id, modelId: 'shared-model',
      },
    },
  });
  assert.equal(shared.code, 0, shared.message);
  assert.equal(shared.data.ok, true, JSON.stringify(shared.data.missing));
  assert.equal(shared.data.resolvedRoles.reviewer.modelSource, 'creaone');
  assert.equal(shared.data.resolvedRoles.reviewer.sharedConnectionId, connection.data.id);
  assert.equal(shared.data.resolvedRoles.reviewer.authenticated, true);

  const native = await f.api('/orchestration/preflight', 'POST', {
    mode: 'review_only',
    roleOverrides: {
      reviewer: {
        harnessId: 'claude-code', modelSource: 'native', modelId: 'native-model',
      },
    },
  });
  assert.equal(native.code, 0, native.message);
  assert.equal(native.data.ok, false);
  assert.deepEqual(native.data.missing.map(item => item.role), ['reviewer']);
  assert.match(native.data.missing[0].reason, /未认证|登录/u);
});

test('待审批期间模型连接地址变化会暂停计划，不把新地址派给审测 Worker', { timeout: 65_000 }, async t => {
  const harness = sharedReviewHarness();
  const f = await fixture(t, ({ task }) => task.startsWith('[planning/') ? plan : review(), {
    externalHarnesses: [harness.adapter],
  });
  const provider = await f.api('/models', 'POST', {
    name: '编排共享上游', apiType: 'anthropic', baseUrl: 'http://127.0.0.1:9/v1',
    apiKey: 'sk-shared-workflow', models: ['shared-model'],
  });
  assert.equal(provider.code, 0, provider.message);
  const connection = await f.api('/agent-model-connections', 'POST', {
    providerId: provider.data.id, name: '连接 A', protocol: 'anthropic-messages',
    baseUrl: 'http://127.0.0.1:9/v1', authMode: 'x-api-key',
  });
  assert.equal(connection.code, 0, connection.message);
  assert.equal((await f.configure({
    roles: {
      reviewer: {
        harnessId: 'claude-code', modelSource: 'creaone',
        sharedConnectionId: connection.data.id, modelId: 'shared-model',
      },
    },
  })).code, 0);

  const started = await f.launch('验证审批前后的模型路由冻结');
  assert.equal(started.code, 0, started.message);
  const gate = await f.latest(run => run.id === started.data.id && run.status === 'awaiting_approval');
  const frozen = gate.profileSnapshot.roles.reviewer.modelBinding;
  assert.equal(frozen.source, 'creaone');
  assert.equal(frozen.connectionId, connection.data.id);
  assert.equal(frozen.connectionRevision, connection.data.revision);
  assert.equal(frozen.baseUrl, connection.data.baseUrl);

  const changed = await f.api(`/agent-model-connections/${connection.data.id}`, 'PUT', {
    providerId: provider.data.id, name: '连接 B', protocol: 'anthropic-messages',
    baseUrl: 'http://127.0.0.1:10/v1', authMode: 'x-api-key',
  });
  assert.equal(changed.code, 0, changed.message);
  assert.notEqual(changed.data.revision, connection.data.revision);

  const approved = await f.api(f.workflow + gate.id + '/approve', 'POST', { decision: 'approve' });
  assert.equal(approved.code, 0, approved.message);
  assert.equal(approved.data.status, 'halted');
  assert.equal(approved.data.haltReason, 'model_route_changed');
  assert.equal(harness.calls.length, 0, '路由变化后不得派发使用新地址的审测 Worker');
  assert.equal(approved.data.stages.some(stage => stage.phase === 'reviewing'), false);
});

test('审批期间只轮换供应商密钥不会让冻结计划失效，仅改模型重跑仍沿用原连接版本', { timeout: 65_000 }, async t => {
  const harness = sharedReviewHarness();
  const f = await fixture(t, async ({ task }) => {
    if (task.startsWith('[planning/')) return plan;
    if (task.startsWith('[implementing/frontend/')) {
      return [['write_file', { path: 'frontend.txt', content: '前端完成' }]];
    }
    if (task.startsWith('[implementing/backend/')) {
      return [['write_file', { path: 'backend.txt', content: '后端完成' }]];
    }
    return review();
  }, { externalHarnesses: [harness.adapter] });
  const provider = await f.api('/models', 'POST', {
    name: '密钥轮换上游', apiType: 'anthropic', baseUrl: 'http://127.0.0.1:9/v1',
    apiKey: 'sk-before-rotation', models: ['shared-model', 'shared-model-2'],
  });
  assert.equal(provider.code, 0, provider.message);
  const connection = await f.api('/agent-model-connections', 'POST', {
    providerId: provider.data.id, name: '稳定连接', protocol: 'anthropic-messages',
    baseUrl: 'http://127.0.0.1:9/v1', authMode: 'x-api-key',
  });
  assert.equal(connection.code, 0, connection.message);
  assert.equal((await f.configure({
    roles: {
      reviewer: {
        harnessId: 'claude-code', modelSource: 'creaone',
        sharedConnectionId: connection.data.id, modelId: 'shared-model',
      },
    },
  })).code, 0);

  const started = await f.launch('验证密钥轮换不重做计划');
  assert.equal(started.code, 0, started.message);
  const gate = await f.latest(run => run.id === started.data.id && run.status === 'awaiting_approval');
  assert.equal(gate.profileSnapshot.roles.reviewer.modelBinding.connectionRevision, connection.data.revision);

  const rotated = await f.api('/models', 'POST', {
    id: provider.data.id, name: provider.data.name, apiType: provider.data.apiType,
    baseUrl: provider.data.baseUrl, apiKey: 'sk-after-rotation', models: ['shared-model', 'shared-model-2'],
  });
  assert.equal(rotated.code, 0, rotated.message);
  const connections = await f.api('/agent-model-connections');
  assert.equal(connections.data.find(item => item.id === connection.data.id).revision, connection.data.revision);

  const approved = await f.api(f.workflow + gate.id + '/approve', 'POST', { decision: 'approve' });
  assert.equal(approved.code, 0, approved.message);
  const done = await f.latest(run => run.id === started.data.id && terminal(run));
  assert.equal(done.status, 'completed', done.errorMessage);
  assert.equal(harness.calls.length, 1);
  assert.equal(harness.calls[0].providerId, connection.data.id);
  assert.equal(harness.calls[0].modelRoute.modelId, 'shared-model');
  assert.match(harness.calls[0].modelRoute.identity, new RegExp(connection.data.revision, 'u'));

  const modelOnly = await f.api(f.workflow + started.data.id + '/stages/reviewer/retry', 'POST', {
    modelId: 'shared-model-2',
  });
  assert.equal(modelOnly.code, 0, modelOnly.message);
  assert.equal(modelOnly.data.run.status, 'completed', modelOnly.data.retryError ?? '');
  assert.equal(harness.calls.length, 2);
  assert.equal(harness.calls[1].modelRoute.modelId, 'shared-model-2');
  assert.match(harness.calls[1].modelRoute.identity, new RegExp(connection.data.revision, 'u'));

  const changed = await f.api(`/agent-model-connections/${connection.data.id}`, 'PUT', {
    providerId: provider.data.id, name: '已变更连接', protocol: 'anthropic-messages',
    baseUrl: 'http://127.0.0.1:10/v1', authMode: 'x-api-key',
  });
  assert.equal(changed.code, 0, changed.message);
  const retried = await f.api(f.workflow + started.data.id + '/stages/reviewer/retry', 'POST', {
    modelId: 'shared-model',
  });
  assert.equal(retried.code, 0, retried.message);
  assert.equal(retried.data.run.status, 'halted');
  assert.equal(retried.data.run.haltReason, 'model_route_changed');
  assert.match(retried.data.retryError, /模型连接|地址|协议|鉴权方式/u);
  assert.equal(harness.calls.length, 2, '仅改模型也必须复用冻结连接，不能改用变更后的地址');
});

test('实现中途连接版本变化会暂停整轮并保留已完成改动，不再进入终审', { timeout: 65_000 }, async t => {
  const calls = [];
  let changeConnection = async () => {};
  const capabilities = {
    canBeMaster: true, canInjectMcp: false, supportsResume: true, supportsApprovals: true,
    supportsStreaming: true, supportsOfficeAndBrowser: false, supportsSteering: false,
  };
  const adapter = {
    id: 'claude-code',
    name: 'Claude Code',
    kind: 'builtin',
    capabilities,
    async probe() {
      return {
        id: 'claude-code', name: 'Claude Code', kind: 'builtin', available: true, authenticated: false,
        version: 'test', executablePath: process.execPath, configuredPath: process.execPath,
        defaultModel: 'native-model', reason: '测试共享路由', models: [{ id: 'native-model', label: 'Native' }],
        capabilities, checkedAt: new Date().toISOString(),
      };
    },
    async run(request, callbacks) {
      const prompt = request.input.content;
      calls.push(prompt);
      callbacks.bind('shared-workflow-session');
      callbacks.delivered?.();
      if (prompt.startsWith('[planning/')) {
        callbacks.emit('text_delta', { delta: plan });
      } else if (prompt.startsWith('[implementing/frontend/')) {
        writeFileSync(join(request.cwd, 'frontend.txt'), '前端已完成并保留');
        await changeConnection();
        callbacks.emit('text_delta', { delta: '前端完成' });
      } else if (prompt.startsWith('[implementing/backend/')) {
        writeFileSync(join(request.cwd, 'backend.txt'), '不应写入');
        callbacks.emit('text_delta', { delta: '后端完成' });
      } else {
        callbacks.emit('text_delta', { delta: review() });
      }
    },
  };
  const f = await fixture(t, () => '不应使用内置模型', { externalHarnesses: [adapter] });
  const provider = await f.api('/models', 'POST', {
    name: '中断路由上游', apiType: 'anthropic', baseUrl: 'http://127.0.0.1:9/v1',
    apiKey: 'sk-interrupt', models: ['shared-model'],
  });
  assert.equal(provider.code, 0, provider.message);
  const connection = await f.api('/agent-model-connections', 'POST', {
    providerId: provider.data.id, name: '连接 A', protocol: 'anthropic-messages',
    baseUrl: 'http://127.0.0.1:9/v1', authMode: 'x-api-key',
  });
  assert.equal(connection.code, 0, connection.message);
  const roles = Object.fromEntries(['planner', 'frontend', 'backend', 'reviewer'].map(role => [role, {
    harnessId: 'claude-code', modelSource: 'creaone',
    sharedConnectionId: connection.data.id, modelId: 'shared-model',
  }]));
  assert.equal((await f.configure({
    requirePlanApproval: false, useWorktreeForParallel: false, maxReviewRounds: 1, roles,
  })).code, 0);
  assert.equal((await f.api(f.path, 'PATCH', { permissionMode: 'full' })).code, 0);
  changeConnection = async () => {
    const changed = await f.api(`/agent-model-connections/${connection.data.id}`, 'PUT', {
      providerId: provider.data.id, name: '连接 B', protocol: 'anthropic-messages',
      baseUrl: 'http://127.0.0.1:10/v1', authMode: 'x-api-key',
    });
    assert.equal(changed.code, 0, changed.message);
  };

  const started = await f.launch('实现期间连接地址不能被静默切换');
  assert.equal(started.code, 0, started.message);
  const done = await f.latest(run => run.id === started.data.id && terminal(run));
  assert.equal(done.status, 'halted');
  assert.equal(done.haltReason, 'model_route_changed', done.errorMessage ?? '');
  assert.equal(calls.filter(prompt => prompt.startsWith('[implementing/frontend/')).length, 1);
  assert.equal(calls.filter(prompt => prompt.startsWith('[implementing/backend/')).length, 0);
  assert.equal(calls.filter(prompt => prompt.startsWith('[reviewing/')).length, 0);
  assert.equal(done.reviews.length, 0);
  assert.equal(done.stages.find(stage => stage.role === 'frontend' && stage.phase === 'implementing')?.status, 'completed');
  assert.equal(done.stages.some(stage => stage.role === 'backend' && stage.phase === 'implementing'), false,
    '未派发的后端角色不能被记成已执行');
  assert.equal(readFileSync(join(f.root, 'frontend.txt'), 'utf8'), '前端已完成并保留');
  assert.equal(existsSync(join(f.root, 'backend.txt')), false);
});

test('规划修订后审批，前后端并行合并并对后端返工，SSE 与 Markdown 含最终结果', { timeout: 65_000 }, async t => {
  const implementationBodies = [];
  const f = await fixture(t, async ({ body, task, toolCount }) => {
    if (task.startsWith('[planning/')) return task.includes('补充要求') ? plan.replace('实现工作流', '实现修订后的工作流') : plan;
    if (task.startsWith('[reviewing/')) {
      assert.ok(body.tools.every(tool => tool.function.name !== 'write_file'));
      return task.startsWith('[reviewing/reviewer/1]') ? review(issue('backend')) : review();
    }
    const path = task.includes('/frontend/') ? 'frontend.txt' : 'backend.txt';
    if (!toolCount && task.startsWith('[implementing/')) {
      implementationBodies.push(task);
      const expires = Date.now() + 5000;
      while (implementationBodies.length < 2 && Date.now() < expires) await delay(10);
      assert.equal(implementationBodies.length, 2);
    }
    return [['write_file', { path, content: task.startsWith('[fixing/') ? '修复后' : '初次实现' }]];
  });
  assert.equal((await f.configure({})).code, 0);
  const events = await f.subscribe();
  const finalEvent = (async () => {
    for await (const event of events) {
      if (event.type === 'workflow_updated' && terminal(event.data.run)) return event.data;
    }
  })();
  const { data: started } = await f.launch('实现闭环');
  assert.equal(started.status, 'planning');
  assert.equal((await f.launch('重复启动')).code, 40301);
  assert.equal((await f.api(f.path + '/messages', 'POST', { content: '并发消息' })).code, 40301);
  await f.latest(run => run.status === 'awaiting_approval');
  assert.equal((await f.api(f.workflow + started.id + '/approve', 'POST', { decision: 'revise', feedback: '补充要求' })).code, 0);
  const revised = await f.latest(run => run.status === 'awaiting_approval' && run.specMd.includes('修订后'));
  assert.match(revised.tasksMd, /各端实现/);
  const approvals = await Promise.all([1, 2].map(() => f.api(f.workflow + started.id + '/approve', 'POST', { decision: 'approve' })));
  assert.deepEqual(approvals.map(result => result.code).sort(), [0, 40301]);
  const done = await f.latest(terminal);
  assert.equal(done.status, 'completed', done.errorMessage);
  assert.equal(done.round, 2);
  assert.deepEqual(done.stages.filter(stage => stage.phase === 'fixing').map(stage => stage.role), ['backend']);
  assert.equal(done.checkpointIds.length, 3);
  assert.equal(readFileSync(join(f.root, 'backend.txt'), 'utf8'), '修复后');
  assert.equal(readFileSync(join(f.root, 'frontend.txt'), 'utf8'), '初次实现');
  assert.equal(existsSync(join(f.root, '.orchestrator')), false);
  assert.equal((await finalEvent).turnId, done.turnId);
  const history = await f.api(f.path + '/history');
  const report = history.data.events.find(event => event.type === 'assistant_message' && event.payload.workflowRunId === done.id);
  assert.ok(report, '编排完成总结应写入会话时间线并关联运行 ID');
  assert.equal(report.payload.sourceKind, 'workflow');
  assert.match(report.payload.content, /终审报告/u);
  const result = await f.api(f.workflow + started.id + '/export');
  assert.match(result.data.filename, /\.md$/u);
  assert.match(result.data.markdown, /补齐校验/);
  assert.match(result.data.markdown, /终审报告/);
});

test('计划批准选定的 Maven 验证授权随自动重试保留，未启用预设和未勾选动作不会生效', { timeout: 65_000 }, async t => {
  const grantsSeen = [];
  const f = await fixture(t, async ({ task, body }) => {
    if (task.startsWith('[planning/')) return plan;
    if (task.startsWith('[reviewing/')) return review();
    if (task.startsWith('[implementing/frontend/')) {
      grantsSeen.push(body.messages.find(message => message.role === 'system')?.content ?? '');
      return grantsSeen.length === 1 ? '暂未写入' : [
        ['write_file', { path: 'frontend.txt', content: '完成' }],
        ['run_project_action', { actionId: 'compile' }],
      ];
    }
    return '已完成';
  }, { projectActionExecutor: successfulProjectAction });
  const jdkHome = join(f.data, 'JDK 8');
  const mavenHome = join(f.data, 'Maven');
  for (const directory of [join(jdkHome, 'bin'), join(mavenHome, 'bin'), join(mavenHome, 'boot')]) {
    mkdirSync(directory, { recursive: true });
  }
  for (const file of [join(jdkHome, 'bin', process.platform === 'win32' ? 'java.exe' : 'java'),
    join(mavenHome, 'bin', 'm2.conf'), join(mavenHome, 'boot', 'plexus-classworlds-2.6.0.jar')]) {
    writeFileSync(file, '');
  }
  assert.equal((await f.configure({})).code, 0);
  const saved = await f.api('/workspaces/' + f.workspace.id + '/project-actions', 'PATCH', {
    trusted: false, jdkHome, mavenHome, modulePath: '', timeoutSec: 120,
  });
  assert.equal(saved.code, 0, saved.message);
  const started = await f.launch('验证授权绑定本次运行', { mode: 'frontend_only' });
  assert.equal(started.code, 0, started.message);
  const gate = await f.latest(run => run.id === started.data.id && run.status === 'awaiting_approval');
  const untrusted = await f.api(f.workflow + gate.id + '/approve', 'POST', {
    decision: 'approve', validationActions: ['compile'],
  });
  assert.equal(untrusted.code, 40001);
  assert.match(untrusted.message, /本机项目信任/u);
  assert.equal((await f.latest(run => run.id === gate.id)).status, 'awaiting_approval');
  assert.equal((await f.api('/workspaces/' + f.workspace.id + '/project-actions', 'PATCH', {
    trusted: true, jdkHome, mavenHome, modulePath: '', timeoutSec: 120,
  })).code, 0);
  const rejected = await f.api(f.workflow + gate.id + '/approve', 'POST', {
    decision: 'approve', validationActions: ['test_class'],
  });
  assert.equal(rejected.code, 40001);
  assert.equal((await f.latest(run => run.id === gate.id)).status, 'awaiting_approval');
  const approved = await f.api(f.workflow + gate.id + '/approve', 'POST', {
    decision: 'approve', validationActions: ['compile'],
  });
  assert.equal(approved.code, 0, approved.message);
  const done = await f.latest(run => run.id === gate.id && terminal(run));
  assert.equal(done.status, 'completed', done.errorMessage);
  assert.ok(grantsSeen.length >= 2);
  assert.ok(grantsSeen.every(prompt => prompt.includes('本次编排计划已获得下列验证动作授权')));
  assert.ok(grantsSeen.every(prompt => prompt.includes('-Dstyle.color=never test-compile')));
  assert.ok(grantsSeen.every(prompt => prompt.includes('Maven')));
  assert.equal(done.stages
    .flatMap(stage => stage.validationResults ?? [])
    .find(result => result.actionId === 'compile')?.status, 'passed');
});

test('计划批准可仅绑定 npm build/test，不要求 Maven 信任且授权只指向项目根固定脚本', { timeout: 65_000 }, async t => {
  const grantsSeen = [];
  const f = await fixture(t, ({ task, body }) => {
    if (task.startsWith('[planning/')) return plan;
    if (task.startsWith('[reviewing/')) return review();
    if (task.startsWith('[implementing/frontend/')) {
      grantsSeen.push(body.messages.find(message => message.role === 'system')?.content ?? '');
      return [
        ['write_file', { path: 'frontend.txt', content: '完成' }],
        ['run_project_action', { actionId: 'npm_build' }],
        ['run_project_action', { actionId: 'npm_test' }],
      ];
    }
    if (task.startsWith('[implementing/backend/')) return [['write_file', { path: 'backend.txt', content: '完成' }]];
    return '已完成';
  }, { projectActionExecutor: successfulProjectAction });
  writeFileSync(join(f.root, 'package.json'), JSON.stringify({
    scripts: { build: 'node scripts/build.mjs', test: 'node scripts/test.mjs' },
  }));
  const runtime = join(f.data, 'runtime');
  const bin = join(runtime, process.platform === 'win32' ? '' : 'bin');
  mkdirSync(bin, { recursive: true });
  const npmCli = process.platform === 'win32'
    ? join(bin, 'node_modules', 'npm', 'bin', 'npm-cli.js')
    : join(bin, 'npm-cli.js');
  mkdirSync(dirname(npmCli), { recursive: true });
  writeFileSync(join(bin, process.platform === 'win32' ? 'node.exe' : 'node'), '');
  writeFileSync(npmCli, '');
  if (process.platform === 'win32') writeFileSync(join(bin, 'npm.cmd'), '');
  const previousPath = process.env.PATH;
  process.env.PATH = bin + delimiter + (previousPath ?? '');
  t.after(() => {
    if (previousPath === undefined) delete process.env.PATH; else process.env.PATH = previousPath;
  });

  assert.equal((await f.configure({})).code, 0);
  const { data: started } = await f.launch('验证 npm 预设');
  const gate = await f.latest(run => run.id === started.id && run.status === 'awaiting_approval');
  const approved = await f.api(f.workflow + gate.id + '/approve', 'POST', {
    decision: 'approve', validationActions: ['npm_build', 'npm_test'],
  });
  assert.equal(approved.code, 0, approved.message);
  const done = await f.latest(run => run.id === gate.id && terminal(run));
  assert.equal(done.status, 'completed', done.errorMessage);
  assert.ok(grantsSeen.length >= 1);
  assert.ok(grantsSeen.every(prompt => prompt.includes('本次编排计划已获得下列验证动作授权')));
  assert.ok(grantsSeen.every(prompt => prompt.includes('npm_build')));
  assert.ok(grantsSeen.every(prompt => prompt.includes('npm_test')));
  assert.ok(grantsSeen.every(prompt => /npm-cli\.js run build/u.test(prompt)));
  assert.ok(grantsSeen.every(prompt => /npm-cli\.js run test/u.test(prompt)));
  assert.deepEqual(done.stages.flatMap(stage => stage.validationResults ?? [])
    .map(result => result.actionId).sort(), ['npm_build', 'npm_test']);
});

test('规划拒绝、契约冲突、重复问题与达到轮次上限均生成报告', async t => {
  const f = await fixture(t, ({ task }) => {
    if (task.startsWith('[planning/')) return plan;
    if (!task.startsWith('[reviewing/')) return '完成修复';
    return task.includes('用户需求：\n契约冲突') ? review(issue('contract')) : review(issue('backend'));
  });
  await f.configure({ useWorktreeForParallel: false });
  const { data: planned } = await f.launch('拒绝规划');
  await f.latest(run => run.status === 'awaiting_approval');
  await f.api(f.workflow + planned.id + '/approve', 'POST', { decision: 'reject' });
  const rejected = await f.latest(terminal);
  assert.equal(rejected.haltReason, 'user_rejected');
  assert.match(rejected.finalReportMd, /拒绝/);
  const blockedRetry = await f.api(f.workflow + planned.id + '/stages/frontend/retry', 'POST', {});
  assert.equal(blockedRetry.code, 0, blockedRetry.message);
  assert.match(blockedRetry.data.retryError, /尚未获得批准/u);
  assert.equal(blockedRetry.data.run.haltReason, 'user_rejected');
  assert.equal(existsSync(join(f.root, 'frontend.txt')), false);
  for (const [prompt, maxReviewRounds, haltReason] of [
    ['契约冲突', 3, 'contract_conflict'], ['重复问题', 3, 'repeated_error'], ['轮次上限', 1, 'max_rounds_exceeded'],
  ]) {
    await f.configure({ maxReviewRounds });
    const { data: run } = await f.launch(prompt, { mode: 'review_only' });
    const stopped = await f.latest(item => item.id === run.id && terminal(item));
    assert.equal(stopped.status, 'halted', stopped.errorMessage);
    assert.equal(stopped.haltReason, haltReason);
    assert.ok(stopped.finalReportMd);
    assert.ok(stopped.stages.every(stage => stage.role !== 'planner'));
  }
});

test('中止流水线清理在途工作树，启动恢复取消遗留运行并清理未合并工作树', { timeout: 30000 }, async t => {
  const f = await fixture(t, ({ task }) => task.startsWith('[planning/') ? plan : review());
  await f.configure({ requirePlanApproval: false });
  const { data: started } = await f.launch('中止测试', { mode: 'backend_only' });
  await f.latest(run => run.stages.some(stage => stage.phase === 'implementing' && stage.status === 'running'));
  const { data: tasks } = await f.api(f.path + '/tasks');
  const worker = tasks.find(task => task.mode === 'workspace_write');
  assert.ok(worker.worktreePath && existsSync(worker.worktreePath));
  const stopped = await f.api(f.workflow + started.id + '/abort', 'POST', {});
  assert.equal(stopped.data.aborted, true);
  assert.equal(stopped.data.run.status, 'cancelled');
  assert.equal(existsSync(worker.worktreePath), false);
  assert.equal((await f.api(f.workflow + started.id + '/abort', 'POST', {})).data.aborted, false);
  let recoveredTree;
  await f.restart(async () => {
    const store = new Store(f.data);
    try {
      store.updateWorkflowRun(started.id, { status: 'implementing', currentPhase: 'implementing' });
      const task = store.createAgentTask({
        id: 'recovery-tree', sessionId: started.sessionId, parentTurnId: started.turnId,
        masterHarness: 'creaone-native', workerHarness: 'creaone-native', role: 'backend', taskPrompt: '遗留任务',
        mode: 'workspace_write', modelId: 'primary',
      });
      const trees = new GitWorktrees(f.data);
      recoveredTree = await trees.createWorktree(f.root, started.sessionId, task.id);
      store.updateAgentTask(task.id, { ...recoveredTree, status: 'completed' });
    } finally {
      store.close();
    }
  });
  assert.equal((await f.latest(run => run.id === started.id)).status, 'cancelled');
  assert.equal(existsSync(recoveredTree.worktreePath), false);
});

test('整条编排停止后等待未退出 Worker，确认退出后再自动清理工作树', { timeout: 30000 }, async t => {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  t.after(() => release.resolve());
  const external = {
    id: 'codex', name: '停在停止宽限期外的 Worker',
    capabilities: { canBeMaster: true, canInjectMcp: false, supportsResume: false, supportsApprovals: true,
      supportsStreaming: true, supportsOfficeAndBrowser: false },
    async probe() { return { id: this.id, name: this.name, available: true, authenticated: true, defaultModel: 'primary' }; },
    async run(_request, callbacks) {
      callbacks.bind('stuck-worker');
      entered.resolve();
      await release.promise;
    },
  };
  const f = await fixture(t, ({ task }) => task.startsWith('[planning/') ? plan : review(), { externalHarnesses: [external] });
  await f.configure({
    requirePlanApproval: false,
    roles: {
      planner: { harnessId: 'creaone-native' },
      backend: { harnessId: 'codex', modelId: 'primary' },
      reviewer: { harnessId: 'creaone-native' },
    },
  });
  const { data: started } = await f.launch('停止整条编排', { mode: 'backend_only' });
  await entered.promise;
  const { data: tasks } = await f.api(f.path + '/tasks');
  const worker = tasks.find(task => task.mode === 'workspace_write');
  assert.ok(worker?.worktreePath && existsSync(worker.worktreePath));

  const stopped = await f.api(f.workflow + started.id + '/abort', 'POST', {});
  assert.equal(stopped.data.aborted, true);
  assert.equal(stopped.data.run.status, 'cancelled');
  assert.equal(stopped.data.run.errorMessage ?? '', '');
  assert.equal(existsSync(worker.worktreePath), true, '整条编排收尾不能提前删除未退出 Worker 的工作树');
  const { data: kept } = await f.api(f.path + '/tasks');
  assert.equal(kept.find(task => task.id === worker.id)?.worktreePath, worker.worktreePath);
  const manual = await f.api(f.path + '/tasks/' + worker.id + '/discard', 'POST', {});
  assert.equal(manual.code, 40901);
  assert.match(manual.message, /Worker 仍在退出/u);
  const deleteSession = await f.api(f.path, 'DELETE');
  assert.equal(deleteSession.code, 40901);
  assert.match(deleteSession.message, /Worker 仍在退出/u);
  assert.equal(existsSync(worker.worktreePath), true, '删除会话不能提前删除未退出 Worker 的工作树');
  const deleteWorkspace = await f.api('/workspaces/' + f.workspace.id, 'DELETE');
  assert.equal(deleteWorkspace.code, 40901);
  assert.match(deleteWorkspace.message, /Worker 仍在退出/u);
  assert.equal(existsSync(worker.worktreePath), true, '删除工作区不能提前删除未退出 Worker 的工作树');

  release.resolve();
  let cleaned = worker;
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const { data: current } = await f.api(f.path + '/tasks');
    cleaned = current.find(task => task.id === worker.id);
    if (!cleaned?.worktreePath) break;
    await delay(25);
  }
  assert.equal(cleaned?.worktreePath, null);
  assert.equal(existsSync(worker.worktreePath), false);
});

test('删除工作区先检查全部会话，后置忙碌 Worker 阻断时保留前面会话的工作树', { timeout: 45000 }, async t => {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  t.after(() => release.resolve());
  const external = {
    id: 'codex', name: '工作区删除顺序 Worker',
    capabilities: { canBeMaster: true, canInjectMcp: false, supportsResume: false, supportsApprovals: true,
      supportsStreaming: true, supportsOfficeAndBrowser: false },
    async probe() { return { id: this.id, name: this.name, available: true, authenticated: true, defaultModel: 'primary' }; },
    async run(_request, callbacks) {
      callbacks.bind('workspace-delete-busy-worker');
      entered.resolve();
      await release.promise;
    },
  };
  const f = await fixture(t, ({ task }) => task.startsWith('[planning/') ? plan : review(), { externalHarnesses: [external] });
  const completedSessionId = f.path.split('/').pop();
  const store = new Store(f.data);
  let preservedTree;
  try {
    const task = store.createAgentTask({
      id: 'workspace-delete-completed', sessionId: completedSessionId, parentTurnId: 'completed-turn',
      masterHarness: 'creaone-native', workerHarness: 'creaone-native', role: 'backend', taskPrompt: '已完成后未合入',
      mode: 'workspace_write', modelId: 'primary',
    });
    const trees = new GitWorktrees(f.data);
    const created = await trees.createWorktree(f.root, completedSessionId, task.id);
    store.updateAgentTask(task.id, { ...created, status: 'completed' });
    preservedTree = { id: task.id, sessionId: completedSessionId, worktreePath: created.worktreePath };
  } finally {
    store.close();
  }
  const { data: busySession } = await f.api('/sessions', 'POST', { workspaceId: f.workspace.id, title: '忙碌会话' });
  assert.equal((await f.configure({
    requirePlanApproval: false,
    roles: {
      planner: { harnessId: 'creaone-native' },
      backend: { harnessId: 'codex', modelId: 'primary' },
      reviewer: { harnessId: 'creaone-native' },
    },
  })).code, 0);
  const busyPath = '/sessions/' + busySession.id;
  const { data: started } = await f.api(busyPath + '/workflows', 'POST', { prompt: '删除工作区顺序验证', mode: 'backend_only' });
  assert.equal(started.status, 'planning');
  await entered.promise;
  const { data: busyTasks } = await f.api(busyPath + '/tasks');
  const busyWorker = busyTasks.find(task => task.mode === 'workspace_write');
  assert.ok(busyWorker?.worktreePath && existsSync(busyWorker.worktreePath));

  const blocked = await f.api('/workspaces/' + f.workspace.id, 'DELETE');
  assert.equal(blocked.code, 40901);
  assert.match(blocked.message, /Worker 仍在退出/u);
  assert.equal(existsSync(preservedTree.worktreePath), true, '忙碌 Worker 阻断时不能提前删除前面会话的工作树');
  const { data: preservedTasks } = await f.api('/sessions/' + completedSessionId + '/tasks');
  assert.equal(preservedTasks.find(task => task.id === preservedTree.id)?.worktreePath, preservedTree.worktreePath);

  release.resolve();
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const { data: current } = await f.api(busyPath + '/tasks');
    if (!current.find(task => task.id === busyWorker.id)?.worktreePath) break;
    await delay(25);
  }
  const removed = await f.api('/workspaces/' + f.workspace.id, 'DELETE');
  assert.equal(removed.code, 0, removed.message);
  assert.equal(existsSync(preservedTree.worktreePath), false);
});

test('删除工作区先停止聊天直派 Worker，后置子任务阻断时保留前面会话的工作树', { timeout: 45000 }, async t => {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const dispatched = Promise.withResolvers();
  t.after(() => release.resolve());
  const external = {
    id: 'codex', name: '聊天直派删除顺序 Worker',
    capabilities: { canBeMaster: true, canInjectMcp: false, supportsResume: false, supportsApprovals: true,
      supportsStreaming: true, supportsOfficeAndBrowser: false },
    async probe() { return { id: this.id, name: this.name, available: true, authenticated: true, defaultModel: 'primary' }; },
    async run(_request, callbacks) {
      callbacks.bind('chat-dispatch-busy-worker');
      entered.resolve();
      await release.promise;
    },
  };
  const f = await fixture(t, ({ task, toolCount, body }) => {
    if (!task?.includes('聊天直派删除验证')) return false;
    if (!toolCount) return [['orchestrator_dispatch_task', {
      workerHarness: 'codex', role: '后台修改', taskPrompt: '保持聊天子任务运行', mode: 'workspace_write',
    }]];
    const toolMessage = [...body.messages].reverse().find(message => message.role === 'tool');
    dispatched.resolve(toolMessage ? JSON.parse(toolMessage.content) : null);
    return '已派发后台修改';
  }, { externalHarnesses: [external] });
  const completedSessionId = f.path.split('/').pop();
  const store = new Store(f.data);
  let preservedTree;
  try {
    const task = store.createAgentTask({
      id: 'chat-workspace-delete-completed', sessionId: completedSessionId, parentTurnId: 'completed-turn',
      masterHarness: 'creaone-native', workerHarness: 'creaone-native', role: 'backend', taskPrompt: '已完成后未合入',
      mode: 'workspace_write', modelId: 'primary',
    });
    const trees = new GitWorktrees(f.data);
    const created = await trees.createWorktree(f.root, completedSessionId, task.id);
    store.updateAgentTask(task.id, { ...created, status: 'completed' });
    preservedTree = { id: task.id, sessionId: completedSessionId, worktreePath: created.worktreePath };
  } finally {
    store.close();
  }
  const { data: busySession } = await f.api('/sessions', 'POST', { workspaceId: f.workspace.id, title: '聊天派单会话' });
  const busyPath = '/sessions/' + busySession.id;
  const switched = await f.api(busyPath + '/harness', 'POST', { harnessId: 'creaone-native', modelId: 'primary' });
  assert.equal(switched.code, 0, switched.message);
  const accepted = await f.api(busyPath + '/messages', 'POST', { content: '聊天直派删除验证' });
  assert.equal(accepted.code, 0, accepted.message);
  const dispatchResult = await Promise.race([
    dispatched.promise,
    delay(10_000).then(() => assert.fail('内置主 Agent 未返回派单工具结果')),
  ]);
  assert.ok(dispatchResult?.output?.id, JSON.stringify(dispatchResult));
  const deadline = Date.now() + 10_000;
  let completed = false;
  while (Date.now() < deadline) {
    const history = await f.api(busyPath + '/events');
    assert.equal(history.code, 0, history.message);
    const error = history.data.find(event =>
      event.type === 'turn_error' && event.payload?.turnId === accepted.data.turnId);
    if (error) assert.fail(JSON.stringify(error.payload));
    completed = history.data.some(event =>
      event.type === 'turn_completed' && event.payload?.turnId === accepted.data.turnId);
    if (completed) break;
    await delay(25);
  }
  assert.equal(completed, true, '等待内置主 Agent 回复结束超时');
  await Promise.race([
    entered.promise,
    delay(10_000).then(() => assert.fail('聊天直派 Worker 未进入运行态')),
  ]);
  const { data: busyTasks } = await f.api(busyPath + '/tasks');
  const busyWorker = busyTasks.find(task => task.workerHarness === 'codex' && task.mode === 'workspace_write');
  assert.equal(busyWorker?.status, 'running');
  assert.ok(busyWorker?.worktreePath && existsSync(busyWorker.worktreePath));

  const blocked = await f.api('/workspaces/' + f.workspace.id, 'DELETE');
  assert.equal(blocked.code, 40901);
  assert.match(blocked.message, /Worker 仍在退出/u);
  assert.equal(existsSync(preservedTree.worktreePath), true, '聊天直派 Worker 阻断时不能提前删除前面会话的工作树');
  const { data: preservedTasks } = await f.api('/sessions/' + completedSessionId + '/tasks');
  assert.equal(preservedTasks.find(task => task.id === preservedTree.id)?.worktreePath, preservedTree.worktreePath);

  release.resolve();
  const cleanupDeadline = Date.now() + 10_000;
  while (Date.now() < cleanupDeadline) {
    const { data: current } = await f.api(busyPath + '/tasks');
    if (!current.find(task => task.id === busyWorker.id)?.worktreePath) break;
    await delay(25);
  }
  const removed = await f.api('/workspaces/' + f.workspace.id, 'DELETE');
  assert.equal(removed.code, 0, removed.message);
  assert.equal(existsSync(preservedTree.worktreePath), false);
});

test('Master 注入配置，关闭同步后移除编排分工', async t => {
  let externalPrompt;
  const external = {
    id: 'codex', name: 'Codex 测试引擎', capabilities: {},
    async probe() { return { id: this.id, available: true, authenticated: true }; },
    async run(request, callbacks) {
      externalPrompt = request.systemAppend;
      callbacks.bind('external-test');
      callbacks.emit('text_delta', { delta: '外部日常回复' });
    },
  };
  const f = await fixture(t, () => '日常回复', { externalHarnesses: [external] });
  await f.configure({ roles: { backend: { modelId: 'primary', extraPrompt: '检查后端约束' } } });
  assert.equal((await f.api('/harnesses/codex/config', 'PATCH', { executablePath: process.execPath })).code, 0);
  const message = async (harnessId = 'creaone-native') => {
    const events = await f.subscribe();
    assert.equal((await f.api(f.path + '/messages', 'POST', { content: '日常对话', harnessId })).code, 0);
    for await (const event of events) {
      if (event.type === 'turn_error') assert.fail(JSON.stringify(event.data));
      if (event.type === 'turn_completed') break;
    }
    if (harnessId === 'codex') return externalPrompt ?? '';
    return f.fake.contexts.filter(body => body.stream).at(-1).messages.find(item => item.role === 'system').content;
  };
  assert.match(await message(), /检查后端约束/);
  assert.match(await message('codex'), /检查后端约束/);
  await f.api('/orchestration/profile', 'PATCH', { injectIntoMasterPrompt: false });
  assert.doesNotMatch(await message('codex'), /检查后端约束/);
  assert.doesNotMatch(await message(), /检查后端约束/);
});

test('未认证的 ACP 通过握手仍被预检拦截，审批期间保护参与引擎并支持删除会话', { timeout: 30000 }, async t => {
  const f = await fixture(t, () => plan);
  const args = [fileURLToPath(new URL('./fixtures/fake-acp.mjs', import.meta.url))];
  const register = (id, flags) => f.api('/harnesses/acp', 'POST', {
    id, command: process.execPath, args: [...args, ...flags], name: id,
  });
  assert.equal((await register('acp-workflow-login', ['--auth-required'])).code, 0);
  const unavailable = { reviewer: { harnessId: 'acp-workflow-login' } };
  await f.configure({});
  const { data } = await f.api('/orchestration/preflight', 'POST', { mode: 'review_only', roleOverrides: unavailable });
  assert.equal(data.resolvedRoles.reviewer.available, true);
  assert.equal(data.resolvedRoles.reviewer.authenticated, false);
  assert.deepEqual(data.missing.map(role => role.role), ['reviewer']);
  assert.equal((await f.launch('仅审测', { mode: 'review_only', roleOverrides: unavailable })).code, 40001);

  assert.equal((await register('acp-workflow-ready', [])).code, 0);
  const { data: run } = await f.launch('删除前清理', { roleOverrides: { backend: { harnessId: 'acp-workflow-ready' } } });
  await f.latest(item => item.status === 'awaiting_approval');
  assert.equal((await f.api('/harnesses/acp/acp-workflow-ready', 'DELETE')).code, 40301);
  assert.equal((await f.api(f.path, 'DELETE')).code, 0);
  assert.equal((await f.api(f.workflow + run.id + '/export')).code, 40401);
  assert.equal((await f.api('/harnesses/acp/acp-workflow-ready', 'DELETE')).code, 0);
});

test('并行改动冲突时保留已合并的检查点并清理其余工作树', { timeout: 60_000 }, async t => {
  const f = await fixture(t, ({ task }) => task.startsWith('[planning/') ? plan :
    [['write_file', { path: 'shared.txt', content: task.includes('/frontend/') ? '前端改动' : '后端改动' }]]);
  await f.configure({ requirePlanApproval: false });
  const { code } = await f.launch('验证合并冲突');
  assert.equal(code, 0);
  const stopped = await f.latest(terminal);
  assert.equal(stopped.status, 'halted', stopped.errorMessage);
  assert.equal(stopped.haltReason, 'merge_conflict');
  assert.equal(stopped.checkpointIds.length, 1);
  assert.equal(stopped.mergeState, 'conflict');
  assert.equal(stopped.mergeCompleted, 1);
  assert.equal(stopped.mergeTotal, 2);
  assert.equal(readFileSync(join(f.root, 'shared.txt'), 'utf8'), '前端改动');
  const { data: tasks } = await f.api(f.path + '/tasks');
  assert.equal(tasks.find(task => task.role === 'backend').status, 'discarded');
  assert.ok(tasks.every(task => !task.worktreePath || !existsSync(task.worktreePath)));
});

test('首个 Worktree 合并后保持合并中，全部完成后才进入已完成', { timeout: 60_000 }, async t => {
  const originalMerge = GitWorktrees.prototype.mergeWorktree;
  const secondMergeStarted = Promise.withResolvers();
  const releaseSecondMerge = Promise.withResolvers();
  let mergeCalls = 0;
  t.mock.method(GitWorktrees.prototype, 'mergeWorktree', async function (...args) {
    mergeCalls += 1;
    if (mergeCalls === 2) {
      secondMergeStarted.resolve();
      await releaseSecondMerge.promise;
    }
    return originalMerge.apply(this, args);
  });
  const f = await fixture(t, ({ task }) => {
    if (task.startsWith('[planning/')) return plan;
    if (task.startsWith('[implementing/')) {
      return [['write_file', {
        path: task.includes('/frontend/') ? 'frontend.txt' : 'backend.txt',
        content: '实现结果',
      }]];
    }
    if (task.startsWith('[reviewing/')) return review();
    return '完成';
  });
  await f.configure({ requirePlanApproval: false, useWorktreeForParallel: true });
  const started = await f.launch('确认合并进行态');
  assert.equal(started.code, 0, started.message);

  await secondMergeStarted.promise;
  const merging = await f.latest(run => run.id === started.data.id &&
    run.mergeState === 'merging' && run.mergeCompleted === 1);
  assert.equal(merging.mergeTotal, 2);
  assert.equal(merging.checkpointIds.length, 1);
  assert.equal(merging.status, 'implementing');

  releaseSecondMerge.resolve();
  const completed = await f.latest(run => run.id === started.data.id && terminal(run));
  assert.equal(completed.status, 'completed', completed.errorMessage);
  assert.equal(completed.mergeState, 'completed');
  assert.equal(completed.mergeCompleted, 2);
  assert.equal(completed.mergeTotal, 2);
});

test('工作树合并遇到非冲突错误时报告真实原因', { timeout: 30000 }, async t => {
  const reason = '工作区正在被其他操作使用';
  t.mock.method(GitWorktrees.prototype, 'mergeWorktree', async () => { throw new ApiError(40301, reason); });
  const f = await fixture(t, ({ task }) => task.startsWith('[planning/') ? plan :
    [['write_file', { path: 'implementation.txt', content: '实现结果' }]]);
  await f.configure({ requirePlanApproval: false });
  assert.equal((await f.launch('验证非冲突合并失败', { mode: 'backend_only' })).code, 0);
  const stopped = await f.latest(terminal);
  assert.equal(stopped.status, 'failed');
  assert.equal(stopped.haltReason, null);
  assert.equal(stopped.mergeState, 'failed');
  assert.equal(stopped.errorMessage, reason);
});

test('禁用工作树时串行实现，本轮审测无有效 JSON 时带纠偏提示原地重试且不派发返工', async t => {
  const sequence = [];
  const reviewPrompts = [];
  const f = await fixture(t, ({ task, body }) => {
    const key = task.split('\n', 1)[0];
    sequence.push(key);
    if (key.startsWith('[planning/')) return plan;
    if (key.startsWith('[reviewing/')) {
      // 第 1 次只输出纯文字；第 2 次带上次输出纠偏后给出合法结果。
      const retry = task.includes('以下是上次输出的开头');
      reviewPrompts.push(task);
      return retry ? '正文末尾 ' + reviewWithoutChanges('frontend', 'backend').split('```json\n')[1].split('\n```')[0]
        : '没有结构化结果';
    }
    assert.doesNotMatch(body.messages[0].content, /用户设置的多 Agent 编排规则/u);
    return '完成';
  });
  await f.configure({ requirePlanApproval: false, useWorktreeForParallel: false });
  assert.equal((await f.api(f.path, 'PATCH', { permissionMode: 'full' })).code, 0);
  assert.equal((await f.launch('验证串行')).code, 0);
  const done = await f.latest(terminal);
  assert.equal(done.status, 'completed', done.errorMessage);
  // 审测格式问题只在同一轮内原地重试，不产生 [fixing/...] 返工，也不占用下一轮审测。
  assert.deepEqual(sequence, ['[planning/planner/0]', '[implementing/frontend/0]', '[implementing/backend/0]',
    '[reviewing/reviewer/1]', '[reviewing/reviewer/1]']);
  assert.equal(reviewPrompts.length, 2);
  assert.match(reviewPrompts[0], /最后输出 JSON 对象/u);
  assert.match(reviewPrompts[1], /上次输出不可用（审测代理未输出有效的审测 JSON 结果/u);
  assert.match(reviewPrompts[1], /以下是上次输出的开头[\s\S]*没有结构化结果/u);
  assert.deepEqual(done.reviews.map(review => [review.round, review.passed, review.issues.length]), [[1, true, 0]]);
  const reviewStages = done.stages.filter(stage => stage.phase === 'reviewing');
  assert.deepEqual(reviewStages.map(stage => stage.status), ['failed', 'completed']);
  assert.match(reviewStages[0].summary, /审测代理未输出有效的审测 JSON 结果/u);
  assert.deepEqual(done.checkpointIds, []);
});

test('审测原地重试后仍无有效 JSON 时明确失败，不把格式问题派发给实现端返工', async t => {
  const sequence = [];
  const f = await fixture(t, ({ task }) => {
    const key = task.split('\n', 1)[0];
    sequence.push(key);
    if (key.startsWith('[planning/')) return plan;
    if (key.startsWith('[reviewing/')) {
      // 第 2 次虽是 JSON，但 passed 不是布尔值，同样属于无效输出。
      return task.includes('以下是上次输出的开头')
        ? '```json\n{"passed": "yes", "summary": "通过", "issues": []}\n```' : '审测意见：后端缺少参数校验';
    }
    return '完成';
  });
  await f.configure({ requirePlanApproval: false, useWorktreeForParallel: false });
  assert.equal((await f.launch('验证审测格式失败')).code, 0);
  const failed = await f.latest(terminal);
  assert.equal(failed.status, 'failed');
  assert.match(failed.errorMessage ?? '', /审测代理未输出有效的审测 JSON 结果/u);
  assert.match(failed.finalReportMd ?? '', /审测代理未输出有效的审测 JSON 结果/u);
  assert.deepEqual(sequence, ['[planning/planner/0]', '[implementing/frontend/0]', '[implementing/backend/0]',
    '[reviewing/reviewer/1]', '[reviewing/reviewer/1]']);
  assert.deepEqual(failed.reviews, []);
  assert.deepEqual(failed.stages.filter(stage => stage.phase === 'reviewing').map(stage => stage.status), ['failed', 'failed']);
});

test('继续运行与重跑审测阶段遇到无效审测 JSON 时同样原地重试，不派发返工', { timeout: 30000 }, async t => {
  const sequence = [];
  let reviewAttempts = 0;
  let alwaysInvalid = false;
  const f = await fixture(t, ({ task }) => {
    const key = task.split('\n', 1)[0];
    sequence.push(key);
    if (key.startsWith('[planning/')) return plan;
    if (key.startsWith('[reviewing/')) {
      reviewAttempts++;
      // 首次审测给出真实问题（触发轮次上限）；之后每次的首个输出都无效，带纠偏提示的重试才给出合法结果。
      if (reviewAttempts === 1) return review(issue('backend'));
      return alwaysInvalid || !task.includes('以下是上次输出的开头') ? '没有结构化结果'
        : reviewWithoutChanges('frontend', 'backend');
    }
    return '完成';
  });
  await f.configure({ requirePlanApproval: false, useWorktreeForParallel: false, maxReviewRounds: 1 });
  assert.equal((await f.api(f.path, 'PATCH', { permissionMode: 'full' })).code, 0);
  const { data: started } = await f.launch('验证继续与重跑');
  const halted = await f.latest(item => item.id === started.id && terminal(item));
  assert.equal(halted.haltReason, 'max_rounds_exceeded');
  // 继续：先返工上一轮的真实问题再审测；审测格式重试发生在同一轮内，不占用提高的轮次。
  // 返工步骤在轮次号推进前执行，任务名沿用上一轮的编号。
  const continued = await f.api(f.workflow + started.id + '/continue', 'POST', { extraRounds: 1 });
  assert.equal(continued.code, 0, continued.message);
  const done = await f.latest(item => item.id === started.id && item.status === 'completed');
  assert.deepEqual(sequence.slice(4), [
    '[fixing/frontend/1]', '[fixing/backend/1]', '[reviewing/reviewer/2]', '[reviewing/reviewer/2]',
  ]);
  assert.deepEqual(done.reviews.map(item => item.passed), [false, true]);
  // 重跑审测阶段：无效输出先原地重试，成功后追加审测记录并恢复运行状态。
  sequence.length = 0;
  const retried = await f.api(f.workflow + started.id + '/stages/reviewer/retry', 'POST', {});
  assert.equal(retried.code, 0, retried.message);
  assert.equal(retried.data.run.status, 'completed');
  assert.equal(retried.data.retryError, null);
  assert.deepEqual(sequence, ['[reviewing/reviewer/2]', '[reviewing/reviewer/2]']);
  assert.deepEqual(retried.data.run.reviews.map(item => item.passed), [false, true]);
  assert.equal(retried.data.run.reviewAttempts?.length, 1);
  assert.equal(retried.data.run.reviewAttempts?.[0].passed, true);
  // 连续两次无效：以明确错误结束，不追加假日志轮次，也不派发返工。
  sequence.length = 0;
  alwaysInvalid = true;
  const failed = await f.api(f.workflow + started.id + '/stages/reviewer/retry', 'POST', {});
  assert.equal(failed.code, 0, failed.message);
  // 重跑失败不改写运行原有的终态：失败原因随结果单独返回，阶段列表里保留这次失败的记录。
  assert.equal(failed.data.run.status, 'completed');
  assert.equal(failed.data.run.errorMessage, null);
  assert.match(failed.data.retryError, /审测代理未输出有效的审测 JSON 结果/u);
  assert.deepEqual(failed.data.run.reviews.map(item => item.passed), [false, true]);
  assert.equal(failed.data.run.stages.filter(stage => stage.phase === 'reviewing').at(-1).status, 'failed');
  assert.deepEqual(sequence, ['[reviewing/reviewer/2]', '[reviewing/reviewer/2]']);
});

test('重跑失败保留运行原有的终态与失败原因，重跑自身的错误单独返回', { timeout: 30000 }, async t => {
  let planOk = true;
  const f = await fixture(t, ({ task }) => {
    const key = task.split('\n', 1)[0];
    if (key.startsWith('[planning/')) return planOk ? plan : '';
    if (key.startsWith('[reviewing/')) return '没有结构化结果';
    return '完成';
  });
  await f.configure({ requirePlanApproval: false, useWorktreeForParallel: false, maxReviewRounds: 1 });
  const { data: started } = await f.launch('验证重跑失败保留终态');
  const failed = await f.latest(item => item.id === started.id && terminal(item));
  assert.equal(failed.status, 'failed');
  assert.match(failed.errorMessage, /审测代理未输出有效的审测 JSON 结果/u);

  // 规划阶段重跑失败（规划代理没有输出）：运行仍是失败，原因还是原来那一条。
  planOk = false;
  const retried = await f.api(f.workflow + started.id + '/stages/planner/retry', 'POST', {});
  assert.equal(retried.code, 0, retried.message);
  assert.equal(retried.data.run.status, 'failed');
  assert.equal(retried.data.run.errorMessage, failed.errorMessage);
  assert.match(retried.data.retryError, /规划代理未输出规格书/u);
  assert.equal(retried.data.run.stages.filter(stage => stage.phase === 'planning').at(-1).status, 'failed');
  // 规划恢复后重跑成功：失败的运行转为暂停等待继续，过期的错误一并清除。
  planOk = true;
  const recovered = await f.api(f.workflow + started.id + '/stages/planner/retry', 'POST', {});
  assert.equal(recovered.code, 0, recovered.message);
  assert.equal(recovered.data.retryError, null);
  assert.equal(recovered.data.run.status, 'halted');
  assert.equal(recovered.data.run.errorMessage, null);
});

test('继续或重跑进行中可以中止且请求会返回，关闭运行时不会挂起', { timeout: 60000 }, async t => {
  let hold;
  let reviews = 0;
  const f = await fixture(t, async context => {
    const key = context.task.split('\n', 1)[0];
    const text = key.startsWith('[planning/') ? plan
      : key.startsWith('[reviewing/') ? hold ? await hold.promise : ++reviews === 1 ? review(issue('backend')) : review()
        : '完成';
    // 被中止或关闭后连接可能已断开，此时不再写响应。
    return context.res.destroyed ? false : text;
  });
  await f.configure({ requirePlanApproval: false, useWorktreeForParallel: false, maxReviewRounds: 1 });
  const { data: started } = await f.launch('验证进行中中止');
  const halted = await f.latest(item => item.id === started.id && terminal(item));
  assert.equal(halted.haltReason, 'max_rounds_exceeded');
  const stalled = () => f.latest(item => item.id === started.id && item.status === 'reviewing');
  const abort = () => Promise.race([f.api(f.workflow + started.id + '/abort', 'POST', {}), delay(8000, undefined, { ref: false })]);

  // 继续运行卡在审测：中止请求要能返回。
  hold = Promise.withResolvers();
  const continuing = f.api(f.workflow + started.id + '/continue', 'POST', { extraRounds: 1 });
  await stalled();
  const aborted = await abort();
  assert.notEqual(aborted, null, '继续运行期间的中止请求没有返回');
  assert.equal(aborted.data.aborted, true);
  assert.ok(!(await f.api(f.path + '/tasks')).data.some(task => task.status === 'running'), '继续停止后仍有 Worker 运行');
  hold.resolve(review());
  assert.equal((await continuing).data.status, 'cancelled');

  // 重跑卡在审测：中止后运行回到重跑前的终态，结果里标明重跑已中止。
  hold = Promise.withResolvers();
  const retrying = f.api(f.workflow + started.id + '/stages/reviewer/retry', 'POST', {});
  await stalled();
  const retriedAbort = await abort();
  assert.notEqual(retriedAbort, null, '重跑期间的中止请求没有返回');
  assert.equal(retriedAbort.data.aborted, true);
  assert.ok(!(await f.api(f.path + '/tasks')).data.some(task => task.status === 'running'), '重跑停止后仍有 Worker 运行');
  hold.resolve(review());
  const retried = await retrying;
  assert.equal(retried.code, 0, retried.message);
  assert.equal(retried.data.run.status, 'cancelled');
  assert.equal(retried.data.retryError, '重跑已中止');

  // 重跑进行中关闭运行时：关闭流程会等待这次重跑退出，不能挂起。
  hold = Promise.withResolvers();
  void f.api(f.workflow + started.id + '/stages/reviewer/retry', 'POST', {}).catch(() => null);
  await stalled();
  await Promise.race([f.restart(), delay(15_000, undefined, { ref: false }).then(() => { throw new Error('重跑进行中关闭运行时挂起'); })]);
  hold.resolve(review());
});

test('同一会话的继续、启动和阶段重跑只能有一个执行体', async t => {
  const home = mkdtempSync(join(tmpdir(), 'creaone-workflow-slot-'));
  const store = new Store(home);
  t.after(() => { store.close(); rmSync(home, { recursive: true, force: true }); });
  const sessionId = store.createSession({ workspaceId: PERSONAL_WORKSPACE_ID }).id;
  const run = store.createWorkflowRun({
    sessionId, workspaceId: PERSONAL_WORKSPACE_ID, turnId: 'turn-slot', mode: 'full', prompt: '独占继续',
    status: 'halted', currentPhase: 'halted', maxRounds: 1,
    profileSnapshot: store.orchestrationProfile(), graphSnapshot: undefined, activeEdgeIds: [], loopTriggered: false,
  });
  store.updateWorkflowRun(run.id, {
    specMd: '# 规格书\n实现。', tasksMd: '# 任务\n实现。', haltReason: 'max_rounds_exceeded',
    reviews: [{
      round: 1, passed: false, summary: '需要返工', issues: [issue('backend')],
      startedAt: new Date().toISOString(), finishedAt: new Date().toISOString(),
    }],
  });
  const pipeline = new WorkflowPipelineEngine({
    store, orchestrator: { abortSessionTasks: async () => {} }, assertSessionIdle: () => {},
    publish: () => {}, registry: { has: () => true },
  });
  let pauseReview = true;
  let reviewEntries = 0;
  let entered = Promise.withResolvers();
  let release = Promise.withResolvers();
  pipeline.reviewReuseState = async () => {
    reviewEntries += 1;
    entered.resolve();
    if (pauseReview) await release.promise;
    return 'unverified';
  };

  const first = pipeline.continueRun(run.id, 1);
  await entered.promise;
  assert.equal(pipeline.hasActiveRun(sessionId), true);
  assert.equal(reviewEntries, 1);
  await assert.rejects(pipeline.continueRun(run.id, 1), error => error.code === 40301);
  await assert.rejects(pipeline.start(sessionId, { prompt: '竞争启动' }), error => error.code === 40301);
  await assert.rejects(pipeline.retryStage(run.id, 'reviewer'), error => error.code === 40301);
  assert.equal(reviewEntries, 1, '竞争请求不能进入第二次前置复核');

  await pipeline.abortSessionRuns(sessionId);
  await assert.rejects(first, error => error.name === 'AbortError');
  assert.equal(pipeline.hasActiveRun(sessionId), false);

  // 取消后可以再次占位，旧请求的清理不能释放新请求的槽。
  pauseReview = true;
  entered = Promise.withResolvers();
  release = Promise.withResolvers();
  const second = pipeline.continueRun(run.id, 1);
  await entered.promise;
  assert.equal(pipeline.hasActiveRun(sessionId), true);
  await pipeline.abortSessionRuns(sessionId);
  await assert.rejects(second, error => error.name === 'AbortError');
  assert.equal(pipeline.hasActiveRun(sessionId), false);
});

test('重跑在标记运行中时写库失败，不会把会话留在有活跃流水线的状态', { timeout: 15000 }, async t => {
  const home = mkdtempSync(join(tmpdir(), 'creaone-retry-write-failure-'));
  const store = new Store(home);
  t.after(() => { store.close(); rmSync(home, { recursive: true, force: true }); });
  const sessionId = store.createSession({ workspaceId: PERSONAL_WORKSPACE_ID }).id;
  const run = store.createWorkflowRun({ sessionId, workspaceId: PERSONAL_WORKSPACE_ID, turnId: 'turn-retry', mode: 'full', prompt: '重跑',
    status: 'completed', currentPhase: 'completed', maxRounds: 1, profileSnapshot: store.orchestrationProfile(),
    graphSnapshot: undefined, activeEdgeIds: [], loopTriggered: false });
  const settled = [];
  const pipeline = new WorkflowPipelineEngine({
    store, orchestrator: {}, assertSessionIdle: () => {}, publish: () => {}, registry: { has: () => true },
    onSettled: (id, status) => settled.push([id, status]),
  });
  const updateWorkflowRun = store.updateWorkflowRun.bind(store);
  let failures = 1;
  store.updateWorkflowRun = (id, patch) => {
    if (failures-- > 0) throw new Error('disk full');
    return updateWorkflowRun(id, patch);
  };

  // 写库只失败一次：重跑以失败结束，运行保持原终态，会话不再被判定为有活跃流水线。
  const result = await pipeline.retryStage(run.id, 'reviewer');
  assert.equal(result.run.status, 'completed');
  assert.equal(typeof result.retryError, 'string');
  assert.equal(pipeline.hasActiveRun(sessionId), false);
  assert.deepEqual(settled, [[sessionId, 'completed']]);
  // 持续失败时错误向上抛出，但活跃标记同样被清理。
  failures = Infinity;
  await assert.rejects(pipeline.retryStage(run.id, 'reviewer'), /disk full/u);
  assert.equal(pipeline.hasActiveRun(sessionId), false);
  assert.deepEqual(settled, [[sessionId, 'completed'], [sessionId, 'completed']]);
});

test('手动重跑审测发现重大问题后撤销旧通过结论并暂停交付', { timeout: 30000 }, async t => {
  let failing = false;
  const f = await fixture(t, ({ task, toolCount }) => {
    if (task.startsWith('[planning/')) return plan;
    if (task.startsWith('[implementing/')) {
      return toolCount ? '已写入' : [['write_file', {
        path: task.includes('/frontend/') ? 'frontend.txt' : 'backend.txt',
        content: '实现内容',
      }]];
    }
    if (task.startsWith('[reviewing/')) return failing ? review(issue('backend', '手动复查发现重大问题')) : review();
    return '完成';
  });
  await f.configure({ requirePlanApproval: false, useWorktreeForParallel: false, maxReviewRounds: 1 });
  assert.equal((await f.api(f.path, 'PATCH', { permissionMode: 'full' })).code, 0);
  const { data: started } = await f.launch('重跑审测覆盖旧结论', { mode: 'full' });
  const done = await f.latest(run => run.id === started.id && terminal(run));
  assert.equal(done.status, 'completed', done.errorMessage);

  failing = true;
  const retried = await f.api(f.workflow + started.id + '/stages/reviewer/retry', 'POST', {});
  assert.equal(retried.code, 0, retried.message);
  assert.equal(retried.data.run.status, 'halted');
  assert.equal(retried.data.run.haltReason, 'review_not_passed');
  assert.doesNotMatch(retried.data.run.finalReportMd, /流水线完成，审测通过/u);
  assert.deepEqual(retried.data.run.reviews.map(item => item.passed), [false]);
  assert.equal(retried.data.run.reviewAttempts?.length, 1);
  assert.equal(retried.data.run.reviewAttempts?.[0].passed, true);
  const history = await f.api(f.path + '/history');
  const reports = history.data.events.filter(event => (
    event.type === 'assistant_message' && event.payload.workflowRunId === started.id
  ));
  assert.equal(reports.length, 2, '推翻旧结论后必须向会话时间线追加更正报告');
  assert.notEqual(reports[0].payload.workflowAttemptId, reports[1].payload.workflowAttemptId);
  assert.match(reports[1].payload.content, /手动复查发现重大问题/u);
  assert.match(reports[1].payload.content, /未通过/u);
  assert.doesNotMatch(reports[1].payload.content, /流水线完成，审测通过/u);
});

test('拒绝计划后单独重跑审测不能绕过计划批准直接交付', { timeout: 30_000 }, async t => {
  const f = await fixture(t, ({ task }) => {
    if (task.startsWith('[planning/')) return plan;
    if (task.startsWith('[reviewing/')) return reviewWithoutChanges('frontend', 'backend');
    return '完成';
  });
  await f.configure({ requirePlanApproval: true, useWorktreeForParallel: false, maxReviewRounds: 1 });
  const started = await f.launch('拒绝后重跑审测');
  assert.equal(started.code, 0, started.message);
  const waiting = await f.latest(run => run.id === started.data.id && run.status === 'awaiting_approval');
  assert.equal((await f.api(f.workflow + waiting.id + '/approve', 'POST', { decision: 'reject' })).code, 0);
  const rejected = await f.latest(run => run.id === waiting.id && terminal(run));
  assert.equal(rejected.haltReason, 'user_rejected');

  const retried = await f.api(f.workflow + waiting.id + '/stages/reviewer/retry', 'POST', {});
  assert.equal(retried.code, 0, retried.message);
  assert.equal(retried.data.run.status, 'halted');
  assert.equal(retried.data.run.haltReason, 'review_not_passed');
  assert.equal(retried.data.run.planApproval, null);
  assert.match(retried.data.run.errorMessage ?? '', /尚未获得批准/u);
});

test('已交付运行重跑规划并改变内容时归档旧审测并要求重新确认', { timeout: 60_000 }, async t => {
  let planningCalls = 0;
  const f = await fixture(t, ({ task }) => {
    if (task.startsWith('[planning/')) {
      planningCalls += 1;
      return planningCalls === 1 ? plan : plan.replace('实现工作流', '按新的约束实现工作流');
    }
    if (task.startsWith('[implementing/')) {
      return [['write_file', {
        path: task.includes('/frontend/') ? 'frontend.txt' : 'backend.txt',
        content: '实现结果',
      }]];
    }
    if (task.startsWith('[reviewing/')) return review();
    return '完成';
  });
  await f.configure({ requirePlanApproval: false, useWorktreeForParallel: false, maxReviewRounds: 1 });
  assert.equal((await f.api(f.path, 'PATCH', { permissionMode: 'full' })).code, 0);
  const started = await f.launch('规划变化后重新确认');
  assert.equal(started.code, 0, started.message);
  const completed = await f.latest(run => run.id === started.data.id && terminal(run));
  assert.equal(completed.status, 'completed', completed.errorMessage);
  assert.equal(completed.reviews.at(-1).passed, true);
  assert.equal(completed.mergeState, 'completed');

  const retried = await f.api(f.workflow + completed.id + '/stages/planner/retry', 'POST', {});
  assert.equal(retried.code, 0, retried.message);
  const changed = retried.data.run;
  assert.equal(changed.status, 'halted');
  assert.equal(changed.haltReason, 'plan_changed');
  assert.equal(changed.planVersion, (completed.planVersion ?? 0) + 1);
  assert.equal(changed.planApproval, null);
  assert.deepEqual(changed.reviews, []);
  assert.equal(changed.mergeState, 'idle');
  assert.equal(changed.mergeCompleted, 0);
  assert.equal(changed.mergeTotal, 0);
  assert.equal(changed.reviewAttempts?.at(-1)?.passed, true);
  assert.match(changed.reviewAttempts?.at(-1)?.reason ?? '', /旧审测结论作废/u);
  assert.match(changed.finalReportMd, /重新确认计划/u);
});

test('审测提示列出本轮改动文件，返工重新合并前合并状态回到未触发', { timeout: 60_000 }, async t => {
  let releaseFix;
  const fixGate = new Promise(resolve => { releaseFix = resolve; });
  const reviewPrompts = [];
  const f = await fixture(t, async ({ task, toolCount }) => {
    if (task.startsWith('[planning/')) return plan;
    if (task.startsWith('[implementing/')) {
      const path = task.includes('/frontend/') ? 'frontend.txt' : 'backend.txt';
      return [['write_file', { path, content: '初版实现' }]];
    }
    if (task.startsWith('[reviewing/')) {
      reviewPrompts.push(task);
      return task.startsWith('[reviewing/reviewer/1]') ? review(issue('backend')) : review();
    }
    if (task.startsWith('[fixing/backend/')) {
      if (!toolCount) await fixGate;
      return [['write_file', { path: 'backend.txt', content: '修复结果' }]];
    }
    return '完成';
  });
  await f.configure({ requirePlanApproval: false, useWorktreeForParallel: false, maxReviewRounds: 2 });
  assert.equal((await f.api(f.path, 'PATCH', { permissionMode: 'full' })).code, 0);
  const started = await f.launch('审测范围与返工合并状态');
  assert.equal(started.code, 0, started.message);

  // 返工 Worker 仍在运行，上一轮完成的合并不能继续显示为当前轮次已完成。
  const fixing = await f.latest(run => run.id === started.data.id && run.status === 'fixing');
  assert.equal(fixing.mergeState, 'idle');
  assert.equal(fixing.mergeCompleted, 0);
  assert.equal(fixing.mergeTotal, 0);
  releaseFix();

  const done = await f.latest(run => run.id === started.data.id && terminal(run));
  assert.equal(done.status, 'completed', done.errorMessage);
  assert.equal(done.mergeState, 'completed');
  assert.ok(reviewPrompts.length >= 2);
  for (const prompt of reviewPrompts) {
    assert.match(prompt, /本次实现阶段记录的改动文件（共 2 个）/u);
    assert.match(prompt, /- `frontend\.txt`/u);
    assert.match(prompt, /- `backend\.txt`/u);
  }
});

test('返工时最新改动文件排在审测优先清单前面', { timeout: 60_000 }, async t => {
  const oldFiles = Array.from({ length: 40 }, (_, index) =>
    `old-${String(index + 1).padStart(2, '0')}.txt`);
  const reviewPrompts = [];
  const f = await fixture(t, ({ task }) => {
    if (task.startsWith('[planning/')) return plan;
    if (task.startsWith('[implementing/frontend/')) {
      return oldFiles.map(path => ['write_file', { path, content: '首轮实现' }]);
    }
    if (task.startsWith('[reviewing/')) {
      reviewPrompts.push(task);
      return task.startsWith('[reviewing/reviewer/1]') ? review(issue('frontend', '修复最新文件')) : review();
    }
    if (task.startsWith('[fixing/frontend/')) {
      return [['write_file', { path: 'latest.txt', content: '返工修复' }]];
    }
    return '完成';
  });
  await f.configure({ requirePlanApproval: false, useWorktreeForParallel: false, maxReviewRounds: 2 });
  assert.equal((await f.api(f.path, 'PATCH', { permissionMode: 'full' })).code, 0);
  const started = await f.launch('最新返工文件优先审测清单', { mode: 'frontend_only' });
  assert.equal(started.code, 0, started.message);

  const done = await f.latest(run => run.id === started.data.id && terminal(run));
  assert.equal(done.status, 'completed', done.errorMessage);
  assert.ok(reviewPrompts.length >= 2);
  const rerunPrompt = reviewPrompts.at(-1);
  assert.match(rerunPrompt, /本次实现阶段记录的改动文件（共 41 个）/u);
  assert.match(rerunPrompt, /- `latest\.txt`/u, '最新返工文件必须进入优先清单');
  assert.equal(oldFiles.filter(file => rerunPrompt.includes(`- \`${file}\``)).length, 39);
  assert.doesNotMatch(rerunPrompt, /- `old-40\.txt`/u, '40 个上限由最新文件优先占用');
  assert.match(rerunPrompt, /其余 1 个文件未列出/u);
});

test('计划批准写库失败可原样重试，发布事件失败也不阻止唤醒执行', async t => {
  const home = mkdtempSync(join(tmpdir(), 'creaone-approval-failure-'));
  const store = new Store(home);
  t.after(() => { store.close(); rmSync(home, { recursive: true, force: true }); });
  const sessionId = store.createSession({ workspaceId: PERSONAL_WORKSPACE_ID }).id;
  const run = store.createWorkflowRun({
    sessionId, workspaceId: PERSONAL_WORKSPACE_ID, turnId: 'turn-approval', mode: 'full', prompt: '批准失败回归',
    status: 'awaiting_approval', currentPhase: 'awaiting_approval', maxRounds: 1,
    profileSnapshot: { ...store.orchestrationProfile(), requirePlanApproval: true },
    graphSnapshot: undefined, activeEdgeIds: [], loopTriggered: false,
  });
  const publishFailure = new Error('event stream unavailable');
  const pipeline = new WorkflowPipelineEngine({
    store, orchestrator: {}, assertSessionIdle: () => {}, registry: { has: () => true },
    publish: () => { throw publishFailure; },
  });
  const approval = Promise.withResolvers();
  const execution = {
    run, context: { sessionId, turnId: run.turnId, masterHarness: PERSONAL_WORKSPACE_ID, depth: 0 },
    controller: new AbortController(), approval, done: Promise.withResolvers(),
  };
  pipeline.active.set(sessionId, execution);
  const updateWorkflowRun = store.updateWorkflowRun.bind(store);
  let failOnce = true;
  store.updateWorkflowRun = (id, patch) => {
    if (failOnce) {
      failOnce = false;
      throw new Error('injected approval write failure');
    }
    return updateWorkflowRun(id, patch);
  };

  await assert.rejects(pipeline.approve(run.id, { decision: 'approve' }), /injected approval write failure/u);
  assert.equal(pipeline.active.get(sessionId)?.approval, approval);
  assert.equal(store.workflowRun(run.id).status, 'awaiting_approval');

  const approved = await pipeline.approve(run.id, { decision: 'approve' });
  assert.equal(approved.status, 'implementing');
  assert.equal(approved.planApproval?.version, 0);
  assert.equal(pipeline.active.get(sessionId)?.approval, undefined);
  pipeline.active.delete(sessionId);
});

test('流水线终态事务回滚时不通知队列按成功推进', async t => {
  const home = mkdtempSync(join(tmpdir(), 'creaone-terminal-transaction-'));
  const store = new Store(home);
  t.after(() => { store.close(); rmSync(home, { recursive: true, force: true }); });
  const sessionId = store.createSession({ workspaceId: PERSONAL_WORKSPACE_ID }).id;
  const run = store.createWorkflowRun({
    sessionId,
    workspaceId: PERSONAL_WORKSPACE_ID,
    turnId: 'turn-terminal',
    mode: 'full',
    prompt: '终态事务失败',
    status: 'reviewing',
    currentPhase: 'reviewing',
    maxRounds: 1,
    profileSnapshot: store.orchestrationProfile(),
    graphSnapshot: undefined,
    activeEdgeIds: [],
    loopTriggered: false,
  });
  const settled = [];
  const pipeline = new WorkflowPipelineEngine({
    store,
    orchestrator: {},
    assertSessionIdle: () => {},
    publish: () => {},
    registry: { has: () => true },
    onSettled: (id, status) => settled.push([id, status]),
  });
  const execution = {
    run,
    context: { sessionId, turnId: run.turnId, masterHarness: PERSONAL_WORKSPACE_ID, depth: 0 },
    controller: new AbortController(),
    done: Promise.withResolvers(),
    attemptId: 'attempt-terminal-failure',
  };
  pipeline.active.set(sessionId, execution);
  store.enqueueWorkflowChatDelivery = () => { throw new Error('injected delivery transaction failure'); };

  await assert.rejects(
    pipeline.finishExecution(execution, { status: 'completed' }),
    /injected delivery transaction failure/u,
  );
  assert.equal(store.workflowRun(run.id).status, 'reviewing');
  assert.equal(store.workflowChatDelivery(run.id, execution.attemptId), undefined);
  assert.deepEqual(settled, [[sessionId, 'failed']]);
  assert.equal(pipeline.active.has(sessionId), false);
});

test('整轮回滚只恢复已归属的工具写入，执行期间人工另存的文件会保留并列出', { timeout: 30000 }, async t => {
  const f = await fixture(t, ({ toolCount }) => {
    if (!toolCount) {
      writeFileSync(join(f.root, 'manual.txt'), '用户执行期间新建的草稿\n');
      writeFileSync(join(f.root, 'shared.txt'), '用户执行期间编辑的内容\n');
      return [['write_file', { path: 'in.txt', content: '模型写入\n' }]];
    }
    return '已完成';
  });
  assert.equal((await f.api(f.path, 'PATCH', { permissionMode: 'full' })).code, 0);
  writeFileSync(join(f.root, 'shared.txt'), '任务开始前的内容\n');
  const sent = await f.api(f.path + '/messages', 'POST', {
    content: '写一个文件', harnessId: 'creaone-native', modelId: 'primary',
  });
  assert.equal(sent.code, 0, sent.message);
  let checkpoint;
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    checkpoint = (await f.api(f.path + '/checkpoints')).data?.find(item => item.turnId === sent.data.turnId);
    if (checkpoint) break;
    await delay(20);
  }
  assert.ok(checkpoint, '普通对话没有生成检查点');

  const reverted = await f.api(f.path + '/turns/' + sent.data.turnId + '/revert', 'POST', {});
  assert.equal(reverted.code, 0, reverted.message);
  assert.equal(reverted.data.reverted, true);
  assert.deepEqual(reverted.data.revertedFiles, ['in.txt']);
  assert.deepEqual(reverted.data.skippedFiles, [
    { filePath: 'manual.txt', reason: 'unowned' },
    { filePath: 'shared.txt', reason: 'unowned' },
  ]);
  assert.equal(reverted.data.partial, true);
  assert.equal(existsSync(join(f.root, 'in.txt')), false);
  assert.equal(readFileSync(join(f.root, 'manual.txt'), 'utf8'), '用户执行期间新建的草稿\n');
  assert.equal(readFileSync(join(f.root, 'shared.txt'), 'utf8'), '用户执行期间编辑的内容\n');
});

test('同轮普通文件与被 Git 忽略文件由普通快照一起回滚', { timeout: 30000 }, async t => {
  const f = await fixture(t, ({ toolCount }) => toolCount ? '已完成' : [
    ['write_file', { path: 'tracked.txt', content: '普通文件\n' }],
    ['write_file', { path: 'ignored.txt', content: '忽略文件\n' }],
  ]);
  assert.equal((await f.api(f.path, 'PATCH', { permissionMode: 'full' })).code, 0);
  writeFileSync(join(f.root, '.gitignore'), 'ignored.txt\n');
  const sent = await f.api(f.path + '/messages', 'POST', {
    content: '同时写普通文件和忽略文件', harnessId: 'creaone-native', modelId: 'primary',
  });
  assert.equal(sent.code, 0, sent.message);
  const deadline = Date.now() + 10_000;
  let checkpoint;
  while (Date.now() < deadline) {
    const snapshots = (await f.api(f.path + '/snapshots')).data ?? [];
    checkpoint = (await f.api(f.path + '/checkpoints')).data?.find(item => item.turnId === sent.data.turnId);
    if (checkpoint && snapshots.some(item => item.turnId === sent.data.turnId && item.filePath === 'ignored.txt')) break;
    await delay(20);
  }
  assert.ok(checkpoint, '普通对话没有生成检查点');
  assert.ok(existsSync(join(f.root, 'tracked.txt')));
  assert.ok(existsSync(join(f.root, 'ignored.txt')));

  const reverted = await f.api(f.path + '/turns/' + sent.data.turnId + '/revert', 'POST', {});
  assert.equal(reverted.code, 0, reverted.message);
  assert.equal(reverted.data.reverted, true);
  assert.ok(reverted.data.revertedFiles.includes('tracked.txt'));
  assert.ok(reverted.data.revertedFiles.includes('ignored.txt'));
  assert.equal(existsSync(join(f.root, 'tracked.txt')), false);
  assert.equal(existsSync(join(f.root, 'ignored.txt')), false);
});

test('继续不会执行任何阶段时明确报错且不重复落账；聊天轮次进行中不得重跑阶段或继续', { timeout: 30000 }, async t => {
  const sequence = [];
  const held = Promise.withResolvers();
  let failNextReview = true;
  const f = await fixture(t, async context => {
    const { task } = context;
    if (task.includes('挂起聊天')) {
      // 让这条聊天轮次一直停在进行中，直到运行时关闭时中止。
      held.resolve();
      await new Promise(() => {});
    }
    const key = task.split('\n', 1)[0];
    sequence.push(key);
    if (key.startsWith('[planning/')) return plan;
    if (key.startsWith('[reviewing/')) {
      if (task.includes('用户需求：\n契约继续')) return review(issue('contract'));
      const failing = failNextReview;
      failNextReview = false;
      return failing ? review(issue('backend')) : reviewWithoutChanges('frontend', 'backend');
    }
    return '完成';
  });
  await f.configure({ requirePlanApproval: false, useWorktreeForParallel: false, maxReviewRounds: 1 });
  assert.equal((await f.api(f.path, 'PATCH', { permissionMode: 'full' })).code, 0);
  const countEvents = async type => (await f.api(f.path + '/events')).data.filter(event => event.type === type).length;
  const stopped = async id => f.latest(item => item.id === id && terminal(item));

  // 轮次用尽：继续不会执行任何阶段，应明确报错，而不是再落一份相同的终审报告。
  const { data: exhausted } = await f.launch('验证继续');
  const halted = await stopped(exhausted.id);
  assert.equal(halted.haltReason, 'max_rounds_exceeded');
  const before = { messages: await countEvents('assistant_message'), tasks: sequence.length };
  const refused = await f.api(f.workflow + halted.id + '/continue', 'POST', { extraRounds: 0 });
  assert.equal(refused.code, 40001);
  assert.match(refused.message, /审测轮次已用尽/u);
  assert.equal(await countEvents('assistant_message'), before.messages);
  assert.equal(sequence.length, before.tasks);
  // 提高轮次后正常继续。
  const continued = await f.api(f.workflow + halted.id + '/continue', 'POST', { extraRounds: 2 });
  assert.equal(continued.code, 0, continued.message);
  assert.equal((await f.latest(item => item.id === halted.id && item.status === 'completed')).reviews.length, 2);
  assert.deepEqual(sequence.slice(before.tasks), [
    '[fixing/frontend/1]', '[fixing/backend/1]', '[reviewing/reviewer/2]',
  ]);

  // 上一轮审测带契约冲突且开启「契约冲突即停」：继续同样不会执行任何阶段（仅审测模式没有规划产物，不能继续，故用完整运行）。
  sequence.length = 0;
  await f.configure({ maxReviewRounds: 3 });
  const { data: conflict } = await f.launch('契约继续');
  const blocked = await stopped(conflict.id);
  assert.equal(blocked.haltReason, 'contract_conflict');
  const blockedMessages = await countEvents('assistant_message');
  const blockedTasks = sequence.length;
  const refusedConflict = await f.api(f.workflow + blocked.id + '/continue', 'POST', { extraRounds: 0 });
  assert.equal(refusedConflict.code, 40001);
  assert.match(refusedConflict.message, /契约冲突/u);
  assert.equal(await countEvents('assistant_message'), blockedMessages);
  assert.equal(sequence.length, blockedTasks);

  // 聊天轮次进行中：重跑阶段与继续都应被拒绝（与「启动流水线」一致），不与聊天并发写同一工作区。
  assert.equal((await f.api(f.path + '/messages', 'POST', { content: '挂起聊天' })).code, 0);
  await held.promise;
  assert.equal((await f.api(f.path + '/messages', 'POST', { content: '挂起聊天' })).code, 40301);
  assert.equal((await f.api(f.workflow + blocked.id + '/stages/reviewer/retry', 'POST', {})).code, 40301);
  assert.equal((await f.api(f.workflow + halted.id + '/stages/reviewer/retry', 'POST', {})).code, 40301);
  assert.equal((await f.api(f.workflow + halted.id + '/continue', 'POST', { extraRounds: 0 })).code, 40301);
  assert.equal(sequence.length, blockedTasks);
});

test('达到上限后用户已手工修复，继续先只读复核且通过后不再派写 Worker', { timeout: 60_000 }, async t => {
  let reviewCalls = 0;
  const fixes = [];
  const f = await fixture(t, ({ task, toolCount }) => {
    if (task.startsWith('[planning/')) return plan;
    if (task.startsWith('[implementing/')) {
      return toolCount ? '已写入' : [['write_file', {
        path: task.includes('/frontend/') ? 'frontend.txt' : 'backend.txt',
        content: '初次实现',
      }]];
    }
    if (task.startsWith('[fixing/')) {
      if (!toolCount) fixes.push(task.split('\n', 1)[0]);
      return [['write_file', { path: 'backend.txt', content: '自动返工' }]];
    }
    if (task.startsWith('[reviewing/')) return ++reviewCalls === 1 ? review(issue('backend')) : review();
    return '完成';
  });
  await f.configure({ requirePlanApproval: false, useWorktreeForParallel: false, maxReviewRounds: 1 });
  assert.equal((await f.api(f.path, 'PATCH', { permissionMode: 'full' })).code, 0);
  const started = await f.launch('手工修复后继续');
  assert.equal(started.code, 0, started.message);
  const halted = await f.latest(run => run.id === started.data.id && terminal(run));
  assert.equal(halted.haltReason, 'max_rounds_exceeded');
  assert.equal(fixes.length, 0);
  writeFileSync(join(f.root, 'backend.txt'), '用户手工修复');

  const continued = await f.api(f.workflow + started.data.id + '/continue', 'POST', { extraRounds: 1 });
  assert.equal(continued.code, 0, continued.message);
  const done = await f.latest(run => run.id === started.data.id && run.status === 'completed');
  assert.equal(reviewCalls, 2, '继续前必须先复核手工修改后的工作区');
  assert.equal(fixes.length, 0, '只读复核通过后不应再派发写 Worker');
  assert.equal(done.reviews.at(-1).passed, true);
  assert.equal(readFileSync(join(f.root, 'backend.txt'), 'utf8'), '用户手工修复');
});

test('手工修改仍未解决问题时，继续先只读复核，再按新结论返工', { timeout: 60_000 }, async t => {
  let reviewCalls = 0;
  const sequence = [];
  const f = await fixture(t, ({ task, toolCount }) => {
    if (!toolCount) sequence.push(task.split('\n', 1)[0]);
    if (task.startsWith('[planning/')) return plan;
    if (task.startsWith('[implementing/')) {
      return toolCount ? '已写入' : [['write_file', {
        path: task.includes('/frontend/') ? 'frontend.txt' : 'backend.txt',
        content: '初次实现',
      }]];
    }
    if (task.startsWith('[fixing/')) return [['write_file', { path: 'backend.txt', content: '按最新复核返工' }]];
    if (task.startsWith('[reviewing/')) return ++reviewCalls < 3 ? review(issue('backend')) : review();
    return '完成';
  });
  await f.configure({ requirePlanApproval: false, useWorktreeForParallel: false, maxReviewRounds: 1 });
  assert.equal((await f.api(f.path, 'PATCH', { permissionMode: 'full' })).code, 0);
  const started = await f.launch('手工修复仍失败后继续');
  assert.equal(started.code, 0, started.message);
  const halted = await f.latest(run => run.id === started.data.id && terminal(run));
  assert.equal(halted.haltReason, 'max_rounds_exceeded');
  writeFileSync(join(f.root, 'backend.txt'), '尚未完成的手工修复');
  const fromContinue = sequence.length;

  const continued = await f.api(f.workflow + started.data.id + '/continue', 'POST', { extraRounds: 1 });
  assert.equal(continued.code, 0, continued.message);
  const done = await f.latest(run => run.id === started.data.id && run.status === 'completed');
  assert.deepEqual(sequence.slice(fromContinue), [
    '[reviewing/reviewer/1]', '[fixing/backend/1]', '[reviewing/reviewer/2]',
  ]);
  assert.equal(done.reviews.at(-1).passed, true);
});

test('内置 Worker 不再自设 20 分钟硬上限，超时由编排器控制并透出真实原因', { timeout: 30000 }, async t => {
  // 通过环境变量把编排器的 Worker 硬超时缩短到可测范围，并记录运行期间创建过的限时信号。
  const requestedTimeouts = [];
  const originalTimeout = AbortSignal.timeout;
  process.env.CREAONE_WORKER_TIMEOUT_MS = '1200';
  try {
    AbortSignal.timeout = ms => { requestedTimeouts.push(ms); return originalTimeout(ms); };
    const f = await fixture(t, ({ task }) => task.startsWith('[planning/') ? plan : review());
    await f.configure({ requirePlanApproval: false, useWorktreeForParallel: false });
    // 实现阶段的模型请求一直挂起，直到编排器按硬超时中止；两次尝试都超时后整条运行失败。
    const { data: started } = await f.launch('中止测试', { mode: 'backend_only' });
    const failed = await f.latest(run => run.id === started.id && terminal(run));
    assert.equal(failed.status, 'failed');
    assert.match(failed.errorMessage, /后端实现任务未完成：Worker 执行超时，已自动中止/u);
    assert.equal(requestedTimeouts.includes(20 * 60_000), false);
  } finally {
    AbortSignal.timeout = originalTimeout;
    delete process.env.CREAONE_WORKER_TIMEOUT_MS;
  }
});

test('会话删除进行中拒绝办公导出，避免与删除竞态', { timeout: 30000 }, async t => {
  // Worker 何时结束由用例掌控：删除会话需先等它退出，因此「删除中」窗口何时关闭完全可控，断言不依赖时序。
  const worker = Promise.withResolvers();
  const held = {
    id: 'antigravity',
    name: 'Antigravity 测试引擎',
    capabilities: { canBeMaster: true, canInjectMcp: false, supportsResume: false, supportsApprovals: true,
      supportsStreaming: true, supportsOfficeAndBrowser: false },
    async probe() { return { id: this.id, name: this.name, available: true, authenticated: true, defaultModel: 'test-model' }; },
    run() { return worker.promise; },
  };
  const f = await fixture(t, ({ task }) => task.startsWith('[planning/') ? plan : review(), { externalHarnesses: [held] });
  await f.configure({ requirePlanApproval: false, roles: { backend: { harnessId: 'antigravity', modelId: 'test-model' } } });
  assert.equal((await f.launch('验证删除竞态', { mode: 'backend_only' })).code, 0);
  await f.latest(run => run.stages.some(stage => stage.phase === 'implementing' && stage.status === 'running'));
  const route = f.path + '/export/word';
  const payload = { title: '删除竞态报告', summary: '已复核', items: [{ level: '测试', text: '删除竞态', done: true }] };
  // 流水线运行中仍可导出：删除态校验不应连带拦截活跃流水线的会话。
  assert.equal((await f.api(route, 'POST', payload)).code, 0);
  const deleting = f.api(f.path, 'DELETE');
  try {
    // 删除请求被处理前导出仍会成功，因此轮询到被拒绝为止；进入删除中后必须返回 40301，而不是等到会话删除后的 40401。
    let code = 0;
    for (let i = 0; i < 20 && code === 0; i++) code = (await f.api(route, 'POST', payload)).code;
    assert.equal(code, 40301);
  } finally {
    worker.resolve();
  }
  assert.equal((await deleting).code, 0);
  assert.equal((await f.api(route, 'POST', payload)).code, 40401);
});

test('规划正式产物不沿用实时预览截断，超过 24000 字符时开头约束仍进入批准与派单', { timeout: 60_000 }, async t => {
  const prompts = [];
  const longPlan = '# 规格书\n唯一开头约束：必须保留 Java 8。\n' +
    '规格正文。'.repeat(4_900) + '\n\n# 任务拆解\n按规格实现并验证。';
  const f = await fixture(t, async ({ task }) => {
    prompts.push(task);
    if (task.startsWith('[planning/')) return longPlan;
    if (task.startsWith('[implementing/frontend/')) return [['write_file', { path: 'frontend.txt', content: '实现' }]];
    if (task.startsWith('[implementing/backend/')) return [['write_file', { path: 'backend.txt', content: '实现' }]];
    return review();
  });
  await f.configure({ requirePlanApproval: false, useWorktreeForParallel: false, maxReviewRounds: 1 });
  assert.equal((await f.api(f.path, 'PATCH', { permissionMode: 'full' })).code, 0);
  const started = await f.launch('保留完整规划');
  const done = await f.latest(run => run.id === started.data.id && terminal(run));
  assert.equal(done.status, 'completed', done.errorMessage);
  assert.match(done.specMd, /唯一开头约束：必须保留 Java 8/u);
  assert.match(done.specMd, /规格正文/u);
  const implementation = prompts.find(prompt => prompt.startsWith('[implementing/frontend/0]'));
  assert.ok(implementation);
  assert.match(implementation, /唯一开头约束：必须保留 Java 8/u);
});

test('规划产物优先按显式标签切分，未命中时回退标题，缺失任务拆解时在规划阶段告警', { timeout: 30000 }, async t => {
  const plans = [
    ['<spec>\n# 规格书\n标签规格正文\n</spec>\n<tasks>\n# 任务拆解\n- 标签任务一\n</tasks>', '标签规格正文', '- 标签任务一'],
    ['## 2. 规格说明\n回退规格\n\n## 任务清单\n回退任务', '回退规格', '回退任务'],
    ['<spec>仅标签规格</spec>', '仅标签规格', ''],
    ['只有一段规划说明，没有任何分区标记', '只有一段规划说明，没有任何分区标记', ''],
  ];
  const planningPrompts = [];
  const f = await fixture(t, ({ task }) => {
    if (!task.startsWith('[planning/')) return review();
    planningPrompts.push(task);
    return plans[planningPrompts.length - 1][0];
  });
  await f.configure({});
  for (const [output, specMd, tasksMd] of plans) {
    const { data: run } = await f.launch('切分规划产物');
    const gate = await f.latest(item => item.id === run.id && item.status === 'awaiting_approval');
    assert.equal(gate.specMd, specMd, output);
    assert.equal(gate.tasksMd, tasksMd, output);
    const summary = gate.stages.find(stage => stage.phase === 'planning').summary;
    if (tasksMd) assert.doesNotMatch(summary, /未识别到「任务拆解」/u);
    else assert.ok(summary.startsWith('⚠️ 规划输出中未识别到「任务拆解」分区'), summary);
    await f.api(f.workflow + run.id + '/abort', 'POST', {});
  }
  assert.match(planningPrompts[0], /<spec><\/spec>.*<tasks><\/tasks>/u);
});

test('规划代理无文本输出时标记规划阶段为失败并透出失败工具原因', { timeout: 20000 }, async t => {
  const emptyPlanner = {
    id: 'antigravity',
    name: 'Antigravity 测试引擎',
    capabilities: { canBeMaster: true, canInjectMcp: false, supportsResume: false, supportsApprovals: true, supportsStreaming: true, supportsOfficeAndBrowser: false },
    async probe() { return { id: this.id, name: this.name, available: true, authenticated: true, defaultModel: 'test-model' }; },
    async run(_request, callbacks) {
      callbacks.bind('empty-planner');
      callbacks.emit('tool_call', { callId: 'c1', toolName: 'mcp_fast_search', args: {}, riskLevel: 'L3' });
      callbacks.emit('tool_result', { callId: 'c1', toolName: 'mcp_fast_search', ok: false, output: null, summary: '权限拒绝：mcp_fast', durationMs: 12 });
    },
  };
  const f = await fixture(t, () => review(), { externalHarnesses: [emptyPlanner] });
  await f.configure({ roles: { planner: { harnessId: 'antigravity', modelId: 'test-model' } } });
  const { code } = await f.launch('触发空规划', { mode: 'frontend_only' });
  assert.equal(code, 0);
  const failed = await f.latest(terminal);
  assert.equal(failed.status, 'failed');
  assert.match(failed.errorMessage ?? '', /规划代理未输出规格书/u);
  assert.match(failed.errorMessage ?? '', /权限拒绝：mcp_fast/u);
  const planStage = failed.stages.find(stage => stage.phase === 'planning');
  assert.equal(planStage?.status, 'failed');
});

test('规划代理首次空输出时自动带纠偏提示重试 1 次并成功推进', { timeout: 20000 }, async t => {
  const prompts = [];
  const retryPlanner = {
    id: 'antigravity',
    name: 'Antigravity 测试引擎',
    capabilities: { canBeMaster: true, canInjectMcp: false, supportsResume: false, supportsApprovals: true, supportsStreaming: true, supportsOfficeAndBrowser: false },
    async probe() { return { id: this.id, name: this.name, available: true, authenticated: true, defaultModel: 'test-model' }; },
    async run(request, callbacks) {
      prompts.push(request.input.content);
      callbacks.bind('retry-planner-' + prompts.length);
      if (prompts.length === 1) {
        callbacks.emit('tool_call', { callId: 'c1', toolName: 'run_shell', args: {}, riskLevel: 'L3' });
        callbacks.emit('tool_result', { callId: 'c1', toolName: 'run_shell', ok: false, output: null, summary: '复合命令被拒', durationMs: 8 });
        return;
      }
      callbacks.emit('text_delta', { delta: plan });
    },
  };
  const f = await fixture(t, () => review(), { externalHarnesses: [retryPlanner] });
  await f.configure({ roles: { planner: { harnessId: 'antigravity', modelId: 'test-model' } } });
  const { code, data: started } = await f.launch('触发空输出重试', { mode: 'frontend_only' });
  assert.equal(code, 0);
  const gate = await f.latest(run => run.id === started.id && run.status === 'awaiting_approval');
  assert.equal(prompts.length, 2);
  assert.match(prompts[1], /上次尝试未产出有效回复内容/u);
  assert.match(prompts[1], /复合命令被拒/u);
  const planStages = gate.stages.filter(stage => stage.phase === 'planning');
  assert.deepEqual(planStages.map(stage => stage.status), ['failed', 'completed']);
  assert.match(gate.specMd, /实现工作流/u);
  await f.api(f.workflow + gate.id + '/abort', 'POST', {});
});

for (const phase of ['implementing', 'fixing']) {
  for (const succeeds of [true, false]) {
    test(`${phase} 空产出且工具失败时只重试一次，${succeeds ? '成功后继续' : '仍为空时失败'}`, { timeout: 30000 }, async t => {
      const attempts = [];
      let planningPrompt;
      const worker = {
        id: 'antigravity',
        name: 'Antigravity 测试引擎',
        capabilities: { canBeMaster: true, canInjectMcp: false, supportsResume: false, supportsApprovals: true,
          supportsStreaming: true, supportsOfficeAndBrowser: false },
        async probe() { return { id: this.id, name: this.name, available: true, authenticated: true, defaultModel: 'test-model' }; },
        async run(request, callbacks) {
          const writeImpl = () => {
            try {
              mkdirSync(request.cwd, { recursive: true });
              writeFileSync(join(request.cwd, 'impl-change.txt'), 'changed-' + attempts.length);
            } catch { /* 忽略写入失败 */ }
          };
          if (!request.input.content.startsWith('[' + phase + '/')) {
            writeImpl();
            callbacks.emit('text_delta', { delta: '已实现' });
            return;
          }
          attempts.push(request);
          if (attempts.length === 2) {
            if (succeeds) { writeImpl(); callbacks.emit('text_delta', { delta: '纠偏后完成' }); }
            return;
          }
          callbacks.emit('tool_call', { callId: 'c1', toolName: 'run_shell', args: {}, riskLevel: 'L3' });
          callbacks.emit('tool_result', { callId: 'c1', toolName: 'run_shell', ok: false, output: null,
            summary: '复合命令被拒', durationMs: 8 });
        },
      };
      const f = await fixture(t, ({ task }) => {
        if (task.startsWith('[planning/')) {
          planningPrompt = task;
          return plan;
        }
        if (phase === 'fixing' && task.startsWith('[reviewing/reviewer/1]')) return review(issue('backend'));
        return review();
      }, { externalHarnesses: [worker] });
      await f.configure({ requirePlanApproval: false, roles: { backend: { harnessId: 'antigravity', modelId: 'test-model' } } });
      assert.equal((await f.launch('验证实现空产出', { mode: 'backend_only' })).code, 0);
      const done = await f.latest(terminal);
      assert.equal(done.status, succeeds ? 'completed' : 'failed', done.errorMessage);
      assert.equal(attempts.length, 2);
      assert.match(planningPrompt, /文件引用和修改目标.*相对路径/u);
      assert.match(attempts[0].systemAppend, /相对路径.*构建和测试会执行项目代码.*本次计划勾选/u);
      assert.match(attempts[1].input.content, /run_shell.*复合命令被拒/u);
      assert.match(attempts[1].input.content, /禁止.*复合命令.*绝对路径/u);
      const stages = done.stages.filter(stage => stage.phase === phase);
      assert.deepEqual(stages.map(stage => stage.status), ['failed', succeeds ? 'completed' : 'failed']);
      assert.match(stages[0].summary, /run_shell.*复合命令被拒/u);
      if (!succeeds) {
        assert.match(stages[1].summary, /run_shell.*复合命令被拒/u);
        assert.match(done.errorMessage, /run_shell.*复合命令被拒/u);
      }
    });
  }
}

test('高频 taskTrace 合并节流减少写盘与 SSE 次数，且阶段结束时完整保留最终轨迹与输出', { timeout: 15_000 }, async t => {
  const home = mkdtempSync(join(tmpdir(), 'creaone-trace-throttle-'));
  const store = new Store(home);
  t.after(() => { store.close(); rmSync(home, { recursive: true, force: true }); });
  const sessionId = store.createSession({ workspaceId: PERSONAL_WORKSPACE_ID }).id;
  let publishedRuns = 0;
  let capturedTask;
  let releaseWorker = Promise.withResolvers();
  let pipeline;
  const probe = async () => ({ id: 'creaone-native', name: '内置', available: true, authenticated: true,
    defaultModel: 'm1', models: [{ id: 'm1', isDefault: true }] });
  const fakeOrchestrator = {
    dispatchTask(ctx, raw) {
      capturedTask = {
        id: 'task-throttle-1', sessionId: ctx.sessionId, parentTurnId: ctx.turnId,
        masterHarness: ctx.masterHarness, workerHarness: raw.workerHarness, role: raw.role,
        taskPrompt: raw.taskPrompt, mode: raw.mode, modelId: raw.modelId ?? '', status: 'running',
        summary: null, errorMessage: null, worktreePath: null, worktreeBranch: null,
        files: [], createdAt: new Date().toISOString(), startedAt: new Date().toISOString(), finishedAt: null, mergedAt: null,
      };
      return capturedTask;
    },
    async waitTasks() {
      await releaseWorker.promise;
      return [{ ...capturedTask, status: 'completed', summary: '# 规格书\n节流验证\n\n# 任务拆解\n完成', finishedAt: new Date().toISOString() }];
    },
    async abortSessionTasks() {},
    async discardTask() { return { discarded: true, task: capturedTask }; },
  };
  let publishedDeltas = 0;
  pipeline = new WorkflowPipelineEngine({
    store,
    orchestrator: fakeOrchestrator,
    traceFlushIntervalMs: 120,
    assertSessionIdle: () => {},
    publish: (type, payload) => {
      if (type === 'workflow_updated') publishedRuns++;
      if (type === 'workflow_delta') {
        publishedDeltas++;
        assert.equal('run' in payload, false);
        assert.ok(payload.stages.length <= 1);
      }
    },
    registry: {
      has: () => true,
      get: () => ({ name: '内置' }),
      inspect: probe,
      probe,
    },
  });
  const updateWorkflowStages = store.updateWorkflowStages.bind(store);
  let failTraceWrite = true;
  store.updateWorkflowStages = (...args) => {
    if (failTraceWrite) {
      failTraceWrite = false;
      throw new Error('injected delayed trace write failure');
    }
    return updateWorkflowStages(...args);
  };
  store.patchOrchestrationProfile({
    presetId: 'creaone-native-only',
    requirePlanApproval: false,
    roles: {
      planner: { harnessId: 'creaone-native', modelId: 'm1', extraPrompt: '' },
      frontend: { harnessId: 'creaone-native', modelId: 'm1', extraPrompt: '' },
      backend: { harnessId: 'creaone-native', modelId: 'm1', extraPrompt: '' },
      reviewer: { harnessId: 'creaone-native', modelId: 'm1', extraPrompt: '' },
    },
  });
  const run = await pipeline.start(sessionId, { prompt: '验证节流', mode: 'frontend_only' });
  while (!capturedTask) await delay(10);
  const beforeTraces = publishedRuns;
  const beforeDeltas = publishedDeltas;
  for (let i = 1; i <= 20; i++) {
    pipeline.taskTrace(capturedTask, {
      id: 'tr-' + i, lane: 'tool', title: 'run_shell', status: 'ok',
      startedAt: new Date().toISOString(), durationMs: i, payload: 'step-' + i,
    }, 'output-' + i);
  }
  const duringBurst = publishedRuns - beforeTraces;
  assert.ok(duringBurst <= 2, '高频轨迹应被节流合并，实际推送次数=' + duringBurst);
  await delay(160);
  assert.ok(publishedDeltas - beforeDeltas >= 1 && publishedDeltas - beforeDeltas <= 2,
    '实时轨迹应只推送变化阶段，实际增量推送次数=' + (publishedDeltas - beforeDeltas));
  const recoveredTrace = store.workflowRun(run.id).stages.find(stage => stage.taskId === capturedTask.id);
  assert.equal(recoveredTrace?.traces?.length, 20, '延迟写入失败后应合并最新版本并自动重试');
  assert.equal(recoveredTrace?.output, 'output-20');
  releaseWorker.resolve();
  // 让后续实施与审测阶段快速走完
  for (let tick = 0; tick < 50; tick++) {
    const current = store.workflowRun(run.id);
    if (['completed', 'halted', 'failed', 'cancelled'].includes(current.status)) break;
    if (capturedTask && current.status !== 'planning') {
      const nextReady = Promise.withResolvers();
      nextReady.resolve();
      releaseWorker = nextReady;
    }
    await delay(20);
  }
  const latest = store.workflowRun(run.id);
  const planStage = latest.stages.find(s => s.phase === 'planning');
  assert.ok(planStage);
  assert.equal(planStage.traces?.length, 20);
  assert.equal(planStage.traces?.at(-1)?.payload, 'step-20');
  assert.equal(planStage.output, 'output-20');
  await pipeline.close();
});

test('编排流水线启动后自动总结会话标题，review_only 空提示词回退语义标题', { timeout: 20_000 }, async t => {
  const f = await fixture(t, ({ task }) => task.startsWith('[planning/') ? plan : review());
  assert.equal((await f.configure({ requirePlanApproval: false })).code, 0);
  const { data: sessionsBefore } = await f.api('/sessions');
  const sessionId = sessionsBefore[0].id;
  assert.equal(sessionsBefore[0].title, '新会话');

  assert.equal((await f.launch('优化编排面板并修复只读审批', { mode: 'frontend_only' })).code, 0);
  const done1 = await f.latest(terminal);
  assert.ok(done1);
  let title1 = '';
  for (let i = 0; i < 40; i++) {
    title1 = (await f.api('/sessions')).data.find(s => s.id === sessionId).title;
    if (title1 !== '新会话') break;
    await delay(50);
  }
  assert.notEqual(title1, '新会话');

  const { data: s2 } = await f.api('/sessions', 'POST', { workspaceId: f.workspace.id });
  assert.equal((await f.api('/sessions/' + s2.id + '/workflows', 'POST', { prompt: '请对当前工作区执行只读审测', mode: 'review_only' })).code, 0);
  let title2 = '';
  for (let i = 0; i < 40; i++) {
    title2 = (await f.api('/sessions')).data.find(s => s.id === s2.id).title;
    if (title2 !== '新会话') break;
    await delay(50);
  }
  assert.notEqual(title2, '新会话');
  assert.ok(title2.length > 0);
  for (let i = 0; i < 60; i++) {
    const runs = (await f.api('/sessions/' + s2.id + '/workflows')).data;
    if (runs[0] && terminal(runs[0])) break;
    await delay(50);
  }
});

async function saveRoute(f, rules = {}, rounds = 3) {
  const { applyRouting } = await import('../common/workflow-routing.ts');
  const { graphs } = (await f.api('/orchestration/graphs')).data;
  const graph = graphs.find(item => item.id === 'creaone-native-only');
  const { nodes, edges, execution } = applyRouting(graph, {
    first: 'backend', maxRevisions: 1, frontend: true, backend: true, ...rules,
  }, rounds);
  const result = await f.api('/orchestration/graphs/' + graph.id, 'PATCH', { nodes, edges, execution, activate: true });
  assert.equal(result.code, 0, result.message);
  return result.data;
}

test('执行规则按依赖先合并后端，前端读到上游结果，运行中的规则不受模板切换影响', { timeout: 30000 }, async t => {
  let upstream;
  const f = await fixture(t, ({ task }) => {
    if (task.startsWith('[planning/')) return plan;
    if (task.startsWith('[reviewing/')) return review();
    if (task.startsWith('[implementing/frontend/')) {
      upstream = readFileSync(join(f.root, 'api.txt'), 'utf8');
      return [['write_file', { path: 'client.txt', content: 'UI' }]];
    }
    return [['write_file', { path: 'api.txt', content: 'API' }]];
  });
  const graph = await saveRoute(f);
  assert.equal((await f.launch('检查实际依赖顺序')).code, 0);
  const pending = await f.latest(run => run.status === 'awaiting_approval');
  await saveRoute(f, { first: 'frontend' });
  const approved = await f.api(f.workflow + pending.id + '/approve', 'POST', { decision: 'approve' });
  assert.deepEqual(approved.data.activeEdgeIds, ['e3']);
  const done = await f.latest(terminal);
  assert.equal(done.status, 'completed', done.errorMessage);
  assert.equal(upstream, 'API');
  assert.deepEqual(done.stages.map(s => s.role), ['planner', 'backend', 'frontend', 'reviewer']);
  assert.equal(done.checkpointIds.length, 2);
  assert.deepEqual(done.graphSnapshot, graph);
});

test('只改前端样式时定向返工，后端不重跑且终审读取本轮前端 Diff 与验证结果', { timeout: 60_000 }, async t => {
  let frontendStarts = 0;
  let backendStarts = 0;
  let reviewCalls = 0;
  const f = await fixture(t, ({ task, toolCount }) => {
    if (task.startsWith('[planning/')) return plan;
    if (task.startsWith('[reviewing/')) {
      reviewCalls += 1;
      return reviewCalls === 1
        ? review({
            id: 'style-only', owner: 'frontend', severity: 'major', impact: 'style',
            file: 'frontend.css', summary: '只调整卡片间距，接口不变化',
          })
        : review();
    }
    if (task.startsWith('[implementing/frontend/')) {
      if (!toolCount) frontendStarts += 1;
      if (toolCount) return '已完成写入';
      return [['write_file', { path: 'frontend.css', content: frontendStarts === 1 ? '.card{padding:8px}' : '.card{padding:12px}' }]];
    }
    if (task.startsWith('[fixing/frontend/')) {
      if (!toolCount) frontendStarts += 1;
      if (toolCount) return '已完成写入';
      return [['write_file', { path: 'frontend.css', content: '.card{padding:12px}' }]];
    }
    if (task.startsWith('[implementing/backend/') || task.startsWith('[fixing/backend/')) {
      if (!toolCount) backendStarts += 1;
      if (toolCount) return '已完成写入';
      return [['write_file', { path: 'backend.txt', content: '接口保持不变' }]];
    }
    return '完成';
  });
  await saveRoute(f, { first: 'frontend' });
  await f.configure({ requirePlanApproval: false, useWorktreeForParallel: false, maxReviewRounds: 2 });
  assert.equal((await f.api(f.path, 'PATCH', { permissionMode: 'full' })).code, 0);
  const started = await f.launch('前端样式定向返工');
  assert.equal(started.code, 0, started.message);
  const done = await f.latest(run => run.id === started.data.id && terminal(run));
  assert.equal(done.status, 'completed', done.errorMessage);
  assert.equal(backendStarts, 1, '接口不变的纯样式返工不得再次启动后端');
  assert.equal(frontendStarts, 2);
  assert.deepEqual(done.stages.filter(stage => stage.phase === 'fixing').map(stage => stage.role), ['frontend']);
  const initialFrontend = done.stages.find(stage => stage.phase === 'implementing' && stage.role === 'frontend');
  const initialBackend = done.stages.find(stage => stage.phase === 'implementing' && stage.role === 'backend');
  assert.ok(initialFrontend.invalidatedAt);
  assert.equal(initialBackend.invalidatedAt, undefined);
  assert.equal(initialBackend.reuseEvidence.version, 1);

  const finalReview = done.stages.filter(stage => stage.phase === 'reviewing' && stage.role === 'reviewer').at(-1);
  assert.match(finalReview.handoff.contract, /前端实现返工：已完成写入/u);
  assert.match(finalReview.handoff.contract, /frontend\.css/u);
  assert.equal(finalReview.reuseEvidence.version, 1);
});

test('接口契约变化会使前后端旧结果失效，并在新一轮终审通过前保持不可交付', { timeout: 60_000 }, async t => {
  let reviewCalls = 0;
  const fixStarts = [];
  const f = await fixture(t, ({ task, toolCount }) => {
    if (task.startsWith('[planning/')) return plan;
    if (task.startsWith('[reviewing/')) {
      reviewCalls += 1;
      return reviewCalls === 1
        ? review({
            id: 'contract-change', owner: 'backend', severity: 'major', impact: 'contract',
            file: 'backend.txt', summary: '响应字段必须从前端旧名称切换为新契约',
          })
        : review();
    }
    if (task.startsWith('[fixing/')) {
      if (!toolCount) fixStarts.push(task.split('\n', 1)[0]);
      if (toolCount) return '已完成写入';
      return [['write_file', {
        path: task.includes('/frontend/') ? 'frontend.txt' : 'backend.txt',
        content: '按新契约更新',
      }]];
    }
    if (task.startsWith('[implementing/')) {
      if (toolCount) return '已完成写入';
      return [['write_file', {
        path: task.includes('/frontend/') ? 'frontend.txt' : 'backend.txt',
        content: '旧契约实现',
      }]];
    }
    return '完成';
  });
  await f.configure({ requirePlanApproval: false, useWorktreeForParallel: false, maxReviewRounds: 2 });
  assert.equal((await f.api(f.path, 'PATCH', { permissionMode: 'full' })).code, 0);
  const started = await f.launch('接口契约定向返工');
  assert.equal(started.code, 0, started.message);
  const done = await f.latest(run => run.id === started.data.id && terminal(run));
  assert.equal(done.status, 'completed', done.errorMessage);
  assert.deepEqual(new Set(fixStarts), new Set([
    '[fixing/frontend/1]',
    '[fixing/backend/1]',
  ]));
  for (const role of ['frontend', 'backend']) {
    const initial = done.stages.find(stage => stage.phase === 'implementing' && stage.role === role);
    assert.ok(initial.invalidatedAt, role + ' 旧实现必须因契约变化失效');
    assert.match(initial.invalidatedReason, /定向返工|契约/u);
  }
  assert.equal(done.reviews[0].passed, false);
  assert.equal(done.reviews.at(-1).passed, true);
  const roles = workflowDeliveryEvidence(done).roles;
  assert.ok(roles.every(role => role.state === 'delivered'), JSON.stringify(roles));
});

test('并行返工恢复跳过我已验证分支，迟到的旧记录不会覆盖当前结果', { timeout: 65_000 }, async t => {
  let reviewCalls = 0;
  let fixingStarts = 0;
  const f = await fixture(t, ({ task, toolCount }) => {
    if (task.startsWith('[planning/')) return plan;
    if (task.startsWith('[reviewing/')) {
      reviewCalls += 1;
      return reviewCalls === 1
        ? review({ id: 'contract', owner: 'backend', severity: 'major', impact: 'contract', summary: '接口契约变化' })
        : review();
    }
    if (task.startsWith('[fixing/')) {
      if (!toolCount) fixingStarts += 1;
      if (toolCount) return '已完成写入';
      return [['write_file', {
        path: task.includes('/frontend/') ? 'frontend.txt' : 'backend.txt',
        content: '并行返工-' + (task.includes('/frontend/') ? 'frontend' : 'backend'),
      }]];
    }
    if (task.startsWith('[implementing/')) {
      if (toolCount) return '已完成写入';
      return [['write_file', {
        path: task.includes('/frontend/') ? 'frontend.txt' : 'backend.txt',
        content: '初始实现',
      }]];
    }
    return '完成';
  });
  await f.configure({ requirePlanApproval: false, useWorktreeForParallel: true, maxReviewRounds: 2 });
  assert.equal((await f.api(f.path, 'PATCH', { permissionMode: 'full' })).code, 0);
  const started = await f.launch('并行返工恢复');
  const completed = await f.latest(run => run.id === started.data.id && terminal(run));
  assert.equal(completed.status, 'completed', completed.errorMessage);
  const currentFixes = completed.stages.filter(stage => stage.phase === 'fixing');
  assert.equal(currentFixes.length, 2);
  const stale = {
    ...currentFixes.find(stage => stage.role === 'backend'),
    id: 'late-stale-backend-fix',
    taskId: undefined,
    attemptId: 'stale-attempt',
    summary: '迟到旧尝试不得覆盖',
    invalidatedAt: new Date().toISOString(),
    invalidatedReason: '被本轮并行返工替代',
  };
  const snapshot = {
    ...completed,
    status: 'fixing',
    currentPhase: 'fixing',
    round: 1,
    reviews: completed.reviews.slice(0, 1),
    stages: [
      ...completed.stages.filter(stage => stage.phase !== 'reviewing' || stage.round === 1),
      stale,
    ],
    finalReportMd: '',
    haltReason: null,
    errorMessage: null,
    activeEdgeIds: [],
  };
  await restoreInterruptedRun(f, snapshot);
  const callsAtResume = fixingStarts;
  const recovered = await f.api(f.workflow + started.data.id + '/recover', 'POST', {});
  assert.equal(recovered.code, 0, recovered.message);
  const done = await f.latest(run => run.id === started.data.id && terminal(run));
  assert.equal(done.status, 'completed', JSON.stringify({
    haltReason: done.haltReason, errorMessage: done.errorMessage, reviewCalls, fixingStarts,
    reviews: done.reviews.map(item => ({ round: item.round, passed: item.passed, summary: item.summary, issues: item.issues })),
    checks: done.recoveryRecords.at(-1)?.checks,
  }));
  assert.equal(fixingStarts, callsAtResume, '已核验的并行返工分支不得重复启动');
  assert.equal(done.stages.find(stage => stage.id === stale.id)?.invalidatedReason, '被本轮并行返工替代');
  for (const current of currentFixes) {
    assert.equal(done.stages.find(stage => stage.id === current.id)?.summary, '已完成写入');
  }
  const checks = done.recoveryRecords.at(-1).checks;
  assert.ok(checks.some(check => check.kind === 'fix' && check.decision === 'reused'), JSON.stringify(checks));
});

test('执行规则在上游重试失败后不会启动下游或审测', { timeout: 30000 }, async t => {
  const f = await fixture(t, ({ task }) => task.startsWith('[planning/') ? plan : '没有产生改动');
  await saveRoute(f, { first: 'frontend' });
  await f.configure({ requirePlanApproval: false });
  assert.equal((await f.launch('检查依赖失败')).code, 0);
  const failed = await f.latest(terminal);
  assert.equal(failed.status, 'failed');
  assert.deepEqual(failed.stages.map(s => s.role), ['planner', 'frontend', 'frontend']);
});

test('执行规则约束审批回跳，超过重规划次数直接停止，不能继续进入未批准的实现', async t => {
  const f = await fixture(t, () => plan);
  await saveRoute(f, { maxRevisions: 1 });
  assert.equal((await f.launch('检查重规划上限')).code, 0);
  const pending = await f.latest(run => run.status === 'awaiting_approval');
  const route = f.workflow + pending.id;
  assert.equal((await f.api(route + '/approve', 'POST', { decision: 'revise' })).data.status, 'planning');
  await f.latest(run => run.status === 'awaiting_approval' && run.stages.length === 2);
  const { data } = await f.api(route + '/approve', 'POST', { decision: 'revise' });
  assert.equal(data.haltReason, 'revision_limit');
  assert.deepEqual(data.stages.map(s => s.role), ['planner', 'planner']);
  assert.equal((await f.api(route + '/continue', 'POST', { extraRounds: 1 })).code, 40001);
});

test('执行规则按责任方阻断整轮返工，禁用的回跳在重启和继续时仍然无效', async t => {
  const f = await fixture(t, ({ task }) => task.startsWith('[planning/') ? plan :
    task.startsWith('[reviewing/') ? review(issue('frontend'), issue('backend')) : '完成');
  await saveRoute(f, { backend: false, maxRevisions: 0 });
  await f.configure({ requirePlanApproval: false, useWorktreeForParallel: false });
  await f.restart();
  assert.equal((await f.launch('检查条件分支')).code, 0);
  const halted = await f.latest(terminal);
  assert.equal(halted.haltReason, 'route_blocked');
  assert.ok(!halted.graphSnapshot.edges.some(edge => edge.id === 'e10' || edge.id === 'e9'));
  assert.deepEqual(halted.stages.map(s => s.role), ['planner', 'backend', 'frontend', 'reviewer']);
  assert.equal((await f.api(f.workflow + halted.id + '/continue', 'POST', { extraRounds: 1 })).code, 40001);
});

test('执行规则拒绝双向依赖、缺失合并、非法跳转和过高重规划次数，保留旧图', async t => {
  const f = await fixture(t);
  const graph = await saveRoute(f);
  const { edges } = graph;
  const path = '/orchestration/graphs';
  for (const patch of [
    { edges: [...edges, { id: 'opposite', from: 'n-fe', to: 'n-be', label: '', kind: 'normal' }] },
    { edges: edges.filter(e => e.id !== 'e4') },
    { nodes: graph.nodes.map(node => node.role === 'reviewer' ? { ...node, onFail: 'block' } : node) },
    { edges: [...edges, { id: 'bypass', from: 'n-plan', to: 'n-done', label: '', kind: 'loop' }] },
    { execution: { maxRevisions: 6 } }, { execution: { maxRevisions: 0 } },
  ]) assert.equal((await f.api(path + '/' + graph.id, 'PATCH', patch)).code, 40001);
  const clone = await f.api(path, 'POST', { name: '复用依赖', sourceGraphId: graph.id });
  assert.deepEqual(clone.data.edges, edges);
  assert.deepEqual(clone.data.execution, graph.execution);
});

test('执行规则仅审测时无需为不会派发的返工分支配置引擎', async t => {
  const f = await fixture(t, () => review());
  await saveRoute(f, { frontend: false, backend: true });
  const input = { mode: 'review_only', roleOverrides: { frontend: { harnessId: 'not-installed' } } };
  assert.equal((await f.api('/orchestration/preflight', 'POST', input)).data.ok, true);
  assert.equal((await f.launch('只做审测', input)).code, 0);
  const done = await f.latest(terminal);
  assert.equal(done.status, 'completed');
  assert.deepEqual(done.stages.map(stage => stage.role), ['reviewer']);
});

async function saveChecks(f) {
  const { withReviewChecks } = await import('../common/workflow-routing.ts');
  const graph = await saveRoute(f);
  const { nodes, edges } = withReviewChecks(graph, ['文档检查', '性能审查'].map((title, index) => ({
    id: 'check-' + index, role: 'custom', type: 'role', title, icon: '🔎', prompt: '专项要求' + index, permission: 'read_only',
  })));
  const result = await f.api('/orchestration/graphs/' + graph.id, 'PATCH', { nodes, edges, activate: true });
  assert.equal(result.code, 0, result.message);
  return result.data;
}

async function restoreInterruptedRun(f, snapshot, patch = {}) {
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

test('运行时中断后规划重做，审批中断后重新确认且不重复规划', { timeout: 60_000 }, async t => {
  let planningCalls = 0;
  let implementationVersion = 0;
  const f = await fixture(t, ({ task, toolCount }) => {
    if (task.startsWith('[planning/')) {
      planningCalls += 1;
      return plan;
    }
    if (task.startsWith('[implementing/')) {
      if (toolCount) return '已完成写入';
      return [['write_file', {
        path: task.includes('/frontend/') ? 'frontend.txt' : 'backend.txt',
        content: '已实现-' + (++implementationVersion),
      }]];
    }
    return review();
  });
  await f.configure({ requirePlanApproval: true, useWorktreeForParallel: false, maxReviewRounds: 1 });
  assert.equal((await f.api(f.path, 'PATCH', { permissionMode: 'full' })).code, 0);

  const started = await f.launch('规划中断恢复');
  assert.equal(started.code, 0, started.message);
  const snapshot = {
    ...started.data,
    status: 'planning', currentPhase: 'planning', round: 0, specMd: '', tasksMd: '',
    reviews: [], stages: [], finalReportMd: '', haltReason: null, errorMessage: null,
    checkpointIds: [], activeEdgeIds: []
  };
  await restoreInterruptedRun(f, snapshot);
  const interrupted = (await f.api(f.path + '/workflows')).data.find(run => run.id === started.data.id);
  assert.equal(interrupted.status, 'cancelled');
  assert.equal(interrupted.errorMessage, '运行时退出，流水线已中止');

  planningCalls = 0;
  const recovered = await f.api(f.workflow + started.data.id + '/recover', 'POST', {});
  assert.equal(recovered.code, 0, recovered.message);
  const waiting = await f.latest(run => run.id === started.data.id && run.status === 'awaiting_approval');
  assert.equal(planningCalls, 1);
  assert.equal(waiting.specMd, plan.split('# 任务拆解')[0].replace('# 规格书\n', '').trim());
  const waitingRecord = waiting.recoveryRecords?.at(-1);
  assert.ok(waitingRecord?.checks.some(check => check.kind === 'plan' && check.decision === 'rerun'));
  assert.ok(waitingRecord?.checks.some(check => check.kind === 'approval' && check.decision === 'approval'));
  assert.equal((await f.api(f.workflow + waiting.id + '/approve', 'POST', { decision: 'approve' })).code, 0);
  const done = await f.latest(run => run.id === waiting.id && terminal(run));
  assert.equal(done.status, 'completed', done.errorMessage);
  assert.equal(done.recoveryRecords?.at(-1)?.outcome, 'completed');

  // 等待规划确认时退出：重启恢复后必须重新进入确认门禁，规划本身不重跑。
  const second = await f.launch('审批中断恢复');
  assert.equal(second.code, 0, second.message);
  const approvalSnapshot = await f.latest(run => run.id === second.data.id && run.status === 'awaiting_approval');
  const callsBeforeApproval = planningCalls;
  await restoreInterruptedRun(f, approvalSnapshot);
  const approvalStopped = (await f.api(f.path + '/workflows')).data.find(run => run.id === second.data.id);
  assert.equal(approvalStopped.status, 'cancelled');
  assert.equal(approvalStopped.errorMessage, '运行时退出，流水线已中止');
  const resumed = await f.api(f.workflow + second.data.id + '/recover', 'POST', {});
  assert.equal(resumed.code, 0, resumed.message);
  const reWaiting = await f.latest(run => run.id === second.data.id && run.status === 'awaiting_approval');
  assert.equal(planningCalls, callsBeforeApproval);
  assert.equal(reWaiting.specMd, approvalSnapshot.specMd);
  const reWaitingRecord = reWaiting.recoveryRecords?.at(-1);
  assert.ok(reWaitingRecord?.checks.some(check => check.kind === 'plan' && check.decision === 'reused'));
  assert.ok(reWaitingRecord?.checks.some(check => check.kind === 'approval' && check.decision === 'approval'));
  assert.equal((await f.api(f.workflow + reWaiting.id + '/approve', 'POST', { decision: 'approve' })).code, 0);
  const secondDone = await f.latest(run => run.id === reWaiting.id && terminal(run));
  assert.equal(secondDone.status, 'completed', secondDone.errorMessage);
});

test('实现中断只补未应用角色，已完成且文件未变的阶段不重复执行', { timeout: 60_000 }, async t => {
  const requests = [];
  const f = await fixture(t, ({ task, toolCount }) => {
    requests.push(task.split('\n', 1)[0]);
    if (task.startsWith('[planning/')) return plan;
    if (task.startsWith('[implementing/frontend/')) {
      if (toolCount) return '已完成写入';
      return [['write_file', { path: 'frontend.txt', content: '前端首版' }]];
    }
    if (task.startsWith('[implementing/backend/')) {
      if (toolCount) return '已完成写入';
      return [['write_file', { path: 'backend.txt', content: '后端恢复版' }]];
    }
    return review();
  });
  await f.configure({ requirePlanApproval: false, useWorktreeForParallel: false, maxReviewRounds: 1 });
  assert.equal((await f.api(f.path, 'PATCH', { permissionMode: 'full' })).code, 0);
  const started = await f.launch('实现中断恢复');
  assert.equal(started.code, 0, started.message);
  const completed = await f.latest(run => run.id === started.data.id && terminal(run));
  assert.equal(completed.status, 'completed', completed.errorMessage);
  rmSync(join(f.root, 'backend.txt'), { force: true });
  const snapshot = {
    ...completed,
    status: 'implementing', currentPhase: 'implementing', round: 0, reviews: [],
    stages: completed.stages.flatMap(stage => {
      if (stage.phase === 'reviewing' || stage.phase === 'fixing') return [];
      if (stage.phase === 'implementing' && stage.role === 'backend') {
        return [{ ...stage, status: 'running', summary: '', finishedAt: undefined, files: undefined,
          fileFingerprints: undefined, changeApplied: undefined, output: undefined }];
      }
      return [stage];
    }),
    finalReportMd: '', haltReason: null, errorMessage: null, checkpointIds: [], activeEdgeIds: []
  };
  assert.equal(snapshot.stages.find(stage => stage.role === 'frontend' && stage.phase === 'implementing').changeApplied, true);
  await restoreInterruptedRun(f, snapshot);
  const fromResume = requests.length;
  const recovered = await f.api(f.workflow + started.data.id + '/recover', 'POST', {});
  assert.equal(recovered.code, 0, recovered.message);
  const done = await f.latest(run => run.id === started.data.id && terminal(run));
  assert.equal(done.status, 'completed', done.errorMessage);
  const resumedRequests = requests.slice(fromResume);
  assert.ok(resumedRequests.some(task => task.startsWith('[implementing/backend/0]')));
  assert.ok(resumedRequests.some(task => task.startsWith('[reviewing/reviewer/1]')));
  assert.equal(resumedRequests.some(task => task.startsWith('[implementing/frontend/0]')), false);
  assert.equal(readFileSync(join(f.root, 'frontend.txt'), 'utf8'), '前端首版');
  assert.equal(readFileSync(join(f.root, 'backend.txt'), 'utf8'), '后端恢复版');
});

test('恢复时上游实现重新执行后，依赖它的下游会重新核对并重跑', { timeout: 90_000 }, async t => {
  for (const first of ['backend', 'frontend']) {
    const downstream = first === 'backend' ? 'frontend' : 'backend';
    const calls = { frontend: 0, backend: 0 };
    const upstreamFile = first + '.txt';
    const downstreamFile = downstream + '.txt';
    const f = await fixture(t, ({ task, toolCount }) => {
      if (task.startsWith('[planning/')) return plan;
      if (task.startsWith('[reviewing/')) return review();
      const role = task.includes('/frontend/') ? 'frontend' : task.includes('/backend/') ? 'backend' : undefined;
      if (!role || !task.startsWith('[implementing/')) return '完成';
      if (toolCount) return '已完成写入';
      calls[role]++;
      if (role === first) {
        return [['write_file', { path: upstreamFile, content: `上游第 ${calls[first]} 版` }]];
      }
      const source = readFileSync(join(f.root, upstreamFile), 'utf8');
      return [['write_file', { path: downstreamFile, content: `消费 ${source}` }]];
    });
    await saveRoute(f, { first, frontend: true, backend: true });
    await f.configure({ requirePlanApproval: false, useWorktreeForParallel: false, maxReviewRounds: 1 });
    assert.equal((await f.api(f.path, 'PATCH', { permissionMode: 'full' })).code, 0);
    const started = await f.launch(`${first} 先行依赖恢复`);
    assert.equal(started.code, 0, started.message);
    const completed = await f.latest(run => run.id === started.data.id && terminal(run));
    assert.equal(completed.status, 'completed', completed.errorMessage);
    assert.equal(readFileSync(join(f.root, downstreamFile), 'utf8'), `消费 上游第 1 版`);
    const snapshot = {
      ...completed,
      status: 'implementing',
      currentPhase: 'implementing',
      round: 0,
      reviews: [],
      stages: completed.stages.filter(stage => stage.phase === 'implementing'),
      finalReportMd: '',
      haltReason: null,
      errorMessage: null,
      checkpointIds: [],
      activeEdgeIds: [],
    };
    await restoreInterruptedRun(f, snapshot);
    writeFileSync(join(f.root, upstreamFile), '恢复前人工修改');
    const fromResume = { ...calls };
    const recovered = await f.api(f.workflow + started.data.id + '/recover', 'POST', {});
    assert.equal(recovered.code, 0, recovered.message);
    const done = await f.latest(run => run.id === started.data.id && terminal(run));
    assert.equal(done.status, 'completed', done.errorMessage);
    assert.equal(calls[first], fromResume[first] + 1, `${first} 应重新执行`);
    assert.equal(calls[downstream], fromResume[downstream] + 1, `${downstream} 的旧上游依赖已失效`);
    assert.equal(readFileSync(join(f.root, downstreamFile), 'utf8'), `消费 上游第 2 版`);
    const checks = done.recoveryRecords.at(-1)?.checks ?? [];
    assert.ok(checks.some(check =>
      check.kind === 'implement' && check.decision === 'rerun' && check.label.includes(
        downstream === 'frontend' ? '前端' : '后端'
      )), JSON.stringify(checks));
  }
});

test('恢复时独立分支不会因另一分支重跑而扩大返工', { timeout: 60_000 }, async t => {
  const calls = { frontend: 0, backend: 0 };
  const f = await fixture(t, ({ task, toolCount }) => {
    if (task.startsWith('[planning/')) return plan;
    if (task.startsWith('[reviewing/')) return review();
    const role = task.includes('/frontend/') ? 'frontend' : task.includes('/backend/') ? 'backend' : undefined;
    if (!role || !task.startsWith('[implementing/')) return '完成';
    if (toolCount) return '已完成写入';
    calls[role]++;
    return [['write_file', { path: role + '.txt', content: `${role} 第 ${calls[role]} 版` }]];
  });
  await saveRoute(f, { first: 'independent', frontend: true, backend: true });
  await f.configure({ requirePlanApproval: false, useWorktreeForParallel: false, maxReviewRounds: 1 });
  assert.equal((await f.api(f.path, 'PATCH', { permissionMode: 'full' })).code, 0);
  const started = await f.launch('独立分支恢复');
  const completed = await f.latest(run => run.id === started.data.id && terminal(run));
  assert.equal(completed.status, 'completed', completed.errorMessage);
  const snapshot = {
    ...completed,
    status: 'implementing',
    currentPhase: 'implementing',
    round: 0,
    reviews: [],
    stages: completed.stages.filter(stage => stage.phase === 'implementing'),
    finalReportMd: '',
    haltReason: null,
    errorMessage: null,
    checkpointIds: [],
    activeEdgeIds: [],
  };
  await restoreInterruptedRun(f, snapshot);
  writeFileSync(join(f.root, 'backend.txt'), '恢复前人工修改后端');
  const recovered = await f.api(f.workflow + started.data.id + '/recover', 'POST', {});
  assert.equal(recovered.code, 0, recovered.message);
  const done = await f.latest(run => run.id === started.data.id && terminal(run));
  assert.equal(done.status, 'completed', done.errorMessage);
  assert.equal(calls.backend, 2);
  assert.equal(calls.frontend, 1, '独立前端分支不应被后端重跑连带执行');
});

test('旧运行缺少复用证据时恢复会重跑该阶段，不把旧完成状态当作已核验结果', { timeout: 60_000 }, async t => {
  let frontendCalls = 0;
  let backendCalls = 0;
  const requests = [];
  const f = await fixture(t, ({ task, toolCount }) => {
    requests.push(task.split('\n', 1)[0]);
    if (task.startsWith('[planning/')) return plan;
    if (task.startsWith('[implementing/frontend/')) {
      if (toolCount) return '已完成写入';
      frontendCalls += 1;
      return [['write_file', { path: 'frontend.txt', content: '前端恢复版-' + frontendCalls }]];
    }
    if (task.startsWith('[implementing/backend/')) {
      if (toolCount) return '已完成写入';
      backendCalls += 1;
      return [['write_file', { path: 'backend.txt', content: '后端恢复版' }]];
    }
    return review();
  });
  await f.configure({ requirePlanApproval: false, useWorktreeForParallel: false, maxReviewRounds: 1 });
  assert.equal((await f.api(f.path, 'PATCH', { permissionMode: 'full' })).code, 0);
  const started = await f.launch('旧运行复用证据恢复');
  assert.equal(started.code, 0, started.message);
  const completed = await f.latest(run => run.id === started.data.id && terminal(run));
  assert.equal(completed.status, 'completed', completed.errorMessage);
  const snapshot = {
    ...completed,
    status: 'implementing', currentPhase: 'implementing', round: 0, reviews: [],
    stages: completed.stages.flatMap(stage => {
      if (stage.phase === 'reviewing' || stage.phase === 'fixing') return [];
      if (stage.phase === 'implementing' && stage.role === 'frontend') {
        return [{ ...stage, reuseEvidence: undefined }];
      }
      return [stage];
    }),
    finalReportMd: '', haltReason: null, errorMessage: null, checkpointIds: [], activeEdgeIds: []
  };
  await restoreInterruptedRun(f, snapshot);
  const fromResume = requests.length;
  const recovered = await f.api(f.workflow + started.data.id + '/recover', 'POST', {});
  assert.equal(recovered.code, 0, recovered.message);
  const done = await f.latest(run => run.id === started.data.id && terminal(run));
  assert.equal(done.status, 'completed', done.errorMessage);
  assert.equal(frontendCalls, 2, '缺少证据的前端阶段必须重新执行');
  assert.equal(backendCalls, 1, '证据完整且文件未变的后端阶段应继续复用');
  const resumedRequests = requests.slice(fromResume);
  assert.ok(resumedRequests.some(task => task.startsWith('[implementing/frontend/0]')));
  assert.equal(resumedRequests.some(task => task.startsWith('[implementing/backend/0]')), false);
  const checks = done.recoveryRecords.at(-1).checks;
  assert.ok(checks.some(check => check.kind === 'implement' && check.label.includes('前端') && check.decision === 'rerun'));
  assert.ok(checks.some(check => check.kind === 'implement' && check.label.includes('后端') && check.decision === 'reused'));
});

test('恢复时重算角色补充要求和附件内容，只复用输入仍一致的实现分支', { timeout: 90_000 }, async t => {
  let frontendCalls = 0;
  let backendCalls = 0;
  const f = await fixture(t, ({ task, toolCount }) => {
    if (task.startsWith('[planning/')) return plan;
    if (task.startsWith('[implementing/frontend/')) {
      if (toolCount) return '前端已完成写入';
      frontendCalls += 1;
      return [['write_file', { path: 'frontend.txt', content: '前端实现 ' + frontendCalls }]];
    }
    if (task.startsWith('[implementing/backend/')) {
      if (toolCount) return '后端已完成写入';
      backendCalls += 1;
      return [['write_file', { path: 'backend.txt', content: '后端实现 ' + backendCalls }]];
    }
    return review();
  });
  await f.configure({ requirePlanApproval: false, useWorktreeForParallel: false, maxReviewRounds: 1 });
  assert.equal((await f.api(f.path, 'PATCH', { permissionMode: 'full' })).code, 0);
  writeFileSync(join(f.root, 'requirements.txt'), '需求附件版本 A');

  const restoreImplementing = async (completed, patch = {}) => {
    const snapshot = {
      ...completed,
      status: 'implementing',
      currentPhase: 'implementing',
      round: 0,
      reviews: [],
      stages: completed.stages.filter(stage => stage.phase === 'implementing'),
      finalReportMd: '',
      haltReason: null,
      errorMessage: null,
      checkpointIds: [],
      activeEdgeIds: [],
    };
    await f.restart(() => {
      const store = new Store(f.data);
      try {
        const attachments = patch.attachments;
        const { attachments: _attachments, ...runPatch } = patch;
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
          activeEdgeIds: [],
          loopTriggered: false,
          ...runPatch,
        });
        if (attachments) {
          store.run('UPDATE workflow_runs SET attachments_json=? WHERE id=?', JSON.stringify(attachments), snapshot.id);
        }
      } finally {
        store.close();
      }
    });
  };

  const first = await f.launch('角色要求变化', {
    attachments: [{ kind: 'file', path: 'requirements.txt' }],
  });
  assert.equal(first.code, 0, first.message);
  const firstDone = await f.latest(run => run.id === first.data.id && terminal(run));
  assert.equal(firstDone.status, 'completed', firstDone.errorMessage);
  const beforeRoleChange = { frontendCalls, backendCalls };
  const changedProfile = structuredClone(firstDone.profileSnapshot);
  changedProfile.roles.backend.extraPrompt = '恢复前新增的后端输入';
  await restoreImplementing(firstDone, { profileSnapshot: changedProfile });
  assert.equal((await f.api(f.workflow + firstDone.id + '/recover', 'POST', {})).code, 0);
  const afterRoleChange = await f.latest(run => run.id === firstDone.id && terminal(run));
  assert.equal(afterRoleChange.status, 'completed', afterRoleChange.errorMessage);
  assert.equal(frontendCalls, beforeRoleChange.frontendCalls, '角色补充要求未变的前端分支应继续复用');
  assert.equal(backendCalls, beforeRoleChange.backendCalls + 1, '角色补充要求变化的后端分支必须重跑');

  writeFileSync(join(f.root, 'requirements.txt'), '需求附件版本 A');
  const second = await f.launch('附件内容变化', {
    attachments: [{ kind: 'file', path: 'requirements.txt' }],
  });
  assert.equal(second.code, 0, second.message);
  const secondDone = await f.latest(run => run.id === second.data.id && terminal(run));
  assert.equal(secondDone.status, 'completed', secondDone.errorMessage);
  const beforeAttachmentChange = { frontendCalls, backendCalls };
  writeFileSync(join(f.root, 'requirements.txt'), '需求附件版本 B');
  const bytes = Buffer.from('需求附件版本 B');
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const changedAttachments = [{
    ...secondDone.attachments[0],
    size: bytes.length,
    sha256,
  }];
  await restoreImplementing(secondDone, { attachments: changedAttachments });
  assert.equal((await f.api(f.workflow + secondDone.id + '/recover', 'POST', {})).code, 0);
  const afterAttachmentChange = await f.latest(run => run.id === secondDone.id && terminal(run));
  assert.equal(afterAttachmentChange.status, 'completed', afterAttachmentChange.errorMessage);
  assert.equal(frontendCalls, beforeAttachmentChange.frontendCalls + 1);
  assert.equal(backendCalls, beforeAttachmentChange.backendCalls + 1);
});

test('恢复前发现已落盘文件被外部修改时会重跑对应阶段', { timeout: 60_000 }, async t => {
  let frontendCalls = 0;
  const requests = [];
  const f = await fixture(t, ({ task, toolCount }) => {
    requests.push(task.split('\n', 1)[0]);
    if (task.startsWith('[planning/')) return plan;
    if (task.startsWith('[implementing/frontend/')) {
      frontendCalls += 1;
      if (toolCount) return '已完成写入';
      return [['write_file', { path: 'frontend.txt', content: frontendCalls === 1 ? '前端首版' : '核对后重跑前端' }]];
    }
    if (task.startsWith('[implementing/backend/')) {
      if (toolCount) return '已完成写入';
      return [['write_file', { path: 'backend.txt', content: '后端恢复版' }]];
    }
    return review();
  });
  await f.configure({ requirePlanApproval: false, useWorktreeForParallel: false, maxReviewRounds: 1 });
  assert.equal((await f.api(f.path, 'PATCH', { permissionMode: 'full' })).code, 0);
  const started = await f.launch('文件指纹核对');
  assert.equal(started.code, 0, started.message);
  const completed = await f.latest(run => run.id === started.data.id && terminal(run));
  assert.equal(completed.status, 'completed', completed.errorMessage);
  rmSync(join(f.root, 'backend.txt'), { force: true });
  const snapshot = {
    ...completed,
    status: 'implementing', currentPhase: 'implementing', round: 0, reviews: [],
    stages: completed.stages.flatMap(stage => {
      if (stage.phase === 'reviewing' || stage.phase === 'fixing') return [];
      if (stage.phase === 'implementing' && stage.role === 'backend') {
        return [{ ...stage, status: 'running', summary: '', finishedAt: undefined, files: undefined,
          fileFingerprints: undefined, changeApplied: undefined, output: undefined }];
      }
      return [stage];
    }),
    finalReportMd: '', haltReason: null, errorMessage: null, checkpointIds: [], activeEdgeIds: []
  };
  await restoreInterruptedRun(f, snapshot);
  writeFileSync(join(f.root, 'frontend.txt'), '外部修改');
  const fromResume = requests.length;
  const recovered = await f.api(f.workflow + started.data.id + '/recover', 'POST', {});
  assert.equal(recovered.code, 0, recovered.message);
  const done = await f.latest(run => run.id === started.data.id && terminal(run));
  assert.equal(done.status, 'completed', done.errorMessage);
  const resumedRequests = requests.slice(fromResume);
  assert.ok(resumedRequests.some(task => task.startsWith('[implementing/frontend/0]')));
  assert.ok(resumedRequests.some(task => task.startsWith('[implementing/backend/0]')));
  assert.equal(readFileSync(join(f.root, 'frontend.txt'), 'utf8'), '核对后重跑前端');
});

test('子目录工作区的 Git 文件指纹按工作区根解释，交付文件缺失后不会复用旧阶段', { timeout: 60_000 }, async t => {
  let frontendCalls = 0;
  let backendCalls = 0;
  const requests = [];
  const f = await fixture(t, ({ task, toolCount }) => {
    requests.push(task.split('\n', 1)[0]);
    if (task.startsWith('[planning/')) return plan;
    if (task.startsWith('[implementing/frontend/')) {
      frontendCalls += 1;
      if (toolCount) return '已完成写入';
      return [['write_file', { path: 'frontend.txt', content: frontendCalls === 1 ? '前端首版' : '子目录恢复版' }]];
    }
    if (task.startsWith('[implementing/backend/')) {
      backendCalls += 1;
      if (toolCount) return '已完成写入';
      return [['write_file', { path: 'backend.txt', content: '后端恢复版-' + backendCalls }]];
    }
    return review();
  }, { subdir: 'pkg' });
  await f.configure({ requirePlanApproval: false, useWorktreeForParallel: false, maxReviewRounds: 1 });
  assert.equal((await f.api(f.path, 'PATCH', { permissionMode: 'full' })).code, 0);
  const started = await f.launch('子目录文件指纹');
  assert.equal(started.code, 0, started.message);
  const completed = await f.latest(run => run.id === started.data.id && terminal(run));
  assert.equal(completed.status, 'completed', completed.errorMessage);
  const frontend = completed.stages.find(stage => (
    stage.phase === 'implementing' && stage.role === 'frontend'
  ));
  assert.equal(frontend.fileFingerprints[0].filePath, 'frontend.txt');
  rmSync(join(f.root, 'frontend.txt'), { force: true });
  const snapshot = {
    ...completed,
    status: 'implementing', currentPhase: 'implementing', round: 0, reviews: [],
    stages: completed.stages.flatMap(stage => {
      if (stage.phase === 'reviewing' || stage.phase === 'fixing') return [];
      if (stage.phase === 'implementing' && stage.role === 'backend') {
        return [{ ...stage, status: 'running', summary: '', finishedAt: undefined, files: undefined,
          fileFingerprints: undefined, changeApplied: undefined, output: undefined }];
      }
      return [stage];
    }),
    finalReportMd: '', haltReason: null, errorMessage: null, checkpointIds: [], activeEdgeIds: [],
  };
  await restoreInterruptedRun(f, snapshot);
  const fromResume = requests.length;
  const recovered = await f.api(f.workflow + started.data.id + '/recover', 'POST', {});
  assert.equal(recovered.code, 0, recovered.message);
  const done = await f.latest(run => run.id === started.data.id && terminal(run));
  assert.equal(done.status, 'completed', done.errorMessage);
  assert.ok(requests.slice(fromResume).some(task => task.startsWith('[implementing/frontend/0]')));
  assert.equal(readFileSync(join(f.root, 'frontend.txt'), 'utf8'), '子目录恢复版');
});

test('必要实现角色失败后，综合审测通过也不能直接交付', { timeout: 60_000 }, async t => {
  const f = await fixture(t, async ({ task, toolCount }) => {
    if (task.startsWith('[planning/')) return plan;
    if (task.startsWith('[implementing/frontend/')) {
      return toolCount ? '' : [['write_file', { path: '../越界前端.txt', content: '不应写入' }]];
    }
    if (task.startsWith('[implementing/backend/')) {
      return [['write_file', { path: 'backend.txt', content: '后端已完成' }]];
    }
    return review();
  });
  await f.configure({ requirePlanApproval: false, useWorktreeForParallel: false, maxReviewRounds: 1 });
  assert.equal((await f.api(f.path, 'PATCH', { permissionMode: 'full' })).code, 0);
  const started = await f.launch('必要角色交付门槛');
  assert.equal(started.code, 0, started.message);
  const done = await f.latest(run => run.id === started.data.id && terminal(run));
  assert.equal(done.status, 'halted');
  assert.equal(done.haltReason, 'max_rounds_exceeded');
  assert.match(done.finalReportMd, /未完成|必要角色/u);
  assert.ok(done.reviews.at(-1).issues.some(item => item.owner === 'frontend' && /实现阶段未完成/u.test(item.summary)));
});

test('必要角色只返工文字、没有落盘证据时，第二轮普通通过仍不能解除交付阻断', { timeout: 60_000 }, async t => {
  let reviewCount = 0;
  const f = await fixture(t, async ({ task, toolCount }) => {
    if (task.startsWith('[planning/')) return plan;
    if (task.startsWith('[implementing/frontend/')) {
      return toolCount ? '' : [['write_file', { path: '../越界前端.txt', content: '不应写入' }]];
    }
    if (task.startsWith('[fixing/frontend/')) return '已核对，当前没有文件需要修改';
    if (task.startsWith('[implementing/backend/')) {
      return [['write_file', { path: 'backend.txt', content: '后端已完成' }]];
    }
    if (task.startsWith('[reviewing/')) return ++reviewCount === 1 ? review(issue('frontend')) : review();
    return review();
  });
  await f.configure({ requirePlanApproval: false, useWorktreeForParallel: false, maxReviewRounds: 2 });
  assert.equal((await f.api(f.path, 'PATCH', { permissionMode: 'full' })).code, 0);
  const started = await f.launch('零文件返工不能解除阻断');
  assert.equal(started.code, 0, started.message);
  const done = await f.latest(run => run.id === started.data.id && terminal(run));
  assert.equal(done.status, 'halted');
  assert.equal(done.haltReason, 'max_rounds_exceeded');
  const fixes = done.stages.filter(stage => stage.phase === 'fixing' && stage.role === 'frontend');
  assert.equal(fixes.length, 1);
  assert.equal(fixes[0].files.length, 0);
  assert.ok(done.reviews.at(-1).issues.some(item => (
    item.owner === 'frontend' && item.id === 'required-role/frontend' && /无需变更/u.test(item.summary)
  )));
});

test('后端返工后，旧的前端无需变更结论不能替新工作区放行', { timeout: 60_000 }, async t => {
  let reviewCount = 0;
  const firstReview = JSON.stringify({
    passed: false,
    summary: '第一版接口需要后端修改',
    issues: [issue('backend', '修正接口契约')],
    roleReviews: [{
      role: 'frontend',
      decision: 'no_change_required',
      reason: '第一版接口与现有前端兼容',
    }],
  });
  const f = await fixture(t, async ({ task, toolCount }) => {
    if (task.startsWith('[planning/')) return plan;
    if (task.startsWith('[implementing/frontend/')) {
      return toolCount ? '' : [['write_file', { path: '../越界前端.txt', content: '不应写入' }]];
    }
    if (task.startsWith('[implementing/backend/')) {
      return [['write_file', { path: 'backend.txt', content: '第一版接口' }]];
    }
    if (task.startsWith('[fixing/backend/')) {
      return [['write_file', { path: 'backend.txt', content: '第二版接口' }]];
    }
    if (task.startsWith('[reviewing/')) return ++reviewCount === 1 ? firstReview : review();
    return review();
  });
  await f.configure({ requirePlanApproval: false, useWorktreeForParallel: false, maxReviewRounds: 2 });
  assert.equal((await f.api(f.path, 'PATCH', { permissionMode: 'full' })).code, 0);
  const started = await f.launch('后端返工后旧前端复核失效');
  assert.equal(started.code, 0, started.message);
  const done = await f.latest(run => run.id === started.data.id && terminal(run));
  assert.equal(done.status, 'halted');
  assert.notEqual(done.status, 'completed');
  assert.ok(done.reviews.at(-1).issues.some(item => (
    item.owner === 'frontend' && item.id === 'required-role/frontend' && /无需变更/u.test(item.summary)
  )));
});

test('后端返工后在本轮重新确认前端无需变更，可以交付新工作区', { timeout: 60_000 }, async t => {
  let reviewCount = 0;
  const firstReview = JSON.stringify({
    passed: false,
    summary: '第一版接口需要后端修改',
    issues: [issue('backend', '修正接口契约')],
    roleReviews: [{
      role: 'frontend',
      decision: 'no_change_required',
      reason: '第一版接口与现有前端兼容',
    }],
  });
  const secondReview = JSON.stringify({
    passed: true,
    summary: '已重新核对第二版接口',
    issues: [],
    roleReviews: [{
      role: 'frontend',
      decision: 'no_change_required',
      reason: '第二版接口仍与现有前端兼容',
    }],
  });
  const f = await fixture(t, async ({ task, toolCount }) => {
    if (task.startsWith('[planning/')) return plan;
    if (task.startsWith('[implementing/frontend/')) {
      return toolCount ? '' : [['write_file', { path: '../越界前端.txt', content: '不应写入' }]];
    }
    if (task.startsWith('[implementing/backend/')) {
      return [['write_file', { path: 'backend.txt', content: '第一版接口' }]];
    }
    if (task.startsWith('[fixing/backend/')) {
      return [['write_file', { path: 'backend.txt', content: '第二版接口' }]];
    }
    if (task.startsWith('[reviewing/')) return ++reviewCount === 1 ? firstReview : secondReview;
    return secondReview;
  });
  await f.configure({ requirePlanApproval: false, useWorktreeForParallel: false, maxReviewRounds: 2 });
  assert.equal((await f.api(f.path, 'PATCH', { permissionMode: 'full' })).code, 0);
  const started = await f.launch('后端返工后重新确认前端兼容');
  assert.equal(started.code, 0, started.message);
  const done = await f.latest(run => run.id === started.data.id && terminal(run));
  assert.equal(done.status, 'completed', done.errorMessage);
  assert.equal(done.reviews.at(-1).roleReviews?.find(item => item.role === 'frontend')?.reason, '第二版接口仍与现有前端兼容');
});

test('审测逐项复核未完成角色且确认无需变更后，可记录依据并交付现有成果', { timeout: 60_000 }, async t => {
  const accepted = JSON.stringify({
    passed: true,
    summary: '已复核后端成果，当前验收范围不需要前端改动',
    issues: [],
    roleReviews: [{ role: 'frontend', decision: 'no_change_required', reason: '本次仅交付后端接口，前端需求已明确移出范围' }],
  });
  const f = await fixture(t, async ({ task, toolCount }) => {
    if (task.startsWith('[planning/')) return plan;
    if (task.startsWith('[implementing/frontend/')) {
      return toolCount ? '' : [['write_file', { path: '../越界前端.txt', content: '不应写入' }]];
    }
    if (task.startsWith('[implementing/backend/')) {
      return [['write_file', { path: 'backend.txt', content: '后端已完成' }]];
    }
    return accepted;
  });
  await f.configure({ requirePlanApproval: false, useWorktreeForParallel: false, maxReviewRounds: 1 });
  assert.equal((await f.api(f.path, 'PATCH', { permissionMode: 'full' })).code, 0);
  const started = await f.launch('必要角色复核依据');
  assert.equal(started.code, 0, started.message);
  const done = await f.latest(run => run.id === started.data.id && terminal(run));
  assert.equal(done.status, 'completed', done.errorMessage);
  assert.deepEqual(done.reviews.at(-1).roleReviews, [{
    role: 'frontend', decision: 'no_change_required', reason: '本次仅交付后端接口，前端需求已明确移出范围',
  }]);
});

test('编排附件引用跨重跑保留、计入已引用额度，原文件缺失时明确暂停', { timeout: 90_000 }, async t => {
  const prompts = [];
  const f = await fixture(t, async ({ task }) => {
    prompts.push(task);
    if (task.startsWith('[planning/')) return plan;
    if (task.startsWith('[implementing/frontend/')) {
      const runTag = task.match(/附件重跑 (\d+)/u)?.[1] ?? 'retry';
      return [['write_file', { path: 'frontend.txt', content: '前端实现-' + runTag }]];
    }
    if (task.startsWith('[implementing/backend/')) {
      const runTag = task.match(/附件重跑 (\d+)/u)?.[1] ?? 'retry';
      return [['write_file', { path: 'backend.txt', content: '后端实现-' + runTag }]];
    }
    return review();
  });
  await f.configure({ requirePlanApproval: false, useWorktreeForParallel: false, maxReviewRounds: 1 });
  assert.equal((await f.api(f.path, 'PATCH', { permissionMode: 'full' })).code, 0);
  const upload = async (index, runIndex) => {
    const name = '需求-' + runIndex + '-' + index + '.txt';
    const content = '附件文本标记-' + runIndex + '-' + index;
    const response = await f.api(f.path + '/attachments', 'POST', {
      fileName: name, mime: 'text/plain', size: Buffer.byteLength(content), base64Data: Buffer.from(content).toString('base64'),
    });
    assert.equal(response.code, 0, response.message);
    return { ...response.data, name, content };
  };
  const runs = [];
  let firstAttachment;
  for (let runIndex = 0; runIndex < 3; runIndex++) {
    const attachments = [];
    for (let index = 0; index < 10; index++) attachments.push(await upload(index, runIndex));
    if (runIndex === 0) firstAttachment = attachments[0];
    const started = await f.launch('附件重跑 ' + runIndex, {
      attachments: attachments.map(item => ({ kind: 'file', id: item.id })),
    });
    assert.equal(started.code, 0, started.message);
    const done = await f.latest(run => run.id === started.data.id && terminal(run));
    assert.equal(done.status, 'completed', done.errorMessage);
    assert.equal(done.attachments.length, 10);
    runs.push(done);
  }

  const extra = await upload(10, 0);
  assert.ok(extra.id);

  const beforeRetry = prompts.length;
  const retried = await f.api(f.workflow + runs[0].id + '/stages/reviewer/retry', 'POST', {});
  assert.equal(retried.code, 0, retried.message);
  assert.equal(retried.data.retryError, null);
  assert.ok(prompts.slice(beforeRetry).some(task => task.includes('附件文本标记-0-0')));

  rmSync(join(f.data, 'attachments', runs[0].sessionId, firstAttachment.id), { force: true });
  const missing = await f.api(f.workflow + runs[0].id + '/stages/reviewer/retry', 'POST', {});
  assert.equal(missing.code, 0, missing.message);
  assert.match(missing.data.retryError, /编排附件缺失或内容已变化：.*需求-0-0\.txt/u);
});

test('需求、附件与规划拼接接近派单上限时按角色裁剪，保留完整需求和验收约束', { timeout: 90_000 }, async t => {
  const prompts = [];
  const longPlan = plan + '\n\n' + '补充规格资料。'.repeat(2_700);
  const f = await fixture(t, async ({ task }) => {
    prompts.push(task);
    if (task.startsWith('[planning/')) return longPlan;
    if (task.startsWith('[implementing/frontend/')) {
      return [['write_file', { path: 'frontend.txt', content: '前端实现' }]];
    }
    if (task.startsWith('[implementing/backend/')) {
      return [['write_file', { path: 'backend.txt', content: '后端实现' }]];
    }
    return review();
  });
  await f.configure({ requirePlanApproval: false, useWorktreeForParallel: false, maxReviewRounds: 1 });
  assert.equal((await f.api(f.path, 'PATCH', { permissionMode: 'full' })).code, 0);
  const attachments = [];
  for (let index = 0; index < 12; index++) {
    const content = (index === 7 ? '验收条件唯一标记：' : '') + '附件-' + index + '：' + '附'.repeat(1_997);
    const uploaded = await f.api(f.path + '/attachments', 'POST', {
      fileName: '资料-' + index + '.txt', mime: 'text/plain', size: Buffer.byteLength(content),
      base64Data: Buffer.from(content).toString('base64'),
    });
    assert.equal(uploaded.code, 0, uploaded.message);
    attachments.push({ kind: 'file', id: uploaded.data.id });
  }
  const requirement = '需求起点' + '甲'.repeat(23_990) + '需求终点';
  const started = await f.launch(requirement, { attachments });
  assert.equal(started.code, 0, started.message);
  const done = await f.latest(run => run.id === started.data.id && terminal(run));
  assert.equal(done.status, 'completed', done.errorMessage);
  assert.ok(prompts.length > 0);
  assert.ok(prompts.every(prompt => prompt.length <= 64_000));
  const implementationPrompt = prompts.find(prompt => prompt.startsWith('[implementing/frontend/0]'));
  assert.ok(implementationPrompt);
  assert.match(implementationPrompt, /需求起点[\s\S]*需求终点/u);
  assert.match(implementationPrompt, /必须使用文件写入\/编辑工具真正修改工作区文件并落盘/u);
  assert.match(implementationPrompt, /编排文档与审测报告通过回复提交/u);
  assert.match(implementationPrompt, /本段已省略/u);
  for (let index = 0; index < 12; index++) {
    assert.match(implementationPrompt, new RegExp('\\[附件 #' + (index + 1) + '\\][^\\n]*资料-' + index + '\\.txt', 'u'));
  }
  assert.match(implementationPrompt, /read_workflow_attachment\(index, offset, limit\)/u);
});

test('审测专项中断只复用已完成结论并补跑剩余节点', { timeout: 60_000 }, async t => {
  const requests = [];
  const f = await fixture(t, ({ task }) => {
    requests.push(task);
    if (task.includes('专项要求0')) return review();
    if (task.includes('专项要求1')) {
      return review();
    }
    return review();
  });
  await saveChecks(f);
  await f.configure({ useWorktreeForParallel: false, maxReviewRounds: 1 });
  await f.restart();
  const started = await f.launch('审测恢复', { mode: 'review_only' });
  assert.equal(started.code, 0, started.message);
  const completed = await f.latest(run => run.id === started.data.id && terminal(run));
  assert.equal(completed.status, 'completed', completed.errorMessage);
  const reviewerId = completed.graphSnapshot.nodes.find(node => node.role === 'reviewer').id;
  const snapshot = {
    ...completed,
    status: 'reviewing', currentPhase: 'reviewing', round: 1, reviews: [],
    stages: completed.stages.flatMap(stage => {
      if (stage.nodeId === reviewerId) return [];
      if (stage.nodeId === 'check-1') {
        return [{ ...stage, status: 'running', summary: '', finishedAt: undefined,
          reviewResult: undefined, reviewPassed: undefined, output: undefined }];
      }
      return [stage];
    }),
    finalReportMd: '', haltReason: null, errorMessage: null, checkpointIds: [], activeEdgeIds: []
  };
  assert.ok(snapshot.stages.find(stage => stage.nodeId === 'check-0')?.reviewResult);
  await restoreInterruptedRun(f, snapshot);
  const fromResume = requests.length;
  const recovered = await f.api(f.workflow + started.data.id + '/recover', 'POST', {});
  assert.equal(recovered.code, 0, recovered.message);
  const done = await f.latest(run => run.id === started.data.id && terminal(run));
  assert.equal(done.status, 'completed', done.errorMessage);
  assert.equal(done.reviews.length, 1);
  assert.equal(done.stages.filter(stage => stage.nodeId === 'check-0').length, 1);
  assert.equal(done.stages.filter(stage => stage.nodeId === 'check-1').length, 2);
  const resumedRequests = requests.slice(fromResume);
  assert.equal(resumedRequests.some(task => task.includes('专项要求0')), false);
  assert.ok(resumedRequests.some(task => task.includes('专项要求1')));
  assert.ok(resumedRequests.some(task => task.startsWith('[reviewing/reviewer/1]') && !task.includes('专项要求')));
});

test('末轮审测后退出会按现有结论结算，不追加返工或重复审测', { timeout: 60_000 }, async t => {
  const requests = [];
  const f = await fixture(t, ({ task }) => {
    requests.push(task.split('\n', 1)[0]);
    if (task.startsWith('[planning/')) return plan;
    if (task.startsWith('[reviewing/')) return review(issue('backend'));
    return '完成';
  });
  await f.configure({ requirePlanApproval: false, useWorktreeForParallel: false, maxReviewRounds: 1 });
  assert.equal((await f.api(f.path, 'PATCH', { permissionMode: 'full' })).code, 0);
  const started = await f.launch('末轮结算恢复');
  assert.equal(started.code, 0, started.message);
  const halted = await f.latest(run => run.id === started.data.id && terminal(run));
  assert.equal(halted.status, 'halted');
  assert.equal(halted.haltReason, 'max_rounds_exceeded');

  const snapshot = {
    ...halted,
    status: 'reviewing', currentPhase: 'reviewing', round: 1, maxRounds: 1,
    finalReportMd: '', haltReason: null, errorMessage: null, activeEdgeIds: []
  };
  await restoreInterruptedRun(f, snapshot);
  const fromResume = requests.length;
  const recovered = await f.api(f.workflow + started.data.id + '/recover', 'POST', {});
  assert.equal(recovered.code, 0, recovered.message);
  const settled = await f.latest(run => run.id === started.data.id && terminal(run));
  assert.equal(settled.status, 'halted');
  assert.equal(settled.haltReason, 'max_rounds_exceeded');
  assert.equal(settled.reviews.length, 1);
  assert.deepEqual(requests.slice(fromResume), []);
});

test('审测通过后恢复前修改工作区会重新只读审测再交付', { timeout: 60_000 }, async t => {
  let reviewCalls = 0;
  const f = await fixture(t, ({ task, toolCount }) => {
    if (task.startsWith('[planning/')) return plan;
    if (task.startsWith('[implementing/')) {
      if (toolCount) return '已完成写入';
      return [['write_file', {
        path: task.includes('/frontend/') ? 'frontend.txt' : 'backend.txt',
        content: '实现版本'
      }]];
    }
    if (task.startsWith('[reviewing/')) {
      reviewCalls += 1;
      return review();
    }
    return '完成';
  });
  await f.configure({ requirePlanApproval: false, useWorktreeForParallel: false, maxReviewRounds: 1 });
  assert.equal((await f.api(f.path, 'PATCH', { permissionMode: 'full' })).code, 0);
  const started = await f.launch('审测新鲜度');
  assert.equal(started.code, 0, started.message);
  const completed = await f.latest(run => run.id === started.data.id && terminal(run));
  assert.equal(completed.status, 'completed', completed.errorMessage);
  assert.equal(reviewCalls, 1);
  assert.ok(completed.reviews[0].workspaceFingerprint);
  const snapshot = {
    ...completed,
    status: 'reviewing', currentPhase: 'reviewing', round: 1,
    finalReportMd: '', haltReason: null, errorMessage: null, activeEdgeIds: []
  };
  await restoreInterruptedRun(f, snapshot);
  writeFileSync(join(f.root, 'frontend.txt'), '恢复前人工改动');
  const recovered = await f.api(f.workflow + started.data.id + '/recover', 'POST', {});
  assert.equal(recovered.code, 0, recovered.message);
  const done = await f.latest(run => run.id === started.data.id && terminal(run));
  assert.equal(done.status, 'completed', done.errorMessage);
  assert.equal(reviewCalls, 2);
  assert.equal(done.reviews.length, 1);
  assert.ok(done.reviews[0].workspaceFingerprint);
  assert.match(done.stages.filter(stage => stage.phase === 'reviewing').at(-1)?.trigger ?? '',
    /工作区在审测后已变化，重新只读检查/u);
  assert.equal(readFileSync(join(f.root, 'frontend.txt'), 'utf8'), '恢复前人工改动');
  assert.equal(done.stages.filter(stage => stage.phase === 'implementing').length, 2);
  const record = done.recoveryRecords?.at(-1);
  assert.equal(record?.action, 'settle');
  assert.equal(record?.sourcePhaseLabel, '只读审测');
  assert.equal(record?.outcome, 'completed');
  assert.ok(record?.checks.some(check => check.kind === 'review' && check.decision === 'rerun' &&
    /工作区已变化/u.test(check.detail)));
  const exported = (await f.api(f.workflow + started.data.id + '/export')).data.markdown;
  assert.match(exported, /## 恢复记录[\s\S]*重新执行 · 第 1 轮审测：审测后工作区已变化/u);
  await f.restart();
  const reloaded = (await f.api(f.path + '/workflows')).data.find(run => run.id === started.data.id);
  assert.equal(reloaded?.recoveryRecords?.at(-1)?.outcome, 'completed');
});

test('审测通过后工作区未变会直接复用结论交付', { timeout: 60_000 }, async t => {
  let reviewCalls = 0;
  const f = await fixture(t, ({ task, toolCount }) => {
    if (task.startsWith('[planning/')) return plan;
    if (task.startsWith('[implementing/')) {
      if (toolCount) return '已完成写入';
      return [['write_file', {
        path: task.includes('/frontend/') ? 'frontend.txt' : 'backend.txt',
        content: '实现版本'
      }]];
    }
    if (task.startsWith('[reviewing/')) {
      reviewCalls += 1;
      return review();
    }
    return '完成';
  });
  await f.configure({ requirePlanApproval: false, useWorktreeForParallel: false, maxReviewRounds: 1 });
  assert.equal((await f.api(f.path, 'PATCH', { permissionMode: 'full' })).code, 0);
  const started = await f.launch('审测复用');
  assert.equal(started.code, 0, started.message);
  const completed = await f.latest(run => run.id === started.data.id && terminal(run));
  assert.equal(completed.status, 'completed', completed.errorMessage);
  assert.equal(reviewCalls, 1);
  const snapshot = {
    ...completed,
    status: 'reviewing', currentPhase: 'reviewing', round: 1,
    finalReportMd: '', haltReason: null, errorMessage: null, activeEdgeIds: []
  };
  await restoreInterruptedRun(f, snapshot);
  const recovered = await f.api(f.workflow + started.data.id + '/recover', 'POST', {});
  assert.equal(recovered.code, 0, recovered.message);
  const done = await f.latest(run => run.id === started.data.id && terminal(run));
  assert.equal(done.status, 'completed', done.errorMessage);
  assert.equal(reviewCalls, 1);
  assert.equal(done.reviews.length, 1);
  assert.equal(done.stages.filter(stage => stage.phase === 'reviewing').length, 1);
  const record = done.recoveryRecords?.at(-1);
  assert.equal(record?.outcome, 'completed');
  assert.ok(record?.checks.some(check => check.kind === 'review' && check.decision === 'reused'));
});

test('全量工作区无法读取时降级核验本次改动文件，并记录覆盖范围', { timeout: 60_000, skip: process.platform === 'win32' }, async t => {
  let reviewCalls = 0;
  const f = await fixture(t, ({ task, toolCount }) => {
    if (task.startsWith('[planning/')) return plan;
    if (task.startsWith('[implementing/')) {
      if (toolCount) return '已完成写入';
      return [['write_file', {
        path: task.includes('/frontend/') ? 'frontend.txt' : 'backend.txt',
        content: '实现版本'
      }]];
    }
    if (task.startsWith('[reviewing/')) {
      reviewCalls += 1;
      return review();
    }
    return '完成';
  });
  await f.configure({ requirePlanApproval: false, useWorktreeForParallel: false, maxReviewRounds: 1 });
  assert.equal((await f.api(f.path, 'PATCH', { permissionMode: 'full' })).code, 0);
  const started = await f.launch('全量扫描不可用时核验改动文件');
  assert.equal(started.code, 0, started.message);
  const completed = await f.latest(run => run.id === started.data.id && terminal(run));
  assert.equal(completed.status, 'completed', completed.errorMessage);
  const blocked = join(f.root, 'unreadable.bin');
  writeFileSync(blocked, '无法读取的无关文件');
  chmodSync(blocked, 0);
  await restoreInterruptedRun(f, {
    ...completed,
    status: 'reviewing', currentPhase: 'reviewing', round: 1,
    finalReportMd: '', haltReason: null, errorMessage: null, activeEdgeIds: []
  });
  const recovered = await f.api(f.workflow + started.data.id + '/recover', 'POST', {});
  assert.equal(recovered.code, 0, recovered.message);
  const done = await f.latest(run => run.id === started.data.id && terminal(run));
  chmodSync(blocked, 0o600);
  assert.equal(done.status, 'completed', done.errorMessage ?? done.finalReportMd);
  assert.equal(reviewCalls, 2);
  const verification = done.reviews[0].workspaceVerification;
  assert.equal(verification?.status, 'consistent');
  assert.equal(verification?.scope, 'changed-files');
  assert.equal(verification?.files, 2);
  assert.match(verification?.reason ?? '', /全量工作区无法确认.*无法读取.*已改核验本次改动的 2 个文件/u);
  assert.equal(done.stages.findLast(stage => stage.phase === 'reviewing')?.reviewWorkspaceVerification?.scope, 'changed-files');
});

test('全量无法确认且没有可降级核验的改动文件时，在派发审测前暂停交付', { timeout: 60_000, skip: process.platform === 'win32' }, async t => {
  let f;
  let blocked;
  let reviewCalls = 0;
  f = await fixture(t, ({ task }) => {
    if (task.startsWith('[reviewing/')) reviewCalls += 1;
    return review();
  });
  blocked = join(f.root, 'unreadable.bin');
  writeFileSync(blocked, '无法读取的无关文件');
  chmodSync(blocked, 0);
  await f.configure({ maxReviewRounds: 1 });
  const started = await f.launch('无法形成稳定审测结论', { mode: 'review_only' });
  assert.equal(started.code, 0, started.message);
  const paused = await f.latest(run => run.id === started.data.id && terminal(run));
  chmodSync(blocked, 0o600);
  assert.equal(paused.status, 'halted');
  assert.equal(paused.haltReason, 'review_workspace_changed');
  assert.match(paused.errorMessage ?? '', /无法确认审测开始时工作区是否稳定.*无法读取/u);
  assert.equal(reviewCalls, 0);
  assert.equal(paused.reviews.length, 0);
});

test('审测期间工作区变化会作废结论并自动复查一次，保留人工改动后交付', { timeout: 60_000 }, async t => {
  let reviewCalls = 0;
  const f = await fixture(t, ({ task, toolCount }) => {
    if (task.startsWith('[planning/')) return plan;
    if (task.startsWith('[implementing/')) {
      if (toolCount) return '已完成写入';
      return [['write_file', {
        path: task.includes('/frontend/') ? 'frontend.txt' : 'backend.txt',
        content: '实现版本'
      }]];
    }
    if (task.startsWith('[reviewing/')) {
      reviewCalls += 1;
      if (reviewCalls === 1) {
        assert.equal(readFileSync(join(f.root, 'frontend.txt'), 'utf8'), '实现版本');
        writeFileSync(join(f.root, 'frontend.txt'), '审测中人工修改');
      }
      return review();
    }
    return '完成';
  });
  await f.configure({ requirePlanApproval: false, useWorktreeForParallel: false, maxReviewRounds: 1 });
  assert.equal((await f.api(f.path, 'PATCH', { permissionMode: 'full' })).code, 0);
  const started = await f.launch('审测期间修改文件');
  assert.equal(started.code, 0, started.message);
  const done = await f.latest(run => run.id === started.data.id && terminal(run));
  assert.equal(done.status, 'completed', done.errorMessage ?? done.finalReportMd);
  assert.equal(reviewCalls, 2);
  const reviewing = done.stages.filter(stage => stage.phase === 'reviewing');
  assert.equal(reviewing.length, 2);
  assert.equal(reviewing[0].reviewPassed, false);
  assert.equal(reviewing[0].reviewResult, undefined);
  assert.match(reviewing[0].summary, /本轮结论作废.*保留当前文件并自动重新只读检查/u);
  assert.equal(reviewing[1].reviewPassed, true);
  assert.ok(reviewing[1].reviewResult?.passed);
  assert.match(reviewing[1].trigger ?? '', /自动重试.*审测期间工作区发生变化/u);
  assert.equal(done.reviews.length, 1);
  assert.ok(done.reviews[0].workspaceFingerprint);
  assert.equal(readFileSync(join(f.root, 'frontend.txt'), 'utf8'), '审测中人工修改');
  const exported = (await f.api(f.workflow + started.data.id + '/export')).data.markdown;
  assert.match(exported, /自动重试 · 审测 1/u);
});

test('审测期间连续修改工作区会暂停交付，继续后从同一轮重新只读审测', { timeout: 60_000 }, async t => {
  let reviewCalls = 0;
  const f = await fixture(t, ({ task, toolCount }) => {
    if (task.startsWith('[planning/')) return plan;
    if (task.startsWith('[implementing/')) {
      if (toolCount) return '已完成写入';
      return [['write_file', {
        path: task.includes('/frontend/') ? 'frontend.txt' : 'backend.txt',
        content: '实现版本'
      }]];
    }
    if (task.startsWith('[reviewing/')) {
      reviewCalls += 1;
      if (reviewCalls <= 2) {
        writeFileSync(join(f.root, 'frontend.txt'), '审测第 ' + reviewCalls + ' 次修改');
      }
      return review();
    }
    return '完成';
  });
  await f.configure({ requirePlanApproval: false, useWorktreeForParallel: false, maxReviewRounds: 1 });
  assert.equal((await f.api(f.path, 'PATCH', { permissionMode: 'full' })).code, 0);
  const started = await f.launch('审测持续修改文件');
  assert.equal(started.code, 0, started.message);
  const paused = await f.latest(run => run.id === started.data.id && terminal(run));
  assert.equal(paused.status, 'halted');
  assert.equal(paused.haltReason, 'review_workspace_changed');
  assert.equal(paused.reviews.length, 0);
  assert.match(paused.finalReportMd, /审测期间工作区持续变化.*暂停交付/u);
  assert.equal(reviewCalls, 2);
  const reviewing = paused.stages.filter(stage => stage.phase === 'reviewing');
  assert.equal(reviewing.length, 2);
  assert.ok(reviewing.every(stage => stage.reviewPassed === false && stage.reviewResult === undefined));
  assert.ok(reviewing.every(stage => /本轮结论作废/u.test(stage.summary)));
  assert.equal(readFileSync(join(f.root, 'frontend.txt'), 'utf8'), '审测第 2 次修改');

  const continued = await f.api(f.workflow + paused.id + '/continue', 'POST', {});
  assert.equal(continued.code, 0, continued.message);
  assert.equal(continued.data.status, 'completed', continued.data.errorMessage);
  assert.equal(continued.data.haltReason, null);
  assert.equal(reviewCalls, 3);
  assert.equal(continued.data.reviews.length, 1);
  assert.ok(continued.data.reviews[0].workspaceFingerprint);
  assert.equal(continued.data.stages.filter(stage => stage.phase === 'reviewing').length, 3);
  assert.equal(readFileSync(join(f.root, 'frontend.txt'), 'utf8'), '审测第 2 次修改');
});

test('手动重跑审测期间持续修改工作区会撤销旧结论并暂停交付', { timeout: 60_000 }, async t => {
  let reviewCalls = 0;
  let mutateDuringReview = false;
  const f = await fixture(t, ({ task }) => {
    if (task.startsWith('[reviewing/')) {
      reviewCalls += 1;
      if (mutateDuringReview) {
        writeFileSync(join(f.root, 'frontend.txt'), '重审第 ' + (reviewCalls - 1) + ' 次修改');
      }
      return review();
    }
    return '完成';
  });
  writeFileSync(join(f.root, 'frontend.txt'), '初始内容');
  await f.configure({ maxReviewRounds: 1 });
  const started = await f.launch('手动重跑审测门槛', { mode: 'review_only' });
  assert.equal(started.code, 0, started.message);
  const completed = await f.latest(run => run.id === started.data.id && terminal(run));
  assert.equal(completed.status, 'completed', completed.errorMessage);
  assert.equal(completed.reviews.length, 1);

  mutateDuringReview = true;
  const retried = await f.api(f.workflow + completed.id + '/stages/reviewer/retry', 'POST', {});
  assert.equal(retried.code, 0, retried.message);
  assert.match(retried.data.retryError ?? '', /审测期间工作区持续变化.*暂停交付/u);
  assert.equal(retried.data.run.status, 'halted');
  assert.equal(retried.data.run.haltReason, 'review_workspace_changed');
  assert.equal(retried.data.run.reviews.length, 0);
  assert.match(retried.data.run.finalReportMd ?? '', /审测期间工作区持续变化.*暂停交付/u);
  assert.equal(reviewCalls, 3);
  const reviewing = retried.data.run.stages.filter(stage => stage.phase === 'reviewing');
  assert.equal(reviewing.length, 3);
  assert.ok(reviewing.slice(1).every(stage => stage.reviewPassed === false && stage.reviewInvalidated === true &&
    stage.reviewResult === undefined && /本轮结论作废/u.test(stage.summary)));
  assert.equal(readFileSync(join(f.root, 'frontend.txt'), 'utf8'), '重审第 2 次修改');

  mutateDuringReview = false;
  const continued = await f.api(f.workflow + completed.id + '/continue', 'POST', {});
  assert.equal(continued.code, 0, continued.message);
  assert.equal(continued.data.status, 'completed', continued.data.errorMessage);
  assert.equal(continued.data.reviews.length, 1);
  assert.equal(reviewCalls, 4);
  assert.equal(readFileSync(join(f.root, 'frontend.txt'), 'utf8'), '重审第 2 次修改');
});

test('手动重跑审测首次检测到变化后复查失败，也不会恢复旧交付结论', { timeout: 60_000 }, async t => {
  let reviewCalls = 0;
  let breakRecheck = false;
  const f = await fixture(t, ({ task }) => {
    if (task.startsWith('[reviewing/')) {
      reviewCalls += 1;
      if (!breakRecheck) return review();
      if (reviewCalls === 2) {
        writeFileSync(join(f.root, 'frontend.txt'), '重审期间修改');
        return review();
      }
      return '没有结构化结果';
    }
    return '完成';
  });
  writeFileSync(join(f.root, 'frontend.txt'), '初始内容');
  await f.configure({ maxReviewRounds: 1 });
  const started = await f.launch('手动重跑复查失败', { mode: 'review_only' });
  assert.equal(started.code, 0, started.message);
  const completed = await f.latest(run => run.id === started.data.id && terminal(run));
  assert.equal(completed.status, 'completed', completed.errorMessage);

  breakRecheck = true;
  const retried = await f.api(f.workflow + completed.id + '/stages/reviewer/retry', 'POST', {});
  assert.equal(retried.code, 0, retried.message);
  assert.match(retried.data.retryError ?? '', /审测代理未输出有效的审测 JSON 结果/u);
  assert.equal(retried.data.run.status, 'failed');
  assert.equal(retried.data.run.haltReason, null);
  assert.match(retried.data.run.errorMessage ?? '', /本轮审测结论已作废/u);
  assert.equal(retried.data.run.reviews.length, 0);
  assert.equal(reviewCalls, 4);
  assert.equal(readFileSync(join(f.root, 'frontend.txt'), 'utf8'), '重审期间修改');

  breakRecheck = false;
  const continued = await f.api(f.workflow + completed.id + '/continue', 'POST', {});
  assert.equal(continued.code, 0, continued.message);
  assert.equal(continued.data.status, 'completed', continued.data.errorMessage);
  assert.equal(continued.data.reviews.length, 1);
  assert.equal(reviewCalls, 5);
});

test('恢复后的重审期间再次修改文件，也会作废结论并自动复查', { timeout: 60_000 }, async t => {
  let reviewCalls = 0;
  const f = await fixture(t, ({ task, toolCount }) => {
    if (task.startsWith('[planning/')) return plan;
    if (task.startsWith('[implementing/')) {
      if (toolCount) return '已完成写入';
      return [['write_file', {
        path: task.includes('/frontend/') ? 'frontend.txt' : 'backend.txt',
        content: '实现版本'
      }]];
    }
    if (task.startsWith('[reviewing/')) {
      reviewCalls += 1;
      if (reviewCalls === 2) {
        assert.equal(readFileSync(join(f.root, 'frontend.txt'), 'utf8'), '恢复前人工修改');
        writeFileSync(join(f.root, 'frontend.txt'), '重审期间再次修改');
      }
      return review();
    }
    return '完成';
  });
  await f.configure({ requirePlanApproval: false, useWorktreeForParallel: false, maxReviewRounds: 1 });
  assert.equal((await f.api(f.path, 'PATCH', { permissionMode: 'full' })).code, 0);
  const started = await f.launch('恢复重审期间修改文件');
  assert.equal(started.code, 0, started.message);
  const completed = await f.latest(run => run.id === started.data.id && terminal(run));
  assert.equal(completed.status, 'completed', completed.errorMessage);
  assert.equal(reviewCalls, 1);
  const snapshot = {
    ...completed,
    status: 'reviewing', currentPhase: 'reviewing', round: 1,
    finalReportMd: '', haltReason: null, errorMessage: null, activeEdgeIds: []
  };
  await restoreInterruptedRun(f, snapshot);
  writeFileSync(join(f.root, 'frontend.txt'), '恢复前人工修改');
  const recovered = await f.api(f.workflow + started.data.id + '/recover', 'POST', {});
  assert.equal(recovered.code, 0, recovered.message);
  const done = await f.latest(run => run.id === started.data.id && terminal(run));
  assert.equal(done.status, 'completed', done.errorMessage);
  assert.equal(reviewCalls, 3);
  assert.equal(done.reviews.length, 1);
  assert.ok(done.reviews[0].workspaceFingerprint);
  assert.equal(done.stages.filter(stage => stage.phase === 'reviewing').length, 3);
  assert.equal(readFileSync(join(f.root, 'frontend.txt'), 'utf8'), '重审期间再次修改');
  assert.ok(done.recoveryRecords?.at(-1)?.checks.some(check =>
    check.kind === 'review' && check.decision === 'rerun' && /工作区已变化/u.test(check.detail)));
});

test('自动重审稳定的结论仍按真实问题触发返工', { timeout: 60_000 }, async t => {
  let reviewCalls = 0;
  const f = await fixture(t, ({ task, toolCount }) => {
    if (task.startsWith('[planning/')) return plan;
    if (task.startsWith('[implementing/')) {
      if (toolCount) return '已完成写入';
      return [['write_file', {
        path: task.includes('/frontend/') ? 'frontend.txt' : 'backend.txt',
        content: '初始实现'
      }]];
    }
    if (task.startsWith('[fixing/')) {
      if (toolCount) return '修复完成';
      return [['write_file', { path: 'frontend.txt', content: '修复版本' }]];
    }
    if (task.startsWith('[reviewing/')) {
      reviewCalls += 1;
      if (reviewCalls === 1) writeFileSync(join(f.root, 'frontend.txt'), '审测期间变化');
      return reviewCalls === 2 ? review(issue('frontend', '需要返工')) : review();
    }
    return '完成';
  });
  await f.configure({ requirePlanApproval: false, useWorktreeForParallel: false, maxReviewRounds: 2 });
  assert.equal((await f.api(f.path, 'PATCH', { permissionMode: 'full' })).code, 0);
  const started = await f.launch('重审保留真实阻塞');
  assert.equal(started.code, 0, started.message);
  const done = await f.latest(run => run.id === started.data.id && terminal(run));
  assert.equal(done.status, 'completed', done.errorMessage);
  assert.equal(reviewCalls, 3);
  assert.equal(done.reviews.length, 2);
  assert.equal(done.reviews[0].passed, false);
  assert.deepEqual(done.stages.filter(stage => stage.phase === 'fixing').map(stage => stage.role), ['frontend']);
  assert.equal(readFileSync(join(f.root, 'frontend.txt'), 'utf8'), '修复版本');
});

test('旧审测记录缺少工作区摘要时恢复会保守重跑只读审测', { timeout: 60_000 }, async t => {
  let reviewCalls = 0;
  const f = await fixture(t, ({ task, toolCount }) => {
    if (task.startsWith('[planning/')) return plan;
    if (task.startsWith('[implementing/')) {
      if (toolCount) return '已完成写入';
      return [['write_file', {
        path: task.includes('/frontend/') ? 'frontend.txt' : 'backend.txt',
        content: '实现版本'
      }]];
    }
    if (task.startsWith('[reviewing/')) {
      reviewCalls += 1;
      return review();
    }
    return '完成';
  });
  await f.configure({ requirePlanApproval: false, useWorktreeForParallel: false, maxReviewRounds: 1 });
  assert.equal((await f.api(f.path, 'PATCH', { permissionMode: 'full' })).code, 0);
  const started = await f.launch('旧审测记录');
  assert.equal(started.code, 0, started.message);
  const completed = await f.latest(run => run.id === started.data.id && terminal(run));
  assert.equal(completed.status, 'completed', completed.errorMessage);
  assert.equal(reviewCalls, 1);
  const snapshot = {
    ...completed,
    status: 'reviewing', currentPhase: 'reviewing', round: 1,
    reviews: completed.reviews.map(({ workspaceFingerprint: _ignored, ...item }) => item),
    stages: completed.stages.map(({ reviewWorkspaceFingerprint: _ignored, ...item }) => item),
    finalReportMd: '', haltReason: null, errorMessage: null, activeEdgeIds: []
  };
  await restoreInterruptedRun(f, snapshot);
  const recovered = await f.api(f.workflow + started.data.id + '/recover', 'POST', {});
  assert.equal(recovered.code, 0, recovered.message);
  const done = await f.latest(run => run.id === started.data.id && terminal(run));
  assert.equal(done.status, 'completed', done.errorMessage);
  assert.equal(reviewCalls, 2);
  assert.equal(done.reviews.length, 1);
  assert.ok(done.reviews[0].workspaceFingerprint);
  assert.match(done.stages.filter(stage => stage.phase === 'reviewing').at(-1)?.trigger ?? '',
    /无法确认工作区未变化，重新只读检查/u);
  const record = done.recoveryRecords?.at(-1);
  assert.ok(record?.checks.some(check => check.kind === 'review' && check.decision === 'rerun' &&
    /无法确认/u.test(check.detail)));
});

test('返工中断恢复保留有效失败审测作为返工依据，并复用已完成返工', { timeout: 60_000 }, async t => {
  let firstRoundReviews = 0;
  const f = await fixture(t, ({ task, toolCount }) => {
    if (task.startsWith('[planning/')) return plan;
    if (task.startsWith('[implementing/')) {
      if (toolCount) return '已完成写入';
      return [['write_file', {
        path: task.includes('/frontend/') ? 'frontend.txt' : 'backend.txt',
        content: '初始实现'
      }]];
    }
    if (task.startsWith('[fixing/')) {
      if (toolCount) return '修复完成';
      return [['write_file', { path: 'backend.txt', content: '修复版本' }]];
    }
    if (task.startsWith('[reviewing/')) {
      if (task.startsWith('[reviewing/reviewer/1]')) {
        firstRoundReviews += 1;
        return review(issue('backend'));
      }
      return review();
    }
    return '完成';
  });
  await f.configure({ requirePlanApproval: false, useWorktreeForParallel: false, maxReviewRounds: 2 });
  assert.equal((await f.api(f.path, 'PATCH', { permissionMode: 'full' })).code, 0);
  const started = await f.launch('返工中断审计');
  assert.equal(started.code, 0, started.message);
  const completed = await f.latest(run => run.id === started.data.id && terminal(run));
  assert.equal(completed.status, 'completed', completed.errorMessage);
  assert.equal(firstRoundReviews, 1);
  const fix = completed.stages.find(stage => stage.phase === 'fixing' && stage.role === 'backend');
  assert.ok(fix);
  const snapshot = {
    ...completed,
    status: 'fixing', currentPhase: 'fixing', round: 1,
    reviews: completed.reviews.filter(item => item.round === 1),
    stages: completed.stages.slice(0, completed.stages.indexOf(fix) + 1),
    finalReportMd: '', haltReason: null, errorMessage: null, activeEdgeIds: []
  };
  await restoreInterruptedRun(f, snapshot);
  const recovered = await f.api(f.workflow + started.data.id + '/recover', 'POST', {});
  assert.equal(recovered.code, 0, recovered.message);
  const done = await f.latest(run => run.id === started.data.id && terminal(run));
  assert.equal(done.status, 'completed', done.errorMessage);
  assert.equal(firstRoundReviews, 1, '返工后的文件变化不得让原失败审测重复执行');
  assert.equal(done.reviews.length, 2);
  assert.equal(readFileSync(join(f.root, 'backend.txt'), 'utf8'), '修复版本');
  const record = done.recoveryRecords?.at(-1);
  assert.ok(record?.checks.some(check => check.kind === 'review' && check.decision === 'reused'));
  assert.ok(record?.checks.some(check => check.kind === 'fix' && check.decision === 'reused'));
});

test('只读专项逐一执行，综合审测不能覆盖专项阻塞，返工后按快照复审，来源和依据可回放', async t => {
  const f = await fixture(t, ({ task }) => task.startsWith('[fixing/') ? '完成' :
    task.includes('专项要求0') && task.startsWith('[reviewing/reviewer/1]') ? review(issue('backend')) : review());
  await saveChecks(f);
  await f.configure({ useWorktreeForParallel: false });
  await f.restart();
  assert.equal((await f.launch('检查文档', { mode: 'review_only' })).code, 0);
  const done = await f.latest(terminal);
  assert.equal(done.status, 'completed', done.errorMessage);
  assert.deepEqual(done.stages.map(stage => stage.nodeId),
    ['check-0', 'check-1', 'n-review', 'n-be', 'n-fe', 'check-0', 'check-1', 'n-review']);
  assert.equal(done.reviews.length, 2);
  assert.equal(done.reviews[0].passed, false);
  assert.equal(done.reviews[0].issues[0].sourceTitle, '文档检查');
  assert.match(done.stages[3].trigger, /文档检查.*补齐校验/u);
  const route = f.workflow + done.id;
  const exported = (await f.api(route + '/export')).data.markdown;
  assert.match(exported, /执行依据[\s\S]*性能审查/u);
  assert.match(exported, /## 运行诊断[\s\S]*### 实际执行路径[\s\S]*文档检查 → 性能审查 → 审测 1 → 后端返工/u);
  assert.match(exported, /### 专项审查汇总[\s\S]*\| 文档检查 \| 通过 \| 2 \|[\s\S]*\| 性能审查 \| 通过 \| 2 \|/u);
  assert.match(exported, /### 交付核对[\s\S]*- 状态：交付依据齐全[\s\S]*- 有效审测：当前版本审测通过/u);
  const replay = await f.api(route + '/stages/reviewer/retry', 'POST', {});
  assert.deepEqual(replay.data.run.stages.slice(-3).map(stage => stage.nodeId), ['check-0', 'check-1', 'n-review']);
});

test('专项失败时原地重试后停止，拒绝提权、绕过、空提示与额外连线', async t => {
  const f = await fixture(t, () => '格式不正确');
  const graph = await saveChecks(f);
  const path = '/orchestration/graphs/' + graph.id;
  const change = patch => ({ nodes: graph.nodes.map(n => n.id === 'check-0' ? { ...n, ...patch } : n) });
  for (const patch of [change({ permission: 'worktree_write' }), change({ worktreeGroup: true }), change({ prompt: '  ' }),
    change({ title: '性能审查' }), { edges: graph.edges.filter(edge => edge.from !== 'check-1') },
    { edges: [...graph.edges, { id: 'skip', from: 'n-merge', to: 'n-review', kind: 'normal', label: '' }] }]) {
    assert.equal((await f.api(path, 'PATCH', patch)).code, 40001);
  }
  assert.equal((await f.launch('无效专项', { mode: 'review_only' })).code, 0);
  const run = await f.latest(terminal);
  assert.equal(run.status, 'failed');
  assert.match(run.errorMessage, /文档检查/u);
  assert.equal(run.reviews.length, 0);
  assert.deepEqual(run.stages.map(s => s.nodeId), ['check-0', 'check-0']);
});
