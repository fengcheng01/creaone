import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { MockLanguageModelV3, simulateReadableStream } from 'ai/test';
import { AgentLoop } from '../src/runtime/agent-loop.ts';
import { resolveDefaultMaxOutputTokens } from '../src/runtime/models.ts';
import { PERSONAL_WORKSPACE_ID } from '../src/shared/contract.ts';
import { Store } from '../src/storage/db.ts';
import { Snapshots } from '../src/storage/snapshots.ts';

function setup(t, model, mcp, apiType = 'openai-compatible') {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-tool-errors-')));
  const store = new Store(home);
  const session = store.createSession({ workspaceId: PERSONAL_WORKSPACE_ID, title: '工具错误测试', permissionMode: 'standard' });
  const events = [];
  const emitter = new EventEmitter();
  const agent = new AgentLoop(store, new Snapshots(store, home), {
    select: () => ({ id: model.modelId, provider: { apiType } }),
    contextWindow: () => 128_000,
    maxOutputTokens: selection => resolveDefaultMaxOutputTokens(selection),
    connect: () => model,
  }, (type, data) => {
    events.push({ type, data });
    emitter.emit(type, data);
    if (type === 'turn_error' || type === 'turn_completed') emitter.emit('terminal', { type, data });
  }, mcp);
  t.after(async () => {
    for (const { type, data } of events.slice()) {
      if (type === 'approval_required' && !events.some(event =>
        event.type === 'approval_resolved' && event.data.approvalId === data.approvalId)) {
        agent.gate.resolve(data.approvalId, 'reject');
      }
    }
    await agent.close();
    store.close();
    rmSync(home, { recursive: true, force: true });
  });
  return { agent, store, session, events, emitter };
}

function toolCall(toolCallId, toolName, input = {}) {
  return { type: 'tool-call', toolCallId, toolName, input: JSON.stringify(input) };
}

function finish(unified) {
  return {
    type: 'finish', finishReason: { unified },
    usage: { inputTokens: { total: 10 }, outputTokens: { total: 5 } },
  };
}

test('无效 MCP 参数和未知工具得到脱敏轨迹，模型收到错误并在下一步自纠', { timeout: 10_000 }, async t => {
  const secret = 'secret-from-invalid-env';
  const remoteUrl = 'https://example.test/mcp?token=secret-in-url';
  const answer = '已修正工具调用';
  const model = new MockLanguageModelV3({ doStream: [
    { stream: simulateReadableStream({ chunks: [
      toolCall('invalid-mcp', 'mcp_upsert', {
        name: '测试', transport: 'stdio', command: 'test', url: remoteUrl, env: { ACCESS_TOKEN: secret, INVALID: 1 },
        headers: { Authorization: 'secret-in-header' },
      }),
      toolCall('unknown', 'missing_tool'),
      finish('tool-calls'),
    ] }) },
    // 第二步复用前一步的 call ID，验证执行登记以步骤为作用域。
    { stream: simulateReadableStream({ chunks: [toolCall('invalid-mcp', 'mcp_list'), finish('tool-calls')] }) },
    { stream: simulateReadableStream({ chunks: [
      { type: 'text-start', id: 'answer' }, { type: 'text-delta', id: 'answer', delta: answer },
      { type: 'text-end', id: 'answer' }, finish('stop'),
    ] }) },
  ] });
  const { agent, store, session, events, emitter } = setup(t, model, {
    tools: async () => [],
    listPublicServers: () => [],
    upsertAndMaybeTest: () => assert.fail('参数无效的 MCP 配置不得执行'),
  });
  const done = once(emitter, 'terminal', { signal: AbortSignal.timeout(5000) });
  agent.start(session.id, { content: '测试工具参数修正' });
  const [terminal] = await done;
  assert.equal(terminal.type, 'turn_completed');
  assert.equal(terminal.data.finishReason, 'stop');
  assert.equal(model.doStreamCalls.length, 3);
  const feedback = model.doStreamCalls[1].prompt.find(message => message.role === 'tool').content;
  assert.deepEqual(feedback.map(({ toolCallId, output }) => [toolCallId, output.type]),
    [['invalid-mcp', 'error-text'], ['unknown', 'error-text']]);
  assert.match(feedback[0].output.value, /Invalid input for tool/u);
  assert.match(feedback[1].output.value, /unavailable tool/u);
  const types = ['tool_call', 'tool_result'];
  const trace = events.filter(({ type }) => types.includes(type));
  const history = store.events(session.id);
  assert.deepEqual(trace, history.filter(({ type }) => types.includes(type)).map(({ type, payload }) => ({ type, data: payload })));
  assert.deepEqual(trace.map(({ type, data }) => [type, data.callId]), [
    ['tool_call', 'invalid-mcp'], ['tool_result', 'invalid-mcp'], ['tool_call', 'unknown'], ['tool_result', 'unknown'],
    ['tool_call', 'invalid-mcp'], ['tool_result', 'invalid-mcp'],
  ]);
  for (const [index, summary] of [
    [0, '工具参数格式不符合要求，已反馈模型自动修正'],
    [2, '模型调用了不可用工具，已反馈模型修正'],
  ]) {
    const { sessionId, turnId, callId, toolName } = trace[index].data;
    assert.deepEqual(trace[index].data, { sessionId, turnId, callId, toolName, args: {}, riskLevel: 'L1' });
    assert.deepEqual(trace[index + 1].data, {
      sessionId, turnId, callId, toolName, ok: false, code: 40001, summary, output: null, durationMs: 0,
    });
  }
  assert.equal(trace[0].data.toolName, 'mcp_upsert');
  assert.equal(trace.at(-1).data.ok, true);
  assert.ok(!events.some(({ type }) => type === 'approval_required'));
  assert.equal(history.find(({ type }) => type === 'assistant_message').payload.content, answer);
  const recorded = JSON.stringify({ events, history });
  for (const value of [secret, remoteUrl, 'ACCESS_TOKEN', 'Authorization', 'secret-in-header']) {
    assert.ok(!recorded.includes(value));
  }
});

test('致命流错误中止并等待并发工具及审批清理，再写入 turn_error', { timeout: 10_000 }, async t => {
  let stream;
  const model = new MockLanguageModelV3({ doStream: {
    stream: new ReadableStream({ start(controller) {
      stream = controller;
      controller.enqueue(toolCall('running', 'mcp__running'));
      controller.enqueue(toolCall('approval-1', 'mcp__approval'));
      controller.enqueue(toolCall('approval-2', 'mcp__approval'));
      controller.enqueue(finish('tool-calls'));
    } }),
  } });
  const running = Promise.withResolvers();
  const cancelled = Promise.withResolvers();
  const cleaned = Promise.withResolvers();
  t.after(() => cleaned.resolve());
  const { agent, store, session, events, emitter } = setup(t, model, {
    tools: async signal => [
      { name: 'mcp__running', description: '模拟在途工具', inputSchema: { type: 'object' }, riskLevel: 'L1', target: '测试',
        execute: async () => {
          signal.addEventListener('abort', cancelled.resolve, { once: true });
          running.resolve();
          await cleaned.promise;
          signal.throwIfAborted();
        } },
      { name: 'mcp__approval', description: '模拟待审批工具', inputSchema: { type: 'object' }, riskLevel: 'L3', target: '测试',
        execute: () => assert.fail('未审批工具不得执行') },
    ],
  });
  const timeout = { signal: AbortSignal.timeout(5000) };
  const done = once(emitter, 'terminal', timeout);
  const approvals = Promise.withResolvers();
  let pending = 0;
  emitter.on('approval_required', () => { if (++pending === 2) approvals.resolve(); });
  agent.start(session.id, { content: '测试流异常' });
  await Promise.race([Promise.all([running.promise, approvals.promise]), done.then(() => assert.fail('工具启动前轮次已结束'))]);
  stream.enqueue({ type: 'error', error: { statusCode: 500, message: 'Authorization: Bearer secret-from-provider' } });
  stream.close();
  await Promise.race([cancelled.promise, done.then(() => assert.fail('轮次在工具收到中止信号前结束'))]);
  assert.ok(!events.some(({ type }) => type === 'turn_error'));
  cleaned.resolve();
  const [terminal] = await done;
  assert.equal(terminal.type, 'turn_error');
  assert.equal(terminal.data.message, '模型服务暂时异常（HTTP 500），请稍后重试');
  assert.equal(agent.gate.hasPending(session.id), false);
  const expected = ['approval_resolved', 'approval_resolved', 'tool_result', 'tool_result', 'tool_result', 'turn_error'];
  for (const source of [events, store.events(session.id)]) {
    assert.deepEqual(source.map(({ type }) => type).filter(type => expected.includes(type)), expected);
    assert.ok(!JSON.stringify(source).includes('secret-from-provider'));
  }
});

test('Anthropic 未知模型显式传 16384 输出上限，遇到 length 截断单字时自动无缝续写完成', { timeout: 10_000 }, async t => {
  assert.equal(resolveDefaultMaxOutputTokens({ id: 'MiniMax-M3.1-Flash', provider: { apiType: 'anthropic' } }), 16384);
  assert.equal(resolveDefaultMaxOutputTokens({ id: 'claude-3-haiku-20240307', provider: { apiType: 'anthropic' } }), 4096);
  assert.equal(resolveDefaultMaxOutputTokens({ id: 'claude-3-5-sonnet-20241022', provider: { apiType: 'anthropic' } }), 8192);
  assert.equal(resolveDefaultMaxOutputTokens({ id: 'gpt-5', provider: { apiType: 'openai' } }), undefined);

  const model = new MockLanguageModelV3({
    modelId: 'MiniMax-M3.1-Flash',
    doStream: [
      { stream: simulateReadableStream({ chunks: [
        { type: 'text-start', id: 'part-1' },
        { type: 'text-delta', id: 'part-1', delta: '读' },
        { type: 'text-end', id: 'part-1' },
        finish('length'),
      ] }) },
      { stream: simulateReadableStream({ chunks: [
        { type: 'text-start', id: 'part-2' },
        { type: 'text-delta', id: 'part-2', delta: '取完毕：已完成完整代码分析。' },
        { type: 'text-end', id: 'part-2' },
        finish('stop'),
      ] }) },
    ],
  });
  const { store, session, events, emitter, agent } = setup(t, model, undefined, 'anthropic');
  const done = once(emitter, 'terminal', { signal: AbortSignal.timeout(5000) });
  agent.start(session.id, { content: '分析当前选区代码' });
  const [terminal] = await done;
  assert.equal(terminal.type, 'turn_completed');
  assert.equal(terminal.data.finishReason, 'stop');
  assert.equal(model.doStreamCalls.length, 2);
  assert.equal(model.doStreamCalls[0].maxOutputTokens, 16384);
  const deltaText = events.filter(e => e.type === 'text_delta').map(e => e.data.delta).join('');
  assert.equal(deltaText, '读取完毕：已完成完整代码分析。');
  const saved = store.events(session.id).find(e => e.type === 'assistant_message');
  assert.equal(saved.payload.content, '读取完毕：已完成完整代码分析。');
});

test('无输出无工具调用的响应流中断自动重试 1 次；连续失败则返回精准中文错误', { timeout: 10_000 }, async t => {
  const brokenError = Object.assign(new Error('Response stream ended without a finish reason.'), {
    name: 'AI_InvalidResponseDataError',
  });
  const recoveredModel = new MockLanguageModelV3({
    modelId: 'MiniMax-M3.1-Flash',
    doStream: [
      { stream: simulateReadableStream({ chunks: [{ type: 'error', error: brokenError }] }) },
      { stream: simulateReadableStream({ chunks: [
        { type: 'text-start', id: 'ok' },
        { type: 'text-delta', id: 'ok', delta: '重试后成功输出' },
        { type: 'text-end', id: 'ok' },
        finish('stop'),
      ] }) },
    ],
  });
  const first = setup(t, recoveredModel, undefined, 'anthropic');
  const done1 = once(first.emitter, 'terminal', { signal: AbortSignal.timeout(5000) });
  first.agent.start(first.session.id, { content: '测试断流自恢复' });
  const [terminal1] = await done1;
  assert.equal(terminal1.type, 'turn_completed');
  assert.equal(recoveredModel.doStreamCalls.length, 2);

  const alwaysFailModel = new MockLanguageModelV3({
    modelId: 'MiniMax-M3.1-Flash',
    doStream: [
      { stream: simulateReadableStream({ chunks: [{ type: 'error', error: brokenError }] }) },
      { stream: simulateReadableStream({ chunks: [{ type: 'error', error: brokenError }] }) },
    ],
  });
  const second = setup(t, alwaysFailModel, undefined, 'anthropic');
  const done2 = once(second.emitter, 'terminal', { signal: AbortSignal.timeout(5000) });
  second.agent.start(second.session.id, { content: '测试断流二次仍失败' });
  const [terminal2] = await done2;
  assert.equal(terminal2.type, 'turn_error');
  assert.equal(terminal2.data.message, '模型响应流异常中断或返回数据不完整，请稍后重试');
  assert.equal(alwaysFailModel.doStreamCalls.length, 2);
});
