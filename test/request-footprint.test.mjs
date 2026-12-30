import assert from 'node:assert/strict';
import test from 'node:test';
import { estimateRequestFootprint, inputWindow, toolDefinitionCost } from '../src/runtime/request-footprint.ts';
import { estimateTokens } from '../common/token-estimate.ts';

test('窗口对照：总窗口仅扣一次输出预留，独立输入上限不扣，未知窗口无虚假余量', () => {
  const spec = { contextWindow: 10000, maxOutputTokens: 3000 };
  assert.deepEqual(inputWindow(spec), { capacity: 8000, outputReserve: 2000 });
  assert.equal(inputWindow({ ...spec, maxInputTokens: 6000 }).capacity, 6000);
  assert.equal(inputWindow({ ...spec, budgetMode: 'input' }).capacity, 10000);
  const input = { systemTokens: 9, toolTokens: 90, messages: [{ role: 'user', content: '中文' }] };
  const unknown = estimateRequestFootprint(input);
  assert.equal(unknown.inputTokens, 101);
  assert.equal(unknown.remaining, undefined);
  assert.equal(estimateRequestFootprint({ ...input, ...spec }).remaining, 7899);
  assert.equal(estimateRequestFootprint({ ...input, ...spec, toolTokens: 0 }).remaining, 7989);
});

test('真实部件计量：投影帧按图片数计，工具返回的 JSON 与大文件保留原样，增量裁剪仅影响替换项', () => {
  const image = { type: 'image', image: Buffer.alloc(1024 * 1024) };
  const frames = [{ role: 'user', content: [image, image] }];
  const tool = { type: 'tool-result', toolName: 'run_shell', toolCallId: 't', output: {
    type: 'json', value: { image: '真实业务数据'.repeat(2000) },
  } };
  const messages = [
    { role: 'user', content: [{ type: 'text', text: '中文指令' }, image] },
    { role: 'tool', content: [tool] },
  ];
  const base = { messages, frames, cache: new WeakMap(), contextWindow: 16000, systemTokens: 8,
    toolTokens: toolDefinitionCost({ mcp: { description: '长工具说明'.repeat(2000) } }) };
  const measured = estimateRequestFootprint(base);
  assert.equal(measured.imageTokens, 3 * 1024);
  assert.equal(measured.shellTokens, estimateTokens(JSON.stringify(tool)));
  assert.equal(measured.textTokens, measured.shellTokens + 4);
  assert.equal(measured.shellResults, 1);
  for (const source of ['native', 'truncated', 'project', 'fastsh']) {
    const row = estimateRequestFootprint({ ...base, sources: new Map([['t', source]]) });
    assert.equal(row.commands[source], measured.shellTokens);
    assert.equal(row.inputTokens, measured.inputTokens);
    assert.equal(row.projectActionTokens, source === 'project' ? measured.shellTokens : 0);
  }
  assert.ok(measured.remaining < 0);
  assert.deepEqual(estimateRequestFootprint(base), measured);
  messages[1] = { role: 'tool', content: [{ ...tool, output: { type: 'text', value: '引用' } }] };
  assert.ok(estimateRequestFootprint(base).shellTokens < 100);
  assert.equal(tool.output.value.image.length, 12000);
  assert.equal(estimateRequestFootprint({ ...base, messages: [{ role: 'user',
    content: [{ type: 'file', mediaType: 'application/pdf', data: 'binary' }] }] }).remaining, undefined);
});
