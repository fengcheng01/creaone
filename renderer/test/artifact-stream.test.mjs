import assert from 'node:assert/strict';
import test from 'node:test';
import { readArtifactStream } from '../src/api/artifact-stream.ts';

test('首屏消息可跨 UTF-8、换行和 JSON 边界，先显示内容再接收准确页数', async () => {
  const frame = value => new TextEncoder().encode(JSON.stringify(value) + '\n');
  const preview = { text: '结果🌱\r\n第二行' };
  const result = { code: 0, data: { ...preview, pages: 120 } };
  const shown = Promise.withResolvers();
  let controller;
  const body = new ReadableStream({ start(c) { controller = c; } });
  const final = readArtifactStream(body, shown.resolve);
  for (const byte of frame({ preview })) controller.enqueue(Uint8Array.of(byte));
  assert.deepEqual(await shown.promise, preview);
  controller.enqueue(frame(result));
  controller.close();
  assert.deepEqual(await final, result);
});

test('首屏和失败消息可合并到同一块，截断时不把预览当成完整结果', async () => {
  const first = JSON.stringify({ preview: { rows: [{ id: 1 }] } }) + '\n';
  const error = { code: 40001, message: '表格内容无效', data: null };
  const seen = [];
  const read = text => readArtifactStream(new Response(text).body, value => seen.push(value));
  assert.deepEqual(await read(first + JSON.stringify(error) + '\n'), error);
  assert.deepEqual(seen, [{ rows: [{ id: 1 }] }]);
  await assert.rejects(read(first), /提前结束/);
  await assert.rejects(read('{}\n'), /无效/);
});
