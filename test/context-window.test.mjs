import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createKeychain } from '../electron/keychain.ts';
import { stream } from '../scripts/verify-smoke.mjs';
import { startRuntime } from './runtime-test-support.mjs';
import { startFakeModel } from './fixtures/fake-model.mjs';

test('模型上下文窗口接口：列表解析、group/* 采信发现值、手动覆盖持久化、清除恢复与会话遥测同步', { timeout: 25_000 }, async t => {
  const home = mkdtempSync(join(tmpdir(), 'creaone-ctx-window-'));
  const host = createKeychain();
  const fake = await startFakeModel({
    respond: ({ write }) => { write({ content: '规格校准回应' }, 'stop'); return true; },
  });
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

test('手动规格校准与运行时解析一致：总窗口/输入/输出锁定、双接口互清与连接隔离', { timeout: 25_000 }, async t => {
  const home = mkdtempSync(join(tmpdir(), 'creaone-spec-calib-'));
  const host = createKeychain();
  const fake = await startFakeModel({
    respond: ({ write }) => { write({ content: '规格校准回应' }, 'stop'); return true; },
  });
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
    name: 'OpenAI兼容自建', apiType: 'openai-compatible', baseUrl: fake.baseUrl,
    apiKey: 'smoke-secret', models: ['custom-deploy-model'], isDefault: true,
  });

  // 初始未知模型：回退 128,000
  const before = (await api('/models/context-windows')).items.find(i => i.modelId === 'custom-deploy-model');
  assert.equal(before.tokens, 128_000);
  assert.equal(before.source, 'fallback');

  // 通过 /models/:id/spec 保存总窗口 32,768、最大输入 16,000、最大输出 4,096
  const updated = await api(`/models/${provider.id}/spec`, 'PUT', {
    modelId: 'custom-deploy-model',
    totalContextWindow: 32_768,
    maxInputTokens: 16_000,
    maxOutputTokens: 4_096,
  });
  assert.equal(updated.capabilities.effectiveInputLimit, 16_000);
  assert.equal(updated.capabilities.maxOutputTokens.value, 4_096);

  // 运行时窗口接口必须与统一规格完全一致（不得变成 28,672 或丢失 maxOutputTokens）
  const afterSpec = (await api('/models/context-windows')).items.find(i => i.modelId === 'custom-deploy-model');
  assert.equal(afterSpec.tokens, 32_768);
  assert.equal(afterSpec.effectiveInputLimit, 16_000);
  assert.equal(afterSpec.maxOutputTokens, 4_096);

  // 会话发起真实请求（走模拟上游），捕获的 max_tokens 应透传 4,096，且会话 contextInputLimit 为 16,000
  const session = await api('/sessions', 'POST', { workspaceId: 'personal', title: '规格一致测试' });
  const sseRes = await fetch(runtime.config.baseUrl + '/sessions/' + session.id + '/stream', {
    headers: { Authorization: 'Bearer ' + runtime.config.token }, signal: AbortSignal.timeout(10_000),
  });
  const sse = stream(sseRes);
  await api(`/sessions/${session.id}/messages`, 'POST', { content: '你好' });
  let metricsAfterTurn;
  for await (const frame of sse) {
    if (frame.type === 'turn_metrics') metricsAfterTurn = frame.data;
    if (frame.type === 'turn_completed' || frame.type === 'error') break;
  }
  assert.equal(metricsAfterTurn?.stats?.contextInputLimit, 16_000);
  const lastBody = fake.contexts.at(-1);
  assert.ok(lastBody, '应捕获到模拟上游请求体');
  assert.equal(lastBody.max_tokens ?? lastBody.max_completion_tokens, 4_096);

  // 双接口互清：先经 /models/:id/spec 写过 totalContextWindow，再经 /models/context-windows tokens:0 必须真正恢复 128,000
  const clearedTotal = await api('/models/context-windows', 'PUT', {
    providerId: provider.id, modelId: 'custom-deploy-model', tokens: 0,
  });
  assert.equal(clearedTotal.tokens, 128_000);
  assert.equal(clearedTotal.source, 'fallback');
  // 仍保留单独锁定的 maxInputTokens / maxOutputTokens
  assert.equal(clearedTotal.effectiveInputLimit, 16_000);
  assert.equal(clearedTotal.maxOutputTokens, 4_096);

  // 清除全部覆盖后，完全恢复 128,000
  await api(`/models/${provider.id}/spec`, 'PUT', { modelId: 'custom-deploy-model', reset: true });
  const fullyReset = (await api('/models/context-windows')).items.find(i => i.modelId === 'custom-deploy-model');
  assert.equal(fullyReset.tokens, 128_000);
  assert.equal(fullyReset.source, 'fallback');
  assert.equal(fullyReset.maxOutputTokens, undefined);

  // 重启后不丢
  await api(`/models/${provider.id}/spec`, 'PUT', {
    modelId: 'custom-deploy-model',
    totalContextWindow: 32_768,
    maxInputTokens: 16_000,
    maxOutputTokens: 4_096,
  });
  await runtime.close();
  runtime = await startRuntime({ host, home });
  const persisted = (await api('/models/context-windows')).items.find(i => i.modelId === 'custom-deploy-model');
  assert.equal(persisted.tokens, 32_768);
  assert.equal(persisted.effectiveInputLimit, 16_000);
  assert.equal(persisted.maxOutputTokens, 4_096);
});
