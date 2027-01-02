import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createKeychain } from '../electron/keychain.ts';
import { startLocalModelRelay } from '../src/runtime/local-model-relay.ts';
import { OrchestratorEngine } from '../src/runtime/orchestrator.ts';
import { startRuntime } from './runtime-test-support.mjs';
import { SharedModelRouter } from '../src/runtime/shared-model-router.ts';
import { PERSONAL_WORKSPACE_ID } from '../src/shared/contract.ts';
import { Store } from '../src/storage/db.ts';

async function upstream() {
  const requests = [];
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    requests.push({ headers: request.headers, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) });
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.end('event: message_stop\ndata: {"type":"message_stop"}\n\n');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}/v1`,
    requests,
    close: () => new Promise(resolve => {
      server.close(resolve);
      server.closeAllConnections?.();
    }),
  };
}

test('会话从配置到本机转发不泄露真密钥，换连接走新交接而票据轮换仍续接', { timeout: 30000 }, async t => {
  const home = mkdtempSync(join(tmpdir(), 'creaone-shared-model-'));
  const a = await upstream();
  const b = await upstream();
  const calls = [];
  const adapter = {
    id: 'claude-code', name: 'Claude Code', kind: 'builtin',
    capabilities: {
      canBeMaster: true, canInjectMcp: true, supportsResume: true, supportsApprovals: true,
      supportsStreaming: true, supportsOfficeAndBrowser: true, supportsSteering: false,
    },
    async probe() { return { id: 'claude-code', name: 'Claude Code', available: true, authenticated: true, models: [] }; },
    async run(request, callbacks) {
      calls.push({
        externalSessionId: request.externalSessionId, identity: request.modelRoute?.identity,
        token: request.modelRoute?.token, modelId: request.modelRoute?.modelId,
      });
      if (request.input.content === '显式原生') {
        assert.equal(request.modelRoute, undefined);
        callbacks.bind('native-thread');
        callbacks.delivered?.();
        callbacks.emit('text_delta', { delta: '原生完成' });
        return;
      }
      assert.ok(request.modelRoute);
      assert.notEqual(request.modelRoute.token, 'sk-real-a');
      const response = await fetch(request.modelRoute.baseUrl + '/v1/messages', {
        method: 'POST',
        headers: { authorization: 'Bearer ' + request.modelRoute.token, 'content-type': 'application/json' },
        body: JSON.stringify({ model: request.modelRoute.modelId, messages: [] }),
      });
      assert.equal(response.status, 200);
      await response.text();
      callbacks.bind(request.externalSessionId || `external-${calls.length}`);
      callbacks.delivered?.();
      callbacks.emit('text_delta', { delta: '完成' });
    },
  };
  const runtime = await startRuntime({ host: createKeychain(), home, externalHarnesses: [adapter] });
  t.after(async () => {
    await runtime.close();
    await a.close();
    await b.close();
    rmSync(home, { recursive: true, force: true });
  });
  const api = async (path, method = 'GET', body) => {
    const response = await fetch(runtime.config.baseUrl + path, {
      method, headers: { Authorization: 'Bearer ' + runtime.config.token, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const value = await response.json();
    assert.equal(value.code, 0, value.message);
    return value.data;
  };
  const provider = await api('/models', 'POST', {
    name: '共享上游', apiType: 'anthropic', baseUrl: a.url, apiKey: 'sk-real-a', models: ['shared-model'],
  });
  const connection = await api('/agent-model-connections', 'POST', {
    providerId: provider.id, name: '网关 A', protocol: 'anthropic-messages', baseUrl: a.url, authMode: 'x-api-key',
  });
  await api('/harnesses/claude-code/config', 'PATCH', {
    executablePath: process.execPath, sharedConnectionId: connection.id, sharedModelId: 'shared-model',
  });
  const session = await api('/sessions', 'POST', { workspaceId: PERSONAL_WORKSPACE_ID });
  const send = content => api(`/sessions/${session.id}/messages`, 'POST', {
    harnessId: 'claude-code', providerId: connection.id, modelId: 'shared-model', content,
  });
  const waitDone = async turnId => {
    for (let index = 0; index < 100; index++) {
      const events = await api(`/sessions/${session.id}/events`);
      const terminal = events.find(event => event.payload.turnId === turnId &&
        ['turn_completed', 'turn_error'].includes(event.type));
      if (terminal) return terminal;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.fail('轮次未完成');
  };
  const first = await send('第一条');
  assert.equal((await waitDone(first.turnId)).type, 'turn_completed');
  assert.equal(a.requests[0].headers['x-api-key'], 'sk-real-a');
  assert.equal(JSON.stringify(a.requests[0]).includes(calls[0].token), false);
  const sessions = await api('/sessions');
  assert.equal(sessions.find(item => item.id === session.id).activeProvider, connection.id);

  const second = await send('同一连接续接');
  assert.equal((await waitDone(second.turnId)).type, 'turn_completed');
  assert.equal(calls[1].externalSessionId, 'external-1');
  assert.equal(calls[1].identity, calls[0].identity);
  assert.notEqual(calls[1].token, calls[0].token);

  const updated = await api(`/agent-model-connections/${connection.id}`, 'PUT', {
    providerId: provider.id, name: '网关 B', protocol: 'anthropic-messages', baseUrl: b.url, authMode: 'x-api-key',
  });
  const third = await send('换连接');
  assert.equal((await waitDone(third.turnId)).type, 'turn_completed');
  assert.equal(calls[2].externalSessionId, undefined);
  assert.notEqual(calls[2].identity, calls[0].identity);
  assert.equal(updated.id, connection.id);

  const native = await api(`/sessions/${session.id}/messages`, 'POST', {
    harnessId: 'claude-code', modelId: 'agent-native-model', modelSource: 'native', content: '显式原生',
  });
  assert.equal((await waitDone(native.turnId)).type, 'turn_completed');
  assert.equal(calls[3].token, undefined);
});

test('编排 Worker 使用授权时冻结的共享连接并在结束后撤销票据', { timeout: 30000 }, async t => {
  const home = mkdtempSync(join(tmpdir(), 'creaone-shared-worker-'));
  const store = new Store(home);
  const host = createKeychain();
  const relay = await startLocalModelRelay();
  const shared = new SharedModelRouter(store, host, relay);
  const provider = store.saveProvider({
    name: '共享上游', apiType: 'anthropic', baseUrl: 'http://127.0.0.1:9/v1',
    apiKey: 'sk-real-worker', models: ['shared-model'],
  }, host);
  const first = store.saveAgentModelConnection({
    providerId: provider.id, name: '连接 A', protocol: 'anthropic-messages',
    baseUrl: 'http://127.0.0.1:9/v1', authMode: 'x-api-key',
  });
  const second = store.saveAgentModelConnection({
    providerId: provider.id, name: '连接 B', protocol: 'anthropic-messages',
    baseUrl: 'http://127.0.0.1:9/v1', authMode: 'x-api-key',
  });
  store.saveHarnessConfig('claude-code', {
    executablePath: process.execPath, sharedConnectionId: first.id, sharedModelId: 'shared-model',
  });
  const requests = [];
  const adapter = {
    id: 'claude-code', name: 'Claude Code', kind: 'builtin',
    async run(request) {
      requests.push({
        providerId: request.providerId,
        modelRoute: request.modelRoute ? { ...request.modelRoute } : undefined,
      });
    },
  };
  const engine = new OrchestratorEngine({
    store, home, publish() {}, sharedModels: shared, isMasterActive: () => true,
    registry: { get: () => adapter },
  });
  t.after(async () => {
    await engine.close();
    await relay.close();
    store.close();
    rmSync(home, { recursive: true, force: true });
  });
  const sessionId = store.createSession({ workspaceId: PERSONAL_WORKSPACE_ID }).id;
  const context = { sessionId, turnId: 'turn', masterHarness: 'codex', depth: 0 };
  const task = engine.dispatchTask(context, {
    workerHarness: 'claude-code', role: '调研', taskPrompt: '读取项目', mode: 'read_only',
    modelId: 'shared-model',
  }, { modelConnectionId: second.id });
  const [done] = await engine.waitTasks(context, { taskIds: [task.id], timeoutMs: 5_000 });
  assert.equal(done.status, 'completed');
  assert.equal(requests.length, 1);
  assert.equal(requests[0].providerId, second.id);
  assert.equal(requests[0].modelRoute.identity, shared.routeIdentity(second.id, 'shared-model'));
  assert.notEqual(requests[0].modelRoute.token, 'sk-real-worker');
  const revoked = await fetch(requests[0].modelRoute.baseUrl + '/v1/messages', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + requests[0].modelRoute.token, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'shared-model' }),
  });
  assert.equal(revoked.status, 404);
});

test('编排角色明确选择原生时不会套用引擎默认共享连接', { timeout: 30000 }, async t => {
  const home = mkdtempSync(join(tmpdir(), 'creaone-shared-native-worker-'));
  const store = new Store(home);
  const host = createKeychain();
  const relay = await startLocalModelRelay();
  const shared = new SharedModelRouter(store, host, relay);
  const provider = store.saveProvider({
    name: '默认共享上游', apiType: 'anthropic', baseUrl: 'http://127.0.0.1:9/v1',
    apiKey: 'sk-real-default-shared', models: ['shared-model'],
  }, host);
  const connection = store.saveAgentModelConnection({
    providerId: provider.id, name: '默认共享连接', protocol: 'anthropic-messages',
    baseUrl: 'http://127.0.0.1:9/v1', authMode: 'x-api-key',
  });
  store.saveHarnessConfig('claude-code', {
    executablePath: process.execPath, sharedConnectionId: connection.id, sharedModelId: 'shared-model',
  });
  const requests = [];
  const adapter = {
    id: 'claude-code', name: 'Claude Code', kind: 'builtin',
    async run(request) {
      requests.push({
        providerId: request.providerId,
        modelId: request.modelId,
        modelRoute: request.modelRoute,
      });
    },
  };
  const engine = new OrchestratorEngine({
    store, home, publish() {}, sharedModels: shared, isMasterActive: () => true,
    registry: { get: () => adapter },
  });
  t.after(async () => {
    await engine.close();
    await relay.close();
    store.close();
    rmSync(home, { recursive: true, force: true });
  });
  const sessionId = store.createSession({ workspaceId: PERSONAL_WORKSPACE_ID }).id;
  const context = { sessionId, turnId: 'turn-native', masterHarness: 'codex', depth: 0 };
  const task = engine.dispatchTask(context, {
    workerHarness: 'claude-code', role: '调研', taskPrompt: '使用原生配置', mode: 'read_only',
    modelId: 'native-model',
  }, { modelBinding: { source: 'native', modelId: 'native-model' } });
  const [done] = await engine.waitTasks(context, { taskIds: [task.id], timeoutMs: 5_000 });
  assert.equal(done.status, 'completed');
  assert.deepEqual(requests, [{ providerId: undefined, modelId: 'native-model', modelRoute: undefined }]);
});

test('冻结的共享连接只对路由变更失效，轮换供应商密钥仍可沿用计划', async t => {
  const home = mkdtempSync(join(tmpdir(), 'creaone-shared-binding-'));
  const store = new Store(home);
  const host = createKeychain();
  const relay = await startLocalModelRelay();
  const shared = new SharedModelRouter(store, host, relay);
  t.after(async () => {
    await relay.close();
    store.close();
    rmSync(home, { recursive: true, force: true });
  });
  const provider = store.saveProvider({
    name: '共享上游', apiType: 'anthropic', baseUrl: 'http://127.0.0.1:9/v1',
    apiKey: 'sk-first', models: ['shared-model'],
  }, host);
  const connection = store.saveAgentModelConnection({
    providerId: provider.id, name: '连接 A', protocol: 'anthropic-messages',
    baseUrl: 'http://127.0.0.1:9/v1', authMode: 'x-api-key',
  });
  const resolved = shared.resolveModelBinding('claude-code', {
    modelSource: 'creaone', sharedConnectionId: connection.id, modelId: 'shared-model',
  });
  assert.equal(resolved.reason, undefined);
  assert.equal(resolved.binding.source, 'creaone');
  assert.equal(resolved.binding.connectionRevision, connection.revision);
  assert.equal(resolved.binding.baseUrl, connection.baseUrl);

  store.saveProvider({
    id: provider.id, name: '共享上游', apiType: 'anthropic', baseUrl: provider.baseUrl,
    apiKey: 'sk-rotated', models: ['shared-model'],
  }, host);
  assert.equal(store.agentModelConnection(connection.id).revision, connection.revision);
  assert.equal(shared.validateBinding('claude-code', resolved.binding), null);
  assert.equal(
    shared.routeIdentity(connection.id, 'shared-model'),
    JSON.stringify([connection.id, connection.revision, connection.protocol, connection.baseUrl, 'shared-model']),
  );

  const changed = store.saveAgentModelConnection({
    providerId: provider.id, name: '连接 B', protocol: 'anthropic-messages',
    baseUrl: 'http://127.0.0.1:10/v1', authMode: 'x-api-key',
  }, connection.id);
  assert.notEqual(changed.revision, connection.revision);
  assert.match(shared.validateBinding('claude-code', resolved.binding), /地址|协议|鉴权方式|变更/u);
});
