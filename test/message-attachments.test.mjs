import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createKeychain } from '../electron/keychain.ts';
import { stream } from '../scripts/verify-smoke.mjs';
import { startRuntime } from '../src/runtime/server.ts';
import { schemas } from '../src/shared/contract.ts';
import { startFakeModel } from './fixtures/fake-model.mjs';

const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aS1EAAAAASUVORK5CYII=';

const image = { kind: 'image', id: 'a'.repeat(24) };
test('消息允许纯附件，空白消息和非法附件字段返回参数错误', () => {
  assert.equal(schemas.message.safeParse({ content: '', attachments: [image] }).success, true);
  assert.equal(schemas.message.safeParse({ content: '', attachedFiles: ['note.txt'] }).success, true);
  assert.equal(schemas.message.safeParse({ content: ' ' }).success, false);
  assert.equal(schemas.message.safeParse({ content: 'hello', attachments: [{ ...image, id: '../file' }] }).success, false);
  assert.equal(schemas.message.safeParse({ content: 'hello', attachments: Array(13).fill(image) }).success, false);
});

test('归一化、旧文本格式和图片顺序', async () => {
  const { normalizeAttachments, buildPromptText, buildImageParts } = await import('../src/runtime/attachment-prompt.ts');
  const file = { kind: 'file', path: 'note.txt' };
  assert.deepEqual(normalizeAttachments({
    attachments: [image, image, file], attachedFiles: ['./note.txt', 'note.txt', 'legacy.txt'],
  }), [image, file, { kind: 'file', path: 'legacy.txt' }]);
  assert.throws(() => normalizeAttachments({ attachedFiles: Array.from({ length: 13 }, (_, i) => i + '.txt') }), { code: 40001 });
  assert.throws(() => normalizeAttachments({ attachments: [{ ...image, id: 'BAD' }] }), { code: 40001 });
  const blocks = [{ path: 'note.txt', content: '示例文本' }];
  assert.equal(buildPromptText('原文', []), '原文');
  assert.equal(buildPromptText('原文', blocks), '原文\n\n附加文件内容：\n' + JSON.stringify(blocks));
  const first = { meta: { ...image, name: 'one.png', mime: 'image/png', size: 10, width: 2, height: 3 }, bytes: Uint8Array.of(1) };
  const second = { meta: { ...image, id: 'b'.repeat(24), name: 'two.gif', mime: 'image/gif', size: 10, width: 4, height: 5 }, bytes: Uint8Array.of(2) };
  assert.match(buildPromptText('图片', [], [first, second]), /#1 one\.png \(image\/png, 2×3\)\n\[图片附件\] #2 two\.gif \(image\/gif, 4×5\)/u);
  assert.deepEqual(buildImageParts([first, second]).map(part => [part.type, part.mediaType, ...part.image]),
    [['image', 'image/png', 1], ['image', 'image/gif', 2]]);
});

test('内置引擎支持纯图片多模态发送、文本附件与不支持图片自动降级', { timeout: 30_000 }, async t => {
  const home = mkdtempSync(join(tmpdir(), 'creaone-msg-attachments-'));
  let capturedBodies = [];
  const fake = await startFakeModel({
    respond({ body, write }) {
      capturedBodies.push(body);
      write({ content: '已收到图片与文本附件。' }, 'stop');
      return true;
    },
  });
  let runtime;
  t.after(async () => { await runtime?.close(); await fake.close(); rmSync(home, { recursive: true, force: true }); });
  runtime = await startRuntime({ host: createKeychain(), home });
  const { baseUrl, token } = runtime.config;
  const headers = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' };
  const api = async (path, method = 'GET', body) => {
    const res = await fetch(baseUrl + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const json = await res.json();
    assert.equal(json.code, 0, json.message);
    return json.data;
  };
  await api('/models', 'POST', {
    name: '多模态测试', apiType: 'openai-compatible', baseUrl: fake.baseUrl, apiKey: 'smoke-secret', models: ['primary'], isDefault: true,
  });
  const session = await api('/sessions', 'POST', { workspaceId: 'personal', title: '图片发送测试' });
  const img = await api('/sessions/' + session.id + '/attachments', 'POST', {
    fileName: 'shot.png', mime: 'image/png', size: Buffer.from(png, 'base64').length, base64Data: png,
  });
  const txt = await api('/sessions/' + session.id + '/attachments', 'POST', {
    fileName: 'memo.txt', mime: 'text/plain', size: Buffer.from('附件文本内容').length,
    base64Data: Buffer.from('附件文本内容').toString('base64'),
  });
  const sse = stream(await fetch(baseUrl + '/sessions/' + session.id + '/stream', { headers, signal: AbortSignal.timeout(15_000) }));
  const { turnId } = await api('/sessions/' + session.id + '/messages', 'POST', {
    content: '',
    attachments: [{ kind: 'image', id: img.id }, { kind: 'file', id: txt.id }],
  });
  for await (const { type, data } of sse) {
    if (data.turnId !== turnId) continue;
    if (type === 'turn_error') assert.fail(data.message);
    if (type === 'turn_completed') break;
  }
  assert.equal(capturedBodies.length, 1);
  const lastUser = capturedBodies[0].messages.findLast(m => m.role === 'user');
  assert.ok(Array.isArray(lastUser.content), '发往模型应为多模态数组');
  assert.ok(lastUser.content.some(p => p.type === 'text' && p.text.includes('请查看并分析附件内容。') && p.text.includes('附件文本内容')));
  assert.ok(lastUser.content.some(p => p.type === 'image_url' && p.image_url?.url?.startsWith('data:image/png;base64,')));
  const events = await api('/sessions/' + session.id + '/events');
  const userMsg = events.find(e => e.type === 'user_message' && e.payload.turnId === turnId);
  assert.equal(userMsg.payload.content, '请查看并分析附件内容。');
  assert.equal(userMsg.payload.attachments.length, 2);

  // 验证不支持图片的模型返回 400 时自动降级为纯文本清单重试
  const rejectRequests = [];
  const textOnlyServer = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    rejectRequests.push(body);
    const hasImage = body.messages.some(m => Array.isArray(m.content) && m.content.some(p => p.type === 'image_url'));
    if (hasImage) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'This model does not support image_url inputs' } }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write('data: ' + JSON.stringify({ id: '1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { role: 'assistant', content: '纯文本降级完成' }, finish_reason: 'stop' }] }) + '\n\n');
    res.end('data: [DONE]\n\n');
  });
  textOnlyServer.listen(0, '127.0.0.1');
  await once(textOnlyServer, 'listening');
  t.after(async () => { textOnlyServer.close(); textOnlyServer.closeAllConnections(); });
  const textModelProvider = await api('/models', 'POST', {
    name: '纯文本测试', apiType: 'openai-compatible',
    baseUrl: 'http://127.0.0.1:' + textOnlyServer.address().port + '/v1',
    apiKey: 'smoke-secret', models: ['text-only'],
  });
  const s2 = await api('/sessions', 'POST', { workspaceId: 'personal', title: '降级测试' });
  const img2 = await api('/sessions/' + s2.id + '/attachments', 'POST', {
    fileName: 'fallback.png', mime: 'image/png', size: Buffer.from(png, 'base64').length, base64Data: png,
  });
  const sse2 = stream(await fetch(baseUrl + '/sessions/' + s2.id + '/stream', { headers, signal: AbortSignal.timeout(15_000) }));
  let streamed = '';
  const { turnId: turn2 } = await api('/sessions/' + s2.id + '/messages', 'POST', {
    content: '描述一下图片', providerId: textModelProvider.id, modelId: 'text-only',
    attachments: [{ kind: 'image', id: img2.id }],
  });
  for await (const { type, data } of sse2) {
    if (data.turnId !== turn2) continue;
    if (type === 'text_delta') streamed += data.delta;
    if (type === 'turn_error') assert.fail(data.message);
    if (type === 'turn_completed') break;
  }
  assert.equal(rejectRequests.length, 2);
  assert.match(streamed, /当前模型疑似不支持图片输入/);
  assert.match(streamed, /纯文本降级完成/);
});

test('外部引擎发送图片附件时自动物化临时文件路径并持久化附件元数据', { timeout: 20_000 }, async t => {
  const home = mkdtempSync(join(tmpdir(), 'creaone-ext-attachments-'));
  let capturedRequest;
  const mockAdapter = {
    id: 'codex',
    name: 'Mock Codex',
    capabilities: { canBeMaster: false, canInjectMcp: false, supportsResume: false, supportsApprovals: false, supportsStreaming: true, supportsOfficeAndBrowser: false },
    async probe() {
      return {
        id: 'codex', name: 'Mock Codex', capabilities: this.capabilities, available: true, authenticated: true,
        version: '1.0.0', executablePath: process.execPath, configuredPath: process.execPath, defaultModel: 'm1',
        reason: null, models: [{ id: 'm1', label: 'm1', isDefault: true }], checkedAt: new Date().toISOString(),
      };
    },
    async run(request, callbacks) {
      capturedRequest = request;
      callbacks.emit('text_delta', { delta: '外部引擎已接收' });
    },
  };
  let runtime;
  t.after(async () => { await runtime?.close(); rmSync(home, { recursive: true, force: true }); });
  runtime = await startRuntime({ host: createKeychain(), home, externalHarnesses: [mockAdapter] });
  const { baseUrl, token } = runtime.config;
  const headers = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' };
  const api = async (path, method = 'GET', body) => {
    const res = await fetch(baseUrl + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const json = await res.json();
    assert.equal(json.code, 0, json.message);
    return json.data;
  };
  await api('/harnesses/codex/config', 'PATCH', { executablePath: process.execPath });
  const session = await api('/sessions', 'POST', { workspaceId: 'personal', title: '外部附件' });
  const img = await api('/sessions/' + session.id + '/attachments', 'POST', {
    fileName: 'ext.png', mime: 'image/png', size: Buffer.from(png, 'base64').length, base64Data: png,
  });
  const sse = stream(await fetch(baseUrl + '/sessions/' + session.id + '/stream', { headers, signal: AbortSignal.timeout(15_000) }));
  const { turnId } = await api('/sessions/' + session.id + '/messages', 'POST', {
    content: '', harnessId: 'codex', attachments: [{ kind: 'image', id: img.id }],
  });
  for await (const { type, data } of sse) {
    if (data.turnId !== turnId) continue;
    if (type === 'turn_error') assert.fail(data.message);
    if (type === 'turn_completed') break;
  }
  assert.ok(capturedRequest);
  assert.equal(capturedRequest.input.content, '请查看并分析附件内容。');
  const match = /\[图片\] ext\.png: ([^\r\n]+)/u.exec(capturedRequest.systemAppend ?? '');
  assert.ok(match, 'systemAppend 应包含物化后的图片路径');
  assert.equal(existsSync(match[1]), true);
  assert.deepEqual(readFileSync(match[1]), Buffer.from(png, 'base64'));
  const events = await api('/sessions/' + session.id + '/events');
  const userMsg = events.find(e => e.type === 'user_message' && e.payload.turnId === turnId);
  assert.equal(userMsg.payload.attachments.length, 1);
  assert.equal(userMsg.payload.attachments[0].id, img.id);
});
