import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, realpathSync, rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createKeychain } from '../electron/keychain.ts';
import { MessageQueues } from '../src/runtime/message-queue.ts';
import { startRuntime } from '../src/runtime/server.ts';
import { Store } from '../src/storage/db.ts';
import { startFakeModel, writeToolCalls } from './fixtures/fake-model.mjs';

async function until(check) {
  for (let i = 0; i < 200; i++) {
    if (await check()) return;
    await delay(25);
  }
  assert.fail('等待队列状态超时');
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
    api, path, seen, requests, session, release: hold.resolve, databasePath: join(dir, 'data', 'creaone.sqlite'),
    restart: async () => { await runtime.close(); runtime = await start(); },
    get: () => api(queue), add: (content, extra) => api(queue, { content, ...extra }),
    edit: (q, op, extra, code) => api(queue, { revision: q.revision, op, ...extra }, 'PATCH', code),
  };
}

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
  // 确认结果后记录不再展示，但同一请求标识仍能查到结果。
  const resolved = await api(path + '/turn-input/operations/guide-late/resolve',
    { revision: missed.revision, action: 'acknowledge' });
  assert.equal(resolved.state, 'missed');
  assert.equal(resolved.content, undefined);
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
  const db = new DatabaseSync(databasePath);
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
  const db = new DatabaseSync(databasePath);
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
  const db = new DatabaseSync(databasePath);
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
  const db = new DatabaseSync(databasePath);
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

    const raw = new DatabaseSync(databasePath);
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
