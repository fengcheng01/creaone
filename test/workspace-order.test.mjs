import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { startRuntime } from './runtime-test-support.mjs';
import { Store } from '../src/storage/db.ts';

function tempDirectory(t, prefix) {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return home;
}

test('旧库工作空间迁移后保留原顺序，重排可持久化且非法集合不会部分写入', (t) => {
  const home = tempDirectory(t, 'creaone-workspace-order-');
  const legacy = new DatabaseSync(join(home, 'creaone.sqlite'));
  legacy.exec(`
    CREATE TABLE workspaces (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL, root_path TEXT, last_opened_at TEXT NOT NULL
    );
    INSERT INTO workspaces VALUES
      ('personal', '个人助手空间', 'personal', NULL, '2026-01-01T00:00:00.000Z'),
      ('alpha', 'Alpha', 'personal', NULL, '2026-01-02T00:00:00.000Z'),
      ('beta', 'Beta', 'personal', NULL, '2026-01-03T00:00:00.000Z');
  `);
  legacy.close();

  const store = new Store(home);
  try {
    const columns = store.db.prepare('PRAGMA table_info(workspaces)').all();
    assert.ok(columns.some((column) => column.name === 'sort_order'));
    assert.deepEqual(store.workspaces().map((workspace) => workspace.id), ['beta', 'alpha', 'personal']);

    assert.deepEqual(
      store.reorderWorkspaces(['personal', 'beta', 'alpha']).map((workspace) => workspace.id),
      ['personal', 'beta', 'alpha'],
    );

    for (const invalid of [
      ['personal', 'personal', 'alpha'],
      ['personal', 'beta'],
      ['personal', 'beta', 'unknown'],
    ]) {
      assert.throws(() => store.reorderWorkspaces(invalid), {
        code: 40901,
        message: /工作空间列表已变化/u,
      });
      assert.deepEqual(store.workspaces().map((workspace) => workspace.id), ['personal', 'beta', 'alpha']);
    }

    const created = store.createWorkspace({ name: 'Gamma', kind: 'personal' });
    assert.equal(store.workspaces()[0].id, created.id);
    store.createSession({ workspaceId: created.id, title: 'Gamma 会话' });
    store.createSession({ workspaceId: 'personal', title: '首项新会话' });
    assert.equal(store.workspaces()[0].id, created.id);
  } finally {
    store.close();
  }

  const reopened = new Store(home);
  try {
    assert.deepEqual(
      reopened.workspaces().map((workspace) => workspace.name),
      ['Gamma', '个人助手空间', 'Beta', 'Alpha'],
    );
  } finally {
    reopened.close();
  }
});

test('工作空间排序接口返回完整顺序并拒绝重复、缺项和未知 ID', async (t) => {
  const temp = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-workspace-order-runtime-')));
  let runtime;
  t.after(async () => {
    await runtime?.close();
    rmSync(temp, { recursive: true, force: true });
  });
  runtime = await startRuntime({
    home: join(temp, 'runtime'),
    appPath: temp,
    externalHarnesses: [],
    host: { encrypt: (value) => value, decrypt: (value) => value },
  });
  const headers = {
    Authorization: 'Bearer ' + runtime.config.token,
    'Content-Type': 'application/json',
  };
  const request = async (route, method, body) => (await fetch(runtime.config.baseUrl + route, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(5000),
  })).json();
  const api = async (route, method, body) => {
    const response = await request(route, method, body);
    assert.equal(response.code, 0, JSON.stringify(response));
    return response.data;
  };

  const alpha = await api('/workspaces', 'POST', { name: 'Alpha', kind: 'personal' });
  const beta = await api('/workspaces', 'POST', { name: 'Beta', kind: 'personal' });
  const before = (await api('/workspaces', 'GET')).map((workspace) => workspace.id);
  assert.deepEqual(before.slice(0, 2), [beta.id, alpha.id]);

  const reorderedIds = [...before].reverse();
  const reordered = await api('/workspaces/order', 'PATCH', { ids: reorderedIds });
  assert.deepEqual(reordered.map((workspace) => workspace.id), reorderedIds);
  assert.deepEqual((await api('/workspaces', 'GET')).map((workspace) => workspace.id), reorderedIds);

  const invalid = [
    { ids: ['personal', 'personal'], code: 40001 },
    { ids: reorderedIds.slice(1), code: 40901 },
    { ids: [...reorderedIds.slice(0, -1), 'unknown'], code: 40901 },
    { ids: [], code: 40001 },
  ];
  for (const item of invalid) {
    const response = await request('/workspaces/order', 'PATCH', { ids: item.ids });
    assert.equal(response.code, item.code, JSON.stringify(response));
  }
  assert.deepEqual((await api('/workspaces', 'GET')).map((workspace) => workspace.id), reorderedIds);

  const gamma = await api('/workspaces', 'POST', { name: 'Gamma', kind: 'personal' });
  assert.equal((await api('/workspaces', 'GET'))[0].id, gamma.id);
});
