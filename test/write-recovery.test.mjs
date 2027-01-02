import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createKeychain } from '../electron/keychain.ts';
import { startRuntime } from './runtime-test-support.mjs';
import { Store } from '../src/storage/db.ts';
import { Snapshots } from '../src/storage/snapshots.ts';

function fixture(t) {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-recovery-')));
  // Windows 下仍被 SQLite 占用的目录无法删除，因此先逆序关闭句柄，再清理临时目录。
  const closers = [];
  t.after(async () => {
    for (const close of closers.reverse()) {
      try { await close(); } catch { /* 关闭失败不掩盖用例本身的结论 */ }
    }
    rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  const home = join(base, 'data');
  const root = join(base, 'workspace');
  mkdirSync(root);
  const db = new Store(home);
  const ws = db.createWorkspace({ kind: 'coding', name: '恢复', rootPath: root });
  const session = () => db.createSession({ workspaceId: ws.id }).id;
  const id = session(), other = session();
  db.close();
  return { home, root, id, other, file: join(root, 'note.txt'), track: close => closers.push(close) };
}

function openStore(data) {
  const store = new Store(data.home);
  data.track(() => store.close());
  return store;
}

// 子进程直接退出，保留真实 SQLite WAL 与磁盘文件，避免异常捕获路径代替崩溃恢复。
function crash({ home, root, id }, when, checkpoint = false) {
  const code = `
    import { Store } from './src/storage/db.ts';
    import { Snapshots } from './src/storage/snapshots.ts';
    const [home,root,id,when,checkpoint] = process.argv.slice(1);
    const store = new Store(home);
    const snapshots = new Snapshots(store,home);
    store.append(id,'system','turn_started',{sessionId:id,turnId:'interrupted'});
    if (checkpoint === 'yes') snapshots.trackCheckpoint('interrupted', () => true);
    if (when === 'before') {
      const prepare = snapshots.journal.prepare.bind(snapshots.journal);
      snapshots.journal.prepare = (...args) => { prepare(...args); process.exit(91); };
    }
    if (when === 'after') snapshots.journal.finish = () => process.exit(91);
    snapshots.write(id,'interrupted',root,'note.txt','new');
    if (when === 'committed') process.exit(91);
  `;
  const proc = spawnSync(process.execPath, ['--input-type=module', '-e', code, home, root, id, when, checkpoint ? 'yes' : 'no'],
    { encoding: 'utf8', cwd: new URL('../', import.meta.url) });
  assert.equal(proc.status, 91, proc.stderr);
}

async function start(data) {
  const runtime = await startRuntime({ host: createKeychain(), home: data.home, islandBridgePath: null, externalHarnesses: [] });
  data.track(() => runtime.close());
  return async (route, body) => {
    const response = await fetch(runtime.config.baseUrl + route, {
      method: body ? 'POST' : 'GET', headers: { Authorization: 'Bearer ' + runtime.config.token, 'Content-Type': 'application/json' },
      body: body && JSON.stringify(body),
    });
    return response.json();
  };
}

test('替换前退出：跨会话拒绝、状态重查、仅补写一次、可撤销', async t => {
  const data = fixture(t);
  writeFileSync(data.file, 'old');
  crash(data, 'before', true);
  const api = await start(data);
  const path = '/sessions/' + data.id;
  const list = path + '/write-recovery';
  const [review] = (await api(list)).data;
  assert.equal(review.canApply, true);
  assert.equal(review.source, 'checkpoint');
  assert.equal(review.state, 'unchanged');
  assert.match(review.preview, /\+new/u);
  assert.equal((await api('/activity')).data[0].recoveryCount, 1);
  assert.equal(readFileSync(data.file, 'utf8'), 'old');
  const decision = { observedHash: review.observedHash, decision: 'apply' };
  const action = list + '/' + review.id;
  assert.equal((await api(action.replace(data.id, data.other), decision)).code, 40401);
  assert.equal((await api(action, { ...decision, force: true })).code, 40001);
  writeFileSync(data.file, 'external');
  assert.equal((await api(action, decision)).code, 40901);
  assert.equal((await api(list)).data[0].state, 'conflict');
  assert.equal(readFileSync(data.file, 'utf8'), 'external');
  writeFileSync(data.file, 'old');
  const results = await Promise.all([api(action, decision), api(action, decision)]);
  assert.deepEqual(results.map(item => item.code).sort(), [0, 40401]);
  assert.equal(readFileSync(data.file, 'utf8'), 'new');
  assert.equal((await api(path + '/snapshots')).data.length, 1);
  assert.deepEqual((await api(list)).data, []);
  assert.equal((await api('/snapshots/' + review.id + '/revert', {})).code, 0);
  assert.equal(readFileSync(data.file, 'utf8'), 'old');
});

for (const phase of ['after', 'committed', 'checkpoint']) {
  test('替换后退出不重复写入，核对后只有一份可回滚快照 ' + phase, async t => {
    const data = fixture(t);
    crash(data, phase === 'checkpoint' ? 'committed' : phase, phase === 'checkpoint');
    const inode = statSync(data.file).ino;
    const api = await start(data);
    const path = '/sessions/' + data.id + '/write-recovery';
    const [item] = (await api(path)).data;
    assert.equal(item.state, 'applied');
    assert.equal(item.canApply, false);
    const endpoint = path + '/' + item.id;
    assert.equal((await api(endpoint, { decision: 'apply', observedHash: item.observedHash })).code, 40901);
    assert.equal((await api(endpoint, { decision: 'keep', observedHash: item.observedHash })).code, 0);
    assert.equal(statSync(data.file).ino, inode);
    assert.equal((await api('/sessions/' + data.id + '/snapshots')).data.length, 1);
    assert.equal((await api('/snapshots/' + item.id + '/revert', {})).code, 0);
    assert.equal(existsSync(data.file), false);
  });
}

test('替换前出现链接、暂存内容损坏均不能补写，放弃后清除待写正文', { skip: process.platform === 'win32' }, t => {
  const data = fixture(t);
  crash(data, 'before');
  const store = openStore(data);
  const snapshots = new Snapshots(store, data.home);
  snapshots.journal.recover();
  const [item] = snapshots.journal.list(data.id);
  symlinkSync(join(data.root, 'missing.txt'), data.file);
  assert.equal(snapshots.journal.list(data.id)[0].state, 'unavailable');
  const apply = () => snapshots.resolveWrite(data.id, item.id, { decision: 'apply', observedHash: '' });
  assert.throws(apply, { code: 40901 });
  rmSync(data.file);
  store.run('UPDATE file_writes SET proposed=?', Buffer.from('bad'));
  assert.throws(apply, { code: 40901 });
  assert.equal(existsSync(data.file), false);
  snapshots.resolveWrite(data.id, item.id, { decision: 'keep', observedHash: '' });
  assert.equal(store.get('SELECT proposed FROM file_writes').proposed, null);
  snapshots.journal.recover();
  assert.deepEqual(snapshots.journal.list(data.id), []);
});

test('只核对中断轮次的最终版本，已结束的写入不保留待写正文', t => {
  const data = fixture(t);
  const { home, root, id } = data;
  const store = openStore(data);
  const snapshots = new Snapshots(store, home);
  snapshots.write(id, 'done', root, 'finished', 'ok');
  store.append(id, 'system', 'turn_completed', { turnId: 'done' });
  store.append(id, 'system', 'turn_started', { turnId: 'active' });
  snapshots.write(id, 'active', root, 'note.txt', 'old');
  snapshots.write(id, 'active', root, 'note.txt', 'new');
  snapshots.journal.recover();
  assert.deepEqual(snapshots.journal.list(id).map(row => row.state), ['applied']);
  assert.equal(store.all('SELECT id FROM file_writes WHERE proposed IS NOT NULL OR snapshot_json IS NOT NULL').length, 0);
  store.deleteSession(id);
  assert.equal(store.all('SELECT id FROM file_writes').length, 0);
});

test('中断合并区分已写入、待写入和冲突，不提供单文件重放', t => {
  const data = fixture(t);
  const { home, root, id } = data;
  const store = openStore(data);
  const snapshots = new Snapshots(store, home);
  const state = { bytes: Buffer.from('next'), mode: 0o644 };
  for (const name of ['a', 'b', 'c']) snapshots.journal.prepare(id, 'merge', name, null, state);
  writeFileSync(join(root, 'a'), state.bytes);
  writeFileSync(join(root, 'c'), 'external');
  snapshots.recover();
  const rows = snapshots.journal.list(id);
  assert.deepEqual(rows.map(row => row.state), ['conflict', 'unchanged', 'applied']);
  for (const row of rows) {
    assert.equal(row.canApply, false);
    assert.throws(() => snapshots.resolveWrite(id, row.id, { observedHash: row.observedHash, decision: 'apply' }), { code: 40901 });
  }
  assert.equal(existsSync(join(root, 'b')), false);
  assert.equal(readFileSync(join(root, 'c'), 'utf8'), 'external');
});

test('同一项目有后续写入时即使恢复为原样也不能重放旧提案', t => {
  const data = fixture(t);
  writeFileSync(data.file, 'old');
  crash(data, 'before');
  const store = openStore(data);
  const snapshots = new Snapshots(store, data.home);
  snapshots.recover();
  const [item] = snapshots.journal.list(data.id);
  assert.equal(item.canApply, true);
  snapshots.write(data.other, 'next', data.root, 'note.txt', 'later');
  snapshots.write(data.other, 'next', data.root, 'note.txt', 'old');
  assert.equal(snapshots.journal.list(data.id)[0].canApply, false);
  assert.throws(() => snapshots.resolveWrite(data.id, item.id, { decision: 'apply', observedHash: item.beforeHash }), { code: 40901 });
});

test('Git 检查点正常结束后移除临时备份，不生成重复快照', t => {
  const data = fixture(t);
  const { home, root, id, file } = data;
  const store = openStore(data);
  const snapshots = new Snapshots(store, home);
  writeFileSync(file, 'old');
  const stop = snapshots.trackCheckpoint('git', () => true);
  snapshots.write(id, 'git', root, 'note.txt', 'changed');
  stop();
  const row = store.get('SELECT snapshot_json AS json, proposed FROM file_writes');
  assert.equal(row.proposed, null);
  const { snapshotPath } = JSON.parse(row.json);
  assert.equal(existsSync(snapshotPath), true);
  snapshots.settleCheckpoint(id, 'git', true);
  snapshots.recover();
  assert.deepEqual(snapshots.list(id), []);
  assert.equal(existsSync(snapshotPath), false);
});

test('缺少写前备份时拒绝补写，用户仍可保留现状并结束核对', t => {
  const data = fixture(t);
  writeFileSync(data.file, 'old');
  crash(data, 'before');
  const store = openStore(data);
  const snapshots = new Snapshots(store, data.home);
  snapshots.recover();
  const [initial] = snapshots.journal.list(data.id);
  rmSync(join(data.home, 'snapshots', data.id, 'interrupted', initial.id + '.bak'));
  const [updated] = snapshots.journal.list(data.id);
  assert.equal(updated.state, 'unavailable');
  assert.equal(updated.canApply, false);
  assert.throws(() => snapshots.resolveWrite(data.id, initial.id, { decision: 'apply', observedHash: initial.observedHash }), { code: 40901 });
  snapshots.resolveWrite(data.id, updated.id, { decision: 'keep', observedHash: updated.observedHash });
  assert.equal(readFileSync(data.file, 'utf8'), 'old');
  assert.deepEqual(snapshots.journal.list(data.id), []);
});
