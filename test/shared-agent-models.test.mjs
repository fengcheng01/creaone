import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { CodexAdapter } from '../src/runtime/harnesses/codex-adapter.ts';
import { buildClaudeSharedModelEnvironment } from '../src/runtime/harnesses/claude-code-adapter.ts';
import { Store } from '../src/storage/db.ts';

const route = {
  baseUrl: 'http://127.0.0.1:43210/creaone-model/grant', token: 'temporary-ticket',
  protocol: 'anthropic-messages', modelId: 'shared-model', identity: 'route-a', expiresAt: Date.now() + 60_000,
};

test('Claude 共享模型环境清除原生认证变量并只携带临时票据', () => {
  const env = buildClaudeSharedModelEnvironment(route, {
    PATH: '/bin', ANTHROPIC_API_KEY: 'long-lived-key', ANTHROPIC_AUTH_TOKEN: 'native-token',
    CLAUDE_CODE_OAUTH_TOKEN: 'subscription-token', CLAUDE_CODE_USE_BEDROCK: '1',
  });
  assert.equal(env.PATH, '/bin');
  assert.equal(env.ANTHROPIC_BASE_URL, route.baseUrl);
  assert.equal(env.ANTHROPIC_AUTH_TOKEN, route.token);
  assert.equal(env.ANTHROPIC_API_KEY, undefined);
  assert.equal(env.CLAUDE_CODE_OAUTH_TOKEN, undefined);
  assert.equal(env.CLAUDE_CODE_USE_BEDROCK, undefined);
  assert.equal(env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC, '1');
});

test('编排配置可显式清除共享连接并同步清除画布节点', t => {
  const home = mkdtempSync(join(tmpdir(), 'creaone-shared-role-'));
  const store = new Store(home);
  t.after(() => { store.close(); rmSync(home, { recursive: true, force: true }); });
  store.patchOrchestrationProfile({ roles: { planner: { sharedConnectionId: 'connection-a' } } });
  const graphWithShared = store.workflowGraphs();
  const plannerWithShared = graphWithShared.graphs
    .find(graph => graph.id === graphWithShared.activeGraphId).nodes.find(node => node.role === 'planner');
  assert.equal(store.orchestrationProfile().roles.planner.modelSource, 'creaone');
  assert.equal(plannerWithShared.sharedConnectionId, 'connection-a');
  assert.equal(plannerWithShared.modelSource, 'creaone');

  store.patchOrchestrationProfile({ roles: { planner: { sharedConnectionId: '' } } });
  assert.equal(store.orchestrationProfile().roles.planner.sharedConnectionId, undefined);
  assert.equal(store.orchestrationProfile().roles.planner.modelSource, 'inherit');
  const graphAfterClear = store.workflowGraphs();
  const plannerAfterClear = graphAfterClear.graphs
    .find(graph => graph.id === graphAfterClear.activeGraphId).nodes.find(node => node.role === 'planner');
  assert.equal(Object.hasOwn(plannerAfterClear, 'sharedConnectionId'), false);
  assert.equal(plannerAfterClear.modelSource, 'inherit');

  store.patchOrchestrationProfile({ roles: { planner: { sharedConnectionId: 'connection-b' } } });
  store.patchOrchestrationProfile({ roles: { planner: { modelSource: 'native' } } });
  assert.equal(store.orchestrationProfile().roles.planner.modelSource, 'native');
  assert.equal(store.orchestrationProfile().roles.planner.sharedConnectionId, undefined);
  const graphNative = store.workflowGraphs();
  const plannerNative = graphNative.graphs
    .find(graph => graph.id === graphNative.activeGraphId).nodes.find(node => node.role === 'planner');
  assert.equal(plannerNative.modelSource, 'native');
  assert.equal(Object.hasOwn(plannerNative, 'sharedConnectionId'), false);

  store.patchOrchestrationProfile({ roles: { planner: { sharedConnectionId: 'connection-b' } } });
  store.patchOrchestrationProfile({ roles: { planner: { harnessId: 'creaone-native' } } });
  assert.equal(store.orchestrationProfile().roles.planner.sharedConnectionId, undefined);
});

test('Codex 共享模型在隔离进程内使用 Responses provider，不复用普通连接缓存', { timeout: 30000 }, async () => {
  const stub = String.raw`
const assert = require('node:assert/strict');
const rl = require('node:readline').createInterface({ input: process.stdin });
const send = value => process.stdout.write(JSON.stringify(value) + '\n');
rl.on('line', line => {
  const message = JSON.parse(line);
  const { id, method, params } = message;
  if (method === 'initialize') send({ id, result: {} });
  if (method === 'thread/start') {
    assert.equal(process.env.CREAONE_MODEL_TOKEN, 'temporary-ticket');
    assert.equal(process.env.OPENAI_API_KEY, undefined);
    assert.equal(params.model, 'shared-model');
    const provider = params.config.model_providers.creaone_shared;
    assert.equal(params.config.model_provider, 'creaone_shared');
    assert.equal(provider.base_url, 'http://127.0.0.1:43210/creaone-model/grant/v1');
    assert.equal(provider.wire_api, 'responses');
    assert.equal(provider.env_key, 'CREAONE_MODEL_TOKEN');
    assert.equal(provider.requires_openai_auth, false);
    assert.equal(JSON.stringify(params).includes('temporary-ticket'), false);
    send({ id, result: { thread: { id: 'thread-shared' } } });
  }
  if (method === 'turn/start') {
    assert.equal(params.model, 'shared-model');
    send({ id, result: { turn: { id: 'turn-shared' } } });
    send({ method: 'turn/completed', params: { threadId: 'thread-shared', turn: { id: 'turn-shared', status: 'completed' } } });
  }
});
`;
  let spawned = 0;
  const adapter = new CodexAdapter((_executable, options) => {
    spawned++;
    return spawn(process.execPath, ['-e', stub], {
      env: options?.env, detached: process.platform !== 'win32', windowsHide: true, stdio: 'pipe',
    });
  });
  try {
    for (let index = 0; index < 2; index++) {
      await adapter.run({
        executablePath: '/fake/codex', cwd: process.cwd(), signal: new AbortController().signal,
        sessionId: 'session', turnId: String(index), input: { content: '测试' }, providerId: 'connection',
        modelId: 'shared-model', modelRoute: { ...route, protocol: 'openai-responses' },
      }, { emit: () => {}, bind: () => {}, approve: () => false });
    }
    assert.equal(spawned, 2);
  } finally {
    await adapter.close();
  }
});
