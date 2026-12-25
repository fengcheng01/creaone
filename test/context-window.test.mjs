import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createKeychain } from '../electron/keychain.ts';
import { stream } from '../scripts/verify-smoke.mjs';
import { startRuntime } from '../src/runtime/server.ts';
import { startFakeModel } from './fixtures/fake-model.mjs';

test('模型上下文窗口接口：列表解析、group/* 采信发现值、手动覆盖持久化、清除恢复与会话遥测同步', { timeout: 25_000 }, async t => {
  const home = mkdtempSync(join(tmpdir(), 'creaone-ctx-window-'));
  const host = createKeychain();
  const fake = await startFakeModel();
  let runtime = await startRuntime({ host, home });
  t.after(async () => { await runtime?.close(); await fake.close(); rmSync(home, { recursive: true, force: true }); });

  const call = async (path, method = 'GET', body) => {
    const res = await fetch(runtime.config.baseUrl + path, {
      method,
      headers: { Authorization: 'Bearer ' + runtime.config.token, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    });
    return { status: res.status, json: await res.json() };
  };
  const api = async (...args) => {
    const { json } = await call(...args);
    assert.equal(json.code, 0, json.message);
    return json.data;
  };

  const provider = await api('/models', 'POST', {
    name: '测试供应商', apiType: 'openai-compatible', baseUrl: fake.baseUrl,
    apiKey: 'magpie', models: ['group/test', 'custom-routing'], isDefault: true,
  });

  // 未发现前：group/test 不再强制 1M，按 fallback 128K 解析
  const initialList = await api('/models/context-windows');
  const groupBefore = initialList.items.find(i => i.providerId === provider.id && i.modelId === 'group/test');
  assert.equal(groupBefore.tokens, 128_000);
  assert.equal(groupBefore.source, 'fallback');

  // 触发 /models/discover 后持久化并优先采信接口真实上报值（fakeMagpieModels 中 group/test 为 524288）
  await api('/models/discover', 'POST', { providerId: provider.id });
  const afterDiscover = await api('/models/context-windows');
  const groupDiscovered = afterDiscover.items.find(i => i.providerId === provider.id && i.modelId === 'group/test');
  assert.equal(groupDiscovered.tokens, 524_288);
  assert.equal(groupDiscovered.source, 'discovered');

  // 创建会话并检验 PUT 覆盖同步更新会话遥测与 SSE turn_metrics
  const session = await api('/sessions', 'POST', { workspaceId: 'personal', title: '上下文窗口测试' });
  const sseRes = await fetch(runtime.config.baseUrl + '/sessions/' + session.id + '/stream', {
    headers: { Authorization: 'Bearer ' + runtime.config.token }, signal: AbortSignal.timeout(10_000),
  });
  const sse = stream(sseRes);
  const updatedItem = await api('/models/context-windows', 'PUT', {
    providerId: provider.id, modelId: 'group/test', tokens: 320_000,
  });
  assert.equal(updatedItem.tokens, 320_000);
  assert.equal(updatedItem.source, 'user');

  let metricsEvent;
  for await (const frame of sse) {
    if (frame.type === 'turn_metrics') {
      metricsEvent = frame.data;
      break;
    }
  }
  assert.equal(metricsEvent.stats.contextWindow, 320_000);
  assert.equal(metricsEvent.stats.contextWindowSource, 'user');
  assert.equal(metricsEvent.stats.contextInputLimit, updatedItem.effectiveInputLimit);
  const refreshedSession = (await api('/sessions')).find(s => s.id === session.id);
  assert.equal(refreshedSession.stats.contextWindow, 320_000);
  assert.equal(refreshedSession.stats.contextWindowSource, 'user');
  assert.equal(refreshedSession.stats.contextInputLimit, updatedItem.effectiveInputLimit);

  // 参数校验与不存在资源错误码
  assert.equal((await call('/models/context-windows', 'PUT', { providerId: 'missing', modelId: 'group/test', tokens: 1000 })).json.code, 40401);
  assert.equal((await call('/models/context-windows', 'PUT', { providerId: provider.id, modelId: 'not-exist', tokens: 1000 })).json.code, 40001);
  assert.equal((await call('/models/context-windows', 'PUT', { providerId: provider.id, modelId: 'group/test', tokens: -1 })).json.code, 40001);

  // 重启后用户覆盖与发现缓存均持久保留
  await runtime.close();
  runtime = await startRuntime({ host, home });
  const afterRestart = await api('/models/context-windows');
  assert.equal(afterRestart.items.find(i => i.modelId === 'group/test').tokens, 320_000);
  assert.equal(afterRestart.items.find(i => i.modelId === 'group/test').source, 'user');

  // tokens: 0 清除用户覆盖，恢复为接口发现值 524288
  const cleared = await api('/models/context-windows', 'PUT', {
    providerId: provider.id, modelId: 'group/test', tokens: 0,
  });
  assert.equal(cleared.tokens, 524_288);
  assert.equal(cleared.source, 'discovered');
  const clearedSession = (await api('/sessions')).find(s => s.id === session.id);
  assert.equal(clearedSession.stats.contextInputLimit, cleared.effectiveInputLimit);
});
