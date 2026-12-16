import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createKeychain } from '../electron/keychain.ts';
import { startRuntime } from '../src/runtime/server.ts';
import { TaskBudgets } from '../src/runtime/task-budgets.ts';
import { Store } from '../src/storage/db.ts';
import { startFakeModel, writeToolCalls } from './fixtures/fake-model.mjs';

async function until(read, check) {
  let data;
  for (let i = 0; i < 200; i++) {
    data = await read();
    if (check(data)) return data;
    await delay(20);
  }
  assert.fail('状态超时 ' + JSON.stringify(data).slice(0, 400));
}

async function fixture(t, respond) {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-budget-')));
  const model = await startFakeModel({ respond });
  const start = () => startRuntime({ host: createKeychain(), home: join(dir, 'data'), islandBridgePath: null, externalHarnesses: [] });
  let runtime = await start();
  t.after(async () => {
    await runtime.close();
    await model.close();
    rmSync(dir, { recursive: true, force: true });
  });
  async function api(route, body, method = body ? 'POST' : 'GET', code = 0) {
    const { baseUrl, token } = runtime.config;
    const res = await fetch(baseUrl + route, { method, body: JSON.stringify(body),
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' } });
    const result = await res.json();
    assert.equal(result.code, code, route + ' ' + result.message);
    return result.data;
  }
  async function raw(route) {
    return fetch(runtime.config.baseUrl + route, {
      headers: { Authorization: 'Bearer ' + runtime.config.token }
    });
  }
  await api('/models', { apiType: 'openai-compatible', baseUrl: model.baseUrl, name: '模拟', models: ['group/test'], isDefault: true });
  const ws = await api('/workspaces', { name: '预算', kind: 'coding', rootPath: dir });
  const session = await api('/sessions', { workspaceId: ws.id, scene: 'coding', title: '任务预算', permissionMode: 'full' });
  const path = '/sessions/' + session.id;
  return { api, raw, path,
    pending: async () => (await until(() => api(path + '/approvals'), rows => rows.length === 1))[0],
    usage: () => api(path + '/usage'),
    resolve: (id, decision, code) => api('/approvals/' + id + '/resolve', { decision }, 'POST', code),
    restart: async () => { await runtime.close(); runtime = await start(); },
  };
}

const config = '/app/agent/config';

test('主对话合并只读子代理用量，完整访问下仍需单次追加，重启保存且新轮独立', async t => {
  const f = await fixture(t, ({ task, toolCount, write }) => {
    if (task === '复核' && !toolCount) writeToolCalls(write, ['spawn_subagent', { role: '复核', task: '检查代码' }]);
    else write({ content: '已完成' }, 'stop');
    return true;
  });
  await f.api(config, { taskTokenLimit: -1 }, 'PATCH', 40001);
  await f.api(config, { taskTimeLimitMinutes: 1.5 }, 'PATCH', 40001);
  await f.api(config, { taskTokenLimit: 2000, taskTimeLimitMinutes: 5 }, 'PATCH');
  await f.api(f.path + '/messages', { content: '复核' });
  const card = await f.pending();
  assert.equal(card.toolName, 'task_budget');
  assert.equal(card.budget, true);
  assert.match(card.commandOrPath.replaceAll(',', ''), /4608/u);
  assert.equal(card.allowSession, false);
  const [paused] = await f.usage();
  assert.equal(paused.waiting, true);
  assert.equal(paused.sources.main.inputTokens, 1280);
  assert.equal(paused.sources.subagent.outputTokens, 24);
  await f.resolve(card.approvalId, 'allow_session', 40001);
  await f.resolve(card.approvalId, 'allow_once');
  await f.resolve(card.approvalId, 'allow_once', 40401);
  const [done] = await until(f.usage, rows => !rows[0].running);
  assert.equal(done.calls, 3);
  assert.equal(done.inputTokens + done.outputTokens, 3912);
  assert.equal(done.tokenLimit, 4608);
  assert.equal(done.partialCalls, 0);
  assert.ok(done.elapsedMs > 0);
  const history = await f.api('/activity/history?range=24h');
  assert.equal(history.issue, 'all');
  const record = history.records.find(item => item.turnId === done.turnId);
  assert.equal(record.status, 'completed');
  assert.equal(record.promptExcerpt, '复核');
  assert.deepEqual(history.counts, { all: 1, completed: 1, failed: 0, interrupted: 0, cancelled: 0 });
  assert.deepEqual(history.summary, {
    total: 1, completed: 1, failed: 0, interrupted: 0, cancelled: 0,
    successRate: 100, measured: 1, calls: done.calls,
    tokens: done.inputTokens + done.outputTokens, partial: false, medianMs: done.elapsedMs,
  });
  assert.equal(history.trend.length, 6);
  assert.equal(history.trend.reduce((sum, point) => sum + point.taskCount, 0), 1);
  assert.equal(history.trend.reduce((sum, point) => sum + point.completed, 0), 1);
  assert.equal(history.trend.reduce((sum, point) => sum + point.tokens, 0),
    done.inputTokens + done.outputTokens);
  assert.deepEqual(record.usage, {
    elapsedMs: done.elapsedMs, calls: done.calls, inputTokens: done.inputTokens,
    outputTokens: done.outputTokens, partialCalls: done.partialCalls,
    timeLimitMs: done.timeLimitMs, tokenLimit: done.tokenLimit,
  });
  const searched = await f.api('/activity/history?range=24h&q=' + encodeURIComponent('复核') + '&status=completed');
  assert.equal(searched.records.length, 1);
  assert.deepEqual(searched.counts, history.counts);
  assert.deepEqual(searched.summary, history.summary);
  const failed = await f.api('/activity/history?range=24h&q=' + encodeURIComponent('复核') + '&status=failed');
  assert.equal(failed.records.length, 0);
  assert.deepEqual(failed.counts, history.counts);
  assert.deepEqual(failed.summary, {
    total: 0, completed: 0, failed: 0, interrupted: 0, cancelled: 0,
    successRate: null, measured: 0, calls: 0, tokens: 0, partial: false, medianMs: null,
  });
  assert.equal(failed.trend.reduce((sum, point) => sum + point.taskCount, 0), 0);
  const network = await f.api('/activity/history?range=24h&q=' + encodeURIComponent('复核')
    + '&status=completed&issue=network');
  assert.equal(network.issue, 'network');
  assert.equal(network.records.length, 0);
  assert.equal(network.counts.all, 0);
  const exported = await f.raw('/activity/history/export?range=24h&q=' + encodeURIComponent('复核') + '&status=completed');
  assert.equal(exported.status, 200);
  assert.match(exported.headers.get('content-type') ?? '', /^text\/csv/u);
  assert.match(exported.headers.get('content-disposition') ?? '', /attachment; filename="creaone-task-history-24h\.csv"/u);
  assert.equal(exported.headers.get('x-creaone-export-records'), '1');
  assert.equal(exported.headers.get('x-creaone-export-truncated'), '0');
  assert.ok(exported.headers.get('x-creaone-export-generated-at'));
  const bytes = new Uint8Array(await exported.arrayBuffer());
  assert.deepEqual([...bytes.slice(0, 3)], [0xef, 0xbb, 0xbf]);
  const csv = new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes);
  assert.equal(csv.startsWith('\uFEFF"结束时间"'), true);
  assert.equal(csv.trimEnd().split('\r\n').length, 2);
  assert.match(csv, /复核/u);
  await f.api('/activity/history?range=bad', undefined, 'GET', 40001);
  await f.api('/activity/history/export?range=bad', undefined, 'GET', 40001);
  await f.api('/activity/history?range=24h&before=not-a-cursor', undefined, 'GET', 40001);
  await f.api('/activity/history?range=24h&status=running', undefined, 'GET', 40001);
  await f.api('/activity/history?range=24h&issue=unknown', undefined, 'GET', 40001);
  await f.api('/activity/history/export?range=24h&status=running', undefined, 'GET', 40001);
  await f.api('/activity/history/export?range=24h&issue=unknown', undefined, 'GET', 40001);
  await f.api('/activity/history?range=24h&q=' + 'x'.repeat(81), undefined, 'GET', 40001);
  await f.api('/activity/history/export?range=24h&q=' + 'x'.repeat(81), undefined, 'GET', 40001);
  await f.restart();
  assert.deepEqual(await f.usage(), [done]);
  assert.equal((await f.api(config)).taskTimeLimitMinutes, 5);
  await f.api(f.path + '/messages', { content: '下一轮' });
  const all = await until(f.usage, rows => rows.length === 2 && rows.every(r => !r.running));
  assert.equal(all.find(r => r.turnId !== done.turnId).tokenLimit, 2000);
});

test('拒绝追加立即停止主轮，队列保留暂停且不再请求模型', async t => {
  let calls = 0;
  const f = await fixture(t, ({ write }) => {
    calls++;
    writeToolCalls(write, ['list_dir', { path: '.' }]);
    return true;
  });
  await f.api(config, { taskTokenLimit: 1304 }, 'PATCH');
  await f.api(f.path + '/messages', { content: '连续检查' });
  const card = await f.pending();
  await f.api(f.path + '/queue', { content: '保持排队' });
  await f.resolve(card.approvalId, 'reject');
  await until(f.usage, rows => !rows[0].running);
  assert.equal((await f.api('/activity'))[0].status, 'cancelled');
  assert.ok((await f.api(f.path + '/queue')).paused);
  assert.equal(calls, 1);
});

test('编排 Worker 多步及审测返工共享额度，拒绝后不会自动重试', async t => {
  let calls = 0;
  const f = await fixture(t, ({ write, toolCount }) => {
    calls++;
    if (!toolCount) writeToolCalls(write, ['list_dir', { path: '.' }]);
    else write({ content: '缺少审测结果，需要重试' }, 'stop');
    return true;
  });
  await f.api('/orchestration/profile', { presetId: 'creaone-native-only' }, 'PATCH');
  await f.api(config, { taskTokenLimit: 1304 }, 'PATCH');
  await f.api(f.path + '/workflows', { prompt: '检查变更', mode: 'review_only' });
  const first = await f.pending();
  assert.equal(calls, 1);
  await f.api(config, { taskTokenLimit: 0 }, 'PATCH');
  await f.resolve(first.approvalId, 'allow_once');
  const second = await f.pending();
  assert.equal(calls, 2);
  assert.match(second.commandOrPath.replaceAll(',', ''), /3912/u);
  await f.resolve(second.approvalId, 'reject');
  await until(() => f.api(f.path + '/workflows'), rows => rows[0].status === 'cancelled');
  const [u] = await f.usage();
  assert.equal(calls, 2);
  assert.equal(u.sources.worker.calls, 2);
  assert.equal(u.inputTokens, 2560);
});

test('并发任务耗时取时间并集，预算等待不计时，共享一次确认，缺失用量显式标记', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'budget-clock-'));
  const store = new Store(dir);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const sessionId = store.createSession({ workspaceId: store.workspaces()[0].id }).id;
  store.patchAgentConfig({ taskTimeLimitMinutes: 1 });
  const scope = { sessionId, turnId: 'test' };
  const grant = Promise.withResolvers();
  let now = 0, approvals = 0;
  t.mock.method(performance, 'now', () => now);
  const signal = new AbortController().signal;
  const budgets = new TaskBudgets({ store, gate: { wait: () => { approvals++; return grant.promise; } },
    publish() {}, stop() { assert.fail(); } });
  await budgets.track(scope, signal, false, async () => {
    now = 10_000;
    await budgets.track(scope, signal, false, async () => {
      now = 61_000;
      const a = budgets.before(scope, 'main', signal);
      const b = budgets.before(scope, 'worker', signal);
      now = 131_000;
      grant.resolve(true);
      await Promise.all([a, b]);
      budgets.record(scope, 'worker', { outputTokens: 15 });
      now = 132_000;
    });
  });
  const [usage] = budgets.list(sessionId);
  assert.equal(usage.elapsedMs, 62_000);
  assert.equal(usage.partialCalls, 2);
  assert.equal(usage.outputTokens, 15);
  assert.equal(approvals, 1);
});
