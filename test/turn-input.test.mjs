import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createServer } from 'node:http';
import { createKeychain } from '../electron/keychain.ts';
import { MessageQueues } from '../src/runtime/message-queue.ts';
import { Models } from '../src/runtime/models.ts';
import { startLocalModelRelay } from '../src/runtime/local-model-relay.ts';
import { startRuntime } from './runtime-test-support.mjs';
import { SharedModelRouter } from '../src/runtime/shared-model-router.ts';
import { SessionRouter } from '../src/runtime/harnesses/session-router.ts';
import { TurnInputCoordinator } from '../src/runtime/turn-input.ts';
import { ApiError } from '../src/shared/errors.ts';
import { Store } from '../src/storage/db.ts';
import { TurnInputOperations } from '../src/storage/turn-input-operations.ts';
import { startFakeModel } from './fixtures/fake-model.mjs';

/** 轮询到检查返回真值为止，并返回该值；超时视为失败。 */
async function until(check, message = '等待状态超时') {
  for (let i = 0; i < 400; i++) {
    const value = await check();
    if (value) return value;
    await delay(25);
  }
  assert.fail(message);
}

/** 真实运行时与模拟模型：「长任务」的模型请求一直挂起，直到用例放行或运行时中止。 */
async function runtimeFixture(t) {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-turn-input-')));
  const rootPath = join(dir, 'work');
  mkdirSync(rootPath);
  const seen = [];
  const hold = Promise.withResolvers();
  const model = await startFakeModel({ async respond({ task, write, res }) {
    seen.push(task);
    if (task === '长任务') {
      await hold.promise;
      if (res.destroyed) return 'hold';
    }
    write({ content: '已完成' }, 'stop');
    return true;
  } });
  const home = join(dir, 'data');
  const start = () => startRuntime({ home, host: createKeychain(), islandBridgePath: null, externalHarnesses: [] });
  let runtime = await start();
  t.after(async () => {
    hold.resolve();
    await runtime.close();
    await model.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const raw = async (path, body, method = body ? 'POST' : 'GET') => {
    const { baseUrl, token } = runtime.config;
    const res = await fetch(baseUrl + path, { method, headers: { Authorization: 'Bearer ' + token,
      'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    return res.json();
  };
  const api = async (path, body, method, expected = 0) => {
    const json = await raw(path, body, method);
    assert.equal(json.code, expected, path + ' ' + json.message);
    return json.data;
  };
  await api('/models', { apiType: 'openai-compatible', baseUrl: model.baseUrl, name: '模拟', models: ['group/test'], isDefault: true });
  const workspace = await api('/workspaces', { name: '测试', kind: 'coding', rootPath });
  const path = '/sessions/' + (await api('/sessions', { workspaceId: workspace.id, scene: 'coding', title: '执行中改方向' })).id;
  return {
    api, raw, path, seen, home,
    events: async () => (await api(path + '/events')).filter(event => event.type === 'user_message').map(event => event.payload.content),
    snapshot: () => api(path + '/turn-input'),
    operation: requestId => api(path + '/turn-input/operations/' + requestId),
    resolve: (requestId, revision, action, code) =>
      api(path + '/turn-input/operations/' + requestId + '/resolve', { revision, action }, 'POST', code),
    startHeld: async () => {
      const { turnId } = await api(path + '/messages', { content: '长任务' });
      await until(() => seen.includes('长任务'));
      return turnId;
    },
    stopAndSend: (requestId, content, expectedTurnId, expectedQueueRevision, input = {}) =>
      raw(path + '/turn-input', { requestId, expectedTurnId, expectedQueueRevision, input: { content, ...input } }),
    stop: () => runtime.close(),
    start: async () => { runtime = await start(); },
    restart: async () => { await runtime.close(); runtime = await start(); },
  };
}

test('停止当前轮并发送只执行一次，旧队列的顺序、正文与暂停状态保持不变', async t => {
  const f = await runtimeFixture(t);
  const turnId = await f.startHeld();
  await f.api(f.path + '/queue', { content: '补测试' });
  await f.api(f.path + '/queue', { content: '更新文档' });
  const queued = await f.api(f.path + '/queue/workflows', { prompt: '整理接口文档', mode: 'review_only' });
  assert.equal(queued.items.length, 3);
  assert.equal(queued.paused, null);
  const before = await f.snapshot();
  assert.equal(before.turn.turnId, turnId);
  assert.equal(before.turn.canStopAndSend, true);
  assert.equal(before.turn.guidance, 'step');
  const operation = await f.api(f.path + '/turn-input', {
    requestId: 'req-once', expectedTurnId: turnId, expectedQueueRevision: before.queueRevision, input: { content: '改用本地缓存' },
  });
  assert.equal(operation.kind, 'stop_and_send');
  // 停止请求返回时，旧轮可能已经收尾并启动了新轮，也可能仍在等待。
  assert.ok(['settling', 'starting', 'committed'].includes(operation.state), operation.state);
  await until(async () => (await f.operation('req-once')).state === 'committed');
  const committed = await f.operation('req-once');
  assert.ok(committed.newTurnId && committed.newTurnId !== turnId);
  assert.equal(committed.content, undefined);
  await until(async () => (await f.api(f.path + '/events'))
    .some(event => event.type === 'turn_completed' && event.payload.turnId === committed.newTurnId));
  await delay(120);
  assert.deepEqual(f.seen, ['长任务', '改用本地缓存']);
  assert.deepEqual(await f.events(), ['长任务', '改用本地缓存']);
  const queue = await f.api(f.path + '/queue');
  assert.deepEqual(queue.items.map(item => item.kind === 'workflow' ? '编排：' + item.workflow.prompt : item.input.content),
    ['补测试', '更新文档', '编排：整理接口文档']);
  assert.match(queue.paused, /停止当前轮并发送/u);
  // 超时重试命中原记录：不再停止、不再发送，版本不变。
  const again = await f.api(f.path + '/turn-input', {
    requestId: 'req-once', expectedTurnId: turnId, expectedQueueRevision: before.queueRevision, input: { content: '改用本地缓存' },
  });
  assert.equal(again.state, 'committed');
  assert.equal(again.revision, committed.revision);
  assert.deepEqual(await f.events(), ['长任务', '改用本地缓存']);
  // 旧队列必须手动继续，顺序与正文不变。编排项在启动前移除，用例不依赖编排环境。
  await f.api(f.path + '/queue', { revision: queue.revision, op: 'remove', id: queue.items[2].id }, 'PATCH');
  await f.api(f.path + '/queue', { revision: (await f.api(f.path + '/queue')).revision, op: 'resume' }, 'PATCH');
  await until(() => f.seen.length === 4);
  assert.deepEqual(f.seen, ['长任务', '改用本地缓存', '补测试', '更新文档']);
});

test('两个窗口同时登记只产生一条优先操作和一个新用户消息', async t => {
  const f = await runtimeFixture(t);
  const turnId = await f.startHeld();
  const { queueRevision } = await f.snapshot();
  const body = requestId => ({ requestId, expectedTurnId: turnId, expectedQueueRevision: queueRevision,
    input: { content: '窗口 ' + requestId } });
  const results = await Promise.all([f.raw(f.path + '/turn-input', body('req-a')), f.raw(f.path + '/turn-input', body('req-b'))]);
  const accepted = results.filter(result => result.code === 0);
  const rejected = results.filter(result => result.code !== 0);
  assert.equal(accepted.length, 1, JSON.stringify(results));
  assert.equal(rejected.length, 1);
  assert.equal(rejected[0].code, 40901);
  // 落选的窗口不会停止任何轮次：先到的还在处理时提示先查看它的进度；
  // 先到的已经发送完毕、原轮次已不在时提示轮次已变化。两种情况输入都留在草稿里。
  assert.ok(['OPERATION_ACTIVE', 'TURN_CHANGED'].includes(rejected[0].reason), rejected[0].reason);
  assert.match(rejected[0].message, /输入已保留/u);
  const requestId = accepted[0].data.requestId;
  await until(async () => (await f.operation(requestId)).state === 'committed');
  await delay(150);
  assert.deepEqual(f.seen, ['长任务', '窗口 ' + requestId]);
  assert.deepEqual(await f.events(), ['长任务', '窗口 ' + requestId]);
  // 相同标识、不同内容不能覆盖原记录。
  const conflict = await f.raw(f.path + '/turn-input', { ...body(requestId), input: { content: '改写后的内容' } });
  assert.equal(conflict.code, 40901);
  assert.equal(conflict.reason, 'REQUEST_ID_CONFLICT');
  assert.deepEqual(await f.events(), ['长任务', '窗口 ' + requestId]);
});

test('同一标识的重复提交只登记一次，只停止一次，只发送一条', async t => {
  const f = await runtimeFixture(t);
  const turnId = await f.startHeld();
  const { queueRevision } = await f.snapshot();
  const body = { requestId: 'req-dup', expectedTurnId: turnId, expectedQueueRevision: queueRevision, input: { content: '重复提交' } };
  const results = await Promise.all([f.raw(f.path + '/turn-input', body), f.raw(f.path + '/turn-input', body)]);
  assert.ok(results.every(result => result.code === 0), JSON.stringify(results));
  assert.equal(new Set(results.map(result => result.data.requestId)).size, 1);
  await until(async () => (await f.operation('req-dup')).state === 'committed');
  await delay(150);
  assert.deepEqual(await f.events(), ['长任务', '重复提交']);
  const snapshot = await f.snapshot();
  assert.deepEqual(snapshot.operations.map(operation => operation.requestId), ['req-dup']);
});

test('目标轮次或队列版本不匹配、输入不是纯文本时不停止任何轮次，也不留下操作', async t => {
  const f = await runtimeFixture(t);
  const turnId = await f.startHeld();
  const { queueRevision } = await f.snapshot();
  const cases = [
    [{ requestId: 'req-turn', expectedTurnId: 'turn-stale', expectedQueueRevision: queueRevision,
      input: { content: '改方向' } }, 'TURN_CHANGED'],
    [{ requestId: 'req-queue', expectedTurnId: turnId, expectedQueueRevision: queueRevision + 1,
      input: { content: '改方向' } }, 'QUEUE_CHANGED'],
    [{ requestId: 'req-file', expectedTurnId: turnId, expectedQueueRevision: queueRevision,
      input: { content: '改方向', attachments: [{ kind: 'file', path: 'README.md' }] } }, 'UNSUPPORTED_INPUT'],
    [{ requestId: 'req-skill', expectedTurnId: turnId, expectedQueueRevision: queueRevision,
      input: { content: '改方向', skillIds: ['skill'] } }, 'UNSUPPORTED_INPUT'],
    [{ requestId: 'req-blank', expectedTurnId: turnId, expectedQueueRevision: queueRevision,
      input: { content: '   ' } }, 'UNSUPPORTED_INPUT'],
  ];
  for (const [body, reason] of cases) {
    const result = await f.raw(f.path + '/turn-input', body);
    assert.equal(result.code, reason === 'UNSUPPORTED_INPUT' ? 40001 : 40901, JSON.stringify(result));
    assert.equal(result.reason, reason);
  }
  assert.deepEqual((await f.snapshot()).operations, []);
  assert.equal((await f.snapshot()).turn.turnId, turnId);
  // 轮次自然结束后，迟到的请求不会登记，也不会停止后来启动的轮次。
  await f.api(f.path + '/abort', { turnId });
  await until(async () => (await f.api(f.path + '/events')).some(event => event.type === 'turn_completed'));
  const late = await f.raw(f.path + '/turn-input', {
    requestId: 'req-late', expectedTurnId: turnId, expectedQueueRevision: queueRevision, input: { content: '迟到' },
  });
  assert.equal(late.code, 40901);
  assert.equal(late.reason, 'TURN_CHANGED');
  assert.deepEqual((await f.snapshot()).operations, []);
  assert.deepEqual(await f.events(), ['长任务']);
});

test('提交后重启：已提交记录保留新轮标识，不重复发送，旧队列仍暂停', async t => {
  const f = await runtimeFixture(t);
  const turnId = await f.startHeld();
  await f.api(f.path + '/queue', { content: '补测试' });
  const { queueRevision } = await f.snapshot();
  await f.api(f.path + '/turn-input', {
    requestId: 'req-restart', expectedTurnId: turnId, expectedQueueRevision: queueRevision, input: { content: '重启前已发送' },
  });
  const committed = await until(async () => {
    const operation = await f.operation('req-restart');
    return operation.state === 'committed' && operation;
  });
  await until(async () => (await f.api(f.path + '/events'))
    .some(event => event.type === 'turn_completed' && event.payload.turnId === committed.newTurnId));
  await f.restart();
  assert.deepEqual(await f.events(), ['长任务', '重启前已发送']);
  const after = await f.operation('req-restart');
  assert.equal(after.state, 'committed');
  assert.equal(after.newTurnId, committed.newTurnId);
  const queue = await f.api(f.path + '/queue');
  assert.deepEqual(queue.items.map(item => item.input.content), ['补测试']);
  assert.match(queue.paused, /停止当前轮并发送/u);
});

test('提交前重启：未提交的操作转为待核对，不自动补发，核对后可重试或撤回', async t => {
  const f = await runtimeFixture(t);
  await f.api(f.path + '/messages', { content: '第一轮' });
  await until(() => f.seen.includes('第一轮'));
  await until(async () => (await f.api(f.path + '/events')).some(event => event.type === 'turn_completed'));
  await f.stop();
  // 运行时关闭期间，按真实表结构补一条停在提交前的操作，模拟登记后、提交前进程退出。
  const store = new Store(f.home);
  try {
    const sessionId = f.path.slice('/sessions/'.length);
    const now = new Date().toISOString();
    new TurnInputOperations(store).insert({
      requestId: 'req-retry', sessionId, kind: 'stop_and_send', targetTurnId: 'turn-lost', state: 'settling', revision: 1,
      input: { content: '重启前的消息' }, payloadHash: 'hash', queueRevision: 0, routeRevision: 'route',
      createdAt: now, updatedAt: now,
    });
  } finally {
    store.close();
  }
  await f.start();
  const snapshot = await f.snapshot();
  assert.equal(snapshot.turn, null);
  assert.deepEqual(snapshot.operations.map(operation => [operation.requestId, operation.state]), [['req-retry', 'blocked']]);
  const [blocked] = snapshot.operations;
  assert.equal(blocked.reasonCode, 'RESTART_INTERRUPTED');
  assert.match(blocked.message, /没有自动发送/u);
  assert.equal(blocked.content, '重启前的消息');
  assert.deepEqual(await f.events(), ['第一轮']);
  // 未了结期间普通直发与继续队列都被挡住，避免插到待核对消息前面。
  const direct = await f.raw(f.path + '/messages', { content: '直接发送' });
  assert.equal(direct.code, 40901);
  assert.equal(direct.reason, 'OPERATION_ACTIVE');
  await f.api(f.path + '/queue', { content: '排队可以' });
  const resume = await f.raw(f.path + '/queue', { revision: (await f.api(f.path + '/queue')).revision, op: 'resume' }, 'PATCH');
  assert.equal(resume.code, 40901);
  assert.equal(resume.reason, 'OPERATION_ACTIVE');
  // 版本过期的处理请求被拒绝，提示先刷新。
  assert.equal(await f.resolve('req-retry', 1, 'cancel', 40901), null);
  // 核对后选择重试：按原内容只发送一次，之后恢复直发与继续队列。
  const retried = await f.resolve('req-retry', blocked.revision, 'retry');
  assert.equal(retried.state, 'settling');
  const committed = await until(async () => {
    const operation = await f.operation('req-retry');
    return operation.state === 'committed' && operation;
  });
  await until(() => f.seen.includes('重启前的消息'));
  await until(async () => (await f.api(f.path + '/events'))
    .some(event => event.type === 'turn_completed' && event.payload.turnId === committed.newTurnId));
  assert.deepEqual(await f.events(), ['第一轮', '重启前的消息']);
  assert.deepEqual((await f.api(f.path + '/queue')).items.map(item => item.input.content), ['排队可以']);
  await f.api(f.path + '/messages', { content: '现在可以直发' });
  await until(() => f.seen.includes('现在可以直发'));
});

test('提交前重启后选择撤回：不发送，原样回到队列末尾等待核对', async t => {
  const f = await runtimeFixture(t);
  await f.api(f.path + '/messages', { content: '第一轮' });
  await until(() => f.seen.includes('第一轮'));
  await until(async () => (await f.api(f.path + '/events')).some(event => event.type === 'turn_completed'));
  await f.stop();
  const store = new Store(f.home);
  try {
    const now = new Date().toISOString();
    new TurnInputOperations(store).insert({
      requestId: 'req-cancel', sessionId: f.path.slice('/sessions/'.length), kind: 'stop_and_send', targetTurnId: 'turn-lost',
      state: 'starting', revision: 1, input: { content: '重启前的消息' }, payloadHash: 'hash', queueRevision: 0,
      routeRevision: 'route', createdAt: now, updatedAt: now,
    });
  } finally {
    store.close();
  }
  await f.start();
  const [blocked] = (await f.snapshot()).operations;
  assert.equal(blocked.state, 'blocked');
  const cancelled = await f.resolve('req-cancel', blocked.revision, 'cancel');
  assert.equal(cancelled.state, 'cancelled');
  assert.equal(cancelled.content, '重启前的消息');
  assert.equal((await f.snapshot()).turn, null);
  assert.deepEqual(await f.events(), ['第一轮']);
  // 撤回后确认结果，记录清除；也可以改为排队后再确认。
  assert.equal((await f.resolve('req-cancel', cancelled.revision, 'acknowledge')).state, 'cancelled');
  await f.api(f.path + '/messages', { content: '直接发送' });
  await until(() => f.seen.includes('直接发送'));
});

test('重启对账覆盖停止、收尾与启动中的记录，其他状态与类型的记录保持不变', t => {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-turn-input-recover-')));
  const store = new Store(join(home, 'data'));
  t.after(() => { store.close(); rmSync(home, { recursive: true, force: true }); });
  const workspace = store.createWorkspace({ name: '项目', kind: 'coding', rootPath: home });
  const operations = new TurnInputOperations(store);
  const now = new Date().toISOString();
  let sequence = 0;
  const seed = (state, kind = 'stop_and_send', updatedAt = now, channel = 'steer') => {
    const session = store.createSession({ workspaceId: workspace.id, scene: 'coding', title: String(++sequence) });
    const record = {
      requestId: 'req-' + sequence, sessionId: session.id, kind, targetTurnId: 'turn-' + sequence, state, revision: 1,
      input: { content: '内容 ' + sequence }, payloadHash: 'hash', queueRevision: 0, routeRevision: 'route',
      channel: kind === 'guidance' ? channel : '', createdAt: now, updatedAt,
    };
    operations.insert(record);
    return record;
  };
  const interrupted = ['stopping', 'settling', 'starting'].map(state => seed(state));
  const untouched = ['blocked', 'committed', 'cancelled', 'requeued'].map(state => seed(state));
  // 引导在重启后无法再观察到送达事件：已登记或已被引擎受理的转为结果未知，不自动重发。
  const guidance = ['pending', 'accepted'].map(state => seed(state, 'guidance'));
  const decided = seed('delivered', 'guidance');
  assert.equal(operations.pendingSteer(guidance[0].sessionId).requestId, guidance[0].requestId);
  assert.equal(operations.recoverInterrupted(), 5);
  for (const { sessionId, requestId } of interrupted) {
    const operation = operations.get(sessionId, requestId);
    assert.equal(operation.state, 'blocked');
    assert.equal(operation.reasonCode, 'RESTART_INTERRUPTED');
    assert.match(operation.message, /没有自动发送/u);
    assert.equal(operation.revision, 2);
    assert.equal(operation.newTurnId, undefined);
  }
  for (const { sessionId, requestId } of guidance) {
    const operation = operations.get(sessionId, requestId);
    assert.equal(operation.state, 'uncertain');
    assert.equal(operation.reasonCode, 'DELIVERY_UNKNOWN');
    assert.match(operation.message, /无法确认/u);
    assert.equal(operation.revision, 2);
    assert.equal(operations.pendingSteer(sessionId), undefined);
  }
  assert.equal(operations.get(decided.sessionId, decided.requestId).revision, 1);
  assert.equal(operations.recoverInterrupted(), 0);
  for (const { sessionId, requestId } of untouched) assert.equal(operations.get(sessionId, requestId).revision, 1);
  // 同一会话最多一条未了结的停止当前轮并发送；待核对期间也算未了结。
  const active = interrupted[0];
  assert.throws(() => operations.insert({ ...seed('settling'), sessionId: active.sessionId }), /UNIQUE/u);
  assert.equal(operations.hasUnresolved([untouched[1].sessionId]), false);
  assert.equal(operations.hasUnresolved([active.sessionId, untouched[1].sessionId]), true);
  assert.equal(operations.pending(active.sessionId).requestId, active.requestId);
  // 未了结的记录不能当作已看到结果而清除。
  assert.equal(operations.acknowledge(active.sessionId, active.requestId, 2), false);
  // 只清理 7 天前的终态记录；未决记录不参与清理。
  const stale = seed('committed', 'stop_and_send', new Date(Date.now() - 8 * 24 * 60 * 60_000).toISOString());
  const staleGuidance = seed('missed', 'guidance', new Date(Date.now() - 8 * 24 * 60 * 60_000).toISOString());
  const staleUncertain = seed('uncertain', 'guidance', new Date(Date.now() - 8 * 24 * 60 * 60_000).toISOString());
  const waitingGuidance = seed('accepted', 'guidance', new Date(Date.now() - 8 * 24 * 60 * 60_000).toISOString());
  // 未送达/待核对的引导未确认时保留原文与提示，不随 7 天过期清理。
  assert.equal(operations.prune(), 1);
  assert.equal(operations.get(stale.sessionId, stale.requestId), undefined);
  for (const record of [staleGuidance, staleUncertain]) {
    assert.ok(operations.get(record.sessionId, record.requestId));
  }
  for (const { sessionId, requestId } of [...interrupted, ...untouched, waitingGuidance]) {
    assert.ok(operations.get(sessionId, requestId));
  }
  // 用户确认后才允许过期清理，且确认不改变终态。
  for (const record of [staleGuidance, staleUncertain]) {
    assert.equal(operations.acknowledge(record.sessionId, record.requestId, 1), true);
  }
  store.run(`UPDATE turn_input_operations SET updated_at=? WHERE session_id IN (?,?)`,
    new Date(Date.now() - 8 * 24 * 60 * 60_000).toISOString(), staleGuidance.sessionId, staleUncertain.sessionId);
  assert.equal(operations.prune(), 2);
  assert.equal(operations.get(staleGuidance.sessionId, staleGuidance.requestId), undefined);
  assert.equal(operations.get(staleUncertain.sessionId, staleUncertain.requestId), undefined);
  // 终态记录在用户确认后只隐藏并清掉正文：请求标识、摘要与终态保留，迟到的同一请求仍能查到结果。
  const settled = untouched[1];
  assert.equal(operations.acknowledge(settled.sessionId, settled.requestId, 2), false);
  assert.equal(operations.acknowledge(settled.sessionId, settled.requestId, 1), true);
  const hidden = operations.get(settled.sessionId, settled.requestId);
  assert.equal(hidden.state, 'committed');
  assert.equal(hidden.payloadHash, 'hash');
  assert.deepEqual(hidden.input, { content: '' });
  assert.equal(hidden.revision, 2);
  assert.ok(hidden.acknowledgedAt);
  assert.deepEqual(operations.list(settled.sessionId), []);
  // 只生效一次：重复确认不命中。
  assert.equal(operations.acknowledge(settled.sessionId, settled.requestId, 2), false);
  assert.equal(operations.acknowledge(decided.sessionId, decided.requestId, 1), true);
  // 引导被引擎拒绝时移除登记，同一请求标识可以重试；只移除仍停在登记状态的记录。
  const rejected = seed('pending', 'guidance');
  assert.equal(operations.forgetPendingGuidance(decided.sessionId, decided.requestId, 2), false);
  assert.equal(operations.forgetPendingGuidance(rejected.sessionId, rejected.requestId, 1), true);
  assert.equal(operations.get(rejected.sessionId, rejected.requestId), undefined);
  // 内置引擎经指令队列注入的引导逐条了结，不占用「同一时间只允许一条」的名额。
  const stepped = seed('accepted', 'guidance', now, 'step');
  assert.equal(operations.pendingSteer(stepped.sessionId), undefined);
  // 引擎事件驱动的了结不要求版本号：仍处于给定来源状态才生效，重复报告不会再次改写。
  assert.equal(operations.settle(stepped.sessionId, stepped.requestId, ['pending'], { state: 'delivered' }), undefined);
  assert.equal(operations.settle(stepped.sessionId, stepped.requestId, ['pending', 'accepted'], { state: 'delivered' }).state, 'delivered');
  assert.equal(operations.settle(stepped.sessionId, stepped.requestId, ['accepted'], { state: 'missed' }), undefined);
  assert.equal(operations.get(stepped.sessionId, stepped.requestId).state, 'delivered');
  // 已确认的记录同样按 7 天清理；清理之后同一请求标识才可以重新登记。
  store.run('UPDATE turn_input_operations SET updated_at=? WHERE session_id=? AND request_id=?',
    new Date(Date.now() - 8 * 24 * 60 * 60_000).toISOString(), settled.sessionId, settled.requestId);
  assert.equal(operations.prune(), 1);
  assert.equal(operations.get(settled.sessionId, settled.requestId), undefined);
});

test('只停止可以带预期轮次，迟到的停止不会波及后来启动的轮次', async t => {
  const f = await runtimeFixture(t);
  const first = await f.startHeld();
  await f.api(f.path + '/abort', { turnId: first });
  await until(async () => (await f.api(f.path + '/events')).some(event => event.type === 'turn_completed'));
  const second = await f.startHeld();
  const late = await f.raw(f.path + '/abort', { turnId: first });
  assert.equal(late.code, 40901);
  assert.equal(late.reason, 'TURN_CHANGED');
  assert.equal((await f.snapshot()).turn.turnId, second);
  // 不带请求体的旧客户端保持可用。
  assert.deepEqual(await f.raw(f.path + '/abort', {}, 'POST'), { code: 0, message: 'ok', data: { aborted: true } });
  await until(async () => (await f.api(f.path + '/events'))
    .some(event => event.type === 'turn_completed' && event.payload.turnId === second));
});

/** 可控桩：直接驱动协调器，覆盖真实运行时里难以稳定复现的时序。 */
function unitFixture(t) {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-turn-input-unit-')));
  const root = join(home, 'work');
  mkdirSync(root);
  const store = new Store(join(home, 'data'));
  t.after(() => { store.close(); rmSync(home, { recursive: true, force: true }); });
  const workspace = store.createWorkspace({ name: '项目', kind: 'coding', rootPath: root });
  const session = store.createSession({ workspaceId: workspace.id, scene: 'coding', title: '时序' });
  const state = {
    turn: undefined, starts: [], aborts: [], events: [], waiting: undefined, busy: undefined,
    endBeforeAbort: false, deferCommit: false, failStart: undefined, accept: undefined, startError: undefined,
    // 停止请求已受理但原轮仍在收尾，用来在原轮未结束时撤回或重试。
    keepTurn: false,
    // 路由身份由桩控制，模拟等待期间执行配置发生变化；真实计算见路由身份用例。
    route: 'route-a',
  };
  // 模拟会话路由：提交回调成功才记为一次启动，与真实实现里整笔事务回滚一致。
  const agent = {
    activeTurnId: () => state.turn?.turnId,
    supportsSteering: () => false, acceptsInstruction: () => false, canSteer: () => false, usesStepSteering: () => false,
    async steer() { throw new Error('unused'); },
    start(id, input, acceptQueued, rejectQueued) {
      if (state.failStart) throw state.failStart;
      const turnId = 'new-' + (state.starts.length + 1);
      const commit = () => {
        try {
          acceptQueued?.(turnId);
          state.starts.push(input.content);
        } catch (error) {
          state.startError = error;
          throw error;
        }
      };
      if (state.deferCommit) state.accept = commit; else commit();
      return { turnId, accepted: true, ready: Promise.resolve() };
    },
  };
  let coordinator;
  const queues = new MessageQueues({
    store, agent, publish: () => {}, hasPending: () => false, acceptsInstruction: () => false,
    checkAvailable: () => {}, isBusy: () => Boolean(state.turn), startWorkflow: async () => {},
    priority: { pending: id => coordinator.hasPending(id), settle: id => { coordinator.advance(id); } },
  });
  const operations = new TurnInputOperations(store);
  coordinator = new TurnInputCoordinator({
    store, operations, queues,
    publish: (type, data) => state.events.push([type, data.state ?? data.revision]),
    activeTurn: () => state.turn,
    async abortTurn(id, turnId) {
      state.aborts.push(turnId);
      if (state.turn?.turnId !== turnId) return false;
      if (state.endBeforeAbort) {
        // 旧轮在停止请求到达前已经自然结束。
        state.turn = undefined;
        return false;
      }
      if (!state.keepTurn) state.turn = undefined;
      return true;
    },
    busyReason: () => state.busy,
    waitingReason: () => state.waiting,
    checkAvailable: () => {},
    routeRevision: () => state.route,
    startTurn: (id, input, accept, reject, expectedRoute) => {
      assert.equal(expectedRoute, state.route, '启动时带上冻结的路由身份');
      return agent.start(id, input, accept, reject);
    },
  });
  const turn = (turnId = 'old') => {
    state.turn = { turnId, harnessId: 'creaone-native', guidance: 'step', guidanceReady: true, stopping: false };
  };
  const request = (content = '改用本地缓存', requestId = 'req-' + state.aborts.length) => ({
    requestId, expectedTurnId: state.turn?.turnId ?? 'old', expectedQueueRevision: queues.get(session.id).revision,
    input: { content },
  });
  const resolve = (requestId, revision, action) => coordinator.resolve(session.id, requestId, { revision, action });
  return {
    state, session: session.id, store, queues, operations, coordinator, agent, turn, request, resolve,
    stopAndSend: input => coordinator.stopAndSend(session.id, input),
    pending: () => operations.pending(session.id),
  };
}

test('撤回先于提交时，迟到的提交回调不生效，也不记为一次启动', async t => {
  const f = unitFixture(t);
  f.turn();
  f.state.deferCommit = true;
  const operation = await f.stopAndSend(f.request());
  assert.equal(operation.state, 'starting');
  const cancelled = f.resolve(operation.requestId, operation.revision, 'cancel');
  assert.equal(cancelled.state, 'cancelled');
  assert.equal(cancelled.content, '改用本地缓存');
  assert.throws(() => f.state.accept(), /操作已变化/u);
  assert.equal(f.pending(), undefined);
  assert.deepEqual(f.state.starts, []);
});

test('旧轮在停止请求到达前自然结束时仍只启动一次，重复的收尾回调不会再次启动', async t => {
  const f = unitFixture(t);
  f.turn('first');
  f.state.endBeforeAbort = true;
  const operation = await f.stopAndSend(f.request('改方向', 'req-natural'));
  assert.equal(operation.state, 'committed');
  assert.deepEqual(f.state.aborts, ['first']);
  assert.deepEqual(f.state.starts, ['改方向']);
  f.coordinator.advance(f.session);
  f.coordinator.advance(f.session);
  assert.deepEqual(f.state.starts, ['改方向']);
  assert.equal(f.pending(), undefined);
});

test('仍在收尾或存在审批时不启动，释放后由后续回调启动一次并广播状态', async t => {
  const f = unitFixture(t);
  f.turn();
  f.state.waiting = '仍有待处理的审批';
  const operation = await f.stopAndSend(f.request());
  assert.equal(operation.state, 'settling');
  assert.equal(f.coordinator.snapshot(f.session).blocking, '仍有待处理的审批');
  assert.deepEqual(f.state.starts, []);
  f.state.turn = undefined;
  f.coordinator.advance(f.session);
  assert.deepEqual(f.state.starts, []);
  f.state.waiting = undefined;
  f.coordinator.advance(f.session);
  assert.deepEqual(f.state.starts, ['改用本地缓存']);
  assert.equal(f.operations.get(f.session, operation.requestId).state, 'committed');
  await delay(0);
  assert.deepEqual(f.state.events.filter(([type]) => type === 'turn_input_changed').map(([, state]) => state),
    ['stopping', 'settling', 'starting', 'committed']);
});

test('同一轮已有操作在等待收尾时，另一个请求不登记、不再次停止，并提示输入已保留', async t => {
  const f = unitFixture(t);
  f.turn();
  f.state.waiting = '仍有待处理的审批';
  await f.stopAndSend(f.request('改用本地缓存', 'req-first'));
  const before = f.queues.get(f.session).revision;
  await assert.rejects(f.stopAndSend(f.request('另一个窗口的内容', 'req-same-turn')),
    error => error.reason === 'OPERATION_ACTIVE' && /输入已保留/u.test(error.message));
  // 针对早已不在的轮次则如实提示轮次已变化，两种情况都不再次停止。
  await assert.rejects(f.stopAndSend({ ...f.request('另一个窗口的内容', 'req-stale-turn'), expectedTurnId: 'turn-stale' }),
    error => error.reason === 'TURN_CHANGED' && /输入已保留/u.test(error.message));
  assert.deepEqual(f.state.aborts, ['old']);
  assert.equal(f.queues.get(f.session).revision, before);
  assert.equal(f.operations.list(f.session).length, 1);
  // 同一标识、同一内容的重试命中原记录，不重复停止。
  const again = await f.stopAndSend(f.request('改用本地缓存', 'req-first'));
  assert.equal(again.state, 'settling');
  assert.deepEqual(f.state.aborts, ['old']);
});

test('等待收尾期间旧队列新增条目时，启动前再次确认队列保持暂停', async t => {
  const f = unitFixture(t);
  f.turn();
  f.state.waiting = '当前轮次仍在收尾';
  const operation = await f.stopAndSend(f.request('改用本地缓存'));
  assert.equal(operation.state, 'settling');
  // 受理时队列为空，没有可暂停的队列；旧轮仍在收尾时其他窗口又排了一条普通消息，此时不会自动暂停。
  f.turn();
  await f.queues.add(f.session, { content: '等待期间排队' });
  assert.equal(f.queues.get(f.session).paused, null);
  f.state.turn = undefined;
  f.state.waiting = undefined;
  f.coordinator.advance(f.session);
  assert.deepEqual(f.state.starts, ['改用本地缓存']);
  const queue = f.queues.get(f.session);
  assert.deepEqual(queue.items.map(item => item.input.content), ['等待期间排队']);
  assert.match(queue.paused, /停止当前轮并发送/u);
});

test('等待期间权限或执行配置变化时转为待核对并保留原文，重试按当前配置继续', async t => {
  const f = unitFixture(t);
  f.turn();
  f.state.waiting = '当前轮次仍在收尾';
  const operation = await f.stopAndSend(f.request());
  f.state.route = 'route-b';
  f.state.turn = undefined;
  f.state.waiting = undefined;
  f.coordinator.advance(f.session);
  const blocked = f.pending();
  assert.equal(blocked.state, 'blocked');
  assert.equal(blocked.reasonCode, 'ROUTE_CHANGED');
  assert.equal(blocked.input.content, '改用本地缓存');
  assert.deepEqual(f.state.starts, []);
  const retried = f.resolve(operation.requestId, blocked.revision, 'retry');
  assert.equal(retried.state, 'settling');
  assert.equal(retried.message, undefined);
  assert.equal(f.operations.get(f.session, operation.requestId).state, 'committed');
  assert.deepEqual(f.state.starts, ['改用本地缓存']);
});

test('启动前检查失败时保留原文与原因，重试成功后只发送一次', async t => {
  const f = unitFixture(t);
  f.turn();
  f.state.failStart = new ApiError(40901, '目标模型上下文不足');
  const operation = await f.stopAndSend(f.request());
  const blocked = f.pending();
  assert.equal(blocked.state, 'blocked');
  assert.equal(blocked.reasonCode, 'START_FAILED');
  assert.equal(blocked.message, '目标模型上下文不足');
  assert.equal(blocked.input.content, '改用本地缓存');
  f.state.failStart = undefined;
  f.resolve(operation.requestId, blocked.revision, 'retry');
  assert.equal(f.operations.get(f.session, operation.requestId).state, 'committed');
  assert.deepEqual(f.state.starts, ['改用本地缓存']);
});

test('编排或协同任务执行中不受理，旧队列已有的暂停原因不会被覆盖', async t => {
  const f = unitFixture(t);
  f.turn();
  await f.queues.add(f.session, { content: '旧消息' });
  f.queues.pause(f.session, '已手动暂停');
  const before = f.queues.get(f.session);
  f.state.busy = '协同任务执行中';
  await assert.rejects(f.stopAndSend(f.request('改方向', 'req-busy')), error => error.reason === 'SETTLEMENT_BLOCKED');
  assert.equal(f.pending(), undefined);
  assert.deepEqual(f.state.aborts, []);
  assert.equal(f.queues.get(f.session).revision, before.revision);
  f.state.busy = undefined;
  const operation = await f.stopAndSend(f.request('改方向', 'req-ok'));
  assert.equal(operation.state, 'committed');
  const queue = f.queues.get(f.session);
  assert.deepEqual(queue.items.map(item => item.input.content), ['旧消息']);
  assert.equal(queue.paused, '已手动暂停');
  assert.deepEqual(f.state.starts, ['改方向']);
});

test('转为排队把原文放到普通队列末尾且不自动启动，确认后隐藏终态记录', async t => {
  const f = unitFixture(t);
  f.turn();
  f.state.waiting = '协同任务仍在收尾';
  await f.stopAndSend(f.request('稍后再发', 'req-requeue'));
  f.state.turn = undefined;
  f.state.waiting = undefined;
  f.state.route = 'route-b';
  f.coordinator.advance(f.session);
  const blocked = f.pending();
  assert.equal(blocked.state, 'blocked');
  assert.throws(() => f.resolve('req-requeue', blocked.revision, 'acknowledge'), /状态已变化/u);
  const moved = f.resolve('req-requeue', blocked.revision, 'requeue');
  assert.equal(moved.state, 'requeued');
  assert.equal(moved.content, undefined);
  assert.equal(f.pending(), undefined);
  assert.deepEqual(f.state.starts, []);
  const queue = f.queues.get(f.session);
  assert.deepEqual(queue.items.map(item => item.input.content), ['稍后再发']);
  assert.ok(queue.paused);
  f.resolve('req-requeue', moved.revision, 'acknowledge');
  assert.equal(f.coordinator.snapshot(f.session).operations.length, 0);
  assert.deepEqual(f.operations.get(f.session, 'req-requeue').input, { content: '' });
  // 迟到的同一请求只查到已转为排队的结果，不会再次停止或启动。
  const replay = await f.stopAndSend(f.request('稍后再发', 'req-requeue'));
  assert.equal(replay.state, 'requeued');
  assert.deepEqual(f.state.aborts, ['old']);
  assert.deepEqual(f.state.starts, []);
});

test('撤回并确认后，迟到的同一请求只查到已撤回的结果：不再停止当前轮，也不重新登记', async t => {
  const f = unitFixture(t);
  f.turn();
  // 停止请求已受理，但原轮仍在收尾：此时可以撤回，撤回后原轮继续留在「运行中」供重试核对。
  f.state.keepTurn = true;
  f.state.waiting = '协同任务仍在收尾';
  const settling = await f.stopAndSend(f.request('先不发', 'req-late'));
  assert.equal(settling.state, 'settling');
  assert.equal(f.agent.activeTurnId(f.session), 'old');
  const cancelled = f.resolve('req-late', settling.revision, 'cancel');
  assert.equal(cancelled.state, 'cancelled');
  f.resolve('req-late', cancelled.revision, 'acknowledge');
  assert.equal(f.coordinator.snapshot(f.session).operations.length, 0);
  // 原轮仍在运行：迟到的重试带着同一标识与同一轮次，只得到已撤回的结果。
  const replay = await f.stopAndSend(f.request('先不发', 'req-late'));
  assert.equal(replay.state, 'cancelled');
  assert.equal(replay.content, undefined);
  assert.deepEqual(f.state.aborts, ['old']);
  assert.deepEqual(f.state.starts, []);
  // 换了内容却沿用旧标识：拒绝，不停止当前轮。
  await assert.rejects(f.stopAndSend(f.request('改了内容', 'req-late')), error => error.reason === 'REQUEST_ID_CONFLICT');
  assert.equal(f.agent.activeTurnId(f.session), 'old');
  assert.deepEqual(f.state.aborts, ['old']);
  // 新的一次操作照常受理。
  f.state.keepTurn = false;
  f.state.waiting = undefined;
  const fresh = await f.stopAndSend(f.request('现在就发', 'req-fresh'));
  assert.equal(fresh.state, 'committed');
  assert.deepEqual(f.state.starts, ['现在就发']);
});

test('队列非空时登记会改变队列版本：同一标识的重试仍命中原记录，不误报内容冲突', async t => {
  const f = unitFixture(t);
  f.turn();
  f.queues.add(f.session, { content: '旧消息' });
  const before = f.queues.get(f.session).revision;
  const committed = await f.stopAndSend(f.request('先不发', 'req-lost'));
  assert.equal(committed.state, 'committed');
  assert.ok(f.queues.get(f.session).revision > before, '登记时暂停了原队列，队列版本已变化');
  // 响应丢失后的重试带的是用户看到的最新队列版本：命中原记录，而不是被判成换了内容。
  const retried = await f.stopAndSend(f.request('先不发', 'req-lost'));
  assert.equal(retried.state, 'committed');
  assert.deepEqual(f.state.aborts, ['old']);
  assert.deepEqual(f.state.starts, ['先不发']);
  // 内容不同仍然是冲突。
  await assert.rejects(f.stopAndSend(f.request('改写后的内容', 'req-lost')), error => error.reason === 'REQUEST_ID_CONFLICT');
  assert.deepEqual(f.queues.get(f.session).items.map(item => item.input.content), ['旧消息']);
});


/** 两个模拟上游：记录各自收到的消息，用来核对一条输入最终发往了哪个地址。 */
async function upstream() {
  const seen = [];
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    seen.push(body.messages.filter(message => message.role === 'user').at(-1)?.content);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ id: 'fake', created: 1, model: body.model, object: 'chat.completion',
      choices: [{ index: 0, message: { role: 'assistant', content: '已完成' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return {
    baseUrl: 'http://127.0.0.1:' + server.address().port + '/v1', seen,
    close: () => new Promise(resolve => { server.close(resolve); server.closeAllConnections?.(); }),
  };
}

/**
 * 真实的存储、模型选择、共享连接与路由身份计算，配上两个模拟上游。
 * 新轮一旦提交就按供应商当前登记的地址发出请求，两个上游收到的内容即「谁收到了这条消息」。
 */
async function routeFixture(t) {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-turn-input-route-')));
  const store = new Store(join(home, 'data'));
  const a = await upstream();
  const b = await upstream();
  const relay = await startLocalModelRelay();
  const host = createKeychain();
  const models = new Models(store, host);
  const shared = new SharedModelRouter(store, host, relay, models);
  const provider = store.saveProvider({ name: '模拟', apiType: 'openai-compatible', baseUrl: a.baseUrl,
    apiKey: 'secret', models: ['test'] }, host);
  const workspace = store.createWorkspace({ name: '项目', kind: 'coding', rootPath: home });
  const session = store.createSession({ workspaceId: workspace.id, scene: 'coding', title: '路由' });
  const revisions = {};
  const router = new SessionRouter({
    store, native: { select: (providerId, modelId) => models.select(providerId, modelId) },
    registry: { get: id => ({ id, nativeConfigRevision: () => revisions[id] ?? '' }) },
    checkpoints: {}, snapshots: {}, gate: {}, publish: () => {}, sharedModels: shared,
    titles: { schedule() {}, prime() {}, waitIdle: async () => {} },
  });
  t.after(async () => {
    await relay.close();
    await a.close();
    await b.close();
    store.close();
    rmSync(home, { recursive: true, force: true });
  });
  const state = {
    turn: undefined, starts: [], events: [], waiting: undefined, deferCommit: false, accept: undefined, startError: undefined,
  };
  const dispatch = async (content) => {
    const response = await fetch(models.select().provider.baseUrl + '/chat/completions', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'test', messages: [{ role: 'user', content }] }),
    });
    await response.json();
  };
  const queues = new MessageQueues({
    store, agent: {}, publish: () => {}, hasPending: () => false, acceptsInstruction: () => false,
    checkAvailable: () => {}, isBusy: () => Boolean(state.turn), startWorkflow: async () => {},
    priority: { pending: () => false, settle: () => {} },
  });
  const operations = new TurnInputOperations(store);
  const coordinator = new TurnInputCoordinator({
    store, operations, queues, publish: (type, data) => state.events.push([type, data.state ?? data.revision]),
    activeTurn: () => state.turn,
    async abortTurn() {
      state.turn = undefined;
      return true;
    },
    busyReason: () => undefined,
    waitingReason: () => state.waiting,
    checkAvailable: () => {},
    routeRevision: (id, input) => router.routeIdentity(id, input),
    // 与真实路由一致：受理回调与用户消息同一事务；提交成功后才向供应商当前地址发出请求。
    startTurn(id, input, accept, reject) {
      const turnId = 'new-' + (state.starts.length + 1);
      const commit = () => {
        try {
          store.transaction(() => accept(turnId));
        } catch (error) {
          state.startError = error;
          reject(error);
          return;
        }
        state.starts.push(input.content);
        void dispatch(input.content);
      };
      if (state.deferCommit) state.accept = commit; else commit();
      return { turnId, accepted: true, ready: Promise.resolve() };
    },
  });
  const turn = () => {
    state.turn = { turnId: 'old', harnessId: 'creaone-native', guidance: 'step', guidanceReady: true, stopping: false };
  };
  return {
    state, session: session.id, store, host, router, models, shared, operations, coordinator, queues, a, b, turn,
    provider, revisions,
    moveProvider: patch => store.saveProvider({ id: provider.id, name: provider.name, apiType: provider.apiType,
      baseUrl: a.baseUrl, models: [...provider.models], ...patch }, host),
    stopAndSend: (content, requestId = 'req-route') => coordinator.stopAndSend(session.id,
      { requestId, expectedTurnId: 'old', expectedQueueRevision: 0, input: { content } }),
    operation: requestId => operations.get(session.id, requestId),
    resolve: (requestId, revision, action) => coordinator.resolve(session.id, requestId, { revision, action }),
  };
}

test('等待收尾期间同一供应商改了地址：不发往新地址，转为待核对；用户确认重试后才发送', async t => {
  const f = await routeFixture(t);
  f.turn();
  f.state.waiting = '当前轮次仍在收尾';
  const operation = await f.stopAndSend('改用本地缓存');
  assert.equal(operation.state, 'settling');
  // 供应商 ID 不变，只把模拟地址 A 换成 B。
  f.moveProvider({ baseUrl: f.b.baseUrl });
  f.state.turn = undefined;
  f.state.waiting = undefined;
  f.coordinator.advance(f.session);
  const blocked = f.operation('req-route');
  assert.equal(blocked.state, 'blocked');
  assert.equal(blocked.reasonCode, 'ROUTE_CHANGED');
  assert.equal(blocked.input.content, '改用本地缓存');
  assert.deepEqual(f.state.starts, []);
  // 留出请求发出所需的时间：两个上游都不应收到任何消息。
  await delay(80);
  assert.deepEqual([f.a.seen, f.b.seen], [[], []]);
  // 用户核对后选择重试：按当前连接重新冻结路由身份，这一次才发往 B。
  f.resolve('req-route', blocked.revision, 'retry');
  assert.equal(f.operation('req-route').state, 'committed');
  await until(() => f.b.seen.length === 1);
  assert.deepEqual([f.a.seen, f.b.seen], [[], ['改用本地缓存']]);
});

test('只换密钥或显示名称不算路由变化：照常发往原地址，不打扰用户', async t => {
  const f = await routeFixture(t);
  f.turn();
  f.state.waiting = '当前轮次仍在收尾';
  await f.stopAndSend('改用本地缓存');
  f.moveProvider({ apiKey: 'rotated', name: '改名后的供应商' });
  f.state.turn = undefined;
  f.state.waiting = undefined;
  f.coordinator.advance(f.session);
  assert.equal(f.operation('req-route').state, 'committed');
  await until(() => f.a.seen.length === 1);
  assert.deepEqual([f.a.seen, f.b.seen], [['改用本地缓存'], []]);
});

test('同一供应商改了接口协议同样视为路由变化，不会被静默发往新协议', async t => {
  const f = await routeFixture(t);
  f.turn();
  f.state.waiting = '当前轮次仍在收尾';
  await f.stopAndSend('改用本地缓存');
  f.moveProvider({ apiType: 'anthropic' });
  f.state.turn = undefined;
  f.state.waiting = undefined;
  f.coordinator.advance(f.session);
  const blocked = f.operation('req-route');
  assert.equal(blocked.state, 'blocked');
  assert.equal(blocked.reasonCode, 'ROUTE_CHANGED');
  assert.deepEqual([f.state.starts, f.a.seen, f.b.seen], [[], [], []]);
});

test('受理之后、写入用户消息之前改了地址：提交前的复核拦下，不发往任何地址', async t => {
  const f = await routeFixture(t);
  f.turn();
  f.state.deferCommit = true;
  const operation = await f.stopAndSend('改用本地缓存');
  assert.equal(operation.state, 'starting');
  f.moveProvider({ baseUrl: f.b.baseUrl });
  f.state.accept();
  const blocked = f.operation('req-route');
  assert.equal(blocked.state, 'blocked');
  assert.equal(blocked.reasonCode, 'ROUTE_CHANGED');
  assert.match(f.state.startError.message, /已变化/u);
  assert.equal(f.state.startError.reason, 'ROUTE_CHANGED');
  assert.deepEqual([f.state.starts, f.a.seen, f.b.seen], [[], [], []]);
});

test('路由身份覆盖共享连接的版本与地址、外部引擎的原生配置；重复计算结果稳定', async t => {
  const f = await routeFixture(t);
  const native = { content: 'x' };
  const first = f.router.routeIdentity(f.session, native);
  assert.equal(f.router.routeIdentity(f.session, { ...native }), first);
  // 换模型、换推理级别、换权限都是路由变化。
  assert.notEqual(f.router.routeIdentity(f.session, { ...native, reasoning: 'high' }), first);
  f.store.updateSession(f.session, { permissionMode: 'full' });
  assert.notEqual(f.router.routeIdentity(f.session, native), first);
  // 外部引擎使用共享连接：连接的版本、协议与地址来自 SharedModelRouter，供应商改地址即换了一条连接。
  const connection = f.shared.publicConnections().find(item => item.providerId === f.provider.id);
  assert.ok(connection);
  f.store.saveHarnessConfig('codex', { sharedConnectionId: connection.id, sharedModelId: 'test' });
  const sharedInput = { content: 'x', harnessId: 'codex', modelSource: 'creaone' };
  const sharedIdentity = f.router.routeIdentity(f.session, sharedInput);
  assert.notEqual(sharedIdentity, first);
  f.moveProvider({ baseUrl: f.b.baseUrl });
  assert.notEqual(f.router.routeIdentity(f.session, sharedInput), sharedIdentity);
  // 外部引擎自带模型：连接就是它的原生配置。
  f.store.saveHarnessConfig('codex', { sharedConnectionId: '', sharedModelId: '', defaultModel: 'small' });
  const ownInput = { content: 'x', harnessId: 'codex' };
  const ownIdentity = f.router.routeIdentity(f.session, ownInput);
  f.store.saveHarnessConfig('codex', { defaultModel: 'large' });
  assert.notEqual(f.router.routeIdentity(f.session, ownInput), ownIdentity);
  f.revisions.codex = 'config-v2';
  assert.notEqual(f.router.routeIdentity(f.session, ownInput), ownIdentity);
});
