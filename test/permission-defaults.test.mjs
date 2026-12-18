import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Store } from '../src/storage/db.ts';

function fixture(t) {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-perm-')));
  let store;
  t.after(() => {
    store?.close();
    rmSync(home, { recursive: true, force: true });
  });
  return { home, keep: (value) => { store = value; return value; } };
}

test('新会话默认权限：出厂标准、显式完整访问可继承、旧会话保持原模式', (t) => {
  const { home, keep } = fixture(t);
  const store = keep(new Store(home));
  const workspace = store.workspaces()[0];

  assert.equal(store.agentConfig().defaultPermissionMode, 'standard');
  const standard = store.createSession({ workspaceId: workspace.id, title: '标准会话' });
  assert.equal(standard.permissionMode, 'standard');

  store.patchAgentConfig({ defaultPermissionMode: 'full' });
  assert.equal(store.agentConfig().defaultPermissionMode, 'full');
  const inherited = store.createSession({ workspaceId: workspace.id, title: '继承完整访问' });
  assert.equal(inherited.permissionMode, 'full');

  // 旧会话保持创建时的模式，不随默认值变化自动升级。
  assert.equal(store.session(standard.id).permissionMode, 'standard');

  // 显式传入仍以显式值为准。
  const explicit = store.createSession({ workspaceId: workspace.id, permissionMode: 'workspace', title: '显式工作区' });
  assert.equal(explicit.permissionMode, 'workspace');
});

test('默认权限缺失或非法时回退标准审批', (t) => {
  const { home, keep } = fixture(t);
  const store = keep(new Store(home));
  store.run("DELETE FROM app_settings WHERE key='agent_config'");
  assert.equal(store.agentConfig().defaultPermissionMode, 'standard');
  const workspace = store.workspaces()[0];
  assert.equal(store.createSession({ workspaceId: workspace.id, title: '缺失回退' }).permissionMode, 'standard');
});
