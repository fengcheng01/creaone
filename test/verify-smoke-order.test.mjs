import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { subscribeBeforeSend } from '../scripts/verify-smoke.mjs';

test('冒烟验证先建立 SSE 订阅，再发送可能立即完成的轮次', async t => {
  let subscribed = false;
  let subscribedBeforeSend = false;
  let eventResponse;
  const server = createServer((request, response) => {
    if (request.url === '/stream') {
      subscribed = true;
      response.writeHead(200, { 'Content-Type': 'text/event-stream' });
      eventResponse = response;
      response.flushHeaders();
      return;
    }
    if (request.url === '/messages' && request.method === 'POST') {
      subscribedBeforeSend = subscribed;
      const turnId = 'fast-turn';
      eventResponse?.write(
        `event: turn_completed\ndata: ${JSON.stringify({ turnId, finishReason: 'stop' })}\n\n`,
      );
      eventResponse?.end();
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ turnId }));
      return;
    }
    response.writeHead(404);
    response.end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const baseUrl = `http://127.0.0.1:${address.port}`;
  const { sent, frames } = await subscribeBeforeSend(
    () => fetch(baseUrl + '/stream'),
    async () => (await fetch(baseUrl + '/messages', { method: 'POST' })).json(),
  );

  let completed;
  for await (const frame of frames) {
    if (frame.type === 'turn_completed') completed = frame.data;
  }
  assert.equal(subscribedBeforeSend, true);
  assert.equal(sent.turnId, 'fast-turn');
  assert.deepEqual(completed, { turnId: 'fast-turn', finishReason: 'stop' });
});
