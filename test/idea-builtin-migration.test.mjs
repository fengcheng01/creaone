import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createKeychain } from '../electron/keychain.ts';
import { Store } from '../src/storage/db.ts';

function temporaryStore(t) {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-idea-migration-')));
  const stores = [];
  const open = () => {
    const store = new Store(home);
    stores.push(store);
    return store;
  };
  t.after(() => {
    for (const store of stores) {
      try { store.close(); } catch { /* 已由测试显式关闭并重新打开。 */ }
    }
    rmSync(home, { recursive: true, force: true });
  });
  return open;
}

test('全新数据库不预写内置 IDEA 记录，避免改变未启用用户的 MCP 列表', t => {
  const store = temporaryStore(t)();
  assert.deepEqual(store.mcpServers(), []);
  assert.throws(() => store.deleteMcpServer('builtin-idea'), { code: 40301 });
});

test('已有 IDEA MCP 升级后保留原记录、开关和身份，入口由内置界面提供', t => {
  const open = temporaryStore(t);
  let store = open();
  const host = createKeychain();
  const manual = store.saveMcpServer({
    name: '我的 IntelliJ IDEA', transport: 'stdio', command: 'node',
    args: ['C:/Users/me/.idea-mcp/idea-mcp-bridge.mjs'], enabled: true,
    riskLevel: 'L2',
  }, host);
  store.close();

  store = open();
  const servers = store.mcpServers();
  assert.equal(servers.length, 1);
  const original = servers[0];
  assert.equal(original.id, manual.id);
  assert.equal(original.enabled, true);
  assert.equal(original.riskLevel, 'L2');
  assert.deepEqual(store.mcpConnection(original, host).args, ['C:/Users/me/.idea-mcp/idea-mcp-bridge.mjs']);
  assert.throws(() => store.mcpServer('builtin-idea'), { code: 40401 });
});

test('已停用的既有 IDEA MCP 升级后仍保持停用', t => {
  const open = temporaryStore(t);
  let store = open();
  const host = createKeychain();
  store.saveMcpServer({
    name: 'idea', transport: 'stdio', command: 'node', args: ['idea-mcp-bridge.mjs'], enabled: false,
  }, host);
  store.close();
  store = open();
  assert.deepEqual(store.mcpServers().map(server => [server.name, server.enabled]), [['idea', false]]);
});
