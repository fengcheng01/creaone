import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { startRuntime } from './runtime-test-support.mjs';

test('内置 IDEA 路由默认关闭且不绕过专用开关修改服务', { timeout: 30_000 }, async t => {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-idea-routes-')));
  const runtime = await startRuntime({
    home: join(home, 'data'), appPath: home, islandBridgePath: null, externalHarnesses: [],
    host: { encrypt: value => value, decrypt: value => value },
  });
  t.after(async () => {
    await runtime.close();
    rmSync(home, { recursive: true, force: true });
  });
  const headers = { Authorization: 'Bearer ' + runtime.config.token, 'Content-Type': 'application/json' };
  const request = async (path, method = 'GET', input) => {
    const response = await fetch(runtime.config.baseUrl + path, {
      method, headers, ...(input === undefined ? {} : { body: JSON.stringify(input) }),
    });
    return { status: response.status, body: await response.json() };
  };

  const status = await request('/idea');
  assert.equal(status.status, 200);
  assert.equal(status.body.data.enabled, false);
  assert.equal(status.body.data.status, 'disabled');
  assert.deepEqual(status.body.data.installations, []);

  const install = await request('/idea/install', 'POST');
  assert.equal(install.status, 404);
  assert.equal(install.body.code, 40401);

  const verify = await request('/idea/verify-selection', 'POST');
  assert.equal(verify.status, 404);
  assert.equal(verify.body.code, 40401);

  const patch = await fetch(runtime.config.baseUrl + '/mcp/builtin-idea', {
    method: 'PATCH', headers, body: JSON.stringify({ enabled: true }),
  });
  assert.equal(patch.status, 403);
  assert.equal((await patch.json()).code, 40301);

  const remove = await fetch(runtime.config.baseUrl + '/mcp/builtin-idea', { method: 'DELETE', headers });
  assert.equal(remove.status, 403);
  assert.equal((await remove.json()).code, 40301);

  const reserved = await fetch(runtime.config.baseUrl + '/mcp', {
    method: 'POST', headers,
    body: JSON.stringify({ id: 'builtin-idea', name: 'IDEA', transport: 'stdio', command: 'node', enabled: false }),
  });
  assert.equal(reserved.status, 403);
  assert.equal((await reserved.json()).code, 40301);

  const custom = await request('/mcp', 'POST', {
    id: 'caller-selected-id', name: '普通 MCP', transport: 'stdio', command: 'node', enabled: false,
  });
  assert.equal(custom.status, 404);
  assert.equal(custom.body.code, 40401);
  assert.equal((await request('/mcp')).body.data.some(server => server.id === 'caller-selected-id'), false);
  assert.equal((await request('/mcp')).body.data.some(server => server.id === 'builtin-idea'), false);
});
