import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { test } from 'node:test';
import { JsonRpcStdio } from '../src/runtime/harnesses/jsonrpc-stdio.ts';
import { rpcDeliveryUnknown } from '../src/shared/errors.ts';

// 说明：整轮 session/prompt 是「连续无输出」计时，只要有流式文本、工具轨迹或审批请求就不该判超时。
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const chattyEngine = `
  setInterval(() => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: {} }) + '\\n'), 80);
`;
const silentEngine = 'setInterval(() => {}, 1000);';

function connect(script, t) {
  const child = spawn(process.execPath, ['-e', script], { stdio: ['pipe', 'pipe', 'pipe'] });
  const rpc = new JsonRpcStdio(child, { notify: () => {}, request: async () => ({}), closed: () => {} });
  t.after(() => rpc.close());
  return rpc;
}

test('整轮请求按引擎输出续期，持续有输出时不会超时', async t => {
  const rpc = connect(chattyEngine, t);
  let settled = null;
  void rpc.request('session/prompt', {}, undefined, 300, true).then(
    () => { settled = 'resolved'; },
    error => { settled = error.message; },
  );
  // 远超 300ms 阈值，但引擎一直在推送消息，因此应保持等待。
  await sleep(1200);
  assert.equal(settled, null);
});

test('引擎连续无输出时按阈值超时，并说明是「没有任何输出」', async t => {
  const rpc = connect(silentEngine, t);
  await assert.rejects(rpc.request('session/prompt', {}, undefined, 300, true), error => {
    assert.match(error.message, /等待引擎响应超时/u);
    assert.match(error.message, /没有任何输出/u);
    return true;
  });
});

test('普通请求保持固定超时，不因引擎输出而续期', async t => {
  const rpc = connect(chattyEngine, t);
  await assert.rejects(rpc.request('initialize', {}, undefined, 300), error => {
    assert.match(error.message, /等待引擎响应超时/u);
    assert.doesNotMatch(error.message, /没有任何输出/u);
    return true;
  });
});

test('请求写出后超时标记为结果未知，供调用方保留原文待核对', async t => {
  const rpc = connect(silentEngine, t);
  await assert.rejects(rpc.request('initialize', {}, undefined, 120), error => {
    assert.equal(rpcDeliveryUnknown(error), true);
    return true;
  });
});

test('JSON-RPC 明确错误响应属于确认拒绝，不算结果未知', async t => {
  const rejectingEngine = `
    const rl = require('node:readline').createInterface({ input: process.stdin });
    rl.on('line', line => {
      const { id } = JSON.parse(line);
      process.stdout.write(JSON.stringify({ id, error: { code: -32000, message: 'rejected' } }) + '\\n');
    });
  `;
  const rpc = connect(rejectingEngine, t);
  await assert.rejects(rpc.request('initialize', {}, undefined, 1000), error => {
    assert.equal(rpcDeliveryUnknown(error), false);
    return true;
  });
});
