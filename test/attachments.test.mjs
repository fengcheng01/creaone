import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createKeychain } from '../electron/keychain.ts';
import { startRuntime } from './runtime-test-support.mjs';

const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aS1EAAAAASUVORK5CYII=';
const payload = (fileName, base64Data, mime = 'text/plain') => ({
  fileName, base64Data, mime, size: Buffer.from(base64Data, 'base64').length,
});

test('附件上传、预览授权、跨会话隔离、重启与删除', async t => {
  const home = mkdtempSync(join(tmpdir(), 'creaone-attachments-test-'));
  const host = createKeychain();
  let runtime = await startRuntime({ host, home });
  t.after(async () => {
    await runtime.close();
    rmSync(home, { recursive: true, force: true });
  });
  const raw = (path, method = 'GET', data, bearer = true) => fetch(runtime.config.baseUrl + path, {
    method, headers: {
      ...(bearer ? { Authorization: 'Bearer ' + runtime.config.token } : {}),
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(data), signal: AbortSignal.timeout(10_000),
  });
  const api = async (...args) => (await raw(...args)).json();
  const session = async () => (await api('/sessions', 'POST', { workspaceId: 'personal' })).data.id;
  const first = await session();
  const second = await session();
  const path = '/sessions/' + first + '/attachments';
  const uploaded = await api(path, 'POST', payload('capture.png', png));
  assert.equal(uploaded.code, 0);
  const { id } = uploaded.data;
  assert.match(id, /^[a-f0-9]{24}$/u);
  assert.deepEqual(uploaded.data, {
    id, kind: 'image', mime: 'image/png', name: 'capture.png',
    size: Buffer.from(png, 'base64').length, width: 1, height: 1,
  });
  assert.deepEqual(readFileSync(join(home, 'attachments', first, id)), Buffer.from(png, 'base64'));
  assert.equal((await api(path + '/' + id, 'GET', undefined, false)).code, 40100);
  assert.equal((await api(path + '/..%2f..%2fcreaone.db')).code, 40001);
  assert.equal((await api('/sessions/' + second + '/attachments/' + id)).code, 40401);
  const invalidText = await api(path, 'POST', payload('bad.txt', '/w=='));
  assert.equal(invalidText.code, 40001);
  assert.equal(invalidText.message, '仅支持 UTF-8 文本文件');
  const file = (await api(path, 'POST', payload('note.txt', 'aGVsbG8='))).data;
  assert.equal(file.kind, 'file');
  const previewFile = await raw(path + '/' + file.id);
  assert.equal(previewFile.status, 415);
  assert.equal((await previewFile.json()).code, 40001);
  assert.equal((await api(path, 'POST', { ...payload('big.txt', 'aGVsbG8='), size: 20 * 1024 * 1024 + 1 })).code, 40001);

  await runtime.close();
  runtime = await startRuntime({ host, home });
  const legacy = await raw(path + '/' + id + '?token=' + encodeURIComponent(runtime.config.token), 'GET', undefined, false);
  assert.equal(legacy.status, 401);
  const tickets = await api('/sessions/' + first + '/previews', 'POST', {
    resources: [{ kind: 'attachment', attachmentId: id }]
  });
  assert.equal(tickets.code, 0);
  assert.match(tickets.data.tickets[0].url, /^\/api\/v1\/previews\//u);
  const image = await fetch(new URL(tickets.data.tickets[0].url, runtime.config.baseUrl), {
    signal: AbortSignal.timeout(10_000),
  });
  assert.equal(image.status, 200);
  assert.equal(image.headers.get('Content-Type'), 'image/png');
  assert.match(image.headers.get('Cache-Control') ?? '', /^private, max-age=\d+$/u);
  assert.equal(image.headers.get('X-Content-Type-Options'), 'nosniff');
  assert.deepEqual(Buffer.from(await image.arrayBuffer()), Buffer.from(png, 'base64'));
  assert.equal((await api('/sessions/' + first, 'DELETE')).code, 0);
  assert.equal(existsSync(join(home, 'attachments', first)), false);
});

test('单个损坏元数据 JSON 不阻断会话附件列表与新上传', async t => {
  const home = mkdtempSync(join(tmpdir(), 'creaone-attachments-corrupt-'));
  const host = createKeychain();
  const runtime = await startRuntime({ host, home });
  t.after(async () => {
    await runtime.close();
    rmSync(home, { recursive: true, force: true });
  });
  const api = async (path, method = 'GET', data) => (await fetch(runtime.config.baseUrl + path, {
    method, headers: {
      Authorization: 'Bearer ' + runtime.config.token,
      'Content-Type': 'application/json',
    },
    body: data === undefined ? undefined : JSON.stringify(data),
    signal: AbortSignal.timeout(10_000),
  })).json();
  const sessionId = (await api('/sessions', 'POST', { workspaceId: 'personal' })).data.id;
  const uploaded = await api('/sessions/' + sessionId + '/attachments', 'POST', payload('ok.txt', 'aGVsbG8='));
  assert.equal(uploaded.code, 0);
  writeFileSync(join(home, 'attachments', sessionId, '000000000000000000000000.json'), '{broken json');
  const uploadedAgain = await api('/sessions/' + sessionId + '/attachments', 'POST', payload('ok2.txt', 'd29ybGQ='));
  assert.equal(uploadedAgain.code, 0);
});
