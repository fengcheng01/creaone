import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, realpathSync, rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createKeychain } from '../electron/keychain.ts';
import { startRuntime } from '../src/runtime/server.ts';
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
  const hold = Promise.withResolvers();
  const model = await startFakeModel({ async respond({ task, toolCount, write }) {
    seen.push(task);
    if (task === '等待') await hold.promise;
    if (task === '申请写入' && !toolCount) writeToolCalls(write, ['write_file', { path: 'test.md', content: 'ok' }]);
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
    api, path, seen, session, release: hold.resolve, databasePath: join(dir, 'data', 'creaone.sqlite'),
    restart: async () => { await runtime.close(); runtime = await start(); },
    get: () => api(queue), add: (content, extra) => api(queue, { content, ...extra }),
    edit: (q, op, extra, code) => api(queue, { revision: q.revision, op, ...extra }, 'PATCH', code),
  };
}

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
