import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createKeychain } from '../electron/keychain.ts';
import { OrchestratorEngine } from '../src/runtime/orchestrator.ts';
import { handleActivityWorkspaceRoutes } from '../src/runtime/routes/activity-workspace-routes.ts';
import { startRuntime } from './runtime-test-support.mjs';
import { TaskUsageTracker } from '../src/runtime/task-usage.ts';
import { DatabaseWriter } from '../src/storage/database-writer.ts';
import { Store } from '../src/storage/db.ts';
import { startFakeModel, writeToolCalls } from './fixtures/fake-model.mjs';

async function until(read, check, attempts = 300) {
  let data;
  for (let i = 0; i < attempts; i++) {
    data = await read();
    if (check(data)) return data;
    await delay(20);
  }
  assert.fail('状态超时 ' + JSON.stringify(data).slice(0, 400));
}

async function fixture(t, respond, prepare) {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-usage-')));
  const data = join(dir, 'data');
  if (prepare) {
    const store = new Store(data);
    try { prepare(store); } finally { store.close(); }
  }
  const model = await startFakeModel({ respond });
  const start = () => startRuntime({ host: createKeychain(), home: data, islandBridgePath: null, externalHarnesses: [] });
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
  const ws = await api('/workspaces', { name: '用量', kind: 'coding', rootPath: dir });
  const session = await api('/sessions', { workspaceId: ws.id, scene: 'coding', title: '任务用量', permissionMode: 'full' });
  const path = '/sessions/' + session.id;
  return { api, raw, path,
    usage: () => api(path + '/usage'),
    restart: async () => { await runtime.close(); runtime = await start(); },
  };
}

const config = '/app/agent/config';

test('任务历史与 CSV 导出在读取前等待用量写入 Worker 落盘', async t => {
  const events = [];
  const writer = {
    async flush() {
      events.push('flush-start');
      await delay(25);
      events.push('flush-end');
    },
  };
  const store = {
    taskHistory() {
      events.push('history');
      return {
        range: '24h', from: '', generatedAt: '', query: '', status: 'all', issue: 'all',
        counts: { all: 0, completed: 0, failed: 0, interrupted: 0, cancelled: 0 },
        summary: {
          total: 0, completed: 0, failed: 0, interrupted: 0, cancelled: 0,
          successRate: null, measured: 0, calls: 0, tokens: 0, partial: false, medianMs: null,
        },
        trend: [], records: [], truncated: false,
      };
    },
    taskHistoryCsv() {
      events.push('export');
      return { records: 0, truncated: false, generatedAt: '2026-01-01T00:00:00.000Z', csv: 'ok' };
    },
  };
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const parts = url.pathname.replace(/^\/api\/v1\//u, '').split('/');
    void handleActivityWorkspaceRoutes({
      req, res, url, method: req.method, resource: parts[0], id: parts[1],
      action: parts[2], nested: parts[3], count: parts.length,
      store, writer, taskUsage: {},
    }).catch(error => {
      res.statusCode = 500;
      res.end(String(error));
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}/api/v1/activity/history`;

  assert.equal((await fetch(`${base}?range=24h`)).status, 200);
  assert.deepEqual(events.splice(0), ['flush-start', 'flush-end', 'history']);
  const exported = await fetch(`${base}/export?range=24h`);
  assert.equal(exported.status, 200);
  assert.equal(await exported.text(), 'ok');
  assert.deepEqual(events, ['flush-start', 'flush-end', 'export']);
});

test('主对话合并只读子代理用量，历史与导出保持同一份任务统计', async t => {
  const f = await fixture(t, ({ task, toolCount, write }) => {
    if (task === '复核' && !toolCount) writeToolCalls(write, ['spawn_subagent', { role: '复核', task: '检查代码' }]);
    else write({ content: '已完成' }, 'stop');
    return true;
  });
  await f.api(f.path + '/messages', { content: '复核' });
  const [done] = await until(f.usage, rows => rows.length === 1 && !rows[0].running);
  assert.equal(done.calls, 3);
  assert.equal(done.sources.main.inputTokens, 2560);
  assert.equal(done.sources.subagent.inputTokens, 1280);
  assert.equal(done.sources.subagent.outputTokens, 24);
  assert.equal(done.inputTokens + done.outputTokens, 3912);
  assert.equal(done.tokenLimit, 0);
  assert.equal(done.timeLimitMs, 0);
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
    timeLimitMs: 0, tokenLimit: 0,
    costSummary: {
      byCurrency: {},
      unknownRequests: done.calls,
      partialRequests: 0,
      hasEstimated: false,
      hasSubscriptionReference: false,
      status: 'unknown',
    },
    costStatus: 'unknown',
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
  assert.deepEqual(await f.api(config), { defaultPermissionMode: 'standard', defaultHarnessId: '', backgroundSummaryEnabled: false, fastshAccelerationEnabled: true, taskStateRecoveryEnabled: false });
  await f.api(f.path + '/messages', { content: '下一轮' });
  const all = await until(f.usage, rows => rows.length === 2 && rows.every(row => !row.running));
  assert.ok(all.every(row => row.tokenLimit === 0 && row.timeLimitMs === 0));
});

test('旧版本保存的预算和步数限制被忽略，长链路任务继续执行且不触发审批', async t => {
  const f = await fixture(t, ({ task, toolCount, write }) => {
    if (task === '旧限制回归') {
      if (toolCount < 8) writeToolCalls(write, ['list_dir', { path: '.' }]);
      else write({ content: '长链路完成' }, 'stop');
    } else write({ content: '已完成' }, 'stop');
    return true;
  }, store => {
    store.run("INSERT INTO app_settings(key,value_json) VALUES('agent_config',?) ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json",
      JSON.stringify({
        taskTokenLimit: 1,
        taskTimeLimitMinutes: 1,
        maxModelSteps: 8,
        defaultPermissionMode: 'standard',
      }));
  });
  assert.deepEqual(await f.api(config), { defaultPermissionMode: 'standard', defaultHarnessId: '', backgroundSummaryEnabled: false, fastshAccelerationEnabled: true, taskStateRecoveryEnabled: false });
  await f.api(f.path + '/messages', { content: '旧限制回归' });
  const [done] = await until(f.usage, rows => rows.length === 1 && !rows[0].running);
  assert.equal(done.calls, 9);
  assert.equal(done.tokenLimit, 0);
  assert.equal(done.timeLimitMs, 0);
  assert.deepEqual(await f.api(f.path + '/approvals'), []);
  const history = await f.api('/activity/history?range=24h');
  assert.equal(history.records.find(item => item.turnId === done.turnId).status, 'completed');
});

test('编排 Worker 的模型调用计入同一任务的用量记录', { timeout: 20_000 }, async t => {
  const review = '审测结果\n```json\n' + JSON.stringify({ passed: true, summary: '审测通过', issues: [] }) + '\n```';
  const f = await fixture(t, ({ task, write }) => {
    write({ content: String(task).startsWith('[reviewing/') ? review : '已完成' }, 'stop');
    return true;
  });
  await f.api('/orchestration/profile', { presetId: 'creaone-native-only' }, 'PATCH');
  const started = await f.api(f.path + '/workflows', { prompt: '检查变更', mode: 'review_only' });
  await until(async () => (await f.api(f.path + '/workflows')).find(run => run.id === started.id),
    run => run && ['completed', 'halted', 'failed', 'cancelled'].includes(run.status), 800);
  const rows = await until(f.usage, list => list.find(row => row.turnId === started.turnId && !row.running));
  const usage = rows.find(row => row.turnId === started.turnId);
  assert.ok(usage.sources.worker.calls >= 1);
  assert.equal(usage.inputTokens, usage.sources.worker.inputTokens);
  assert.equal(usage.outputTokens, usage.sources.worker.outputTokens);
});

test('外部 Worker 的累计 Token 只结算一次，并发、中途失败和无上报分别保留完整性', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'creaone-external-worker-usage-'));
  const store = new Store(dir);
  const usage = new TaskUsageTracker({ store, publish() {} });
  store.saveHarnessConfig('codex', { executablePath: process.execPath });
  const engine = new OrchestratorEngine({
    store, home: dir, usage, publish: () => {}, isMasterActive: () => true,
    registry: { get: () => ({
      id: 'codex', name: 'Codex', capabilities: { canBeMaster: true },
      async run(request, callbacks) {
        const prompt = String(request.input.content);
        if (prompt.includes('累计完成')) {
          callbacks.usage?.({ inputTokens: 60, outputTokens: 10 });
          callbacks.usage?.({ inputTokens: 120, outputTokens: 30 });
          return;
        }
        if (prompt.includes('中途失败')) {
          callbacks.usage?.({ inputTokens: 40, outputTokens: 5 });
          throw new Error('模型中途失败');
        }
      },
    }) },
  });
  t.after(async () => { await engine.close(); store.close(); rmSync(dir, { recursive: true, force: true }); });
  const sessionId = store.createSession({ workspaceId: store.workspaces()[0].id }).id;
  const context = { sessionId, turnId: 'external-workers', masterHarness: 'codex', depth: 0 };
  const tasks = ['累计完成甲', '累计完成乙', '中途失败', '完全未上报'].map(taskPrompt =>
    engine.dispatchTask(context, { workerHarness: 'codex', role: taskPrompt, taskPrompt }));
  await engine.waitTasks(context, { taskIds: tasks.map(task => task.id), timeoutMs: 5000 });
  const [record] = usage.list(sessionId, [context.turnId]);
  assert.equal(record.calls, 4);
  assert.equal(record.inputTokens, 280);
  assert.equal(record.outputTokens, 65);
  assert.equal(record.partialCalls, 1);
  assert.equal(record.sources.worker.calls, 4);
  assert.equal(record.sources.worker.inputTokens, 280);
  assert.equal(record.sources.worker.outputTokens, 65);
  assert.equal(record.sources.worker.partialCalls, 1);
});

test('并发执行共享同一任务时钟，缺失用量显式标记为部分统计', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'usage-clock-'));
  const store = new Store(dir);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const sessionId = store.createSession({ workspaceId: store.workspaces()[0].id }).id;
  const scope = { sessionId, turnId: 'test' };
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  const tracker = new TaskUsageTracker({ store, publish() {} });
  await tracker.track(scope, false, async () => {
    now = 10_000;
    await tracker.track(scope, false, async () => {
      now = 61_000;
      assert.equal(tracker.activeElapsed(sessionId, 'test'), 61_000);
      tracker.before(scope, 'main');
      tracker.before(scope, 'worker');
      now = 131_000;
      tracker.record(scope, 'worker', { outputTokens: 15 });
      now = 132_000;
    });
  });
  const [usage] = tracker.list(sessionId);
  assert.equal(usage.elapsedMs, 132_000);
  assert.equal(usage.calls, 2);
  assert.equal(usage.partialCalls, 2);
  assert.equal(usage.outputTokens, 15);
  assert.equal(usage.tokenLimit, 0);
  assert.equal(usage.timeLimitMs, 0);
});

test('停止请求冻结执行耗时，等底层任务真正退出后才结束状态', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'usage-stopping-'));
  const store = new Store(dir);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const sessionId = store.createSession({ workspaceId: store.workspaces()[0].id }).id;
  const scope = { sessionId, turnId: 'stopping-test' };
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  const tracker = new TaskUsageTracker({ store, publish() {} });
  const finish = Promise.withResolvers();
  const running = tracker.track(scope, false, async () => {
    await finish.promise;
  });

  now = 5_000;
  tracker.markStopping(sessionId, scope.turnId);
  assert.deepEqual(
    tracker.list(sessionId).map(({ running, stopping, elapsedMs }) => ({ running, stopping, elapsedMs })),
    [{ running: true, stopping: true, elapsedMs: 5_000 }],
  );
  now = 9_000;
  assert.equal(tracker.activeElapsed(sessionId, scope.turnId), 5_000);
  assert.equal(tracker.list(sessionId)[0].elapsedMs, 5_000);

  finish.resolve();
  await running;
  now = 12_000;
  const [finished] = tracker.list(sessionId);
  assert.equal(finished.running, false);
  assert.equal(finished.stopping, false);
  assert.equal(finished.elapsedMs, 5_000);
});

test('停止遥测写入或发布失败不会阻断取消与最终收尾', async t => {
  for (const failure of ['write', 'publish']) {
    const dir = mkdtempSync(join(tmpdir(), `usage-stop-${failure}-`));
    const store = new Store(dir);
    t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
    const sessionId = store.createSession({ workspaceId: store.workspaces()[0].id }).id;
    const scope = { sessionId, turnId: `stop-${failure}` };
    let failWrites = false;
    const originalRun = store.run.bind(store);
    t.mock.method(store, 'run', (sql, ...args) => {
      if (failWrites && sql.includes('INSERT INTO task_usage')) throw new Error('模拟统计落库失败');
      return originalRun(sql, ...args);
    });
    const tracker = new TaskUsageTracker({
      store,
      publish() {
        if (failure === 'publish' && failWrites) throw new Error('模拟统计事件发布失败');
      },
    });
    const gate = Promise.withResolvers();
    const running = tracker.track(scope, false, async () => {
      await gate.promise;
    });
    failWrites = true;
    assert.doesNotThrow(() => tracker.markStopping(sessionId, scope.turnId));
    gate.resolve();
    await running;
    if (failure === 'write') {
      // 即使首次落库失败且数据库里完全没有记录，读取仍应展示冻结后的内存终态。
      store.run('DELETE FROM task_usage WHERE session_id=? AND turn_id=?', sessionId, scope.turnId);
    }
    assert.equal(tracker.list(sessionId)[0].running, false);
    assert.equal(tracker.list(sessionId)[0].stopping, false);
    failWrites = false;
    assert.equal(tracker.list(sessionId)[0].running, false);
    const persisted = store.get('SELECT usage_json AS json FROM task_usage WHERE session_id=? AND turn_id=?',
      sessionId, scope.turnId);
    assert.equal(JSON.parse(persisted.json).running, false);
  }
});

test('1.5 秒外部写锁期间 TaskUsageTracker 异步落库不阻塞主进程且释放后终态完整保存', { timeout: 20_000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'usage-writer-lock-'));
  const store = new Store(dir);
  const locker = new DatabaseSync(join(dir, 'creaone.sqlite'));
  const writer = new DatabaseWriter(dir, { busyTimeoutMs: 50, maxWaitMs: 10_000 });
  t.after(async () => {
    await writer.close().catch(() => {});
    try { locker.close(); } catch { /* 已关闭 */ }
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const sessionId = store.createSession({ workspaceId: store.workspaces()[0].id }).id;
  const scope = { sessionId, turnId: 'usage-lock-turn' };
  const published = [];
  const tracker = new TaskUsageTracker({ store, writer, publish: (_type, data) => published.push(structuredClone(data)) });

  let maxLagMs = 0;
  let ticksBeforeRelease = 0;
  let lastTick = performance.now();
  const monitor = setInterval(() => {
    const now = performance.now();
    const lag = now - lastTick - 20;
    if (lag > maxLagMs) maxLagMs = lag;
    lastTick = now;
    ticksBeforeRelease++;
  }, 20);

  locker.exec('BEGIN EXCLUSIVE');
  locker.prepare("INSERT INTO app_settings(key, value_json) VALUES('usage_lock', '1')").run();

  const running = tracker.track(scope, true, async () => {
    tracker.record(scope, 'external', { inputTokens: 120, outputTokens: 45 });
    tracker.markStopping(sessionId, scope.turnId);
    await delay(100);
  });

  // 立即从内存读取，必须已反映 stopping 与 token 累计
  const memSnapshot = tracker.list(sessionId).find(item => item.turnId === scope.turnId);
  assert.ok(memSnapshot);
  assert.equal(memSnapshot.stopping, true);
  assert.equal(memSnapshot.inputTokens, 120);
  assert.equal(memSnapshot.outputTokens, 45);

  await delay(1500);
  const observedTicksBeforeRelease = ticksBeforeRelease;
  locker.exec('COMMIT');
  await running;
  await writer.flush(sessionId, { throwOnError: true });
  clearInterval(monitor);

  assert.ok(observedTicksBeforeRelease >= 2, '外部写锁释放前主进程应持续响应定时任务');
  assert.ok(maxLagMs < 1000, `主进程事件循环最大停顿应 < 1000ms，实测 ${maxLagMs.toFixed(1)}ms`);
  console.log(`TASK_USAGE_LOCK_BENCH: maxLagMs=${maxLagMs.toFixed(1)}`);

  const row = store.get('SELECT usage_json AS json FROM task_usage WHERE session_id=? AND turn_id=?', sessionId, scope.turnId);
  assert.ok(row, '锁释放后 task_usage 必须落盘');
  const persisted = JSON.parse(row.json);
  assert.equal(persisted.running, false);
  assert.equal(persisted.stopping, false);
  assert.equal(persisted.inputTokens, 120);
  assert.equal(persisted.outputTokens, 45);
  assert.ok(published.some(item => item.stopping === true));
  assert.equal(published.at(-1).running, false);
});

test('saveTaskUsage 带 revision 守卫，低版本旧快照不得覆盖已保存的停止/完成终态', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'usage-revision-guard-'));
  const store = new Store(dir);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const sessionId = store.createSession({ workspaceId: store.workspaces()[0].id }).id;
  const turnId = 'rev-guard-turn';
  const base = {
    sessionId, turnId, calls: 1, inputTokens: 100, outputTokens: 50, partialCalls: 0,
    sources: {}, elapsedMs: 1200, waiting: false, tokenIncrement: 0, timeIncrementMs: 0,
    tokenLimit: 0, timeLimitMs: 0,
  };

  store.saveTaskUsage({ ...base, running: false, stopping: false, revision: 5 });
  // 迟到的旧快照（revision: 3, running: true）必须被忽略
  store.saveTaskUsage({ ...base, running: true, stopping: true, revision: 3, elapsedMs: 300 });
  const afterStale = JSON.parse(
    store.get('SELECT usage_json AS json FROM task_usage WHERE session_id=? AND turn_id=?', sessionId, turnId).json,
  );
  assert.equal(afterStale.revision, 5);
  assert.equal(afterStale.running, false);
  assert.equal(afterStale.stopping, false);
  assert.equal(afterStale.elapsedMs, 1200);

  // 更高版本快照（revision: 6）可以正常更新
  store.saveTaskUsage({ ...base, running: false, stopping: false, revision: 6, elapsedMs: 1500 });
  const afterNewer = JSON.parse(
    store.get('SELECT usage_json AS json FROM task_usage WHERE session_id=? AND turn_id=?', sessionId, turnId).json,
  );
  assert.equal(afterNewer.revision, 6);
  assert.equal(afterNewer.elapsedMs, 1500);
});
