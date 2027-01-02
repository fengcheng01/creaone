import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createKeychain } from '../electron/keychain.ts';
import { startRuntime } from './runtime-test-support.mjs';
import { PERSONAL_WORKSPACE_ID } from '../src/shared/contract.ts';
import { startFakeModel } from './fixtures/fake-model.mjs';

test('运行时只在轮次完成后发出任务结果信号，主动停止不误报', { timeout: 20000 }, async t => {
  const home = mkdtempSync(join(tmpdir(), 'creaone-task-results-'));
  const started = Promise.withResolvers();
  const fake = {
    id: 'codex', name: 'Codex',
    async probe() { return { id: 'codex' }; },
    async run(request, callbacks) {
      callbacks.bind('saved');
      callbacks.delivered?.();
      if (request.input.content === '失败') throw new Error('测试失败');
      if (request.input.content === '中止') {
        started.resolve();
        await new Promise(resolve => request.signal.addEventListener('abort', resolve, { once: true }));
        return;
      }
      callbacks.emit('text_delta', { delta: '完成' });
    },
  };
  const runtime = await startRuntime({
    host: createKeychain(), home, externalHarnesses: [fake], islandBridgePath: null,
  });
  t.after(async () => {
    await runtime.close();
    rmSync(home, { recursive: true, force: true });
  });
  const { baseUrl, token } = runtime.config;
  const api = async (path, method = 'GET', body) => (await fetch(baseUrl + path, {
    method,
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(10000),
  })).json();
  await api('/harnesses/codex/config', 'PATCH', { executablePath: process.execPath });
  const { data: session } = await api('/sessions', 'POST', { workspaceId: PERSONAL_WORKSPACE_ID });
  const sessionPath = '/sessions/' + session.id;
  const results = [];
  runtime.subscribeActivity(change => {
    if (change.taskResult) results.push(change.taskResult);
  });
  const waitResult = async (key, outcome) => {
    for (let attempt = 0; attempt < 150; attempt++) {
      const match = results.find(item => item.key === key);
      if (match) {
        assert.equal(match.outcome, outcome);
        assert.equal(match.sessionId, session.id);
        return match;
      }
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.fail('未收到任务结果信号：' + key);
  };
  const waitTerminal = async turnId => {
    for (let attempt = 0; attempt < 150; attempt++) {
      const { data: events } = await api(sessionPath + '/events');
      const terminal = events.find(event => event.payload.turnId === turnId &&
        ['turn_completed', 'turn_error'].includes(event.type));
      if (terminal) return terminal;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.fail('轮次未结束');
  };
  const send = async content => {
    for (let attempt = 0; attempt < 150; attempt++) {
      const result = await api(sessionPath + '/messages', 'POST', { harnessId: 'codex', content });
      if (result.code === 0) return result;
      if (result.code !== 40301) assert.fail(result.message);
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.fail('会话一直处于忙碌状态');
  };

  const completed = await send('完成');
  await waitResult('turn:' + completed.data.turnId, 'completed');

  const failed = await send('失败');
  await waitResult('turn:' + failed.data.turnId, 'failed');

  const aborted = await send('中止');
  await started.promise;
  assert.equal((await api(sessionPath + '/abort', 'POST', {})).data.aborted, true);
  await waitTerminal(aborted.data.turnId);
  assert.equal(results.some(item => item.key === 'turn:' + aborted.data.turnId), false);
});

test('运行时编排完成只发出一次结果信号，手动取消不误报', { timeout: 30000 }, async t => {
  const home = mkdtempSync(join(tmpdir(), 'creaone-workflow-results-'));
  const workspaceRoot = join(home, 'repo');
  mkdirSync(workspaceRoot);
  const reviewHold = Promise.withResolvers();
  const fake = await startFakeModel({ async respond({ task, write }) {
    if (task.startsWith('[reviewing/') && task.includes('取消编排')) {
      await reviewHold.promise;
      write({ content: '已结束' }, 'stop');
      return true;
    }
    if (task.startsWith('[reviewing/')) {
      write({ content: '审测结果\n```json\n{"passed":true,"summary":"通过","issues":[]}\n```' }, 'stop');
      return true;
    }
    write({ content: '完成' }, 'stop');
    return true;
  } });
  const runtime = await startRuntime({
    host: createKeychain(), home, externalHarnesses: [], islandBridgePath: null,
  });
  t.after(async () => {
    reviewHold.resolve();
    await runtime.close();
    await fake.close();
    rmSync(home, { recursive: true, force: true });
  });
  const { baseUrl, token } = runtime.config;
  const api = async (path, method = 'GET', body) => (await fetch(baseUrl + path, {
    method,
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(10000),
  })).json();
  const until = async (check, message) => {
    for (let attempt = 0; attempt < 300; attempt++) {
      if (await check()) return;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.fail(message);
  };
  assert.equal((await api('/models', 'POST', {
    name: '离线模型', apiType: 'openai-compatible', baseUrl: fake.baseUrl, apiKey: 'smoke-secret',
    models: ['primary'], isDefault: true,
  })).code, 0);
  assert.equal((await api('/orchestration/profile', 'PATCH', {
    presetId: 'creaone-native-only', requirePlanApproval: false,
  })).code, 0);
  const { data: workspace } = await api('/workspaces', 'POST', { name: '审测工作区', kind: 'coding', rootPath: workspaceRoot });
  const { data: session } = await api('/sessions', 'POST', { workspaceId: workspace.id, title: '结果通知' });
  const sessionPath = '/sessions/' + session.id;
  const results = [];
  runtime.subscribeActivity(change => {
    if (change.taskResult) results.push(change.taskResult);
  });

  const completed = await api(sessionPath + '/workflows', 'POST', { prompt: '检查工作区', mode: 'review_only' });
  assert.equal(completed.code, 0, completed.message);
  await until(() => results.some(item => item.key.startsWith('workflow:' + completed.data.id + ':')
    && item.outcome === 'completed'), '未收到编排完成结果信号');
  await new Promise(resolve => setTimeout(resolve, 80));
  const completedResults = results.filter(item => item.key.startsWith('workflow:' + completed.data.id + ':'));
  assert.equal(completedResults.length, 1);
  assert.equal(completedResults[0].sessionId, session.id);
  assert.equal(completedResults[0].workflowId, completed.data.id);

  const cancelled = await api(sessionPath + '/workflows', 'POST', { prompt: '取消编排', mode: 'review_only' });
  assert.equal(cancelled.code, 0, cancelled.message);
  await until(async () => {
    const { data: runs } = await api(sessionPath + '/workflows');
    return runs.some(run => run.id === cancelled.data.id && run.status === 'reviewing');
  }, '编排未进入审测阶段');
  assert.equal((await api('/workflows/' + cancelled.data.id + '/abort', 'POST', {})).data.aborted, true);
  reviewHold.resolve();
  await until(async () => {
    const { data: runs } = await api(sessionPath + '/workflows');
    return runs.some(run => run.id === cancelled.data.id && run.status === 'cancelled');
  }, '编排未取消');
  await new Promise(resolve => setTimeout(resolve, 80));
  assert.equal(results.some(item => item.key.startsWith('workflow:' + cancelled.data.id + ':')), false);
});
