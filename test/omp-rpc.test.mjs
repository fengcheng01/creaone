import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { writeNodeCli } from './fixtures/node-cli.mjs';
import { OmpRpcClient, OmpRpcError } from '../src/runtime/harnesses/omp-rpc.ts';

const fixture = String.raw`
const readline = require('node:readline');
const send = value => process.stdout.write(JSON.stringify(value) + String.fromCharCode(10));
const mode = process.env.OMP_RPC_FIXTURE_MODE || 'normal';
let negotiated = false;
const ready = {
  type: 'ready', protocolVersion: 1, supportedProtocolVersions: [1, 2],
  maxFrameBytes: 1048576, maxReassembledFrameBytes: 67108864,
};
function sendChunks(frame) {
  const buffer = Buffer.from(JSON.stringify(frame), 'utf8');
  const chunkSize = 240 * 1024;
  const count = Math.ceil(buffer.length / chunkSize);
  const id = 'chunk-test';
  for (let index = 0; index < count; index++) {
    send({
      type: 'rpc_chunk', chunkId: id, index, count, byteLength: buffer.length,
      data: buffer.subarray(index * chunkSize, (index + 1) * chunkSize).toString('base64'),
    });
  }
}
send(ready);
if (mode === 'chunk-before-negotiate') {
  send({ type: 'rpc_chunk', chunkId: 'early', index: 0, count: 2, byteLength: 1048576, data: Buffer.alloc(524288).toString('base64') });
} else readline.createInterface({ input: process.stdin }).on('line', line => {
  const frame = JSON.parse(line);
  if (frame.type === 'negotiate_protocol') {
    negotiated = true;
    if (mode === 'v1-only') {
      send({ type: 'response', id: frame.id, type: 'response', command: 'negotiate_protocol', success: false, error: 'v2 disabled' });
      return;
    }
    send({ type: 'response', id: frame.id, type: 'response', command: 'negotiate_protocol', success: true, data: { protocolVersion: 2 } });
    if (mode === 'invalid-chunk') {
      send({ type: 'rpc_chunk', chunkId: 'bad', index: 0, count: 1, byteLength: 1024, data: 'e30=' });
    }
    return;
  }
  if (frame.type === 'slow') {
    if (mode === 'timeout') return;
    setTimeout(() => send({ type: 'response', id: frame.id, type: 'response', command: 'slow', success: true, data: { value: frame.value } }), 60);
    return;
  }
  if (frame.type === 'big') {
    sendChunks({ type: 'notice', text: 'A'.repeat(1100000) });
    send({ type: 'response', id: frame.id, type: 'response', command: 'big', success: true, data: { ok: true } });
    return;
  }
  if (frame.type === 'crash') {
    process.stderr.write('tail-marker-'.repeat(20));
    process.exit(7);
  }
  send({ type: 'response', id: frame.id, type: 'response', command: frame.type, success: true, data: { value: frame.value } });
});
`;

function setup(t, mode, options = {}) {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-omp-rpc-')));
  const executable = writeNodeCli(home, 'omp', fixture);
  const client = new OmpRpcClient({
    executable, cwd: home, env: { ...process.env, OMP_RPC_FIXTURE_MODE: mode },
    readyTimeoutMs: 5000, requestTimeoutMs: options.requestTimeoutMs ?? 5000,
    ...(options.onEvent ? { onEvent: options.onEvent } : {}),
    ...(options.onDisconnect ? { onDisconnect: options.onDisconnect } : {}),
  });
  t.after(async () => {
    await client.close().catch(() => {});
    for (let attempt = 0; ; attempt++) {
      try { rmSync(home, { recursive: true, force: true }); return; } catch (error) {
        if (process.platform !== 'win32' || attempt >= 50 || !['EPERM', 'EBUSY'].includes(error.code)) throw error;
        await delay(50);
      }
    }
  });
  return { client, executable, home };
}

test('OMP RPC：ready 握手、v2 协商、并发请求关联与请求 ID 去重', async t => {
  const { client } = setup(t, 'normal');
  const ready = await client.start();
  assert.equal(ready.protocolVersion, 1);
  assert.deepEqual(ready.supportedProtocolVersions, [1, 2]);
  const negotiation = await client.negotiateProtocol(2);
  assert.equal(negotiation.version, 2);
  assert.equal(client.protocolVersion, 2);
  const [first, second] = await Promise.all([
    client.request('slow', { value: 'first' }, { id: 'a' }),
    client.request('slow', { value: 'second' }, { id: 'b' }),
  ]);
  assert.deepEqual(first, { value: 'first' });
  assert.deepEqual(second, { value: 'second' });
  const pendingDuplicate = client.request('slow', { value: 'first' }, { id: 'dup' });
  await assert.rejects(client.request('slow', { value: 'dup' }, { id: 'dup' }), error =>
    error instanceof OmpRpcError && error.kind === 'protocol');
  assert.deepEqual(await pendingDuplicate, { value: 'first' });
});

test('OMP RPC：v2 rpc_chunk 重组大帧，响应后同 chunk 紧跟分块不会误判协议错误', async t => {
  const events = [];
  const { client } = setup(t, 'normal', { onEvent: event => events.push(event) });
  await client.start();
  const negotiation = await client.negotiateProtocol(2);
  assert.equal(negotiation.version, 2);
  const response = await client.request('big', {});
  assert.deepEqual(response, { ok: true });
  const notice = events.find(event => event.type === 'notice');
  assert.equal(notice?.text.length, 1100000);
});

test('OMP RPC：协商拒绝安全降级 v1；非法分块/协商前分块触发协议失败', async t => {
  const v1 = setup(t, 'v1-only');
  await v1.client.start();
  const negotiation = await v1.client.negotiateProtocol(2);
  assert.equal(negotiation.version, 1);
  assert.equal(negotiation.degraded, true);

  const early = setup(t, 'chunk-before-negotiate');
  await early.client.start();
  await delay(100);
  assert.equal(early.client.alive, false);

  const bad = setup(t, 'invalid-chunk');
  await bad.client.start();
  await bad.client.negotiateProtocol(2);
  await delay(100);
  assert.equal(bad.client.alive, false);
});

test('OMP RPC：命令超时只拒绝对应请求，不破坏后续请求', async t => {
  const { client } = setup(t, 'timeout', { requestTimeoutMs: 40 });
  await client.start();
  await assert.rejects(client.request('slow', {}, { id: 'timed', timeoutMs: 30 }), error =>
    error instanceof OmpRpcError && error.kind === 'timeout');
  assert.deepEqual(await client.request('echo', { value: 42 }, { id: 'next' }), { value: 42 });
});

test('OMP RPC：进程崩溃拒绝待响应请求并保留完整 stderr 尾部', async t => {
  const { client } = setup(t, 'normal');
  await client.start();
  await assert.rejects(client.request('crash', {}, { id: 'crash' }), error =>
    error instanceof OmpRpcError && error.kind === 'disconnected' && /tail-marker/.test(error.stderr ?? ''));
  assert.match(client.stderrSummary(), /tail-marker/);
  assert.equal(client.alive, false);
});

test('OMP RPC：未启动即 close 不产生未处理拒绝；已中止 signal 立即拒绝且不破坏后续请求', async t => {
  const idle = new OmpRpcClient({ executable: 'no-such-omp', cwd: process.cwd() });
  await idle.close();
  await delay(20);

  const { client } = setup(t, 'normal');
  await client.start();
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(client.request('echo', { value: 1 }, { id: 'aborted', signal: controller.signal }), error =>
    error instanceof OmpRpcError && error.kind === 'aborted');
  assert.deepEqual(await client.request('echo', { value: 2 }, { id: 'after-abort' }), { value: 2 });
  await client.close();
});
