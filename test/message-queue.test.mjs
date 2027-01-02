import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, realpathSync, rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createKeychain } from '../electron/keychain.ts';
import { MessageQueues } from '../src/runtime/message-queue.ts';
import { WorkspaceWriteLock } from '../src/runtime/workspace-write-lock.ts';
import { ApiError, retryableBlockerError } from '../src/shared/errors.ts';
import { GuidanceTracker } from '../src/runtime/turn-input.ts';
import { startRuntime } from './runtime-test-support.mjs';
import { Store } from '../src/storage/db.ts';
import { TurnInputOperations } from '../src/storage/turn-input-operations.ts';
import { recoverWorkflowChatDeliveries } from '../src/runtime/workflow-chat-delivery.ts';
import { startFakeModel, writeToolCalls } from './fixtures/fake-model.mjs';

async function until(check) {
  for (let i = 0; i < 200; i++) {
    if (await check()) return;
    await delay(25);
  }
  assert.fail('等待队列状态超时');
}

/** 测试侧裸连接默认 busy_timeout=0，服务运行期间注入触发器或写入需等待 Worker 短暂提交。 */
function openRawDatabase(path) {
  const db = new DatabaseSync(path);
  db.exec('PRAGMA busy_timeout=5000');
  return db;
}

async function fixture(t) {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-queue-')));
  const rootPath = join(dir, 'work');
  mkdirSync(rootPath);
  const seen = [];
  const requests = [];
  const hold = Promise.withResolvers();
  const model = await startFakeModel({ async respond({ body, task, toolCount, write }) {
    requests.push(body.messages);
    seen.push(task);
    if (task === '等待') await hold.promise;
    if (task === '查看目录' && !toolCount) {
      await hold.promise;
      writeToolCalls(write, ['list_dir', { path: '.' }]);
    } else if (task === '工具失败后继续' && !toolCount) {
      writeToolCalls(write, ['read_file', { path: 'missing-after-tool-failure.txt' }]);
    } else if (task === '工具失败后继续') {
      write({ content: '已根据工具错误自行纠正' }, 'stop');
    } else if (task === '申请写入' && !toolCount) writeToolCalls(write, ['write_file', { path: 'test.md', content: 'ok' }]);
    else write({ content: '已完成' }, 'stop');
    return true;
  } });
  const start = () => startRuntime({ home: join(dir, 'data'), host: createKeychain(), islandBridgePath: null, externalHarnesses: [] });
  let runtime = await start();
  t.after(async () => {
    hold.resolve();
    await runtime.close();
    await model.close();
    rmSync(dir, { recursive: true, force: true });
  });
  async function api(path, body, method = body ? 'POST' : 'GET', expected = 0) {
    const { baseUrl, token } = runtime.config;
    const res = await fetch(baseUrl + path, { method, headers: { Authorization: 'Bearer ' + token,
      'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const json = await res.json();
    assert.equal(json.code, expected, path + ' ' + json.message);
    return json.data;
  }
  await api('/models', { apiType: 'openai-compatible', baseUrl: model.baseUrl, name: '模拟', models: ['group/test'], isDefault: true });
  const ws = await api('/workspaces', { name: '测试', kind: 'coding', rootPath });
  const session = async title => '/sessions/' + (await api('/sessions', { workspaceId: ws.id, scene: 'coding', title })).id;
  const path = await session('指令队列');
  const queue = path + '/queue';
  return {
    api, path, seen, requests, session, workspaceId: ws.id, release: hold.resolve, databasePath: join(dir, 'data', 'creaone.sqlite'),
    restart: async () => { await runtime.close(); runtime = await start(); },
    get: () => api(queue), add: (content, extra) => api(queue, { content, ...extra }),
    edit: (q, op, extra, code) => api(queue, { revision: q.revision, op, ...extra }, 'PATCH', code),
  };
}

test('持久队列记录入队时间，并在执行轮的诊断中报告排队等待和发送至首 Token', async t => {
  const f = await fixture(t);
  await f.api(f.path + '/messages', { content: '等待' });
  const queued = await f.add('排队后的任务');
  assert.match(queued.items[0].queuedAt, /^\d{4}-\d{2}-\d{2}T/u);
  await delay(80);
  f.release();
  let telemetry;
  await until(async () => {
    const events = await f.api(f.path + '/events');
    telemetry = events.flatMap(event => event.type === 'turn_completed'
      && event.payload.stats?.lastTurnTelemetry?.queueWaitMs >= 60
      ? [event.payload.stats.lastTurnTelemetry] : [])[0];
    return Boolean(telemetry);
  });
  assert.ok(telemetry.queueWaitMs >= 60, `应记录真实排队时间，实际 ${telemetry.queueWaitMs}ms`);
  assert.ok(telemetry.firstTokenLatencyMs >= telemetry.queueWaitMs,
    `发送至首 Token 应包含排队时间：${telemetry.firstTokenLatencyMs} < ${telemetry.queueWaitMs}`);
});

test('本轮补充仅在工具返回后接收一次，保留普通队列顺序和后续上下文', async t => {
  const { api, path, seen, requests, get, add, edit, release } = await fixture(t);
  const { turnId } = await api(path + '/messages', { content: '查看目录' });
  await add('正常排队');
  const q = await add('只列名称');
  const id = q.items[1].id;
  await edit(q, 'supplement', { id, turnId: 'expired' }, 40301);
  const marked = await edit(q, 'supplement', { id, turnId });
  assert.equal(marked.items[1].targetTurnId, turnId);
  await edit(marked, 'supplement', { id: q.items[0].id, turnId }, 40301);
  release();
  await until(async () => seen.length >= 3 || (await get()).paused);
  assert.deepEqual(seen, ['查看目录', '只列名称', '正常排队']);
  assert.equal(requests[1].at(-2).role, 'tool');
  assert.equal(requests[1].at(-1).role, 'user');
  assert.equal(requests[2].filter(m => m.content === '只列名称').length, 1);
  const events = await api(path + '/events');
  assert.deepEqual(events.filter(e => e.type === 'turn_instruction').map(e => e.payload.turnId), [turnId]);
  assert.equal(events.filter(e => e.type === 'user_message').length, 2);
  assert.deepEqual((await get()).items, []);
});

test('引导接口直接绑定当前内置轮次，在下一个安全工具节点注入一次', async t => {
  const { api, path, seen, requests, get, release } = await fixture(t);
  const { turnId } = await api(path + '/messages', { content: '查看目录' });
  const guidance = await api(path + '/guidance', { turnId, content: '只列名称' });
  assert.equal(guidance.mode, 'live');
  assert.equal(guidance.queue.items[0].targetTurnId, turnId);
  assert.equal(guidance.instruction, undefined);

  release();
  await until(async () => (await get()).items.length === 0 &&
    (await api(path + '/events')).some(event => event.type === 'turn_completed'));
  assert.deepEqual(seen, ['查看目录', '只列名称']);
  assert.equal(requests.length, 2);
  assert.equal(requests[1].at(-2).role, 'tool');
  assert.equal(requests[1].at(-1).role, 'user');
  assert.match(requests[1].at(-1).content, /只列名称/u);
  const events = await api(path + '/events');
  assert.deepEqual(
    events.filter(event => event.type === 'turn_instruction').map(event => event.payload),
    [{ sessionId: guidance.sessionId, turnId, id: guidance.queue.items[0].id, content: '只列名称' }],
  );
  assert.equal(events.filter(event => event.type === 'user_message').length, 1);
});

test('单次工具调用失败仅记入工具记录，当前任务完成后自动发送下一条队列消息', async t => {
  const { api, path, seen, get, add, release } = await fixture(t);
  const { turnId } = await api(path + '/messages', { content: '工具失败后继续' });
  await add('下一条正常任务');
  release();
  await until(async () => seen.includes('下一条正常任务') && (await get()).items.length === 0);
  assert.equal(seen.at(-1), '下一条正常任务');
  assert.equal(seen.filter(task => task === '下一条正常任务').length, 1);
  assert.equal((await get()).paused, null, '工具失败不得暂停待发队列');
  const events = await api(path + '/events');
  const failed = events.find(event => event.type === 'tool_result'
    && event.payload.turnId === turnId && event.payload.ok === false);
  assert.ok(failed, '失败的工具调用仍应保留在工具记录中');
});

test('内置轮次没有后续工具步骤时，本轮引导保持待处理且不会误投下一轮', async t => {
  const { api, path, seen, get, release } = await fixture(t);
  const { turnId } = await api(path + '/messages', { content: '等待' });
  const guidance = await api(path + '/guidance', { turnId, content: '不要漏掉约束' });
  assert.equal(guidance.mode, 'live');
  assert.equal(guidance.queue.items[0].targetTurnId, turnId);
  release();
  await until(async () => Boolean((await get()).paused));
  const paused = await get();
  assert.match(paused.paused, /本轮补充未送达/u);
  assert.equal(paused.items.length, 1);
  assert.equal(paused.items[0].targetTurnId, turnId);
  const events = await api(path + '/events');
  assert.equal(events.filter(event => event.type === 'turn_instruction').length, 0);
  assert.deepEqual(seen, ['等待']);
});

test('内置引导带请求标识：重复提交只入队一次，送达后相同标识的重试也不会再次注入', async t => {
  const { api, path, seen, requests, get, release } = await fixture(t);
  const { turnId } = await api(path + '/messages', { content: '查看目录' });
  const body = { turnId, content: '只列名称', requestId: 'guide-step' };
  // 两个窗口同时提交同一标识：只登记一条，队列里只有一条指令。
  const results = await Promise.all([api(path + '/guidance', body), api(path + '/guidance', body)]);
  assert.ok(results.every(result => result.mode === 'live' && result.operation.state === 'accepted'));
  assert.equal(results[0].operation.revision, results[1].operation.revision);
  assert.equal(results[0].operation.channel, 'step');
  const queue = await get();
  assert.equal(queue.items.length, 1);
  assert.equal(queue.items[0].id, 'guide-step');
  assert.equal(queue.items[0].targetTurnId, turnId);
  // 同一标识、不同内容不能覆盖原记录，也不会追加。
  await api(path + '/guidance', { ...body, content: '改写后的内容' }, 'POST', 40901);
  assert.equal((await get()).items.length, 1);
  release();
  await until(async () => (await get()).items.length === 0 &&
    (await api(path + '/events')).some(event => event.type === 'turn_completed'));
  assert.deepEqual(seen, ['查看目录', '只列名称']);
  const delivered = await api(path + '/turn-input/operations/guide-step');
  assert.equal(delivered.state, 'delivered');
  assert.equal(delivered.content, undefined);
  // 送达后响应丢失的重试：命中原记录，不再入队，也不再注入。
  const again = await api(path + '/guidance', body);
  assert.equal(again.operation.state, 'delivered');
  assert.equal(again.operation.revision, delivered.revision);
  assert.equal((await get()).items.length, 0);
  const events = await api(path + '/events');
  assert.equal(events.filter(event => event.type === 'turn_instruction').length, 1);
  assert.equal(events.filter(event => event.type === 'user_message').length, 1);
  assert.equal(requests.length, 2);
});

test('内置引导没有后续安全步骤时按未送达了结并保留队列条，相同标识的重试不追加', async t => {
  const { api, path, seen, get, release } = await fixture(t);
  const { turnId } = await api(path + '/messages', { content: '等待' });
  const body = { turnId, content: '不要漏掉约束', requestId: 'guide-missed' };
  const first = await api(path + '/guidance', body);
  assert.equal(first.operation.state, 'accepted');
  await api(path + '/guidance', body);
  assert.equal((await get()).items.length, 1);
  release();
  await until(async () => Boolean((await get()).paused));
  const missed = await api(path + '/turn-input/operations/guide-missed');
  assert.equal(missed.state, 'missed');
  assert.match(missed.message, /没有送达/u);
  // 队列条保留，仍可按原有方式转为排队或撤回。
  const paused = await get();
  assert.equal(paused.items.length, 1);
  assert.equal(paused.items[0].id, 'guide-missed');
  assert.equal(paused.items[0].targetTurnId, turnId);
  // 相同标识的重试命中原记录，不会再追加一条。
  const again = await api(path + '/guidance', body);
  assert.equal(again.operation.state, 'missed');
  assert.equal((await get()).items.length, 1);
  assert.deepEqual(seen, ['等待']);
  assert.ok(!(await api(path + '/events')).some(event => event.type === 'turn_instruction'));
});

test('内置引导在队列中被撤回或转为排队时，对应记录按未送达了结', async t => {
  const { api, path, get, edit, release } = await fixture(t);
  const { turnId } = await api(path + '/messages', { content: '等待' });
  await api(path + '/guidance', { turnId, content: '撤回的引导', requestId: 'guide-withdrawn' });
  await api(path + '/guidance', { turnId, content: '转排队的引导', requestId: 'guide-requeued' });
  const q = await get();
  assert.deepEqual(q.items.map(item => item.id), ['guide-withdrawn', 'guide-requeued']);
  const edited = await edit(await edit(q, 'remove', { id: 'guide-withdrawn' }), 'requeue', { id: 'guide-requeued' });
  assert.deepEqual(edited.items.map(item => [item.id, item.targetTurnId]), [['guide-requeued', undefined]]);
  const withdrawn = await api(path + '/turn-input/operations/guide-withdrawn');
  assert.equal(withdrawn.state, 'missed');
  assert.match(withdrawn.message, /撤回/u);
  const requeued = await api(path + '/turn-input/operations/guide-requeued');
  assert.equal(requeued.state, 'missed');
  assert.match(requeued.message, /转为排队/u);
  assert.equal(withdrawn.content, undefined);
  assert.equal(requeued.content, undefined);
  assert.deepEqual((await api(path + '/turn-input')).operations, []);
  assert.equal(edited.items[0].input.content, '转排队的引导');
  release();
});

test('撤回并确认结果后，迟到的同一请求只查到结果：不会重新加入队列', async t => {
  const { api, path, get, edit, release } = await fixture(t);
  const { turnId } = await api(path + '/messages', { content: '等待' });
  const body = { turnId, content: '只列名称', requestId: 'guide-late' };
  await api(path + '/guidance', body);
  const q = await edit(await get(), 'remove', { id: 'guide-late' });
  assert.equal(q.items.length, 0);
  const missed = await api(path + '/turn-input/operations/guide-late');
  assert.equal(missed.state, 'missed');
  // 撤回已包含确认，内置引导没有独立的状态栏入口。
  assert.equal(missed.content, undefined);
  assert.deepEqual((await api(path + '/turn-input')).operations, []);
  // 原轮仍在运行：迟到的重试不会再入队。
  const replay = await api(path + '/guidance', body);
  assert.equal(replay.mode, 'live');
  assert.equal(replay.replayed, true);
  assert.equal(replay.operation.state, 'missed');
  assert.equal((await get()).items.length, 0);
  await api(path + '/guidance', { ...body, content: '改写后的内容' }, 'POST', 40901);
  assert.equal((await get()).items.length, 0);
  // 新的一次引导照常受理。
  const fresh = await api(path + '/guidance', { ...body, requestId: 'guide-fresh' });
  assert.equal(fresh.operation.state, 'accepted');
  assert.equal(fresh.replayed, undefined);
  assert.equal((await get()).items.length, 1);
  release();
  await until(async () => (await api(path + '/events')).some(event => event.type === 'turn_completed'));
  assert.ok(!(await api(path + '/events')).some(event => event.type === 'turn_instruction'));
});

test('送达并确认结果后，迟到的同一请求只查到已送达，不会再次注入', async t => {
  const { api, path, seen, requests, get, release } = await fixture(t);
  const { turnId } = await api(path + '/messages', { content: '查看目录' });
  const body = { turnId, content: '只列名称', requestId: 'guide-delivered' };
  await api(path + '/guidance', body);
  release();
  await until(async () => (await get()).items.length === 0 &&
    (await api(path + '/events')).some(event => event.type === 'turn_completed'));
  const delivered = await api(path + '/turn-input/operations/guide-delivered');
  assert.equal(delivered.state, 'delivered');
  await api(path + '/turn-input/operations/guide-delivered/resolve',
    { revision: delivered.revision, action: 'acknowledge' });
  const replay = await api(path + '/guidance', body);
  assert.equal(replay.replayed, true);
  assert.equal(replay.operation.state, 'delivered');
  assert.deepEqual(seen, ['查看目录', '只列名称']);
  assert.equal(requests.length, 2);
  assert.equal((await api(path + '/events')).filter(event => event.type === 'turn_instruction').length, 1);
});

test('重启前仍在等待注入的内置引导转为待核对：不重复入队，也不会被注入到下一轮', async t => {
  const { api, path, get, restart } = await fixture(t);
  const { turnId } = await api(path + '/messages', { content: '等待' });
  const body = { turnId, content: '重启前的引导', requestId: 'guide-restart' };
  await api(path + '/guidance', body);
  await restart();
  const record = await api(path + '/turn-input/operations/guide-restart');
  assert.equal(record.state, 'uncertain');
  assert.equal(record.reasonCode, 'DELIVERY_UNKNOWN');
  assert.equal(record.content, '重启前的引导');
  const queue = await get();
  assert.equal(queue.items.length, 1);
  assert.equal(queue.items[0].targetTurnId, turnId);
  assert.ok(queue.paused);
  const again = await api(path + '/guidance', body);
  assert.equal(again.operation.state, 'uncertain');
  assert.equal((await get()).items.length, 1);
  assert.ok(!(await api(path + '/events')).some(event => event.type === 'turn_instruction'));
});

test('没有下一工具步骤时保留补充，不会误发到新轮次，重启后也要显式转回排队', async t => {
  const { api, path, seen, get, add, edit, release, restart } = await fixture(t);
  const { turnId } = await api(path + '/messages', { content: '等待' });
  const q = await add('未送达');
  const id = q.items[0].id;
  await edit(q, 'supplement', { id, turnId });
  release();
  await until(async () => (await get()).paused);
  await restart();
  const paused = await get();
  assert.match(paused.paused, /补充未送达/u);
  await edit(paused, 'resume', {}, 40301);
  assert.deepEqual(seen, ['等待']);
  await edit(await edit(paused, 'requeue', { id }), 'resume');
  await until(() => seen.length === 2);
  assert.deepEqual(seen, ['等待', '未送达']);
});

test('拒绝附件、技能和不同模型的补充，权限变更后不再注入', async t => {
  const { api, path, get, add, edit, release } = await fixture(t);
  const { turnId } = await api(path + '/messages', { content: '查看目录', permissionMode: 'workspace' });
  for (const extra of [{ attachedFiles: ['a'] }, { skillIds: ['s'] }, { modelId: 'other' }, { harnessId: 'external' }]) {
    const q = await add('不兼容', extra);
    const id = q.items[0].id;
    await edit(q, 'supplement', { id, turnId }, extra.modelId || extra.harnessId ? 40301 : 40001);
    await edit(q, 'remove', { id });
  }
  const q = await add('补充');
  await edit(q, 'supplement', { id: q.items[0].id, turnId });
  await api(path, { permissionMode: 'standard' }, 'PATCH');
  release();
  await until(async () => (await get()).paused);
  assert.equal((await get()).items.length, 1);
  assert.ok(!(await api(path + '/events')).some(e => e.type === 'turn_instruction'));
});

test('暂停后撤回本轮补充，其他指令仍需手动继续', async t => {
  const { api, path, get, add, edit, release, seen } = await fixture(t);
  const { turnId } = await api(path + '/messages', { content: '查看目录' });
  await add('普通指令');
  const q = await add('应撤回');
  const id = q.items[1].id;
  const marked = await edit(q, 'supplement', { id, turnId });
  const paused = await edit(marked, 'pause');
  await edit(paused, 'resume', {}, 40301);
  await edit(paused, 'remove', { id });
  release();
  await until(async () => (await api(path + '/events')).some(e => e.type === 'turn_completed'));
  assert.deepEqual(seen, ['查看目录', '查看目录']);
  const remaining = await get();
  assert.ok(remaining.paused);
  assert.equal(remaining.items.length, 1);
  await edit(remaining, 'resume');
  await until(() => seen.length === 3);
  assert.equal(seen[2], '普通指令');
});

test('本轮补充写入失败时回滚出队，保留原指令且禁止自动重发', async t => {
  const { api, databasePath, path, seen, get, add, edit, release } = await fixture(t);
  const { turnId } = await api(path + '/messages', { content: '查看目录' });
  const q = await add('显示文件名');
  const marked = await edit(q, 'supplement', { id: q.items[0].id, turnId });
  const db = openRawDatabase(databasePath);
  try {
    db.exec(`CREATE TRIGGER reject_instruction BEFORE INSERT ON events WHEN NEW.type='turn_instruction'
      BEGIN SELECT RAISE(ABORT, 'reject_instruction'); END`);
    release();
    await until(async () => (await get()).paused);
    assert.deepEqual((await get()).items, marked.items);
    assert.deepEqual(seen, ['查看目录']);
    assert.ok(!(await api(path + '/events')).some(e => e.type === 'turn_instruction'));
  } finally {
    db.close();
  }
});

test('队列按修订版本编辑、调序和撤回，按最终顺序逐轮发送且会话隔离', async t => {
  const { api, path, seen, session, get, add, edit, release } = await fixture(t);
  await api(path + '/messages', { content: '等待' });
  const first = await add('先入队');
  await add('待编辑');
  const all = await add('撤回');
  assert.deepEqual((await api(await session('其他') + '/queue')).items, []);
  await edit(first, 'pause', {}, 40301);
  const id = all.items[1].id;
  const moved = await edit(all, 'move', { id, direction: 'up' });
  const edited = await edit(moved, 'edit', { id, content: '先执行' });
  await edit(edited, 'remove', { id: all.items[2].id });
  await api(path + '/messages', { content: '插队' }, 'POST', 40301);
  release();
  await until(async () => seen.length >= 3 && !(await get()).items.length);
  assert.deepEqual(seen, ['等待', '先执行', '先入队']);
  const events = await api(path + '/events');
  assert.deepEqual(events.filter(e => e.type === 'user_message').map(e => e.payload.content), seen);
});

test('审批暂停后不能强行继续，停止和重启后由用户手动恢复', async t => {
  const { api, path, seen, get, add, edit, release, restart } = await fixture(t);
  await api(path + '/messages', { content: '等待' });
  await add('申请写入');
  await add('确认后再发');
  release();
  await until(async () => (await api(path + '/approvals')).length);
  const paused = await get();
  assert.match(paused.paused, /审批/u);
  await edit(paused, 'resume', {}, 40301);
  await api(path + '/abort', {});
  await restart();
  const restored = await get();
  assert.ok(restored.paused);
  assert.deepEqual(seen, ['等待', '申请写入']);
  await edit(restored, 'resume');
  await until(() => seen.length === 3);
  assert.equal(seen[2], '确认后再发');
  assert.deepEqual((await get()).items, []);
});

test('中止后保留队列，发送校验失败时保留附件与原指令，撤回后清空暂停状态', async t => {
  const { api, path, get, add, edit } = await fixture(t);
  await api(path + '/messages', { content: '主动停止' });
  await add('缺失附件', { attachedFiles: ['missing.md'] });
  await api(path + '/abort', {});
  await until(async () => (await get()).paused);
  const q = await edit(await get(), 'resume');
  assert.ok(q.paused);
  assert.equal(q.items[0].input.content, '缺失附件');
  assert.deepEqual(q.items[0].input.attachedFiles, ['missing.md']);
  const empty = await edit(q, 'remove', { id: q.items[0].id });
  assert.equal(empty.paused, null);
  assert.deepEqual(empty.items, []);
});

test('权限收紧暂停自动发送，人工继续后仍使用当前权限', async t => {
  const { api, path, get, add, edit, seen, release } = await fixture(t);
  await api(path + '/messages', { content: '等待', permissionMode: 'workspace' });
  await add('按当前权限处理', { permissionMode: 'full' });
  await api(path, { permissionMode: 'standard' }, 'PATCH');
  release();
  await until(async () => (await get()).paused);
  const paused = await get();
  assert.match(paused.paused, /权限/u);
  assert.deepEqual(seen, ['等待']);
  const [activity] = await api('/activity');
  assert.equal(activity.status, 'paused');
  assert.equal(activity.queueCount, 1);
  assert.equal(activity.queuePaused, true);
  await api(path + '/messages', { content: '继续执行剩余步骤' });
  await until(async () => seen.length === 2 && (await api('/activity'))[0].status === 'paused');
  assert.deepEqual(await get(), paused);
  await edit(paused, 'resume');
  await until(() => seen.length === 3);
  const [session] = await api('/sessions');
  assert.equal(session.permissionMode, 'standard');
});

test('消息写入失败时出队事务一同回滚，重试只发送一次', async t => {
  const { api, databasePath, path, seen, get, add, edit, release } = await fixture(t);
  await api(path + '/messages', { content: '等待' });
  const original = await add('只执行一次');
  const db = openRawDatabase(databasePath);
  try {
    db.exec(`CREATE TRIGGER reject_message BEFORE INSERT ON events WHEN NEW.type='user_message'
      BEGIN SELECT RAISE(ABORT, 'reject_message'); END`);
    release();
    await until(async () => (await get()).paused);
    const paused = await get();
    assert.deepEqual(paused.items, original.items);
    assert.deepEqual(seen, ['等待']);
    db.exec('DROP TRIGGER reject_message');
    await edit(paused, 'resume');
    await until(() => seen.length === 2);
    assert.deepEqual((await get()).items, []);
    const events = await api(path + '/events');
    assert.deepEqual(events.filter(e => e.type === 'user_message').map(e => e.payload.content), ['等待', '只执行一次']);
  } finally {
    db.close();
  }
});

test('队列上限拒绝多余指令，重启后非空队列暂停，删除会话级联清理', async t => {
  const { api, databasePath, path, get, add, restart } = await fixture(t);
  await api(path + '/messages', { content: '主动停止' });
  for (let i = 0; i < 20; i++) await add('指令' + i);
  await api(path + '/queue', { content: '超额' }, 'POST', 40001);
  const q = await get();
  assert.equal(q.items.length, 20);
  assert.equal(q.paused, null);
  await restart();
  const after = await get();
  assert.ok(after.paused);
  assert.deepEqual(after.items, q.items);
  await api(path, undefined, 'DELETE');
  const db = openRawDatabase(databasePath);
  try {
    assert.equal(db.prepare('SELECT count(*) AS n FROM session_queues').get().n, 0);
  } finally {
    db.close();
  }
});

test('旧数据库队列项缺少 kind 时仍按普通消息读取和编辑', async t => {
  const { api, databasePath, path, get, edit } = await fixture(t);
  const sessionId = path.slice('/sessions/'.length);
  const legacy = [{ id: 'legacy-item', input: { content: '旧版队列消息', permissionMode: 'standard' } }];
  const db = openRawDatabase(databasePath);
  try {
    db.prepare(`INSERT OR REPLACE INTO session_queues(session_id,revision,paused,item_count,items_json)
      VALUES(?,?,?,?,?)`).run(sessionId, 1, null, 1, JSON.stringify(legacy));
  } finally {
    db.close();
  }
  const queue = await get();
  assert.equal(queue.items[0].kind, 'message');
  assert.equal(queue.items[0].input.content, '旧版队列消息');
  const [activity] = await api('/activity');
  assert.equal(activity.queueCount, 1);
  assert.equal(activity.queueRevision, 1);
  assert.equal(activity.queueWorkflowCount, 0);
  assert.equal(activity.queuePaused, false);
  const empty = await edit(queue, 'remove', { id: 'legacy-item' });
  assert.deepEqual(empty.items, []);
});

test('旧库升级回填编排计数，撤回和编排出队始终同步 workflow_count', async () => {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-queue-count-')));
  const databasePath = join(dir, 'creaone.sqlite');
  let store;
  try {
    const initial = new Store(dir);
    const workspace = initial.createWorkspace({ kind: 'coding', rootPath: dir, name: '计数迁移' });
    const session = initial.createSession({
      workspaceId: workspace.id, title: '编排计数', permissionMode: 'standard',
    });
    const items = [
      { id: 'w1', kind: 'workflow', workflow: { prompt: '先执行编排', mode: 'review_only' } },
      { id: 'm1', kind: 'message', input: { content: '保留消息', permissionMode: 'standard' } },
      { id: 'w2', kind: 'workflow', workflow: { prompt: '撤回编排', mode: 'review_only' } },
    ];
    initial.run(`INSERT INTO session_queues(session_id,revision,paused,item_count,items_json)
      VALUES(?,?,?,?,?)`, session.id, 1, '已手动暂停', items.length, JSON.stringify(items));
    initial.close();

    const raw = openRawDatabase(databasePath);
    try {
      raw.exec('ALTER TABLE session_queues DROP COLUMN workflow_count');
    } finally {
      raw.close();
    }

    store = new Store(dir);
    assert.equal(store.get('SELECT workflow_count FROM session_queues WHERE session_id=?', session.id).workflow_count, 2);
    assert.equal(store.sessionActivity().find(row => row.sessionId === session.id).queueWorkflowCount, 2);

    let busy = false;
    const started = [];
    const queues = new MessageQueues({
      store,
      publish() {},
      agent: {},
      hasPending: () => false,
      acceptsInstruction: () => false,
      checkAvailable() {},
      isBusy: () => busy,
      async startWorkflow(_id, input, consumeQueueItem) {
        started.push(input.prompt);
        consumeQueueItem();
        busy = true;
      },
    });
    const current = queues.get(session.id);
    const withdrawn = queues.edit(session.id, { revision: current.revision, op: 'remove', id: 'w2' });
    assert.equal(withdrawn.items.filter(item => item.kind === 'workflow').length, 1);
    assert.equal(store.get('SELECT workflow_count FROM session_queues WHERE session_id=?', session.id).workflow_count, 1);

    await queues.edit(session.id, { revision: withdrawn.revision, op: 'resume' });
    await until(() => started.length === 1 && queues.get(session.id).items.length === 1);
    assert.deepEqual(started, ['先执行编排']);
    assert.equal(store.get('SELECT workflow_count FROM session_queues WHERE session_id=?', session.id).workflow_count, 0);
    assert.equal(store.sessionActivity().find(row => row.sessionId === session.id).queueWorkflowCount, 0);

    const added = queues.addWorkflow(session.id, { prompt: '新增编排', mode: 'review_only' });
    assert.equal(added.items.filter(item => item.kind === 'workflow').length, 1);
    assert.equal(store.get('SELECT workflow_count FROM session_queues WHERE session_id=?', session.id).workflow_count, 1);
  } finally {
    store?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('会话忙时自由图入队保存展示快照，编辑和撤回同步到运行', async () => {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-dag-queue-')));
  const store = new Store(dir);
  try {
    const session = store.createSession({
      workspaceId: 'personal', title: '自由图队列', permissionMode: 'workspace',
    });
    let edited;
    let cancelled;
    const queues = new MessageQueues({
      store,
      publish() {},
      agent: {},
      hasPending: () => false,
      acceptsInstruction: () => false,
      checkAvailable() {},
      isBusy: () => true,
      async startWorkflow() {},
      async startDag() {},
      editDagPrompt(runId, prompt) { edited = { runId, prompt }; },
      cancelQueuedDag(runId) { cancelled = runId; },
    });
    const added = queues.addDag(session.id, 'dag-run-1', {
      title: '产品研发团队', prompt: '实现支付超时处理', attachmentCount: 2,
    });
    const item = added.items[0];
    assert.equal(item.kind, 'dag');
    assert.equal(item.title, '产品研发团队');
    assert.equal(item.prompt, '实现支付超时处理');
    assert.equal(item.attachmentCount, 2);

    const rewritten = queues.edit(session.id, {
      revision: added.revision, op: 'edit', id: item.id, content: '改为实现退款超时',
    });
    assert.deepEqual(edited, { runId: 'dag-run-1', prompt: '改为实现退款超时' });
    assert.equal(rewritten.items[0].prompt, '改为实现退款超时');
    assert.equal(queues.get(session.id).items[0].prompt, '改为实现退款超时');

    const removed = queues.edit(session.id, {
      revision: rewritten.revision, op: 'remove', id: item.id,
    });
    assert.equal(cancelled, 'dag-run-1');
    assert.deepEqual(removed.items, []);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('不支持实时引导时转为队列仍保留显式模型来源', async () => {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-guide-source-')));
  const store = new Store(dir);
  try {
    const session = store.createSession({
      workspaceId: 'personal', title: '引导来源', permissionMode: 'workspace',
    });
    const queues = new MessageQueues({
      store,
      publish() {},
      agent: { activeTurnId: () => 'turn-1', supportsSteering: () => false },
      hasPending: () => false,
      acceptsInstruction: () => false,
      checkAvailable() {},
      isBusy: () => true,
      async startWorkflow() {},
    });
    const result = await queues.guide(session.id, {
      turnId: 'turn-1', content: '继续补充要求', harnessId: 'codex', providerId: 'connection-a',
      modelId: 'shared-model', modelSource: 'creaone',
    });
    assert.equal(result.mode, 'queued');
    assert.equal(result.queue.items[0].input.modelSource, 'creaone');
    assert.equal(result.queue.items[0].input.providerId, 'connection-a');
    assert.equal(result.queue.items[0].input.modelId, 'shared-model');
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('自由编排队列编辑超出容量时先失败，不改运行也不广播', async () => {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-queue-dag-limit-')));
  const store = new Store(dir);
  try {
    const session = store.createSession({
      workspaceId: 'personal', title: '队列容量', permissionMode: 'workspace',
    });
    const published = [];
    let dagEdits = 0;
    const queues = new MessageQueues({
      store,
      publish(type, payload) { published.push({ type, payload }); },
      agent: {},
      hasPending: () => false,
      acceptsInstruction: () => false,
      checkAvailable() {},
      isBusy: () => true,
      async startWorkflow() {},
      async startDag() {},
      editDagPrompt() { dagEdits += 1; },
    });
    const added = queues.addDag(session.id, 'dag-run-limit', {
      title: '自由流程', prompt: '旧需求', attachmentCount: 0,
    });
    for (let i = 0; i < 4; i += 1) queues.add(session.id, { content: 'a'.repeat(995_000) });
    queues.add(session.id, { content: 'b'.repeat(200_000) });
    const before = queues.get(session.id);
    const publishBefore = published.length;
    assert.throws(() => queues.edit(session.id, {
      revision: before.revision, op: 'edit', id: added.items[0].id, content: '需'.repeat(10_000),
    }), /最多排队 20 条/u);
    assert.equal(dagEdits, 0, '容量预检失败时不应提前写入 DAG');
    assert.equal(queues.get(session.id).revision, before.revision);
    assert.equal(queues.get(session.id).items[0].prompt, '旧需求');
    assert.equal(published.length, publishBefore, '失败的编辑不应广播队列或运行变化');
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('自由编排队列编辑在 DAG 写入失败时回滚队列且不广播', async () => {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-queue-dag-fail-')));
  const store = new Store(dir);
  try {
    const session = store.createSession({
      workspaceId: 'personal', title: '队列回滚', permissionMode: 'workspace',
    });
    const published = [];
    const queues = new MessageQueues({
      store,
      publish(type, payload) { published.push({ type, payload }); },
      agent: {},
      hasPending: () => false,
      acceptsInstruction: () => false,
      checkAvailable() {},
      isBusy: () => true,
      async startWorkflow() {},
      async startDag() {},
      editDagPrompt() { throw new Error('数据库写入失败'); },
    });
    const added = queues.addDag(session.id, 'dag-run-fail', {
      title: '自由流程', prompt: '旧需求', attachmentCount: 0,
    });
    const before = queues.get(session.id);
    const publishBefore = published.length;
    assert.throws(() => queues.edit(session.id, {
      revision: before.revision, op: 'edit', id: added.items[0].id, content: '新需求',
    }), /数据库写入失败/u);
    assert.equal(queues.get(session.id).revision, before.revision);
    assert.equal(queues.get(session.id).items[0].prompt, '旧需求');
    assert.equal(published.length, publishBefore);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

/** 真实 MessageQueues + GuidanceTracker + 模拟外部引擎回执，验证引导与普通队列的收尾顺序。 */
function guidanceQueueFixture(t, { receipt = 'accepted' } = {}) {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-guide-queue-')));
  const store = new Store(dir);
  const session = store.createSession({
    workspaceId: 'personal', title: '引导收尾', permissionMode: 'workspace',
  });
  const operations = new TurnInputOperations(store);
  const started = [];
  let busy = true;
  let activeTurnId = 'turn-1';
  let resolveSettled;
  let queues;
  const guidance = new GuidanceTracker({
    operations,
    publish() {},
    transaction: work => store.transaction(work),
    onSettled: sessionId => { if (sessionId === session.id) queues.advance(sessionId); },
  });
  const agent = {
    activeTurnId: () => activeTurnId,
    supportsSteering: () => true,
    acceptsInstruction: () => true,
    canSteer: () => Boolean(activeTurnId),
    usesStepSteering: () => false,
    async steer() {
      if (receipt === 'reject') {
        await new Promise(resolve => { resolveSettled = resolve; });
        throw new Error('明确拒绝');
      }
      if (receipt === 'unknown') return { receipt: 'unknown', settled: Promise.resolve('uncertain') };
      return { receipt: 'accepted', settled: new Promise(resolve => { resolveSettled = resolve; }) };
    },
    start(_id, input, accept) {
      started.push(input);
      accept('turn-new');
      return { ready: Promise.resolve() };
    },
  };
  queues = new MessageQueues({
    store,
    publish() {},
    agent,
    hasPending: () => false,
    acceptsInstruction: () => true,
    checkAvailable() {},
    isBusy: () => busy,
    async startWorkflow() {},
    async startDag() {},
    guidance,
  });
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return {
    store, session, queues, operations, started,
    setBusy(value) { busy = value; },
    endTurn() { activeTurnId = undefined; busy = false; },
    settle(outcome) { resolveSettled?.(outcome); },
  };
}

test('外部引导 missed 时旧队列不自动启动，手动继续后恰好启动一次', async t => {
  const fixture = guidanceQueueFixture(t);
  fixture.queues.add(fixture.session.id, { content: '按原方案继续' });
  const guided = await fixture.queues.guide(fixture.session.id, {
    requestId: 'guide-missed', turnId: 'turn-1', content: '先暂停', fallback: 'reject',
  });
  assert.equal(guided.operation.state, 'accepted');
  fixture.settle('missed');
  await delay(0);
  fixture.endTurn();
  fixture.queues.advance(fixture.session.id);
  assert.equal(fixture.started.length, 0, '未送达的引导不能放行旧队列');
  const paused = fixture.queues.get(fixture.session.id);
  assert.ok(paused.paused, '队列应暂停并说明原因');
  assert.match(paused.paused, /未送达|核对/u);
  assert.equal(fixture.operations.get(fixture.session.id, 'guide-missed').state, 'missed');
  // 用户明确继续：只启动一次。
  fixture.queues.edit(fixture.session.id, { revision: paused.revision, op: 'resume' });
  assert.equal(fixture.started.length, 1);
  assert.equal(fixture.queues.get(fixture.session.id).items.length, 0);
});

test('先收尾后回执：待核对引导阻止自动派发，送达后正常继续', async t => {
  const fixture = guidanceQueueFixture(t);
  fixture.queues.add(fixture.session.id, { content: '继续队列' });
  await fixture.queues.guide(fixture.session.id, {
    requestId: 'guide-late', turnId: 'turn-1', content: '补充要求', fallback: 'reject',
  });
  // 轮次先结束，回执尚未到达：队列暂停但等待结果，不能启动。
  fixture.endTurn();
  fixture.queues.advance(fixture.session.id);
  assert.equal(fixture.started.length, 0);
  const pending = fixture.queues.get(fixture.session.id);
  assert.match(pending.paused, /尚未确认/u);
  assert.throws(() => fixture.queues.edit(fixture.session.id, {
    revision: pending.revision, op: 'resume',
  }), /仍在确认/u);
  // 回执确认送达：自动解除等待暂停并推进队列。
  fixture.settle('delivered');
  await delay(0);
  assert.equal(fixture.started.length, 1);
  assert.equal(fixture.queues.get(fixture.session.id).items.length, 0);
});

test('引导回执 unknown 转为待核对，暂停队列并等待用户手动继续', async t => {
  const fixture = guidanceQueueFixture(t, { receipt: 'unknown' });
  fixture.queues.add(fixture.session.id, { content: '继续原任务' });
  const guided = await fixture.queues.guide(fixture.session.id, {
    requestId: 'guide-unknown', turnId: 'turn-1', content: '另存一份', fallback: 'reject',
  });
  assert.equal(guided.operation.state, 'uncertain');
  fixture.endTurn();
  fixture.queues.advance(fixture.session.id);
  assert.equal(fixture.started.length, 0);
  const paused = fixture.queues.get(fixture.session.id);
  assert.match(paused.paused, /未送达|核对/u);
  fixture.queues.edit(fixture.session.id, { revision: paused.revision, op: 'resume' });
  assert.equal(fixture.started.length, 1);
});

test('重启后未确认引导转为 uncertain，仍阻止旧队列自动启动', async t => {
  const fixture = guidanceQueueFixture(t);
  fixture.queues.add(fixture.session.id, { content: '重启后继续' });
  await fixture.queues.guide(fixture.session.id, {
    requestId: 'guide-restart', turnId: 'turn-1', content: '重启前引导', fallback: 'reject',
  });
  const recovered = fixture.operations.recoverInterrupted();
  assert.equal(recovered, 1);
  fixture.endTurn();
  fixture.queues.advance(fixture.session.id);
  assert.equal(fixture.started.length, 0);
  assert.equal(fixture.operations.get(fixture.session.id, 'guide-restart').state, 'uncertain');
  const paused = fixture.queues.get(fixture.session.id);
  fixture.queues.edit(fixture.session.id, { revision: paused.revision, op: 'resume' });
  assert.equal(fixture.started.length, 1);
});

for (const outcome of ['missed', 'uncertain', 'reject']) {
  test(`外部引导迟到的 ${outcome} 结果即使被确认，下一次收尾仍须等待手动继续`, async t => {
    const f = guidanceQueueFixture(t, { receipt: outcome });
    const id = f.session.id;
    f.queues.add(id, { content: '旧任务' });
    const request = f.queues.guide(id, { requestId: 'late', turnId: 'turn-1', content: '改方向' });
    if (outcome !== 'reject') await request;
    f.endTurn();
    f.queues.advance(id);
    assert.match(f.queues.get(id).paused, /尚未确认/u);
    f.settle(outcome);
    if (outcome === 'reject') assert.equal((await request).operation.state, 'missed');
    await delay(0);
    assert.match(f.queues.get(id).paused, /未送达/u);
    const op = f.operations.get(id, 'late');
    assert.equal(op.state, outcome === 'reject' ? 'missed' : outcome);
    assert.ok(f.operations.acknowledge(id, 'late', op.revision));
    f.queues.advance(id);
    assert.equal(f.started.length, 0);
    const paused = f.queues.get(id);
    assert.ok(paused.paused);
    f.queues.edit(id, { revision: paused.revision, op: 'resume' });
    assert.deepEqual(f.started.map(input => input.content), ['旧任务']);
  });
}

test('旧库清理只移除已脱离队列的内置引导，仍在队列中的正文和外部引导保留', t => {
  const { operations, session, queues, store } = guidanceQueueFixture(t);
  const q = queues.add(session.id, { content: '保留' });
  q.items[0].targetTurnId = 'turn-1';
  store.run('UPDATE session_queues SET items_json=? WHERE session_id=?', JSON.stringify(q.items), session.id);
  const now = new Date().toISOString();
  for (const requestId of ['removed', 'external', q.items[0].id]) {
    operations.insert({
      sessionId: session.id, requestId, kind: 'guidance', targetTurnId: 'turn-1', state: 'missed',
      revision: 1, input: { content: '保留' }, payloadHash: '', queueRevision: 0, routeRevision: '',
      channel: requestId === 'external' ? 'steer' : 'step', createdAt: now, updatedAt: now,
    });
  }
  operations.prune();
  assert.equal(operations.get(session.id, 'removed').input.content, '');
  assert.equal(operations.prune(Date.now() + 30 * 86400000), 1);
  assert.deepEqual(operations.list(session.id).map(op => op.requestId), ['external', q.items[0].id]);
});

test('真实 HTTP 入口将手动、自动和确认推荐的自由编排各入队一次，满队列回滚触发记录', async t => {
  const { api, path, get, add, edit, release, workspaceId } = await fixture(t);
  const sessionId = path.split('/').at(-1);
  await api(path + '/messages', { content: '等待' });
  const create = mode => api('/orchestration/dags', {
    engine: 'dag-v1', name: mode, description: '', globalPrompt: '全局要求',
    trigger: { mode, useWhen: '', examples: [], workspaceIds: [workspaceId], includeGroups: [['match-' + mode]], excludePhrases: [] },
    nodes: [{
      id: 'agent', kind: 'agent', title: '检查', modulePrompt: '', prompt: '检查需求',
      harnessId: 'creaone-native', modelId: '', modelSource: 'inherit', access: 'read_only', outputMode: 'text',
      outputFormat: '', assignmentTargets: [], approvalMessage: '', x: 0, y: 0,
    }],
    edges: [], reworkRules: [], execution: { maxConcurrency: 4, requireIsolationForParallelWrites: true },
  });
  const template = await create('manual');
  const manual = await api(path + '/queue/dags', {
    graphId: template.graphId, revision: template.revision, prompt: '旧需求', triggerSource: 'manual', triggerReason: '手动',
  });
  const runIds = [manual.dagRunId];
  const trigger = '/orchestration/dags/trigger';
  for (const mode of ['auto', 'recommend']) {
    const saved = await create(mode);
    const body = { sessionId, messageId: mode, text: 'match-' + mode };
    if (mode === 'recommend') Object.assign(body, { confirmedGraphId: saved.graphId, confirmedRevision: saved.revision });
    const result = await api(trigger, body);
    assert.equal(result.action, 'started');
    runIds.push(result.run.id);
    assert.equal((await api(trigger, body)).action, 'already_claimed');
  }
  const queue = await get();
  assert.deepEqual(queue.items.map(item => item.runId), runIds);
  assert.deepEqual(queue.items.map(item => item.title), ['manual', 'auto', 'recommend']);
  await edit(queue, 'edit', { id: queue.items[0].id, content: '新需求' });
  assert.equal((await api('/dag-runs/' + manual.dagRunId)).prompt, '新需求');
  for (let i = 3; i < 20; i++) await add('占位');
  const retry = { sessionId, messageId: 'full', text: 'match-auto' };
  await api(trigger, retry, 'POST', 40001);
  assert.equal((await api(path + '/dags')).length, 3);
  const history = (await api(path + '/events')).filter(event => event.type === 'user_message');
  assert.deepEqual(history.map(event => event.payload.content), ['等待', '新需求', 'match-auto', 'match-recommend']);
  const full = await get();
  await edit(full, 'remove', { id: full.items.at(-1).id });
  assert.equal((await api(trigger, retry)).action, 'started');
  await edit(await get(), 'pause');
  release();
});

test('等待外部引导时另有暂停原因，确认送达也不能恢复旧队列', async t => {
  const f = guidanceQueueFixture(t);
  const id = f.session.id;
  f.queues.add(id, { content: '旧任务' });
  await f.queues.guide(id, { requestId: 'late', turnId: 'turn-1', content: '补充' });
  f.queues.advance(id);
  assert.match(f.queues.get(id).paused, /尚未确认/u);
  f.queues.pause(id, '已登记停止并发送');
  f.endTurn();
  f.settle('delivered');
  await delay(0);
  assert.equal(f.queues.get(id).paused, '已登记停止并发送');
  assert.equal(f.started.length, 0);
});

/** 真实 MessageQueues + 可编程启动结果，验证临时阻塞分类与自愈（不靠文案猜测）。 */
function queueUnitFixture(t) {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-queue-unit-')));
  const store = new Store(dir);
  const session = store.createSession({ workspaceId: 'personal', title: '队列单元', permissionMode: 'workspace' });
  const state = { busy: true, pending: false, guidanceBlock: null, priorityPending: false };
  const attempts = [];
  const started = [];
  const outcomes = [];
  const agent = {
    activeTurnId: () => undefined,
    supportsSteering: () => false,
    acceptsInstruction: () => true,
    canSteer: () => false,
    usesStepSteering: () => false,
    start(id, input, accept, reject, _route, execution) {
      attempts.push({ id, content: input.content, execution });
      const outcome = outcomes.shift();
      if (typeof outcome === 'function') outcome();
      if (outcome instanceof Error) throw outcome;
      if (outcome?.asyncReject) {
        queueMicrotask(() => reject(outcome.asyncReject));
        return { turnId: 'turn-async', ready: Promise.reject(outcome.asyncReject) };
      }
      started.push(input.content);
      accept?.(`turn-${attempts.length}`);
      return { turnId: `turn-${attempts.length}`, ready: Promise.resolve() };
    },
  };
  const makeQueues = () => new MessageQueues({
    store,
    publish() {},
    agent,
    hasPending: () => state.pending,
    acceptsInstruction: () => true,
    checkAvailable() {},
    isBusy: () => state.busy,
    async startWorkflow() {},
    async startDag() {},
    priority: { pending: () => state.priorityPending, settle() {} },
    guidance: { queueBlock: () => state.guidanceBlock, receiptState: () => undefined },
  });
  const queues = makeQueues();
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return {
    store, session, queues, makeQueues, state, attempts, started, outcomes,
    pauseMeta: id => ({ ...store.get(
      'SELECT pause_kind AS kind, pause_item_id AS itemId FROM session_queues WHERE session_id=?', id) }),
    newSession: title => store.createSession({ workspaceId: 'personal', title, permissionMode: 'workspace' }),
  };
}

const blockerError = () => retryableBlockerError(40301, '该工作区已有进行中的写入', 'workspace_write_busy');

test('临时阻塞队首先失败后自愈恰好启动一次，暂停文案保留原错误信息', t => {
  const f = queueUnitFixture(t);
  const id = f.session.id;
  const queued = f.queues.add(id, { content: '等锁释放' });
  f.state.busy = false;
  f.outcomes.push(blockerError());
  f.queues.advance(id);
  const paused = f.queues.get(id);
  assert.equal(paused.paused, '等待自动继续：该工作区已有进行中的写入');
  assert.deepEqual(f.pauseMeta(id), { kind: 'retryable_blocker', itemId: queued.items[0].id });
  assert.equal(f.attempts.length, 1);
  // 唤醒扫描自愈：清暂停后走原闸门启动，重复唤醒不重复启动。
  f.queues.wakeRetryableBlocked();
  assert.deepEqual(f.started, ['等锁释放']);
  assert.equal(f.queues.get(id).items.length, 0);
  assert.equal(f.queues.get(id).paused, null);
  f.queues.wakeRetryableBlocked();
  f.queues.advance(id);
  assert.equal(f.attempts.length, 2);
});

test('异步预检撞临时阻塞同样落 retryable_blocker，唤醒后启动一次', async t => {
  const f = queueUnitFixture(t);
  const id = f.session.id;
  f.queues.add(id, { content: '异步等锁' });
  f.state.busy = false;
  f.outcomes.push({ asyncReject: retryableBlockerError(40901, '仍有可写后台任务在执行', 'background_write_active') });
  f.queues.advance(id);
  await delay(0);
  assert.match(f.queues.get(id).paused, /^等待自动继续：仍有可写后台任务/u);
  assert.equal(f.pauseMeta(id).kind, 'retryable_blocker');
  f.queues.wakeRetryableBlocked();
  assert.deepEqual(f.started, ['异步等锁']);
  assert.equal(f.attempts.length, 2);
});

test('无结构化标记的同文案失败仍是 head_failure，唤醒不重试', t => {
  const f = queueUnitFixture(t);
  const id = f.session.id;
  const queued = f.queues.add(id, { content: '文案相同但无标记' });
  f.state.busy = false;
  f.outcomes.push(new ApiError(40301, '该工作区已有进行中的写入'));
  f.queues.advance(id);
  assert.equal(f.queues.get(id).paused, '该工作区已有进行中的写入');
  assert.deepEqual(f.pauseMeta(id), { kind: 'head_failure', itemId: queued.items[0].id });
  f.queues.wakeRetryableBlocked();
  f.queues.advance(id);
  assert.equal(f.attempts.length, 1, 'head_failure 不得自动重试');
});

test('手动与审批暂停覆盖临时阻塞后不再自愈', t => {
  const f = queueUnitFixture(t);
  const id = f.session.id;
  f.queues.add(id, { content: '先等锁' });
  f.state.busy = false;
  f.outcomes.push(blockerError());
  f.queues.advance(id);
  assert.equal(f.pauseMeta(id).kind, 'retryable_blocker');
  const manual = f.queues.edit(id, { revision: f.queues.get(id).revision, op: 'pause' });
  assert.equal(manual.paused, '已手动暂停');
  assert.equal(f.pauseMeta(id).kind, 'manual');
  f.queues.wakeRetryableBlocked();
  f.queues.advance(id);
  assert.equal(f.attempts.length, 1, '手动暂停覆盖后唤醒不得启动');
  f.queues.edit(id, { revision: f.queues.get(id).revision, op: 'resume' });
  assert.deepEqual(f.started, ['先等锁']);

  const other = f.newSession('审批覆盖');
  f.state.busy = true;
  f.queues.add(other.id, { content: '审批前等锁' });
  f.state.busy = false;
  f.outcomes.push(blockerError());
  f.queues.advance(other.id);
  assert.equal(f.pauseMeta(other.id).kind, 'retryable_blocker');
  f.state.pending = true;
  f.queues.add(other.id, { content: '审批期间追加' });
  assert.equal(f.pauseMeta(other.id).kind, 'approval');
  f.state.pending = false;
  f.queues.wakeRetryableBlocked();
  f.queues.advance(other.id);
  assert.equal(f.attempts.filter(attempt => attempt.id === other.id).length, 1, '审批暂停覆盖后不得自愈');
});

test('移除或移走被临时阻塞的队首后清除暂停并推进新队首', async t => {
  const f = queueUnitFixture(t);
  const id = f.session.id;
  const first = f.queues.add(id, { content: '被阻塞的队首' });
  f.queues.add(id, { content: '下一条' });
  f.state.busy = false;
  f.outcomes.push(blockerError());
  f.queues.advance(id);
  assert.equal(f.pauseMeta(id).kind, 'retryable_blocker');
  f.queues.edit(id, { revision: f.queues.get(id).revision, op: 'remove', id: first.items[0].id });
  await delay(0);
  assert.deepEqual(f.started, ['下一条']);
  assert.equal(f.queues.get(id).paused, null);

  const other = f.newSession('移动队首');
  f.state.busy = true;
  const moved = f.queues.add(other.id, { content: '原队首' });
  f.queues.add(other.id, { content: '新队首' });
  f.state.busy = false;
  f.outcomes.push(blockerError());
  f.queues.advance(other.id);
  assert.equal(f.pauseMeta(other.id).kind, 'retryable_blocker');
  f.queues.edit(other.id, {
    revision: f.queues.get(other.id).revision, op: 'move', id: moved.items[0].id, direction: 'down',
  });
  await delay(0);
  assert.deepEqual(f.started, ['下一条', '新队首']);
  assert.deepEqual(f.queues.get(other.id).items.map(item => item.input.content), ['原队首']);
  assert.equal(f.queues.get(other.id).paused, null);
});

test('跨会话持锁时 B 撞锁等待，A 释放后 B 自动启动恰好一次', async t => {
  const f = queueUnitFixture(t);
  const id = f.session.id;
  let queues;
  const lock = new WorkspaceWriteLock({ onRelease: () => queues.wakeRetryableBlocked() });
  queues = f.queues;
  const releaseA = lock.acquireSession('/repo', 'session-a', 'turn-a');
  // B 每次启动先抢同一把写锁：A 持有时抛带标记的 busy，A 释放后成功并立即释放。
  const acquireB = () => { const release = lock.acquireSession('/repo', id, `turn-b-${f.attempts.length}`); release(); };
  f.outcomes.push(acquireB, acquireB);
  f.queues.add(id, { content: 'B 等 A 释放' });
  f.state.busy = false;
  f.queues.advance(id);
  assert.equal(f.pauseMeta(id).kind, 'retryable_blocker');
  assert.equal(f.attempts.length, 1);
  releaseA();
  await delay(0);
  assert.deepEqual(f.started, ['B 等 A 释放']);
  assert.equal(f.attempts.length, 2);
  await delay(0);
  assert.equal(f.attempts.length, 2, '释放唤醒只启动一次');
});

test('add blockedReason 空闲入队落 retryable_blocker，已有手动暂停保留，容量满抛错不落盘', t => {
  const f = queueUnitFixture(t);
  const id = f.session.id;
  f.state.busy = false;
  const queued = f.queues.add(id, { content: '直启改入队' }, { executionRunId: 'run-1', blockedReason: '写锁被占' });
  assert.equal(queued.paused, '等待自动继续：写锁被占');
  assert.deepEqual(f.pauseMeta(id), { kind: 'retryable_blocker', itemId: queued.items[0].id });
  f.queues.wakeRetryableBlocked();
  assert.deepEqual(f.started, ['直启改入队']);

  const other = f.newSession('手动暂停保留');
  f.state.busy = true;
  f.queues.add(other.id, { content: '已有项' });
  f.queues.edit(other.id, { revision: f.queues.get(other.id).revision, op: 'pause' });
  const kept = f.queues.add(other.id, { content: '阻塞改入队' }, { blockedReason: '写锁被占' });
  assert.equal(kept.paused, '已手动暂停');
  assert.equal(f.pauseMeta(other.id).kind, 'manual');

  const full = f.newSession('容量满');
  f.state.busy = true;
  for (let i = 0; i < 20; i++) f.queues.add(full.id, { content: `占位${i}` });
  assert.throws(
    () => f.queues.add(full.id, { content: '超额' }, { blockedReason: '写锁被占' }),
    error => error.code === 40001,
  );
  assert.equal(f.queues.get(full.id).items.length, 20);
  assert.equal(f.pauseMeta(full.id).kind, null);
});

/** 模拟重启：新 MessageQueues 构造器先 fail-safe 全暂停，再由 resumeAfterRestart 分级。 */
function restartQueues(f) {
  f.state.busy = false;
  return f.makeQueues();
}

test('重启后合格普通队列自动启动恰好一次，重复恢复幂等', t => {
  const f = queueUnitFixture(t);
  const id = f.session.id;
  f.store.append(id, 'system', 'turn_completed', { sessionId: id, turnId: 'old-turn' });
  f.queues.add(id, { content: '重启后第一条' });
  f.queues.add(id, { content: '重启后第二条' });
  const restarted = restartQueues(f);
  assert.equal(f.pauseMeta(id).kind, 'restart', '构造器保持 fail-safe 全暂停');
  assert.equal(f.attempts.length, 0);
  restarted.resumeAfterRestart();
  assert.deepEqual(f.started, ['重启后第一条']);
  assert.deepEqual(restarted.get(id).items.map(item => item.input.content), ['重启后第二条']);
  assert.equal(restarted.get(id).paused, null);
  restarted.resumeAfterRestart();
  assert.equal(f.attempts.length, 1, '重复恢复不得重复启动');
});

test('重启后上一轮中断保持暂停并说明原因，重复恢复不写库', t => {
  const f = queueUnitFixture(t);
  const id = f.session.id;
  f.queues.add(id, { content: '中断后排队' });
  f.store.append(id, 'system', 'turn_started', { sessionId: id, turnId: 'old-turn' });
  f.store.append(id, 'system', 'turn_error', { sessionId: id, turnId: 'old-turn', interrupted: true });
  const restarted = restartQueues(f);
  restarted.resumeAfterRestart();
  const paused = restarted.get(id);
  assert.match(paused.paused, /上一轮已中断/u);
  assert.equal(f.pauseMeta(id).kind, 'restart');
  assert.equal(f.attempts.length, 0);
  restarted.resumeAfterRestart();
  assert.equal(restarted.get(id).revision, paused.revision, '文案未变化时不得重复写库');
  assert.equal(f.attempts.length, 0);
});

test('重启后权限收紧、放宽或缺失都保持人工', t => {
  const f = queueUnitFixture(t);
  const cases = [
    ['收紧', session => f.store.updateSession(session.id, { permissionMode: 'standard' })],
    ['放宽', session => f.store.updateSession(session.id, { permissionMode: 'full' })],
    ['缺失', session => {
      const q = f.queues.get(session.id);
      delete q.items[0].input.permissionMode;
      f.store.run('UPDATE session_queues SET items_json=? WHERE session_id=?', JSON.stringify(q.items), session.id);
    }],
  ];
  for (const [name, mutate] of cases) {
    const session = f.newSession(`权限${name}`);
    f.state.busy = true;
    f.queues.add(session.id, { content: `权限${name}消息` });
    mutate(session);
    const restarted = restartQueues(f);
    restarted.resumeAfterRestart();
    assert.match(restarted.get(session.id).paused, /权限与当前会话不一致/u, name);
    assert.equal(f.pauseMeta(session.id).kind, 'restart', name);
  }
  assert.equal(f.attempts.length, 0);
});

test('重启后 targetTurn、uncertain guidance、executionRun、workflow、dag 与手动暂停各保持人工', t => {
  const f = queueUnitFixture(t);
  const sessions = {};
  const setup = (name, add) => {
    const session = f.newSession(name);
    sessions[name] = session;
    f.state.busy = true;
    add(session);
    return session;
  };
  setup('targetTurn', session => {
    const q = f.queues.add(session.id, { content: '本轮补充' });
    q.items[0].targetTurnId = 'old-turn';
    f.store.run('UPDATE session_queues SET items_json=? WHERE session_id=?', JSON.stringify(q.items), session.id);
  });
  setup('guidance', session => f.queues.add(session.id, { content: '引导待核对' }));
  setup('executionRun', session => f.queues.add(session.id, { content: '任务执行' }, { executionRunId: 'run-1' }));
  setup('workflow', session => f.queues.addWorkflow(session.id, { prompt: '编排', mode: 'review_only' }));
  setup('dag', session => f.queues.addDag(session.id, 'dag-1', { title: '自由流程', prompt: '需求', attachmentCount: 0 }));
  setup('manual', session => {
    f.queues.add(session.id, { content: '手动暂停' });
    f.queues.edit(session.id, { revision: f.queues.get(session.id).revision, op: 'pause' });
  });
  const restarted = restartQueues(f);
  // guidance 阻塞只对该会话生效时用全局 stub 会误伤其他会话，改为逐队恢复前单独设置：
  // 先恢复其余队列（guidance 会话此时也会被判定合格并启动，故先给它打上手动暂停隔离）。
  const guidanceSession = sessions.guidance;
  restarted.edit(guidanceSession.id, { revision: restarted.get(guidanceSession.id).revision, op: 'pause' });
  restarted.resumeAfterRestart();
  assert.match(restarted.get(sessions.targetTurn.id).paused, /本轮补充/u);
  assert.match(restarted.get(sessions.executionRun.id).paused, /任务执行消息/u);
  assert.match(restarted.get(sessions.workflow.id).paused, /编排任务/u);
  assert.match(restarted.get(sessions.dag.id).paused, /编排任务/u);
  assert.equal(restarted.get(sessions.manual.id).paused, '已手动暂停');
  assert.equal(f.pauseMeta(sessions.manual.id).kind, 'manual');
  assert.equal(f.attempts.length, 0);

  // uncertain guidance：把该队改回 restart 并设置阻塞后单独判定。
  f.store.run(
    "UPDATE session_queues SET paused='应用已重启，请确认后继续', pause_kind='restart', pause_item_id=NULL WHERE session_id=?",
    guidanceSession.id,
  );
  f.state.guidanceBlock = { requestId: 'guide-1', revision: 1, state: 'uncertain' };
  restarted.resumeAfterRestart();
  assert.match(restarted.get(guidanceSession.id).paused, /外部引导结果待核对/u);
  assert.equal(f.pauseMeta(guidanceSession.id).kind, 'restart');
  assert.equal(f.attempts.length, 0);
});

test('重启后待审批、priority 未决与残留可写后台任务保持人工', t => {
  const f = queueUnitFixture(t);
  const approvalSession = f.newSession('待审批');
  const prioritySession = f.newSession('priority');
  const backgroundSession = f.newSession('后台任务');
  for (const session of [approvalSession, prioritySession, backgroundSession]) {
    f.state.busy = true;
    f.queues.add(session.id, { content: '等待确认' });
  }
  f.store.createAgentTask({
    id: 'bg-restart-1', sessionId: backgroundSession.id, parentTurnId: 'old-turn',
    masterHarness: 'creaone-native', workerHarness: 'creaone-native', role: 'worker',
    taskPrompt: '后台写入', mode: 'workspace_write', modelId: 'model-1',
    fileScope: null, modelSource: null, sharedConnectionId: null, providerName: null, connectionName: null,
  });
  const restarted = restartQueues(f);
  // 全局 stub 逐项隔离：先只开审批，其余两队用手动暂停隔离后依次放开。
  for (const session of [prioritySession, backgroundSession]) {
    restarted.edit(session.id, { revision: restarted.get(session.id).revision, op: 'pause' });
  }
  f.state.pending = true;
  restarted.resumeAfterRestart();
  assert.match(restarted.get(approvalSession.id).paused, /需要审批/u);
  f.state.pending = false;
  restarted.edit(approvalSession.id, { revision: restarted.get(approvalSession.id).revision, op: 'pause' });

  const resetToRestart = session => f.store.run(
    "UPDATE session_queues SET paused='应用已重启，请确认后继续', pause_kind='restart', pause_item_id=NULL WHERE session_id=?",
    session.id,
  );
  resetToRestart(prioritySession);
  f.state.priorityPending = true;
  restarted.resumeAfterRestart();
  assert.match(restarted.get(prioritySession.id).paused, /停止当前轮并发送/u);
  f.state.priorityPending = false;
  restarted.edit(prioritySession.id, { revision: restarted.get(prioritySession.id).revision, op: 'pause' });

  resetToRestart(backgroundSession);
  restarted.resumeAfterRestart();
  assert.match(restarted.get(backgroundSession.id).paused, /仍有可写后台任务/u);
  assert.equal(f.attempts.length, 0);
});

test('重启后多项中第二项不合格则整队不自动启动', t => {
  const f = queueUnitFixture(t);
  const id = f.session.id;
  f.queues.add(id, { content: '合格队首' });
  f.queues.add(id, { content: '不合格第二项' }, { executionRunId: 'run-2' });
  const restarted = restartQueues(f);
  restarted.resumeAfterRestart();
  assert.equal(f.attempts.length, 0, 'FIFO 不跳项，第二项不合格整队保持人工');
  assert.equal(restarted.get(id).items.length, 2);
  assert.equal(f.pauseMeta(id).kind, 'restart');
});

test('重启后 retryable_blocker 合格自动继续，不合格转 restart', t => {
  const f = queueUnitFixture(t);
  const id = f.session.id;
  f.queues.add(id, { content: '重启前等锁' });
  f.state.busy = false;
  f.outcomes.push(blockerError());
  f.queues.advance(id);
  assert.equal(f.pauseMeta(id).kind, 'retryable_blocker');
  const restarted = restartQueues(f);
  assert.equal(f.pauseMeta(id).kind, 'retryable_blocker', '构造器不得覆盖临时阻塞暂停');
  restarted.resumeAfterRestart();
  assert.deepEqual(f.started, ['重启前等锁']);
  restarted.resumeAfterRestart();
  assert.equal(f.attempts.length, 2, '合格恢复只启动一次');

  const other = f.newSession('retryable 不合格');
  f.state.busy = true;
  f.queues.add(other.id, { content: '等锁但权限变了' });
  f.state.busy = false;
  f.outcomes.push(blockerError());
  f.queues.advance(other.id);
  assert.equal(f.pauseMeta(other.id).kind, 'retryable_blocker');
  f.store.updateSession(other.id, { permissionMode: 'standard' });
  const restartedOther = restartQueues(f);
  restartedOther.resumeAfterRestart();
  assert.equal(f.pauseMeta(other.id).kind, 'restart', 'retryable 不合格应转 restart 人工');
  assert.match(restartedOther.get(other.id).paused, /权限与当前会话不一致/u);
  assert.equal(f.attempts.filter(attempt => attempt.id === other.id).length, 1);
});

test('重启自动启动失败按分类落暂停且不自旋', t => {
  const f = queueUnitFixture(t);
  const id = f.session.id;
  f.queues.add(id, { content: '重启后启动失败' });
  const restarted = restartQueues(f);
  f.outcomes.push(new ApiError(50001, '引擎不可用'));
  restarted.resumeAfterRestart();
  assert.equal(f.pauseMeta(id).kind, 'head_failure');
  restarted.resumeAfterRestart();
  assert.equal(f.attempts.length, 1, 'head_failure 后重复恢复不重试');

  const other = f.newSession('重启后撞锁');
  f.state.busy = true;
  f.queues.add(other.id, { content: '重启后仍被占用' });
  const restartedOther = restartQueues(f);
  f.outcomes.push(blockerError());
  restartedOther.resumeAfterRestart();
  assert.equal(f.pauseMeta(other.id).kind, 'retryable_blocker');
  assert.match(restartedOther.get(other.id).paused, /^等待自动继续：/u);
  assert.equal(f.attempts.filter(attempt => attempt.id === other.id).length, 1);
});

test('重启后用户消息已落库但轮次未结算时不自动启动下一条', t => {
  const f = queueUnitFixture(t);
  const id = f.session.id;
  // 上一轮正常完成，随后一条用户消息已落库、turn_started 尚未落库就崩溃：
  // 最新轮次终态仍是 turn_completed，但这条消息本身是未决任务证据。
  f.store.append(id, 'system', 'turn_completed', { sessionId: id, turnId: 'done-turn' });
  f.store.append(id, 'user', 'user_message', { sessionId: id, turnId: 'unsettled-turn', content: '崩溃前已落库的消息' });
  f.queues.add(id, { content: '不得跳过未决消息自动启动' });
  const other = f.newSession('无终态未结算');
  f.state.busy = true;
  f.store.append(other.id, 'user', 'user_message', { sessionId: other.id, turnId: 'first-turn', content: '首轮未结算' });
  f.queues.add(other.id, { content: '同样不得自动启动' });
  const restarted = restartQueues(f);
  restarted.resumeAfterRestart();
  assert.equal(f.attempts.length, 0, '存在未结算用户消息时不得自动继续队列');
  assert.match(restarted.get(id).paused, /未结算|未决/u);
  assert.match(restarted.get(other.id).paused, /未结算|未决/u);
  assert.equal(f.pauseMeta(id).kind, 'restart');
  assert.equal(f.pauseMeta(other.id).kind, 'restart');
  restarted.resumeAfterRestart();
  assert.equal(f.attempts.length, 0, '重复恢复仍不得启动');
});

test('重启后上一轮 outcome_unknown 时不自动启动下一条', t => {
  const f = queueUnitFixture(t);
  const id = f.session.id;
  f.store.append(id, 'user', 'user_message', { sessionId: id, turnId: 'unknown-turn', content: '结果未知的任务' });
  f.store.append(id, 'system', 'turn_started', { sessionId: id, turnId: 'unknown-turn' });
  f.store.append(id, 'system', 'turn_error', {
    sessionId: id, turnId: 'unknown-turn', code: 50001, message: '引擎断开',
    outcomeStatus: 'outcome_unknown', errorCategory: 'outcome_unknown', sideEffectsObserved: true,
  });
  f.queues.add(id, { content: '不得越过结果未知轮次自动启动' });
  const restarted = restartQueues(f);
  restarted.resumeAfterRestart();
  assert.equal(f.attempts.length, 0, 'outcome_unknown 可能已产生副作用，不得自动继续队列');
  assert.match(restarted.get(id).paused, /结果.*待核对|outcome_unknown/u);
  assert.equal(f.pauseMeta(id).kind, 'restart');
  restarted.resumeAfterRestart();
  assert.equal(f.attempts.length, 0, '重复恢复仍不得启动');
});

test('重启后已结算失败、后续已完成与导入历史不误拦自动继续', t => {
  const f = queueUnitFixture(t);
  const failed = f.newSession('明确失败已结算');
  const proceeded = f.newSession('未知后已继续');
  const imported = f.newSession('导入历史');
  for (const session of [failed, proceeded, imported]) {
    f.state.busy = true;
    f.queues.add(session.id, { content: `${session.title}的排队消息` });
  }
  f.store.append(failed.id, 'user', 'user_message', { sessionId: failed.id, turnId: 'failed-turn', content: '明确失败' });
  f.store.append(failed.id, 'system', 'turn_started', { sessionId: failed.id, turnId: 'failed-turn' });
  f.store.append(failed.id, 'system', 'turn_error', {
    sessionId: failed.id, turnId: 'failed-turn', code: 50001, message: '明确失败',
    outcomeStatus: 'failed', confirmedZeroExecution: true,
  });
  // outcome_unknown 之后用户已手动继续并完成一轮：未决证据已被后续终态覆盖。
  f.store.append(proceeded.id, 'system', 'turn_error', {
    sessionId: proceeded.id, turnId: 'unknown-turn', code: 50001, message: '结果未知',
    outcomeStatus: 'outcome_unknown',
  });
  f.store.append(proceeded.id, 'user', 'user_message', { sessionId: proceeded.id, turnId: 'next-turn', content: '手动继续' });
  f.store.append(proceeded.id, 'system', 'turn_started', { sessionId: proceeded.id, turnId: 'next-turn' });
  f.store.append(proceeded.id, 'system', 'turn_completed', { sessionId: proceeded.id, turnId: 'next-turn' });
  // 导入历史不写轮次事件，末尾是导入的用户消息也不是未决任务。
  f.store.append(imported.id, 'user', 'user_message', { content: '导入的历史提问', imported: true });
  const restarted = restartQueues(f);
  restarted.resumeAfterRestart();
  assert.deepEqual(
    [...f.started].sort(),
    ['导入历史的排队消息', '明确失败已结算的排队消息', '未知后已继续的排队消息'].sort(),
  );
});

test('旧编排报告启动补写不结算新轮次，未结算与 outcome_unknown 仍不自动继续', t => {
  const f = queueUnitFixture(t);
  // 真实编排报告补偿路径：旧编排轮次的报告投递待补偿，启动恢复时补写
  // assistant_message + turn_completed（旧 turnId），成为最新事件。
  const enqueueOldReport = (sessionId, turnId) => {
    const run = f.store.createWorkflowRun({
      sessionId, workspaceId: 'personal', turnId, prompt: '旧编排任务',
      mode: 'full', status: 'completed', currentPhase: 'completed', maxRounds: 1, profileSnapshot: {},
    });
    f.store.enqueueWorkflowChatDelivery({
      runId: run.id, attemptId: `attempt-${turnId}`, sessionId, turnId,
      runRevision: f.store.workflowRun(run.id).revision ?? 0,
    });
  };
  const unsettled = f.session;
  f.store.append(unsettled.id, 'user', 'user_message', { sessionId: unsettled.id, turnId: 'wf-old-turn', content: '旧编排任务' });
  enqueueOldReport(unsettled.id, 'wf-old-turn');
  // 报告补写前用户已发新消息且未结算（turn_started 未落库即崩溃）。
  f.store.append(unsettled.id, 'user', 'user_message', { sessionId: unsettled.id, turnId: 'new-unsettled-turn', content: '崩溃前的新消息' });
  f.queues.add(unsettled.id, { content: '不得越过未结算新消息自动启动' });

  const unknown = f.newSession('未知轮次加旧报告');
  f.store.append(unknown.id, 'user', 'user_message', { sessionId: unknown.id, turnId: 'wf-unknown-old', content: '更早的编排任务' });
  enqueueOldReport(unknown.id, 'wf-unknown-old');
  f.store.append(unknown.id, 'user', 'user_message', { sessionId: unknown.id, turnId: 'unknown-turn', content: '结果未知的任务' });
  f.store.append(unknown.id, 'system', 'turn_started', { sessionId: unknown.id, turnId: 'unknown-turn' });
  f.store.append(unknown.id, 'system', 'turn_error', {
    sessionId: unknown.id, turnId: 'unknown-turn', code: 50001, message: '引擎断开',
    outcomeStatus: 'outcome_unknown', errorCategory: 'outcome_unknown', sideEffectsObserved: true,
  });
  f.state.busy = true;
  f.queues.add(unknown.id, { content: '不得越过结果未知轮次自动启动' });

  // 护栏：补偿报告结算的正是最新轮次时，仍可自动继续。
  const sameTurn = f.newSession('同轮次报告结算');
  f.store.append(sameTurn.id, 'user', 'user_message', { sessionId: sameTurn.id, turnId: 'wf-current-turn', content: '本轮编排任务' });
  enqueueOldReport(sameTurn.id, 'wf-current-turn');
  f.queues.add(sameTurn.id, { content: '同轮次结算后自动启动' });

  const restarted = restartQueues(f);
  // 与启动顺序一致：先补偿编排报告，再分级恢复队列。
  assert.equal(recoverWorkflowChatDeliveries(f.store, () => '# 编排总结\n\n完成。', unsettled.id), 1);
  assert.equal(recoverWorkflowChatDeliveries(f.store, () => '# 编排总结\n\n完成。', unknown.id), 1);
  assert.equal(recoverWorkflowChatDeliveries(f.store, () => '# 编排总结\n\n完成。', sameTurn.id), 1);
  restarted.resumeAfterRestart();
  assert.deepEqual(f.started, ['同轮次结算后自动启动'],
    '旧报告补写的 turn_completed 只能结算其对应轮次，不得覆盖未结算/outcome_unknown 新轮次');
  assert.match(restarted.get(unsettled.id).paused, /未结算|未决/u);
  assert.match(restarted.get(unknown.id).paused, /结果.*待核对|outcome_unknown/u);
  assert.equal(f.pauseMeta(unsettled.id).kind, 'restart');
  assert.equal(f.pauseMeta(unknown.id).kind, 'restart');
  restarted.resumeAfterRestart();
  assert.deepEqual(f.started, ['同轮次结算后自动启动'], '重复恢复仍不得启动被拦队列');
});

test('停止终态已提交但暂停尚未写入时，重启仍须手动继续', t => {
  const f = queueUnitFixture(t);
  const sessionId = f.session.id;
  const scope = { sessionId, turnId: 'stopped' };
  f.queues.add(sessionId, { content: '不能自动发送' });
  f.store.append(sessionId, 'system', 'turn_started', scope);
  f.store.append(sessionId, 'system', 'turn_completed', { ...scope, finishReason: 'aborted' });
  const restarted = restartQueues(f);
  restarted.resumeAfterRestart();
  assert.deepEqual(f.started, []);
  assert.match(restarted.get(sessionId).paused, /已停止/u);
  assert.equal(restarted.get(sessionId).items.length, 1);
});
