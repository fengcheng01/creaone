import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createKeychain } from '../electron/keychain.ts';
import { buildMemoryContext } from '../src/runtime/memory-context.ts';
import { startRuntime } from './runtime-test-support.mjs';
import { PERSONAL_WORKSPACE_ID } from '../src/shared/contract.ts';
import { Store } from '../src/storage/db.ts';

function fixture(t) {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-memory-')));
  const store = new Store(home);
  t.after(() => { store.close(); rmSync(home, { recursive: true, force: true }); });
  return { home, store };
}

test('记忆支持原地编辑、启停与常驻，常驻优先且停用后不再注入上下文', async t => {
  const { store } = fixture(t);
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-memory-repo-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const workspace = store.createWorkspace({ name: '项目', kind: 'coding', rootPath: root });
  const personal = store.createMemory({ scope: 'user', title: '个人偏好', content: '回复使用中文' });
  assert.equal(personal.enabled, true);
  assert.equal(personal.pinned, false);

  // 常驻记忆更早创建：仍排在更近更新的普通记忆之前。
  const pinned = store.createMemory({ scope: 'project', workspaceId: workspace.id, title: '常驻约定', content: '提交前必须自测', pinned: true });
  const bulky = store.createMemory({ scope: 'project', workspaceId: workspace.id, title: '详细背景', content: 'a'.repeat(20_000) });
  const disabled = store.createMemory({ scope: 'project', workspaceId: workspace.id, title: '过期流程', content: '已废弃的旧流程' });
  assert.deepEqual(store.memories(workspace.id).map(memory => memory.id), [pinned.id, disabled.id, bulky.id, personal.id]);

  const stopped = store.updateMemory(disabled.id, { enabled: false });
  assert.equal(stopped.enabled, false);
  assert.equal(stopped.title, '过期流程');
  const context = buildMemoryContext(store, workspace.id);
  assert.match(context, /常驻约定\n提交前必须自测/u);
  assert.doesNotMatch(context, /已废弃的旧流程/u);
  assert.ok(Buffer.byteLength(context) <= 12_000);
  // 常驻记忆占用预算后，较新的长记忆只保留被裁剪的剩余部分。
  assert.match(context, /详细背景\na{100}/u);
  assert.equal(buildMemoryContext(store, PERSONAL_WORKSPACE_ID).includes('常驻约定'), false);

  // 排序依据的 updated_at 只有毫秒精度：同一毫秒内的两次更新会并列并退回创建顺序，等过了上一次更新的毫秒再编辑。
  while (Date.now() <= Date.parse(stopped.updatedAt)) await new Promise(resolve => setTimeout(resolve, 1));
  const edited = store.updateMemory(pinned.id, { title: '常驻约定（更新）', content: '合并前必须自测', pinned: false });
  assert.deepEqual(edited, { ...pinned, title: '常驻约定（更新）', content: '合并前必须自测', pinned: false, updatedAt: edited.updatedAt });
  assert.deepEqual(store.memories(workspace.id).map(memory => memory.id), [edited.id, disabled.id, bulky.id, personal.id]);
  const restarted = store.updateMemory(disabled.id, { enabled: true });
  assert.equal(restarted.enabled, true);
  assert.match(buildMemoryContext(store, workspace.id), /已废弃的旧流程/u);
  assert.throws(() => store.updateMemory('missing', { pinned: true }), { code: 40401 });
});

test('旧版本记忆表升级后默认启用且非常驻', async t => {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-memory-legacy-')));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const original = new Store(home);
  const legacyMemory = original.createMemory({ scope: 'user', title: '旧记忆', content: '升级前写入的内容' });
  original.close();
  const legacy = new DatabaseSync(join(home, 'creaone.sqlite'));
  legacy.exec('ALTER TABLE memories DROP COLUMN enabled; ALTER TABLE memories DROP COLUMN pinned');
  legacy.close();

  const upgraded = new Store(home);
  try {
    assert.deepEqual(upgraded.memories(), [{ ...legacyMemory, enabled: true, pinned: false }]);
    assert.equal(upgraded.updateMemory(legacyMemory.id, { pinned: true }).pinned, true);
  } finally {
    upgraded.close();
  }
});

test('记忆 PATCH 接口校验入参并跨重启保存，未鉴权请求被拒绝', { timeout: 30_000 }, async t => {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-memory-api-')));
  let runtime;
  t.after(async () => {
    await runtime?.close();
    rmSync(home, { recursive: true, force: true });
  });
  runtime = await startRuntime({ host: createKeychain(), home });
  const raw = async (path, method = 'GET', body) => {
    const response = await fetch(runtime.config.baseUrl + path, { method, body: JSON.stringify(body),
      headers: { Authorization: 'Bearer ' + runtime.config.token, 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(7000) });
    return { status: response.status, ...await response.json() };
  };
  const api = async (...args) => {
    const result = await raw(...args);
    assert.equal(result.code, 0, result.message);
    return result.data;
  };
  const created = await api('/memories', 'POST', { scope: 'user', title: '旧标题', content: '旧内容' });
  assert.deepEqual(created, { id: created.id, scope: 'user', workspaceId: null, title: '旧标题', content: '旧内容',
    enabled: true, pinned: false, updatedAt: created.updatedAt });
  const updated = await api('/memories/' + created.id, 'PATCH', { title: ' 新标题 ', pinned: true });
  assert.deepEqual(updated, { ...created, title: '新标题', pinned: true, updatedAt: updated.updatedAt });
  const final = await api('/memories/' + created.id, 'PATCH', { enabled: false });
  assert.equal(final.enabled, false);
  assert.equal((await api('/memories'))[0].enabled, false);
  for (const invalid of [{}, { title: '   ' }, { content: '' }, { scope: 'project' }, { enabled: 'yes' }]) {
    assert.equal((await raw('/memories/' + created.id, 'PATCH', invalid)).code, 40001);
  }
  assert.equal((await raw('/memories/missing', 'PATCH', { pinned: true })).code, 40401);
  assert.equal((await fetch(runtime.config.baseUrl + '/memories/' + created.id, { method: 'PATCH' })).status, 401);

  await runtime.close();
  runtime = await startRuntime({ host: createKeychain(), home });
  assert.deepEqual(await api('/memories'), [final]);
});
