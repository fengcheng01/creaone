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
import { startRuntime } from './runtime-test-support.mjs';
import { WorkflowPipelineEngine } from '../src/runtime/workflow-pipeline.ts';
import { PERSONAL_WORKSPACE_ID } from '../src/shared/contract.ts';
import { ApiError } from '../src/shared/errors.ts';
import { Store } from '../src/storage/db.ts';
import { GitWorktrees } from '../src/storage/git-worktrees.ts';
import { startFakeModel, writeToolCalls } from './fixtures/fake-model.mjs';
import {
  issue, review, reviewWithoutChanges, plan, sharedReviewHarness, fixture,
  terminal, successfulProjectAction, saveRoute, saveChecks, restoreInterruptedRun,
} from './fixtures/workflow-pipeline-fixture.mjs';

test('编排预设、配置校验与持久化，预检按模式拦截并仅对本次运行回退', async t => {
  const f = await fixture(t, ({ task }) => task.startsWith('[planning/') ? plan : review(), { bridge: true });
  assert.deepEqual((await f.api('/orchestration/presets')).data?.map(p => p.id),
    ['unified-implementation', 'all-star']);
  assert.equal((await f.api('/orchestration/profile')).data.presetId, 'unified-implementation');
  assert.equal((await f.api('/orchestration/profile', 'PATCH', { maxReviewRounds: 6 })).code, 0,
    '旧客户端字段保留兼容，不再参与新规则校验');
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

test('规划拒绝、契约冲突与重复问题均生成准确报告', async t => {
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
  for (const [prompt, haltReason] of [
    ['契约冲突', 'contract_conflict'], ['重复问题', 'repeated_error'],
  ]) {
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
    // 主 Agent 派单后准备结束时会收到一次终态收口提醒；这里模拟模型仍直接结束，让 Worker 留在后台运行。
    if (typeof task === 'string' && task.includes('派单成功不等于任务完成')) return '后台任务继续运行';
    if (!task?.includes('聊天直派删除验证')) return false;
    if (!toolCount) return [['orchestrator_dispatch_task', {
      workerHarness: 'codex', role: '后台修改', taskPrompt: '保持聊天子任务运行', mode: 'workspace_write', fileScope: ['note.txt'],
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
  const withoutMcp = await message('codex');
  assert.match(withoutMcp, /检查后端约束/);
  assert.doesNotMatch(withoutMcp, /dispatch_task|workerHarness=/u);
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

test('并行改动冲突时保留已合并的检查点并保留有改动的冲突工作树供查看或丢弃', { timeout: 60_000 }, async t => {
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
  const backend = tasks.find(task => task.role === 'backend');
  assert.equal(backend.status, 'completed', '冲突未合并且有真实改动的任务不得被静默丢弃');
  assert.ok(backend.worktreePath && existsSync(backend.worktreePath), '冲突工作树目录必须保留');
  assert.ok(backend.files.some(file => file.filePath === 'shared.txt'), '冲突工作树改动证据必须保留');
  // 显式手动丢弃后工作树才会被清理
  const discarded = await f.api(f.path + '/tasks/' + backend.id + '/discard', 'POST', {});
  assert.equal(discarded.code, 0, discarded.message);
  assert.equal(existsSync(backend.worktreePath), false);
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
  assert.match(stopped.errorMessage, /工作区正在被其他操作使用/u);
  assert.match(stopped.errorMessage, /已保留/u);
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
      // 前两次审测给出相同问题（触发 repeated_error 停下）；之后每次的首个输出都无效，带纠偏提示的重试才给出合法结果。
      if (reviewAttempts <= 2) return review(issue('backend'));
      return alwaysInvalid || !task.includes('以下是上次输出的开头') ? '没有结构化结果'
        : reviewWithoutChanges('frontend', 'backend');
    }
    return '完成';
  });
  await f.configure({ requirePlanApproval: false, useWorktreeForParallel: false });
  assert.equal((await f.api(f.path, 'PATCH', { permissionMode: 'full' })).code, 0);
  const { data: started } = await f.launch('验证继续与重跑');
  const halted = await f.latest(item => item.id === started.id && terminal(item));
  assert.equal(halted.haltReason, 'repeated_error');
  const seqAfterHalt = sequence.length;
  // 继续：先返工上一轮的真实问题再审测；审测格式重试发生在同一轮内。
  const continued = await f.api(f.workflow + started.id + '/continue', 'POST', { extraRounds: 1 });
  assert.equal(continued.code, 0, continued.message);
  const done = await f.latest(item => item.id === started.id && item.status === 'completed');
  assert.deepEqual(sequence.slice(seqAfterHalt), [
    '[fixing/frontend/2]', '[fixing/backend/2]', '[reviewing/reviewer/3]', '[reviewing/reviewer/3]',
  ]);
  assert.deepEqual(done.reviews.map(item => item.passed), [false, false, true]);
  // 重跑审测阶段：无效输出先原地重试，成功后追加审测记录并恢复运行状态。
  sequence.length = 0;
  const retried = await f.api(f.workflow + started.id + '/stages/reviewer/retry', 'POST', {});
  assert.equal(retried.code, 0, retried.message);
  assert.equal(retried.data.run.status, 'completed');
  assert.equal(retried.data.retryError, null);
  assert.deepEqual(sequence, ['[reviewing/reviewer/3]', '[reviewing/reviewer/3]']);
  assert.deepEqual(retried.data.run.reviews.map(item => item.passed), [false, false, true]);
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
  assert.deepEqual(failed.data.run.reviews.map(item => item.passed), [false, false, true]);
  assert.equal(failed.data.run.stages.filter(stage => stage.phase === 'reviewing').at(-1).status, 'failed');
  assert.deepEqual(sequence, ['[reviewing/reviewer/3]', '[reviewing/reviewer/3]']);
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

test('第六轮 P1-1：长规划超出 64k 落盘阈值后完整保留中段约束与任务拆解，重启后再审批仍交接完整规划', { timeout: 60_000 }, async t => {
  for (const sideLen of [30_000, 34_000]) {
    const midConstraint = '重要约束666';
    const expectedSpec = `${'A'.repeat(sideLen)}${midConstraint}${'B'.repeat(sideLen)}`;
    const expectedTasks = '1. 后端实现独立接口校验\n2. 前端接入长规划审批展示';
    const fullPlan = `# 规格书\n${expectedSpec}\n\n# 任务拆解\n${expectedTasks}`;
    const implementPrompts = [];
    let plannerCalls = 0;
    await t.test(`侧长 ${sideLen}`, async st => {
      const f = await fixture(st, ({ task }) => {
        if (task.startsWith('[planning/')) {
          plannerCalls += 1;
          return fullPlan;
        }
        if (task.startsWith('[implementing/')) {
          implementPrompts.push(task);
          return [['write_file', { path: 'impl.txt', content: '已完成实现' }]];
        }
        if (task.startsWith('[reviewing/')) return reviewWithoutChanges('frontend', 'backend');
        return '已完成';
      });
      await f.configure({ requirePlanApproval: true, useWorktreeForParallel: false });
      assert.equal((await f.api(f.path, 'PATCH', { permissionMode: 'full' })).code, 0);
      const started = await f.launch(`验证长规划侧长 ${sideLen}`);
      assert.equal(started.code, 0, started.message);
      const awaiting = await f.latest(item => item.id === started.data.id && item.status === 'awaiting_approval');
      assert.equal(plannerCalls, 1);
      assert.equal(awaiting.specMd.length, sideLen * 2 + midConstraint.length,
        `侧长 ${sideLen} 时待审批规格书不得退化为 8KB 预览`);
      assert.ok(awaiting.specMd.includes(midConstraint), `侧长 ${sideLen} 时必须保留中段约束`);
      assert.ok(!awaiting.specMd.includes('已完整落盘'), `侧长 ${sideLen} 时不得混入落盘预览文案`);
      assert.ok(awaiting.tasksMd.includes('后端实现独立接口校验'), `侧长 ${sideLen} 时必须保留独立任务拆解`);

      // 模拟服务重启中断后再恢复进入审批门禁，验证未重跑规划且完整保留中段约束
      await restoreInterruptedRun(f, awaiting);
      const recovered = await f.api(f.workflow + started.data.id + '/recover', 'POST', {});
      assert.equal(recovered.code, 0, recovered.message);
      const afterRestart = await f.latest(item => item.id === started.data.id && item.status === 'awaiting_approval');
      assert.equal(plannerCalls, 1, '重启恢复后应复用完整规划，不得重跑规划');
      assert.equal(afterRestart.specMd.length, sideLen * 2 + midConstraint.length);
      assert.ok(afterRestart.specMd.includes(midConstraint));
      assert.ok(afterRestart.tasksMd.includes('后端实现独立接口校验'));

      const approved = await f.api(f.workflow + started.data.id + '/approve', 'POST', { decision: 'approve' });
      assert.equal(approved.code, 0, approved.message);
      const done = await f.latest(item => item.id === started.data.id && terminal(item));
      assert.equal(done.status, 'completed', `${done.haltReason ?? ''} ${done.errorMessage ?? ''} ${done.finalReportMd ?? ''}`);
      assert.ok(implementPrompts.length > 0);
      assert.ok(
        implementPrompts.some(text => text.includes('后端实现独立接口校验') || text.includes('前端接入长规划审批展示')),
        `侧长 ${sideLen} 审批后下游实现应收到完整任务拆解`,
      );
    });
  }
});
