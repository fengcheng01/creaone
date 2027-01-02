import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createKeychain } from '../electron/keychain.ts';
import { startRuntime } from './runtime-test-support.mjs';
import { PERSONAL_WORKSPACE_ID } from '../src/shared/contract.ts';

const delay = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));

test('内置模型从取得名额后的实际请求起点计算 TTFT，包含上游响应头等待', { timeout: 15_000 }, async t => {
  const server = createServer(async (request, response) => {
    for await (const chunk of request) void chunk;
    await delay(1_500);
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    const write = (choices, usage) => response.write('data: ' + JSON.stringify({
      id: 'slow-completion', object: 'chat.completion.chunk', created: 1, model: 'slow-model', choices, usage,
    }) + '\n\n');
    write([{ index: 0, delta: { role: 'assistant' }, finish_reason: null }]);
    write([{ index: 0, delta: { content: '慢' }, finish_reason: null }]);
    await delay(20);
    write([{ index: 0, delta: { content: '响应' }, finish_reason: null }]);
    write([{ index: 0, delta: {}, finish_reason: 'stop' }]);
    write([], { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 });
    response.end('data: [DONE]\n\n');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-agent-ttft-')));
  let runtime;
  t.after(async () => {
    await runtime?.close();
    await new Promise(resolve => server.close(resolve));
    server.closeAllConnections?.();
    rmSync(home, { recursive: true, force: true });
  });
  runtime = await startRuntime({ host: createKeychain(), home, externalHarnesses: [] });
  const { baseUrl, token } = runtime.config;
  const api = async (path, method = 'GET', body) => (await fetch(baseUrl + path, {
    method,
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(10_000),
  })).json();
  const createdProvider = await api('/models', 'POST', {
    name: '慢模型', apiType: 'openai-compatible', baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
    apiKey: 'sk-slow', models: ['slow-model'], isDefault: true,
  });
  assert.equal(createdProvider.code, 0, createdProvider.message);
  const createdSession = await api('/sessions', 'POST', { workspaceId: PERSONAL_WORKSPACE_ID });
  assert.equal(createdSession.code, 0, createdSession.message);
  const sessionId = createdSession.data.id;
  const started = await api(`/sessions/${sessionId}/messages`, 'POST', {
    content: '验证首字等待', harnessId: 'creaone-native',
  });
  assert.equal(started.code, 0, started.message);
  let terminal;
  for (let attempt = 0; attempt < 300; attempt++) {
    const events = await api(`/sessions/${sessionId}/events`);
    terminal = events.data.find(event => event.payload.turnId === started.data.turnId &&
      ['turn_completed', 'turn_error'].includes(event.type));
    if (terminal) break;
    await delay(20);
  }
  assert.equal(terminal?.type, 'turn_completed', JSON.stringify(terminal));
  const model = terminal.payload.stats.throughput?.model;
  assert.ok(model?.ttftMs >= 1_400, `TTFT 应包含约 1.5 秒上游等待，实际为 ${model?.ttftMs}`);
  assert.ok(model.tokensPerSec > 0);
  const diagnostics = terminal.payload.stats.lastTurnTelemetry;
  assert.equal(diagnostics.queueWaitMs, 0);
  assert.ok(Number.isInteger(diagnostics.providerWaitMs) && diagnostics.providerWaitMs >= 0);
  assert.ok(diagnostics.firstTokenLatencyMs >= model.ttftMs,
    `发送至首 Token 应包含模型等待，实际 ${diagnostics.firstTokenLatencyMs} < ${model.ttftMs}`);
});
