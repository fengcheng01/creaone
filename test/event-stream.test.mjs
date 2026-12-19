import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createKeychain } from '../electron/keychain.ts';
import { stream } from '../scripts/verify-smoke.mjs';
import { listenLoopback } from '../src/platform/loopback.ts';
import { EventStreams } from '../src/runtime/event-stream.ts';
import { startRuntime } from '../src/runtime/server.ts';
import { PERSONAL_WORKSPACE_ID } from '../src/shared/contract.ts';

test('自动分配到 Fetch 禁用端口时释放监听并重新选端口', async () => {
  const assigned = [6000, 49152];
  let closed = 0;
  const server = Object.assign(new EventEmitter(), {
    listen(port, host) {
      assert.equal(port, 0);
      assert.equal(host, '127.0.0.1');
      queueMicrotask(() => this.emit('listening'));
    },
    address: () => ({ port: assigned.shift() }),
    close(callback) { closed++; callback(); },
    closeAllConnections() {},
  });
  await listenLoopback(server);
  assert.equal(closed, 1);
  assert.deepEqual(assigned, []);
});

function replay(streams, after, activeTurnId, compact = false) {
  const frames = [];
  const response = Object.assign(new EventEmitter(), {
    writeHead() {}, flushHeaders() {}, write(frame) { frames.push(frame); },
  });
  streams.connect('session', response, after, activeTurnId, compact);
  response.emit('close');
  return frames;
}

test('紧凑流实时和重放使用相同的落库引用，普通流保留原始正文', () => {
  const streams = new EventStreams();
  const live = [];
  const response = Object.assign(new EventEmitter(), {
    writeHead() {}, flushHeaders() {}, write(frame) { live.push(frame); },
  });
  streams.connect('session', response, undefined, undefined, true);
  try {
    const scope = { sessionId: 'session', turnId: 'turn', callId: 'c', toolName: 'test' };
    const text = '重复'.repeat(5000);
    streams.publish('tool_call', { ...scope, args: { content: text } }, undefined, 'call-id');
    streams.publish('tool_result', { ...scope, output: text }, undefined, 'result-id');
    streams.publish('artifact_preview', { ...scope, eventId: 'table-id', kind: 'table', payload: { rows: [{ a: text }] } });
    const compact = replay(streams, '0', undefined, true);
    assert.deepEqual(live.slice(1), compact.slice(0, -1));
    assert.match(compact[0], /"argsRef":"call-id"/u);
    assert.match(compact[1], /"outputRef":"result-id"/u);
    assert.match(compact[2], /"rowCount":1/u);
    assert.ok(!compact.join('').includes(text));
    assert.ok(replay(streams, '0').slice(0, 3).every(frame => frame.includes(text)));
  } finally {
    response.emit('close');
  }
});

test('从游标补发当前会话中尚未收到的帧，并用心跳提供最新游标', () => {
  const streams = new EventStreams();
  assert.match(replay(streams)[0], /^id: 0\nevent: heartbeat/u);
  streams.publish('text_delta', { sessionId: 'session', turnId: 't', delta: '甲' });
  streams.publish('text_delta', { sessionId: 'other', turnId: 't', delta: '其他会话' });
  streams.publish('text_delta', { sessionId: 'session', turnId: 't', delta: '乙' });
  const [delta, heartbeat, ...extra] = replay(streams, '1');
  assert.match(delta, /^id: 3\nevent: text_delta/u);
  assert.match(delta, /乙/u);
  assert.match(heartbeat, /^id: 3\nevent: heartbeat/u);
  assert.deepEqual(extra, []);
});

test('游标超出缓冲范围时通知客户端补拉已落库事件', () => {
  const streams = new EventStreams();
  for (let i = 0; i < 520; i++) {
    streams.publish('text_delta', { sessionId: 'session', turnId: 't', delta: String(i) });
  }
  const [gap, first] = replay(streams, '2');
  assert.match(gap, /^id: \nevent: heartbeat\ndata:.*"replayGap":true/u);
  assert.match(first, /^id: 393\nevent: text_delta/u);
  const [reset, active] = replay(streams, '9999', 't');
  assert.match(reset, /"replayGap":true/u);
  assert.match(active, /^id: 393\nevent: text_delta/u);
});

test('按会话分桶隔离：高频会话刷屏不会挤出安静会话的重放缓冲', () => {
  const streams = new EventStreams();
  streams.publish('text_delta', { sessionId: 'quiet', turnId: 'q1', delta: '保留消息' });
  for (let i = 0; i < 200; i++) {
    streams.publish('text_delta', { sessionId: 'noisy', turnId: 'n1', delta: '刷屏-' + i });
  }
  const frames = [];
  const response = Object.assign(new EventEmitter(), {
    writeHead() {}, flushHeaders() {}, write(frame) { frames.push(frame); },
  });
  streams.connect('quiet', response, '0');
  response.emit('close');
  assert.match(frames[0], /^id: 1\nevent: text_delta/u);
  assert.match(frames[0], /保留消息/u);
});

test('会话 SSE 路由以 after 补发离线事件，优先使用 Last-Event-ID 请求头', async t => {
  const home = mkdtempSync(join(tmpdir(), 'creaone-stream-'));
  let runtime;
  t.after(async () => {
    await runtime?.close();
    rmSync(home, { recursive: true, force: true });
  });
  runtime = await startRuntime({ home, host: createKeychain(), islandBridgePath: null });
  const { baseUrl, token } = runtime.config;
  const request = async (path, method, body) => (await fetch(baseUrl + path, {
    method, headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify(body), signal: AbortSignal.timeout(3000),
  })).json();
  const session = await request('/sessions', 'POST', { workspaceId: PERSONAL_WORKSPACE_ID });
  assert.equal(session.code, 0, session.message);
  const path = '/sessions/' + session.data.id;
  const rename = await request(path, 'PATCH', { title: '断线期间改名' });
  assert.equal(rename.code, 0, rename.message);

  async function firstFrame(headers) {
    const query = new URLSearchParams({ after: '0' });
    const response = await fetch(baseUrl + path + '/stream?' + query, {
      headers: { Authorization: 'Bearer ' + token, ...headers }, signal: AbortSignal.timeout(3000),
    });
    const frames = stream(response);
    try {
      return (await frames.next()).value;
    } finally {
      await frames.return();
    }
  }
  assert.deepEqual(await firstFrame(), {
    type: 'session_title_updated', data: { sessionId: session.data.id, title: '断线期间改名' },
  });
  assert.equal((await firstFrame({ 'Last-Event-ID': '1' })).type, 'heartbeat');
});
