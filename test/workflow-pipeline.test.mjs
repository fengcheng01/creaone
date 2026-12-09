import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createKeychain } from '../electron/keychain.ts';
import { stream } from '../scripts/verify-smoke.mjs';
import { startRuntime } from '../src/runtime/server.ts';
import { WorkflowPipelineEngine } from '../src/runtime/workflow-pipeline.ts';
import { PERSONAL_WORKSPACE_ID } from '../src/shared/contract.ts';
import { Store } from '../src/storage/db.ts';
import { GitWorktrees } from '../src/storage/git-worktrees.ts';
import { startFakeModel, writeToolCalls } from './fixtures/fake-model.mjs';

const issue = (owner, summary = '补齐校验') => ({ id: 'check', owner, severity: 'major', file: 'backend.txt', summary });
const review = (...issues) => '审测结果\n```json\n' + JSON.stringify({ passed: !issues.length, summary: '审测结果', issues }) + '\n```';
const plan = '# 规格书\n实现工作流。\n\n# 任务拆解\n各端实现独立文件。';

async function fixture(t, respond = () => '已完成', options = {}) {
  const home = mkdtempSync(join(tmpdir(), 'creaone-workflow-'));
  const root = join(home, 'repo');
  const data = join(home, 'data');
  const islandBridgePath = options.bridge ? join(home, 'island.json') : null;
  mkdirSync(root);
  execFileSync('git', ['-C', root, 'init', '-q']);
  const fake = await startFakeModel({ async respond(context) {
    if (context.task.includes('中止测试') && context.task.startsWith('[implementing/')) return 'hold';
    const result = await respond(context);
    if (Array.isArray(result) && !context.toolCount) writeToolCalls(context.write, ...result);
    else context.write({ content: Array.isArray(result) ? '已完成写入' : result }, 'stop');
    return true;
  } });
  let runtime;
  const start = async () => {
    runtime = await startRuntime({ host: createKeychain(), home: data, externalHarnesses: options.externalHarnesses ?? [], islandBridgePath });
  };
  t.after(async () => { await runtime?.close(); await fake.close(); rmSync(home, { recursive: true, force: true }); });
  await start();
  const api = async (path, method = 'GET', body) => (await fetch(runtime.config.baseUrl + path, {
    method, headers: { Authorization: 'Bearer ' + runtime.config.token, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })).json();
  assert.equal((await api('/models', 'POST', {
    name: '离线模型', apiType: 'openai-compatible', baseUrl: fake.baseUrl, apiKey: 'smoke-secret', models: ['primary'], isDefault: true,
  })).code, 0);
  const { data: workspace } = await api('/workspaces', 'POST', { name: '代码', kind: 'coding', rootPath: root });
  const { data: session } = await api('/sessions', 'POST', { workspaceId: workspace.id });
  const path = '/sessions/' + session.id;
  const workflow = '/workflows/';
  const configure = patch => api('/orchestration/profile', 'PATCH', { presetId: 'creaone-native-only', ...patch });
  const launch = (prompt, extra) => api(path + '/workflows', 'POST', { prompt, ...extra });
  const latest = async predicate => {
    const timeout = Date.now() + 20_000;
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
    headers: { Authorization: 'Bearer ' + runtime.config.token }, signal: AbortSignal.timeout(25_000),
  }));
  return { root, data, workspace, api, path, workflow, configure, launch, latest, subscribe, fake, islandBridgePath,
    restart: async prepare => { await runtime.close(); await prepare?.(); await start(); } };
}

const terminal = run => ['completed', 'halted', 'failed', 'cancelled'].includes(run.status);

test('编排预设、配置校验与持久化，预检按模式拦截并仅对本次运行回退', async t => {
  const f = await fixture(t, ({ task }) => task.startsWith('[planning/') ? plan : review(), { bridge: true });
  assert.deepEqual((await f.api('/orchestration/presets')).data?.map(p => p.id),
    ['all-star', 'claude-codex', 'deepseek-opencode', 'creaone-native-only']);
  assert.equal((await f.api('/orchestration/profile')).data.presetId, 'all-star');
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
  assert.equal(accepted.data.profileSnapshot.roles.backend.harnessId, 'codex');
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

test('规划修订后审批，前后端并行合并并对后端返工，SSE 与 Markdown 含最终结果', { timeout: 30000 }, async t => {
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
  assert.equal(done.status, 'completed', done.errorMessage ?? done.finalReportMd);
  assert.equal(done.round, 2);
  assert.deepEqual(done.stages.filter(stage => stage.phase === 'fixing').map(stage => stage.role), ['backend']);
  assert.equal(done.checkpointIds.length, 3);
  assert.equal(readFileSync(join(f.root, 'backend.txt'), 'utf8'), '修复后');
  assert.equal(readFileSync(join(f.root, 'frontend.txt'), 'utf8'), '初次实现');
  assert.equal(existsSync(join(f.root, '.orchestrator')), false);
  assert.equal((await finalEvent).turnId, done.turnId);
  const result = await f.api(f.workflow + started.id + '/export');
  assert.match(result.data.filename, /\.md$/u);
  assert.match(result.data.markdown, /补齐校验/);
  assert.match(result.data.markdown, /终审报告/);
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

test('并行改动冲突时保留已合并的检查点并清理其余工作树', { timeout: 30000 }, async t => {
  const f = await fixture(t, ({ task }) => task.startsWith('[planning/') ? plan :
    [['write_file', { path: 'shared.txt', content: task.includes('/frontend/') ? '前端改动' : '后端改动' }]]);
  await f.configure({ requirePlanApproval: false });
  const { code } = await f.launch('验证合并冲突');
  assert.equal(code, 0);
  const stopped = await f.latest(terminal);
  assert.equal(stopped.status, 'halted', stopped.errorMessage);
  assert.equal(stopped.haltReason, 'merge_conflict');
  assert.equal(stopped.checkpointIds.length, 1);
  assert.equal(readFileSync(join(f.root, 'shared.txt'), 'utf8'), '前端改动');
  const { data: tasks } = await f.api(f.path + '/tasks');
  assert.equal(tasks.find(task => task.role === 'backend').status, 'discarded');
  assert.ok(tasks.every(task => !task.worktreePath || !existsSync(task.worktreePath)));
});

test('禁用工作树时串行实现，本轮审测无有效 JSON 时定向返工', async t => {
  const sequence = [];
  const f = await fixture(t, ({ task, body }) => {
    const key = task.split('\n', 1)[0];
    sequence.push(key);
    if (key.startsWith('[planning/')) return plan;
    if (key === '[reviewing/reviewer/1]') return '没有结构化结果';
    if (key === '[reviewing/reviewer/2]') return '正文末尾 ' + JSON.stringify({ passed: true, summary: '已修复', issues: [] });
    assert.doesNotMatch(body.messages[0].content, /用户设置的多 Agent 编排规则/u);
    return '完成';
  });
  await f.configure({ requirePlanApproval: false, useWorktreeForParallel: false });
  assert.equal((await f.launch('验证串行')).code, 0);
  const done = await f.latest(terminal);
  assert.equal(done.status, 'completed', done.errorMessage);
  assert.deepEqual(sequence, ['[planning/planner/0]', '[implementing/frontend/0]', '[implementing/backend/0]',
    '[reviewing/reviewer/1]', '[fixing/backend/1]', '[reviewing/reviewer/2]']);
  assert.equal(done.reviews[0].issues[0].severity, 'blocker');
  assert.equal(done.reviews[0].issues[0].owner, 'backend');
  assert.deepEqual(done.checkpointIds, []);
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
            try { mkdirSync(request.cwd, { recursive: true }); writeFileSync(join(request.cwd, 'impl-change.txt'), 'changed'); } catch { /* 忽略写入失败 */ }
          };
          if (!request.input.content.startsWith('[' + phase + '/')) {
            writeImpl();
            callbacks.emit('text_delta', { delta: '已实现' });
            return;
          }
          attempts.push(request);
          if (attempts.length === 2) {
            if (succeeds) { if (phase === 'implementing') writeImpl(); callbacks.emit('text_delta', { delta: '纠偏后完成' }); }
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
      assert.match(attempts[0].systemAppend, /相对路径.*单条简单命令/u);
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
  pipeline = new WorkflowPipelineEngine({
    store,
    orchestrator: fakeOrchestrator,
    traceFlushIntervalMs: 120,
    assertSessionIdle: () => {},
    publish: type => { if (type === 'workflow_updated') publishedRuns++; },
    registry: {
      has: () => true,
      get: () => ({ name: '内置' }),
      probe: async () => ({ id: 'creaone-native', name: '内置', available: true, authenticated: true, defaultModel: 'm1', models: [{ id: 'm1', isDefault: true }] }),
    },
  });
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
  for (let i = 1; i <= 20; i++) {
    pipeline.taskTrace(capturedTask, {
      id: 'tr-' + i, lane: 'tool', title: 'run_shell', status: 'ok',
      startedAt: new Date().toISOString(), durationMs: i, payload: 'step-' + i,
    }, 'output-' + i);
  }
  const duringBurst = publishedRuns - beforeTraces;
  assert.ok(duringBurst <= 2, '高频轨迹应被节流合并，实际推送次数=' + duringBurst);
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
