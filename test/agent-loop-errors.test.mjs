import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { MockLanguageModelV3, simulateReadableStream } from 'ai/test';
import { AgentLoop } from '../src/runtime/agent-loop.ts';
import { resolveDefaultMaxOutputTokens } from '../src/runtime/models.ts';
import { summarizeToolAction } from '../src/runtime/orchestrator.ts';
import { NATIVE_HARNESS, PERSONAL_WORKSPACE_ID } from '../src/shared/contract.ts';
import { Store } from '../src/storage/db.ts';
import { DatabaseWriter } from '../src/storage/database-writer.ts';
import { Snapshots } from '../src/storage/snapshots.ts';

function setup(t, model, mcp, apiType = 'openai-compatible', codingWorkspace = false, contextWindow = 128_000, asyncWrites = false, browser) {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-tool-errors-')));
  const data = codingWorkspace ? join(home, 'data') : home;
  const store = new Store(data);
  const writer = asyncWrites ? new DatabaseWriter(data) : undefined;
  const root = join(home, 'workspace');
  let workspaceId = PERSONAL_WORKSPACE_ID;
  if (codingWorkspace) {
    mkdirSync(root);
    workspaceId = store.createWorkspace({ name: '回归测试', kind: 'coding', rootPath: root }).id;
  }
  const session = store.createSession({ workspaceId, title: '工具错误测试', permissionMode: codingWorkspace ? 'workspace' : 'standard' });
  const events = [];
  const emitter = new EventEmitter();
  const defaultSelection = {
    id: model.modelId,
    provider: { id: 'provider-a', name: 'Provider A', apiType, baseUrl: 'http://127.0.0.1', models: [model.modelId] },
  };
  const agent = new AgentLoop(store, new Snapshots(store, data), {
    select: () => defaultSelection,
    contextWindow: () => contextWindow,
    maxOutputTokens: selection => resolveDefaultMaxOutputTokens(selection),
    utility: () => defaultSelection,
    resolveUtility: () => ({ selection: defaultSelection, availability: 'ready', detail: '已配置' }),
    connect: () => model,
  }, (type, data) => {
    events.push({ type, data });
    emitter.emit(type, data);
    if (type === 'turn_error' || type === 'turn_completed') emitter.emit('terminal', { type, data });
  }, mcp, browser, undefined, undefined, undefined, undefined, undefined, writer);
  t.after(async () => {
    for (const { type, data } of events.slice()) {
      if (type === 'approval_required' && !events.some(event =>
        event.type === 'approval_resolved' && event.data.approvalId === data.approvalId)) {
        agent.gate.resolve(data.approvalId, 'reject');
      }
    }
    await agent.close();
    await writer?.close();
    store.close();
    rmSync(home, { recursive: true, force: true });
  });
  return { agent, store, session, events, emitter, root };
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

function textResponse() {
  return { stream: simulateReadableStream({ chunks: [
    { type: 'text-start', id: 'answer' }, { type: 'text-delta', id: 'answer', delta: '已完成' },
    { type: 'text-end', id: 'answer' }, finish('stop'),
  ] }) };
}

function summaryResponse(text = '压缩摘要') {
  return {
    content: [{ type: 'text', text }],
    finishReason: { unified: 'stop' },
    usage: { inputTokens: { total: 10 }, outputTokens: { total: 5 } },
    warnings: [],
  };
}

function promptText(call) {
  return call.prompt.filter(item => item.role === 'user' || item.role === 'assistant')
    .flatMap(item => typeof item.content === 'string' ? [item.content]
      : item.content.filter(part => part.type === 'text').map(part => part.text)).join('\n');
}

test('内置轮次在确认送达前失败时，交接项随 turn_error 同一事务结算', { timeout: 20_000 }, async t => {
  const model = new MockLanguageModelV3({
    doStream: async () => { throw new Error('模型调用失败'); },
  });
  const { agent, store, session, emitter } = setup(
    t, model, undefined, undefined, false, 128_000, true,
  );
  const turnId = 'native-undelivered-turn';
  const selectionId = 'native-undelivered-selection';
  store.append(session.id, 'user', 'user_message', {
    turnId: 'history-turn', content: '需要继续核对的约束',
  });
  const sourceSeq = store.latestEventSeq(session.id);
  store.replacePendingHandoffSelection({
    id: selectionId, sessionId: session.id, harnessId: NATIVE_HARNESS,
    kind: 'excerpt', sourceSeq, round: 1, sourceTurnId: 'history-turn',
    label: '交接摘录', preview: '需要继续核对的约束',
    payload: { excerpt: '需要继续核对的约束', role: 'user' },
    status: 'pending', createdAt: new Date().toISOString(),
  });
  store.claimPendingHandoffSelections(session.id, NATIVE_HARNESS, [selectionId], turnId);
  let statusAtTerminal;
  emitter.on('terminal', event => {
    if (event.type === 'turn_error' && event.data?.turnId === turnId) {
      statusAtTerminal = store.handoffSelection(session.id, NATIVE_HARNESS, selectionId)?.status;
    }
  });
  agent.start(session.id, { content: '继续处理' }, { turnId, handoffSelectionIds: [selectionId] });
  await agent.waitForTurn(session.id);
  assert.equal(statusAtTerminal, 'paused',
    'turn_error 发布时交接项必须已与终态一同结算为待核对，不能停留在 sending');
  assert.equal(store.handoffSelection(session.id, NATIVE_HARNESS, selectionId)?.status, 'paused');
});

test('长回复后继续核验时最终请求保留原目标、轮中纠正和末尾进展', async t => {
  for (const size of [4096, 8192, 16384]) for (const length of [20000, 40000]) {
    const model = new MockLanguageModelV3({ doStream: [textResponse()] });
    const { agent, session, store } = setup(t, model, undefined, undefined, false, size);
    const turnId = 'past';
    store.append(session.id, 'user', 'user_message', { turnId, content: '修复导出逻辑。' });
    store.append(session.id, 'user', 'turn_instruction', { turnId, content: '更正，仅改 CSV，禁止修改 PDF。' });
    store.append(session.id, 'assistant', 'assistant_message', { turnId, content: '文'.repeat(length) + '下一步核对空列。' });
    agent.start(session.id, { content: '继续核验' });
    await agent.waitForTurn(session.id);
    const prompt = promptText(model.doStreamCalls[0]);
    for (const mark of ['修复导出逻辑。', '仅改 CSV，禁止修改 PDF。', '下一步核对空列。', '继续核验', 'read_session_history']) {
      assert.ok(prompt.includes(mark), size + ' 缺少 ' + mark);
    }
    assert.equal(agent.getCompactionObservationStats().historyTrimmedMessages, 1);
  }
});

test('长历史查询折叠后保留原事件引用，不引用查询自身', async t => {
  const model = new MockLanguageModelV3({ doStream: [
    { stream: simulateReadableStream({ chunks: [toolCall('my-lookup', 'read_session_history', { limit: 10 }), finish('tool-calls')] }) },
    textResponse(),
  ] });
  const { agent, store, session } = setup(t, model, undefined, undefined, false, 8192);
  const ids = Array.from({ length: 10 }, (_, index) => store.append(session.id, 'assistant', 'assistant_message',
    { turnId: 'prior', content: '记录' + index + '文'.repeat(1900) }));
  agent.start(session.id, { content: '回查记录' });
  await agent.waitForTurn(session.id);
  const value = model.doStreamCalls[1].prompt.find(item => item.role === 'tool').content[0].output.value;
  assert.doesNotMatch(value, /my-lookup/u);
  for (const id of ids) assert.ok(value.includes(id));
});

test('历史裁剪隔离已替换目标与迟到的旧引导，明确新任务不继承用户要求', async t => {
  for (const newTask of [false, true]) {
    const model = new MockLanguageModelV3({ doStream: [textResponse()] });
    const { agent, session, store } = setup(t, model, undefined, undefined, false, 4096);
    store.append(session.id, 'user', 'user_message', { turnId: 'old', content: '写英文季度报告' });
    store.append(session.id, 'user', 'user_message', { turnId: 'fresh', content: '取消英文报告，改做中文日报' });
    store.append(session.id, 'user', 'turn_instruction', { turnId: 'old', content: '旧版限制' });
    store.append(session.id, 'assistant', 'assistant_message', { turnId: 'fresh', content: '文'.repeat(10000) });
    agent.start(session.id, { content: '继续', newTask });
    await agent.waitForTurn(session.id);
    const prompt = promptText(model.doStreamCalls[0]);
    assert.doesNotMatch(prompt, /英文季度报告|旧版限制/u);
    assert.equal(prompt.includes('中文日报'), !newTask);
  }
});

function seedVersionedWorkflowReports(store, session) {
  const turnId = 'workflow-report-history';
  store.append(session.id, 'user', 'user_message', { turnId, content: '实现需求' });
  const run = store.createWorkflowRun({
    sessionId: session.id, workspaceId: session.workspaceId, turnId, prompt: '实现需求',
    mode: 'full', status: 'completed', currentPhase: 'completed', maxRounds: 1, profileSnapshot: {},
  });
  const oldRevision = run.revision ?? 1;
  store.updateWorkflowRun(run.id, { status: 'failed', finalReportMd: '新版重大问题标记' });
  const currentRevision = store.workflowRun(run.id).revision ?? oldRevision + 1;
  store.append(session.id, 'assistant', 'assistant_message', {
    turnId, content: '新版重大问题标记：不能交付。', sourceKind: 'workflow',
    workflowRunId: run.id, runRevision: currentRevision,
  });
  store.append(session.id, 'assistant', 'assistant_message', {
    turnId, content: '旧版唯一通过标记：审测通过。', sourceKind: 'workflow',
    workflowRunId: run.id, runRevision: oldRevision,
  });
  return run;
}

const WORKSPACE_TURN_TIMEOUT_MS = process.platform === 'win32' ? 30_000 : 10_000;
const WORKSPACE_TURN_TEST_TIMEOUT_MS = WORKSPACE_TURN_TIMEOUT_MS + 15_000;

async function runWorkspaceTurn({ agent, store, session, root, events }, worker, turnId) {
  const input = { content: '执行回归测试' };
  if (worker) {
    const timeoutMs = WORKSPACE_TURN_TIMEOUT_MS;
    const signal = AbortSignal.timeout(timeoutMs);
    const startedAt = Date.now();
    try {
      await agent.runWorker({ sessionId: session.id, turnId, cwd: root, input, signal,
        depth: 1, worker: { mode: 'workspace_write', hasWorkspace: true } }, {
        emit: (type, data) => events.push({ type, data }),
        bind: () => {},
        approve: () => assert.fail('工作区内的操作无需审批'),
      });
    } catch (error) {
      if (!signal.aborted) throw error;
      const recentEvents = events.slice(-8).map(({ type, data = {} }) => ({
        type,
        turnId: data.turnId,
        toolName: data.toolName,
        callId: data.callId,
        ok: data.ok,
        code: data.code,
      }));
      assert.fail([
        `Workspace Worker 测试超时：platform=${process.platform}, budgetMs=${timeoutMs}, elapsedMs=${Date.now() - startedAt}`,
        `turnId=${turnId}, mode=workspace_write`,
        `recentEvents=${JSON.stringify(recentEvents)}`,
        `error=${error?.message ?? String(error)}`,
      ].join('\n'));
    }
  } else {
    agent.start(session.id, input, { turnId });
    await agent.waitForTurn(session.id);
    assert.equal(store.events(session.id).filter(event => event.payload.turnId === turnId).at(-1)?.type, 'turn_completed');
  }
}

for (const [mode, worker] of [['内置主轮次', false], ['内置 Worker', true]]) {
  test(`${mode}读取同一会话中新增和删除的项目记忆`, { timeout: WORKSPACE_TURN_TEST_TIMEOUT_MS }, async t => {
    const model = new MockLanguageModelV3({ doStream: [textResponse(), textResponse()] });
    const fixture = setup(t, model, undefined, undefined, true);
    const { store, session } = fixture;
    const { workspaceId } = session;
    const previous = store.createMemory({ scope: 'project', workspaceId, title: '旧约定', content: 'obsolete-memory-marker' });
    store.createMemory({ scope: 'user', title: '个人约定', content: 'user-memory-marker' });

    await runWorkspaceTurn(fixture, worker, 'before-memory-change');
    store.deleteMemory(previous.id);
    store.createMemory({ scope: 'project', workspaceId, title: '新约定', content: 'current-memory-marker' });
    await runWorkspaceTurn(fixture, worker, 'after-memory-change');

    const [before, after] = model.doStreamCalls.map(({ prompt }) => prompt.find(({ role }) => role === 'system').content);
    assert.match(before, /旧约定\nobsolete-memory-marker/u);
    assert.match(after, /新约定\ncurrent-memory-marker/u);
    assert.doesNotMatch(after, /obsolete-memory-marker/u);
    assert.match(after, /个人约定\nuser-memory-marker/u);
  });

  test(`${mode}写入和补丁完整执行，工具事件仅保留文件路径`, { timeout: WORKSPACE_TURN_TEST_TIMEOUT_MS }, async t => {
    const path = 'notes.txt';
    const content = 'full-write-body\nsecond line\n';
    const patch = '--- a/notes.txt\n+++ b/notes.txt\n@@ -1,2 +1,2 @@\n-full-write-body\n+full-patch-body\n second line\n';
    const model = new MockLanguageModelV3({ doStream: [
      { stream: simulateReadableStream({ chunks: [toolCall('write', 'write_file', { path, content }), finish('tool-calls')] }) },
      { stream: simulateReadableStream({ chunks: [toolCall('patch', 'patch_file', { path, patch }), finish('tool-calls')] }) },
      textResponse(),
    ] });
    const fixture = setup(t, model, undefined, undefined, true);
    const { events, root, session, store } = fixture;
    await runWorkspaceTurn(fixture, worker, 'file-edit-turn');

    assert.equal(readFileSync(join(root, path), 'utf8'), 'full-patch-body\nsecond line\n');
    assert.deepEqual(events.filter(({ type }) => type === 'tool_result').map(({ data }) => [data.callId, data.ok]),
      [['write', true], ['patch', true]]);
    const calls = events.filter(({ type }) => type === 'tool_call').map(({ data }) => data);
    const storedCalls = store.events(session.id).filter(({ type }) => type === 'tool_call').map(({ payload }) => payload);
    assert.deepEqual(storedCalls, worker ? [] : calls);
    assert.deepEqual(calls.map(({ toolName, args }) => [toolName, args]), [['write_file', { path }], ['patch_file', { path }]]);
    assert.deepEqual(calls.map(({ toolName, args }) => summarizeToolAction(toolName, args)), ['修改 notes.txt', '修改 notes.txt']);

    const modelCalls = model.doStreamCalls.at(-1).prompt.filter(({ role }) => role === 'assistant')
      .flatMap(({ content }) => content.filter(({ type }) => type === 'tool-call'));
    assert.deepEqual(modelCalls.map(({ toolName, input }) => [toolName, input]),
      [['write_file', { path, content }], ['patch_file', { path, patch }]]);
  });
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
  const metrics = store.session(session.id).stats.lastTurnTelemetry;
  assert.equal(metrics.approvals, 2);
  assert.equal(metrics.toolCalls, 3);
  assert.equal(metrics.toolFailures, 3);
  assert.ok(metrics.approvalWaitMs + metrics.modelRequestMs + metrics.toolDurationMs <= metrics.totalElapsedMs);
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
  const telemetry = terminal1.data.stats.lastTurnTelemetry;
  assert.equal(telemetry.modelRequests, 2);
  assert.equal(telemetry.retries, 1);
  assert.ok(telemetry.retryMs + telemetry.modelRequestMs <= telemetry.totalElapsedMs);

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

test('切回内置小窗口模型时保留首轮约束和最近消息，裁剪超长历史并给回查序号', { timeout: 10_000 }, async t => {
  const model = new MockLanguageModelV3({ doStream: [textResponse()] });
  const fixture = setup(t, model, undefined, 'openai-compatible', false, 4_096);
  const { agent, session, store } = fixture;
  store.append(session.id, 'user', 'user_message', {
    turnId: 'old-first', content: '首轮约束标记：必须使用 Java 8。' + '旧'.repeat(20_000),
  });
  for (let index = 0; index < 14; index++) {
    store.append(session.id, 'assistant', 'assistant_message', {
      turnId: 'old-' + index, content: '中间历史-' + index + '文'.repeat(700),
    });
  }
  store.append(session.id, 'assistant', 'assistant_message', {
    turnId: 'old-recent', content: '最近结论标记：下一步只运行 Maven 验证。',
  });
  const done = once(fixture.emitter, 'terminal', { signal: AbortSignal.timeout(5000) });
  agent.start(session.id, { content: '继续' });
  const [terminal] = await done;
  assert.equal(terminal.type, 'turn_completed');
  const prompt = model.doStreamCalls[0].prompt;
  const historyText = prompt.filter(item => item.role === 'user' || item.role === 'assistant')
    .flatMap(item => typeof item.content === 'string' ? [item.content]
      : item.content.filter(part => part.type === 'text').map(part => part.text)).join('\n');
  assert.match(historyText, /首轮约束标记：必须使用 Java 8/u);
  assert.match(historyText, /最近结论标记/u);
  assert.match(historyText, /read_session_history/u);
  assert.match(historyText, /继续/u);
  assert.doesNotMatch(historyText, /中间历史-7/u);
  assert.ok(historyText.length < 20_000);
});

test('单次请求预算不足时仍将旧工具输出折叠为可定位证据投影', { timeout: 10_000 }, async t => {
  let call = 0;
  const model = new MockLanguageModelV3({ doStream: async () => {
    const current = call++;
    if (current < 3) {
      return {
        stream: simulateReadableStream({ chunks: [
          toolCall('large-evidence-' + current, 'read_file', {
            path: 'evidence-' + current + '.txt',
          }),
          finish('tool-calls'),
        ] }),
      };
    }
    return textResponse();
  } });
  const fixture = setup(t, model, undefined, 'openai-compatible', true, 8_192);
  const { agent, session, emitter, root } = fixture;
  for (let index = 0; index < 3; index++) {
    writeFileSync(join(root, `evidence-${index}.txt`),
      'preserved-continuity-evidence\n' + ('important-detail-' + 'x'.repeat(8) + '\n').repeat(900));
  }
  const done = once(emitter, 'terminal', { signal: AbortSignal.timeout(5000) });
  agent.start(session.id, { content: '继续处理失败' });
  const [terminal] = await done;
  assert.equal(terminal.type, 'turn_completed', terminal.data.message);
  assert.equal(model.doStreamCalls.length, 4);
  const pressurePrompt = JSON.stringify(model.doStreamCalls[3].prompt).replaceAll('\\"', '"');
  assert.match(pressurePrompt, /\[工具结果投影\] tool=read_file callId=large-evidence-0/u);
  assert.match(pressurePrompt, /preserved-continuity-evidence/u);
  const result = fixture.store.events(session.id).find(event =>
    event.type === 'tool_result' && event.payload.callId === 'large-evidence-0');
  assert.ok(result);
  assert.ok(pressurePrompt.includes('read_session_history(' +
    JSON.stringify({ eventId: result.id, includeToolOutput: true }) + ')'));
  assert.doesNotMatch(pressurePrompt, /较早的工具输出已按上下文预算裁剪/u);
  assert.doesNotMatch(pressurePrompt, /重新读取/u);
});

test('尾部单条工具结果超窗时仍保留定位、证据与只读回查引用', { timeout: 10_000 }, async t => {
  let call = 0;
  const model = new MockLanguageModelV3({ doStream: async () => {
    if (call++ === 0) {
      return {
        stream: simulateReadableStream({ chunks: [
          toolCall('single-large-evidence', 'read_file', { path: 'evidence.txt' }),
          finish('tool-calls'),
        ] }),
      };
    }
    return textResponse();
  } });
  const fixture = setup(t, model, undefined, 'openai-compatible', true, 8_192);
  const { agent, session, emitter, root } = fixture;
  writeFileSync(join(root, 'evidence.txt'),
    'preserved-final-evidence\n' + ('single-result-' + 'x'.repeat(80) + '\n').repeat(1_000));
  const done = once(emitter, 'terminal', { signal: AbortSignal.timeout(5000) });
  agent.start(session.id, { content: '保留最后一项证据' });
  const [terminal] = await done;
  assert.equal(terminal.type, 'turn_completed', terminal.data.message);
  assert.equal(model.doStreamCalls.length, 2);
  const pressurePrompt = JSON.stringify(model.doStreamCalls[1].prompt).replaceAll('\\"', '"');
  assert.match(pressurePrompt, /\[工具结果投影\] tool=read_file callId=single-large-evidence/u);
  assert.match(pressurePrompt, /preserved-final-evidence/u);
  const result = fixture.store.events(session.id).find(event =>
    event.type === 'tool_result' && event.payload.callId === 'single-large-evidence');
  assert.ok(result);
  assert.ok(pressurePrompt.includes('read_session_history(' +
    JSON.stringify({ eventId: result.id, includeToolOutput: true }) + ')'));
  assert.doesNotMatch(pressurePrompt, /\[工具输出已按单次输入预算裁剪\]/u);
  assert.doesNotMatch(pressurePrompt, /如需完整结果可重新读取/u);
});

test('内置续聊只回放当前版本编排报告，旧报告仍保留在本地时间线', { timeout: 10_000 }, async t => {
  const model = new MockLanguageModelV3({ doStream: [textResponse()] });
  const fixture = setup(t, model, undefined, 'openai-compatible');
  const { agent, session, store, emitter } = fixture;
  seedVersionedWorkflowReports(store, session);
  const done = once(emitter, 'terminal', { signal: AbortSignal.timeout(5000) });
  agent.start(session.id, { content: '继续' });
  const [terminal] = await done;
  assert.equal(terminal.type, 'turn_completed');
  const request = promptText(model.doStreamCalls[0]);
  assert.match(request, /新版重大问题标记/u);
  assert.doesNotMatch(request, /旧版唯一通过标记/u);
  const reports = store.conversationEvents(session.id).filter(event =>
    event.type === 'assistant_message' && event.payload.sourceKind === 'workflow');
  assert.equal(reports.length, 2);
  assert.ok(reports.some(event => event.payload.content.includes('旧版唯一通过标记')));
});

test('压缩摘要只使用当前版本编排报告，不把晚到的旧通过结论带入摘要', { timeout: 10_000 }, async t => {
  const model = new MockLanguageModelV3({
    doGenerate: [summaryResponse('压缩摘要：新版仍存在重大问题。')],
    doStream: [textResponse()],
  });
  const fixture = setup(t, model, undefined, 'openai-compatible');
  const { agent, session, store } = fixture;
  seedVersionedWorkflowReports(store, session);
  const result = await agent.compactSession(session.id);
  assert.match(result.summaryText, /新版仍存在重大问题/u);
  const request = JSON.stringify(model.doGenerateCalls[0].prompt);
  assert.match(request, /新版重大问题标记/u);
  assert.doesNotMatch(request, /旧版唯一通过标记/u);
  assert.ok(store.events(session.id).some(event =>
    event.type === 'assistant_message' && event.payload.content.includes('旧版唯一通过标记')));
});

test('原生模型回放历史与摘要前统一脱敏，原始会话事件保持不变', { timeout: 10_000 }, async t => {
  const model = new MockLanguageModelV3({ doStream: [textResponse()] });
  const fixture = setup(t, model, undefined, 'openai-compatible');
  const { agent, session, store, emitter } = fixture;
  const userSecret = 'history-password-secret';
  const assistantSecret = 'assistant-bearer-secret';
  const summarySecret = 'summary-password-secret';
  store.append(session.id, 'user', 'user_message', {
    turnId: 'old-user', content: '配置 password=' + userSecret + ' 后继续',
  });
  store.append(session.id, 'assistant', 'assistant_message', {
    turnId: 'old-assistant', content: 'Authorization: Bearer ' + assistantSecret,
  });
  store.saveSessionCompaction(session.id, '历史摘要 password=' + summarySecret, 1, session.stats);
  const done = once(emitter, 'terminal', { signal: AbortSignal.timeout(5000) });
  agent.start(session.id, { content: '继续' });
  const [terminal] = await done;
  assert.equal(terminal.type, 'turn_completed');
  const request = JSON.stringify(model.doStreamCalls[0].prompt);
  assert.doesNotMatch(request, new RegExp([userSecret, assistantSecret, summarySecret].join('|'), 'u'));
  assert.match(request, /\[已隐藏\]/u);
  // 本地原始事件不被脱敏副本覆盖，界面与导出仍可保留用户提交的原文。
  assert.ok(store.events(session.id).some(event => String(event.payload.content ?? '').includes(userSecret)));
});

test('仅本轮必发内容超过模型窗口时不调用上游并返回明确错误', { timeout: 10_000 }, async t => {
  const model = new MockLanguageModelV3({ doStream: [textResponse()] });
  const fixture = setup(t, model, undefined, 'openai-compatible', false, 4_096);
  const done = once(fixture.emitter, 'terminal', { signal: AbortSignal.timeout(5000) });
  fixture.agent.start(fixture.session.id, { content: '超额输入'.repeat(5_000) });
  const [terminal] = await done;
  assert.equal(terminal.type, 'turn_error');
  assert.equal(terminal.data.code, 40901);
  assert.match(terminal.data.message, /目标模型输入预算不足/u);
  assert.equal(model.doStreamCalls.length, 0);
});

test('小窗口请求输出上限服从实际预算，不按模型默认上限超发', { timeout: 10_000 }, async t => {
  const model = new MockLanguageModelV3({ doStream: [textResponse()] });
  const fixture = setup(t, model, undefined, 'anthropic', false, 4_096);
  const done = once(fixture.emitter, 'terminal', { signal: AbortSignal.timeout(5000) });
  fixture.agent.start(fixture.session.id, { content: '简短回答' });
  const [terminal] = await done;
  assert.equal(terminal.type, 'turn_completed');
  assert.equal(model.doStreamCalls.length, 1);
  // 预留比例仅用于上下文规划；按实际剩余总窗口传递上限，严禁按默认 8,192 超发。
  assert.ok(model.doStreamCalls[0].maxOutputTokens > 0 && model.doStreamCalls[0].maxOutputTokens < 4_096);
  assert.ok(model.doStreamCalls[0].maxOutputTokens < 8_192);
});

test('核心工具定义本身超过小窗口时在发送前返回可操作提示', { timeout: 10_000 }, async t => {
  const model = new MockLanguageModelV3({ doStream: [textResponse()] });
  const fixture = setup(t, model, undefined, 'openai-compatible', true, 2_048);
  fixture.store.togglePlugin('coding-essentials', true);
  const done = once(fixture.emitter, 'terminal', { signal: AbortSignal.timeout(5000) });
  fixture.agent.start(fixture.session.id, { content: '检查代码' });
  const [terminal] = await done;
  assert.equal(terminal.type, 'turn_error');
  assert.equal(terminal.data.code, 40901);
  assert.match(terminal.data.message, /核心工具定义/u);
  assert.equal(model.doStreamCalls.length, 0);
});

test('内置单次对话只读取轻量历史投影，不再加载或解析完整大工具输出', { timeout: 10_000 }, async t => {
  const model = new MockLanguageModelV3({ doStream: [textResponse()] });
  const fixture = setup(t, model);
  const { agent, session, store, emitter } = fixture;
  store.append(session.id, 'user', 'user_message', { content: '保留的旧需求', turnId: 'old' });
  store.append(session.id, 'tool', 'tool_result', {
    toolName: 'read_file', ok: true, summary: '读取大文件', output: '不应载入'.repeat(60_000),
  });
  store.append(session.id, 'tool', 'tool_result', {
    toolName: 'run_project_action', ok: true, summary: '验证通过', output: { summary: '验证通过', raw: '不应载入'.repeat(60_000) },
  });
  const projected = store.conversationEvents(session.id);
  assert.ok(JSON.stringify(projected).length < 2_000);
  assert.match(JSON.stringify(projected), /保留的旧需求/u);
  assert.doesNotMatch(JSON.stringify(projected), /不应载入/u);

  let fullReads = 0;
  store.events = () => {
    fullReads++;
    throw new Error('内置轮次不应读取完整事件');
  };
  const done = once(emitter, 'terminal', { signal: AbortSignal.timeout(5000) });
  agent.start(session.id, { content: '继续' });
  const [terminal] = await done;
  assert.equal(terminal.type, 'turn_completed');
  assert.equal(fullReads, 0);
});

test('压缩按真实进度报告上下文状态，失败如实标记', { timeout: 10_000 }, async t => {
  const seedHistory = fixture => {
    fixture.store.append(fixture.session.id, 'user', 'user_message', { turnId: 'u1', content: '先讨论方案' });
    fixture.store.append(fixture.session.id, 'assistant', 'assistant_message', { turnId: 'a1', content: '方案已确认' });
  };
  const done = setup(t, new MockLanguageModelV3({ doGenerate: [summaryResponse('压缩摘要：方案已确认')] }),
    undefined, 'openai-compatible');
  seedHistory(done);
  const result = await done.agent.compactSession(done.session.id);
  const statuses = done.events.filter(event => event.type === 'context_status').map(event => event.data);
  assert.deepEqual(statuses.map(status => [status.kind, status.state, status.harnessId]),
    [['compaction', 'running', 'creaone-native'], ['compaction', 'completed', 'creaone-native']]);
  assert.equal(statuses[1].sessionId, done.session.id);
  assert.equal(statuses[1].stats.lastContextTokens, result.stats.lastContextTokens);
  assert.match(statuses[1].detail, /归档 2 条历史消息/u);
  assert.equal(done.events.filter(event => event.type === 'session_compacted').length, 1);

  const failed = setup(t, new MockLanguageModelV3({
    doGenerate: [{ type: 'error', error: new Error('摘要模型不可用') }],
  }), undefined, 'openai-compatible');
  seedHistory(failed);
  await assert.rejects(failed.agent.compactSession(failed.session.id));
  const failures = failed.events.filter(event => event.type === 'context_status').map(event => event.data);
  assert.deepEqual(failures.map(status => status.state), ['running', 'failed']);
  assert.ok(failures[1].detail);
  assert.equal(failed.events.some(event => event.type === 'session_compacted'), false);
});

test('内置轮次完成事务回滚后保留正文并只发布失败，下一轮仍可完成', async t => {
  const model = new MockLanguageModelV3({ doStream: [textResponse(), textResponse()] });
  const { agent, store, session, events } = setup(t, model, undefined, undefined, false, 128_000, true);
  const { id } = session;
  store.run(`CREATE TRIGGER reject_completed BEFORE INSERT ON events WHEN NEW.type='turn_completed'
    BEGIN SELECT RAISE(ABORT, 'terminal failure'); END`);
  agent.start(id, { content: '第一轮' });
  await agent.waitForTurn(id);
  assert.deepEqual(events.filter(e => ['turn_error', 'turn_completed'].includes(e.type)).map(e => e.type), ['turn_error']);
  const saved = store.events(id);
  assert.equal(saved.at(-2).payload.content, '已完成');
  assert.equal(saved.at(-1).type, 'turn_error');
  assert.equal(store.sessionActivity()[0].status, 'failed');
  store.run('DROP TRIGGER reject_completed');
  agent.start(id, { content: '第二轮' });
  await agent.waitForTurn(id);
  assert.equal(store.events(id).at(-1).type, 'turn_completed');
  assert.equal(store.sessionActivity()[0].status, 'completed');
});

test('工具执行中停止会中止当前轮次并写入已取消终态，后续仍可正常续发', { timeout: 10_000 }, async t => {
  const toolStarted = Promise.withResolvers();
  let toolAborted = false;
  const mcp = {
    listPublicServers: () => [],
    releaseFastshTurn: () => {},
    upsertAndMaybeTest: () => assert.fail('不应触发 MCP 配置更新'),
    tools: async (signal) => [{
      name: 'mcp__mock__slow_mock_tool',
      description: '用于验证执行中停止的模拟耗时工具',
      inputSchema: { type: 'object' },
      riskLevel: 'L1',
      target: '慢速模拟工具',
      execute: async () => {
        toolStarted.resolve();
        await new Promise((resolve) => {
          if (signal?.aborted) {
            toolAborted = true;
            resolve();
            return;
          }
          const timer = setTimeout(resolve, 10_000);
          signal?.addEventListener('abort', () => {
            toolAborted = true;
            clearTimeout(timer);
            resolve();
          }, { once: true });
        });
        return { content: [{ type: 'text', text: toolAborted ? '已中止' : '已完成' }] };
      },
    }],
  };
  const model = new MockLanguageModelV3({
    doStream: [
      { stream: simulateReadableStream({ chunks: [toolCall('call-slow', 'mcp__mock__slow_mock_tool', {}), finish('tool-calls')] }) },
      textResponse(),
    ],
  });
  const fixture = setup(t, model, mcp, 'openai-compatible', false, 128_000, false);
  const { agent, session, emitter } = fixture;
  const firstDone = once(emitter, 'terminal', { signal: AbortSignal.timeout(5000) });
  agent.start(session.id, { content: '调用慢工具' });
  await Promise.race([
    toolStarted.promise,
    firstDone.then(([ev]) => { throw new Error('工具启动前轮次已结束: ' + JSON.stringify(ev)); }),
    new Promise((_, reject) => setTimeout(() => reject(new Error('模拟工具未进入执行态')), 3000)),
  ]);
  const aborted = agent.abort(session.id);
  assert.equal(aborted, true);
  const [firstTerminal] = await firstDone;
  assert.equal(firstTerminal.type, 'turn_completed');
  assert.equal(firstTerminal.data.finishReason, 'aborted');
  assert.equal(toolAborted, true);
  const cancelledMetrics = firstTerminal.data.stats.lastTurnTelemetry;
  assert.equal(cancelledMetrics.modelRequests, 1);
  assert.equal(cancelledMetrics.toolCalls, 1);
  assert.equal(cancelledMetrics.toolFailures, 1);
  assert.equal(cancelledMetrics.approvals, 0);
  assert.ok(cancelledMetrics.toolDurationMs <= cancelledMetrics.totalElapsedMs);
  await agent.waitForTurn(session.id);

  // 停止后下一轮续发应正常完成
  const secondDone = once(emitter, 'terminal', { signal: AbortSignal.timeout(5000) });
  agent.start(session.id, { content: '停止后续发' });
  const [secondTerminal] = await secondDone;
  assert.equal(secondTerminal.type, 'turn_completed');
  assert.equal(secondTerminal.data.finishReason, 'stop');
});

test('P1-2：取消能打断忽略信号的流与工具等待，写工具未退出前阻止冲突写入并仅产生唯一终态', { timeout: 10_000 }, async t => {
  const toolStarted = Promise.withResolvers();
  const releaseTool = Promise.withResolvers();
  const mcp = {
    listPublicServers: () => [],
    releaseFastshTurn: () => {},
    upsertAndMaybeTest: () => assert.fail('不应触发 MCP 配置更新'),
    tools: async () => [{
      name: 'mcp__mock__stubborn_write_tool',
      description: '忽略取消信号且迟迟不退出的写工具',
      inputSchema: { type: 'object' },
      riskLevel: 'L1',
      target: '顽固写工具',
      execute: async () => {
        toolStarted.resolve();
        await releaseTool.promise;
        return { content: [{ type: 'text', text: '迟到完成' }] };
      },
    }],
  };
  const model = new MockLanguageModelV3({
    doStream: [
      { stream: simulateReadableStream({ chunks: [toolCall('call-stubborn', 'mcp__mock__stubborn_write_tool', {}), finish('tool-calls')] }) },
      textResponse(),
    ],
  });
  const fixture = setup(t, model, mcp, 'openai-compatible', false, 128_000, false);
  const { agent, session, emitter, events } = fixture;
  agent.cleanupGraceMs = 30;
  const terminalEvents = [];
  let afterTurnControls;
  emitter.on('terminal', event => terminalEvents.push(event));
  agent.start(session.id, { content: '调用不响应取消的写工具' }, {
    afterTurn: async controls => { afterTurnControls = controls; },
  });
  await Promise.race([
    toolStarted.promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error('模拟工具未进入执行态')), 3000)),
  ]);
  const startedAt = Date.now();
  assert.equal(agent.abort(session.id), true);
  // 不释放模拟工具也必须很快结束本轮（宽限期从取消开始计时）。
  await Promise.race([
    agent.waitForTurn(session.id),
    new Promise((_, reject) => setTimeout(() => reject(new Error('取消后仍被未退出的工具阻塞')), 2000)),
  ]);
  assert.ok(Date.now() - startedAt < 2000);
  assert.equal(terminalEvents.length, 1, '只能产生一次用户可见终态');
  assert.equal(terminalEvents[0].type, 'turn_completed');
  assert.equal(terminalEvents[0].data.finishReason, 'aborted');
  assert.equal(afterTurnControls?.deferCheckpoint, true, '写工具未退出时必须保留 before 检查点等待核对');

  // 写工具尚未退出：同会话新的写入轮次必须被拒绝，避免与未退出写入并发。
  assert.throws(() => agent.start(session.id, { content: '冲突写入' }), err => err?.code === 40901);
  const countBeforeRelease = events.length;

  // 释放迟到的写工具：不得再追加 tool_result / 终态等属于旧轮次的事件。
  releaseTool.resolve();
  await new Promise(resolve => setTimeout(resolve, 80));
  assert.equal(events.length, countBeforeRelease, '迟到工具完成事件必须被隔离，不得回写已结束轮次');
  assert.equal(terminalEvents.length, 1, '不得出现重复终态');

  // 旧写工具真正退出后，下一轮可以正常开始并完成。
  const secondDone = once(emitter, 'terminal', { signal: AbortSignal.timeout(5000) });
  agent.start(session.id, { content: '确认退出后的新轮次' });
  const [secondTerminal] = await secondDone;
  assert.equal(secondTerminal.type, 'turn_completed');
  assert.equal(secondTerminal.data.finishReason, 'stop');
});

test('P1-2：无首包的挂起流在取消后立即结束，迟到分片不会产生重复事件或终态', { timeout: 10_000 }, async t => {
  const streamStarted = Promise.withResolvers();
  const controllerRef = {};
  const model = new MockLanguageModelV3({
    doStream: async () => {
      streamStarted.resolve();
      return {
        stream: new ReadableStream({
          start(controller) {
            controllerRef.controller = controller;
          },
        }),
      };
    },
  });
  const fixture = setup(t, model);
  const { agent, session, emitter } = fixture;
  agent.cleanupGraceMs = 30;
  let acquiredSlots = 0;
  let releasedSlots = 0;
  agent.models.acquireRequestSlot = async () => {
    acquiredSlots++;
    return () => { releasedSlots++; };
  };
  const terminals = [];
  emitter.on('terminal', event => terminals.push(event));
  agent.start(session.id, { content: '等待首个响应分片' });
  await Promise.race([
    streamStarted.promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error('模型流未启动')), 3000)),
  ]);
  const startedAt = Date.now();
  assert.equal(agent.abort(session.id), true);
  await Promise.race([
    agent.waitForTurn(session.id),
    new Promise((_, reject) => setTimeout(() => reject(new Error('取消后仍被无首包流阻塞')), 2000)),
  ]);
  assert.ok(Date.now() - startedAt < 2000);
  assert.equal(terminals.length, 1);
  assert.equal(terminals[0].type, 'turn_completed');
  assert.equal(terminals[0].data.finishReason, 'aborted');
  assert.ok(acquiredSlots > 0, '取消前应已占用模型并发槽');
  assert.equal(releasedSlots, acquiredSlots, '取消后必须归还模型并发槽');
  const settledEventCount = fixture.events.length;
  // 底层流若在取消后迟到产出，不得再写入旧轮次事件或重复终态。
  try {
    controllerRef.controller.enqueue({ type: 'text-delta', id: 'late', delta: '迟到分片' });
    controllerRef.controller.close();
  } catch {
    // 取消包装可能已提前关闭底层流。
  }
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(terminals.length, 1, '取消后的迟到分片不得产生重复终态');
  assert.equal(fixture.events.length, settledEventCount, '迟到分片不得追加旧轮次事件');
});

test('P1-2：只读工具不响应取消且不退出时不影响下一轮写入，迟到结果被隔离', { timeout: 10_000 }, async t => {
  const readStarted = Promise.withResolvers();
  const releaseRead = Promise.withResolvers();
  const browser = {
    get: () => ({ supported: true }),
    read: async () => {
      readStarted.resolve();
      await releaseRead.promise;
      return { text: '迟到读取结果', title: '迟到页面', url: 'https://example.test' };
    },
  };
  const model = new MockLanguageModelV3({
    doStream: [
      { stream: simulateReadableStream({ chunks: [toolCall('read-hang', 'browser_read', {}), finish('tool-calls')] }) },
      textResponse(),
      textResponse(),
    ],
  });
  const fixture = setup(t, model, undefined, 'openai-compatible', true, 128_000, false, browser);
  fixture.store.updateSession(fixture.session.id, { permissionMode: 'full' });
  const { agent, session, emitter, events } = fixture;
  agent.cleanupGraceMs = 30;
  const terminals = [];
  emitter.on('terminal', event => terminals.push(event));
  emitter.on('approval_required', item => agent.gate.resolve(item.approvalId, 'allow_once'));
  agent.start(session.id, { content: '执行只读工具' });
  await Promise.race([
    readStarted.promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error('只读工具未进入执行态')), 3000)),
  ]);
  assert.equal(agent.abort(session.id), true);
  await Promise.race([
    agent.waitForTurn(session.id),
    new Promise((_, reject) => setTimeout(() => reject(new Error('取消后仍被只读工具阻塞')), 2000)),
  ]);
  assert.equal(terminals.length, 1);
  assert.equal(terminals[0].data.finishReason, 'aborted');
  // 只读工具不占用写入互斥，下一轮无需等待它退出即可开始。
  const secondTerminal = once(emitter, 'terminal', { signal: AbortSignal.timeout(5000) });
  agent.start(session.id, { content: '继续下一轮' });
  const [finished] = await secondTerminal;
  assert.equal(finished.type, 'turn_completed');
  assert.equal(finished.data.finishReason, 'stop');
  const countBeforeRelease = events.length;
  releaseRead.resolve();
  await new Promise(resolve => setTimeout(resolve, 80));
  assert.equal(events.length, countBeforeRelease, '迟到只读结果不得回写已结束轮次');
  assert.equal(terminals.length, 2, '不得出现重复终态');
});

test('人工拒绝计入审批等待和失败次数，不计入工具执行耗时', { timeout: 10_000 }, async t => {
  const model = new MockLanguageModelV3({ doStream: [
    { stream: simulateReadableStream({ chunks: [toolCall('approval-reject', 'mcp__guarded', {}), finish('tool-calls')] }) },
    textResponse(),
  ] });
  const fixture = setup(t, model, {
    releaseFastshTurn: () => {},
    tools: async () => [{
      name: 'mcp__guarded', description: '需要人工批准', inputSchema: { type: 'object' }, riskLevel: 'L3', target: '隔离测试',
      execute: () => assert.fail('被拒绝的工具不得执行'),
    }],
    listPublicServers: () => [],
    upsertAndMaybeTest: () => assert.fail('不应配置 MCP'),
  });
  const { agent, emitter, session, store } = fixture;
  let approvalRequestedAt = 0;
  let approvalResolvedAt = 0;
  emitter.once('approval_required', approval => {
    approvalRequestedAt = performance.now();
    setTimeout(() => {
      approvalResolvedAt = performance.now();
      agent.gate.resolve(approval.approvalId, 'reject');
    }, 120);
  });
  const done = once(emitter, 'terminal', { signal: AbortSignal.timeout(5000) });
  agent.start(session.id, { content: '调用需批准工具' });
  const [terminal] = await done;
  assert.equal(terminal.type, 'turn_completed');
  assert.ok(approvalResolvedAt > approvalRequestedAt, '审批应确实等待到人工拒绝');
  const metrics = terminal.data.stats.lastTurnTelemetry;
  const result = store.events(session.id).find(event => event.type === 'tool_result' && event.payload.callId === 'approval-reject');
  assert.equal(result.payload.ok, false);
  assert.equal(metrics.approvals, 1);
  assert.equal(metrics.toolCalls, 1);
  assert.equal(metrics.toolFailures, 1);
  assert.equal(metrics.modelRequests, 2);
  assert.equal(metrics.retries, 0);
  assert.ok(metrics.approvalWaitMs >= Math.floor(approvalResolvedAt - approvalRequestedAt) - 2);
  assert.ok(metrics.toolDurationMs < metrics.approvalWaitMs, '工具执行耗时不能包含人工拒绝前的等待');
  assert.ok(result.payload.durationMs < metrics.approvalWaitMs);
  assert.ok(metrics.approvalWaitMs + metrics.toolDurationMs + metrics.modelRequestMs + metrics.setupMs <= metrics.totalElapsedMs);
});

test('成功轮次在收尾结束后记录总耗时，并把等待明确计入未归类时间', { timeout: 10_000 }, async t => {
  const model = new MockLanguageModelV3({ doStream: textResponse() });
  const { agent, emitter, session } = setup(t, model);
  let turnStartedEventAt = 0;
  let afterTurnStartedAt = 0;
  let afterTurnFinishedAt = 0;
  emitter.once('turn_started', () => {
    turnStartedEventAt = performance.now();
  });
  const terminal = once(emitter, 'terminal', { signal: AbortSignal.timeout(5000) });
  agent.start(session.id, { content: '完成一个带收尾工作的普通任务' }, {
    afterTurn: async () => {
      afterTurnStartedAt = performance.now();
      await new Promise(resolve => setTimeout(resolve, 300));
      afterTurnFinishedAt = performance.now();
    },
  });
  const [event] = await terminal;
  assert.equal(event.type, 'turn_completed');
  assert.ok(
    turnStartedEventAt > 0 && afterTurnStartedAt >= turnStartedEventAt && afterTurnFinishedAt > afterTurnStartedAt,
    '轮次启动与收尾时间点顺序有效',
  );
  assert.ok(afterTurnFinishedAt - afterTurnStartedAt >= 280, '模拟收尾确实等待约 300ms');
  const metrics = event.data.stats.lastTurnTelemetry;
  // turn_started 在 run() 记录 turnStartedAt 之后发出，snapshot 在 afterTurnFinishedAt 之后采集，二者构成同一生命周期的确定性下界。
  assert.ok(metrics.totalElapsedMs >= Math.floor(afterTurnFinishedAt - turnStartedEventAt) - 2,
    `总耗时应覆盖收尾：${metrics.totalElapsedMs}ms < ${afterTurnFinishedAt - turnStartedEventAt}ms`);
  assert.ok(metrics.unclassifiedMs >= 280, `收尾等待应记入未归类时间，实际 ${metrics.unclassifiedMs}ms`);
  const categorizedMs = metrics.setupMs + metrics.modelRequestMs + metrics.retryMs + metrics.toolDurationMs +
    metrics.approvalWaitMs + metrics.validationMs + metrics.handoffMs + metrics.providerWaitMs;
  assert.equal((metrics.queueWaitMs ?? 0) + categorizedMs + metrics.unclassifiedMs, metrics.totalElapsedMs,
    '排队、互斥阶段和未归类时间必须准确覆盖总墙钟时间');
});

test('后台 Worker 的审批等待只从自身回执扣除，不污染父轮次统计', { timeout: 10_000 }, async t => {
  let workerModelCalls = 0;
  const model = new MockLanguageModelV3({ doStream: async ({ prompt }) => {
    if (!JSON.stringify(prompt).includes('执行后台受限工具')) return textResponse();
    if (workerModelCalls++ === 0) {
      return { stream: simulateReadableStream({ chunks: [
        toolCall('worker-approval', 'read_file', { path: '../outside.txt' }), finish('tool-calls'),
      ] }) };
    }
    return textResponse();
  } });
  const fixture = setup(t, model, undefined, 'openai-compatible', true);
  const { agent, emitter, root, session, store } = fixture;
  writeFileSync(join(root, '..', 'outside.txt'), '工作空间外内容');
  agent.start(session.id, { content: '父轮次摘要' });
  await agent.waitForTurn(session.id);
  const parentMetrics = store.session(session.id).stats.lastTurnTelemetry;
  assert.equal(parentMetrics.toolCalls, 0);
  const workerEvents = [];
  let approvalRequestedAt = 0;
  let approvalResolvedAt = 0;
  emitter.once('approval_required', approval => {
    approvalRequestedAt = performance.now();
    setTimeout(() => {
      approvalResolvedAt = performance.now();
      agent.gate.resolve(approval.approvalId, 'allow_once');
    }, 500);
  });
  await agent.runWorker({
    sessionId: session.id, turnId: 'worker-timing', cwd: root, input: { content: '执行后台受限工具' },
    signal: AbortSignal.timeout(5000), depth: 1,
    worker: { taskId: 'task-timing', mode: 'workspace_write', hasWorkspace: true, approvalTimeoutMs: 5000 },
  }, {
    emit: (type, data) => workerEvents.push({ type, data }),
    bind: () => {},
    approve: () => assert.fail('内置 Worker 审批应走统一闸门'),
  });
  assert.ok(approvalResolvedAt > approvalRequestedAt, '后台审批应确实等待到人工放行');
  const result = workerEvents.find(event => event.type === 'tool_result' && event.data.callId === 'worker-approval');
  assert.equal(result.data.ok, true);
  const observedApprovalWaitMs = approvalResolvedAt - approvalRequestedAt;
  // 用本次真实审批等待做相对判定，既覆盖“把审批等待写进工具耗时”的回归，
  // 也避免 Windows 全量并发时一次正常的调度延迟把固定 100ms 预算挤穿。
  assert.ok(result.data.durationMs < observedApprovalWaitMs * 0.75,
    `后台工具回执不能包含审批等待：duration=${result.data.durationMs}ms，wait=${observedApprovalWaitMs}ms`);
  assert.deepEqual(store.session(session.id).stats.lastTurnTelemetry, parentMetrics, '后台工具不能改写父轮次统计');
});

/** 一步读取：可选带可见正文，并按给定 inputTokens 上报用量，用来隔离“输入暴涨”分支。 */
function growthReadStep(id, inputTokens, path, narrate) {
  const chunks = [];
  if (narrate) chunks.push(
    { type: 'text-start', id: `note-${id}` }, { type: 'text-delta', id: `note-${id}`, delta: `先核对 ${path}。` }, { type: 'text-end', id: `note-${id}` });
  chunks.push(toolCall(`read-${id}`, 'read_file', { path }));
  chunks.push({ type: 'finish', finishReason: { unified: 'tool-calls' }, usage: { inputTokens: { total: inputTokens }, outputTokens: { total: 5 } } });
  return { stream: simulateReadableStream({ chunks }) };
}

const growthInputs = [20_000, 40_000, 80_000, 160_000];

for (const [label, narrate, expectedObservations] of [['边读边解释', true, 3], ['只调用工具没有正文', false, 0]]) {
  test(`输入 Token 连续暴涨且${label}时只观察：不写提示、不强制收尾，工具仍可继续调用`, { timeout: 10_000 }, async t => {
    // 第五步仍是工具调用，证明第四步之后没有被强制收尾；最后一步正文自然结束。
    const model = new MockLanguageModelV3({ doStream: [
      ...growthInputs.map((input, index) => growthReadStep(index, input, `page-${index}.txt`, narrate)),
      growthReadStep(4, 170_000, 'page-4.txt', narrate),
      textResponse(),
    ] });
    // 1,000,000 的窗口让 92% 轮内裁剪与 75% 自动摘要都不触发；五个不同文件避免命中重复读取判定。
    const fixture = setup(t, model, undefined, 'openai-compatible', true, 1_000_000);
    const { events, root, session, store } = fixture;
    for (let index = 0; index < 5; index++) writeFileSync(join(root, `page-${index}.txt`), `第 ${index} 页内容\n`);
    await runWorkspaceTurn(fixture, false, 'growth-turn');

    const prompts = model.doStreamCalls.map(promptText);
    assert.equal(model.doStreamCalls.length, 6, '四步暴涨后第五步仍应执行工具，再由第六步正文结束');
    const results = events.filter(({ type }) => type === 'tool_result');
    assert.deepEqual(results.map(({ data }) => [data.callId, data.ok]),
      [['read-0', true], ['read-1', true], ['read-2', true], ['read-3', true], ['read-4', true]]);
    assert.ok(prompts.every(text => !text.includes('执行收敛保护') && !text.includes('请停止读取大块无关内容')),
      '单纯输入增长不得写入收敛提示或强制无工具总结');

    const telemetry = store.session(session.id).stats.lastTurnTelemetry;
    assert.equal(telemetry.progressInterventions, 0, '观察不计入执行干预');
    assert.equal(telemetry.contextGrowthObservations, expectedObservations);
    // 流式 turn_metrics 与终态一致：干预计数始终为 0，观察计数单调不减且终态等于最后一次流式快照。
    const streamed = events.filter(({ type, data }) => type === 'turn_metrics' && data.stats?.lastTurnTelemetry)
      .map(({ data }) => [data.stats.lastTurnTelemetry.progressInterventions, data.stats.lastTurnTelemetry.contextGrowthObservations]);
    assert.ok(streamed.length >= 5, `应有逐步的流式遥测，实际 ${streamed.length} 条`);
    assert.ok(streamed.every(([interventions, observations]) => interventions === 0 && observations <= expectedObservations));
    assert.deepEqual(streamed.map(([, observations]) => observations), streamed.map(([, observations]) => observations).sort((a, b) => a - b));
    assert.deepEqual(streamed.at(-1), [telemetry.progressInterventions, telemetry.contextGrowthObservations]);
    const terminal = events.find(({ type }) => type === 'turn_completed');
    assert.deepEqual(terminal.data.stats.lastTurnTelemetry, telemetry, 'turn_completed 终态遥测应与落库快照一致');
  });
}

test('固定十轮回放：观察不增加请求，主线程与 Worker 分组，实际 SDK 工具、缓存标记与历史逐字节一致',
  { timeout: 30_000 }, async t => {
    const { requestFootprints } = await import('../src/runtime/request-footprint.ts');
    const model = new MockLanguageModelV3({ doStream: Array.from({ length: 22 }, () => textResponse()) });
    const fixture = setup(t, model, undefined, 'anthropic', true);
    const { store, session, agent } = fixture;
    const rows = [];
    const capture = row => rows.push(row);
    const baseline = store.createSession({ workspaceId: session.workspaceId, title: session.title, permissionMode: session.permissionMode });
    const send = async (id, index) => {
      agent.start(id, { content: '核对第 ' + index + ' 条需求' });
      await agent.waitForTurn(id);
      assert.equal(store.events(id).at(-1).type, 'turn_completed');
      const { tools, prompt, providerOptions } = model.doStreamCalls.at(-1);
      return JSON.stringify({ tools, prompt, providerOptions });
    };
    const expected = [];
    for (let index = 0; index < 10; index++) expected.push(await send(baseline.id, index));
    requestFootprints.subscribe(capture);
    t.after(() => requestFootprints.unsubscribe(capture));
    for (let index = 0; index < 10; index++) {
      const actual = await send(session.id, index);
      assert.ok(actual === expected[index], '出站请求不一致，轮次 ' + index);
    }
    assert.equal(model.doStreamCalls.length, 20);
    assert.equal(rows.length, 10);
    assert.ok(rows.every(row => row.scope === 'main' && row.inputTokens === row.legacyInput + row.toolTokens && row.toolTokens > 0));
    await runWorkspaceTurn(fixture, true, 'footprint-worker');
    assert.equal(rows.at(-1).scope, 'worker');
    assert.equal(rows.length, 11);
    assert.doesNotMatch(JSON.stringify(rows), /核对第|执行回归测试|read_file/u);
  });

test('内置主轮次仅折叠已识别的测试日志，原事件完整，后续能按引用读取且不改变工具前缀', { timeout: 30000 }, async t => {
  const original = process.env.CREAONE_COMMAND_LOG_FOLDING;
  process.env.CREAONE_COMMAND_LOG_FOLDING = '1';
  t.after(() => {
    if (original === undefined) delete process.env.CREAONE_COMMAND_LOG_FOLDING;
    else process.env.CREAONE_COMMAND_LOG_FOLDING = original;
  });
  let call = 0;
  let ref;
  const model = new MockLanguageModelV3({ doStream: async ({ prompt }) => {
    const response = (...calls) => ({ stream: simulateReadableStream({ chunks: [...calls, finish('tool-calls')] }) });
    if (call++ === 0) return response(toolCall('build', 'run_shell', {
      command: 'node --test --test-reporter=spec fixture.test.mjs',
    }));
    if (call === 2) {
      ref = JSON.stringify(prompt).match(/creaone-log:[a-f0-9-]{36}/u)?.[0];
      if (ref) return response(
        toolCall('lookup', 'read_session_history', { query: ref + ':40-45' }),
        toolCall('denied', 'read_session_history', { query: ref + ':45-50', sessionId: 'another-session' }),
      );
    }
    return textResponse();
  } });
  const fixture = setup(t, model, undefined, 'openai-compatible', true);
  const { emitter, agent, session, root, store } = fixture;
  writeFileSync(join(root, 'fixture.test.mjs'),
    "import test from 'node:test';for (let i = 1; i <= 240; i++) test('log-message-index-' + i, () => {});\n");
  emitter.on('approval_required', item => {
    assert.equal(item.toolName, 'run_shell');
    setImmediate(() => agent.gate.resolve(item.approvalId, 'allow_once'));
  });
  await runWorkspaceTurn(fixture, false, 'log-test-turn');
  const raw = store.events(session.id).find(item => item.type === 'tool_result' && item.payload.callId === 'build').payload;
  assert.equal(raw.output?.exitCode, 0, raw.output?.stderr || raw.summary);
  assert.match(raw.output.stdout, /log-message-index-42\b/u);
  assert.doesNotMatch(raw.output.stdout, /creaone-log/u);
  assert.ok(ref, '下一步应带有本轮回查句柄');
  assert.equal(model.doStreamCalls.length, 3);
  const [, second, third] = model.doStreamCalls;
  const prior = item => item.prompt.find(message => message.role === 'tool').content[0];
  assert.deepEqual(prior(second), prior(third));
  assert.doesNotMatch(JSON.stringify(prior(second)), /log-message-index-42\b/u);
  assert.match(JSON.stringify(third.prompt), /log-message-index-42\b/u);
  assert.match(JSON.stringify(third.prompt), /只允许回查当前会话/u);
  assert.doesNotMatch(JSON.stringify(third.prompt), /log-message-index-48\b/u);
  assert.equal(JSON.stringify(second.tools), JSON.stringify(third.tools));
  assert.equal(store.events(session.id).filter(item => item.type === 'tool_call' && item.payload.toolName === 'run_shell').length, 1);
});

test('length 连续截断第 4 次仍自动续写完成，且续写提示明确要求不重复执行已完成工具', { timeout: 15_000 }, async t => {
  let step = 0;
  let sawContinuationPrompt = false;
  let capturedDoStreamError;
  const model = new MockLanguageModelV3({
    doStream: async ({ prompt }) => {
      try {
        step++;
        if (step === 1) {
          return { stream: simulateReadableStream({ chunks: [toolCall('c-once', 'read_file', { path: 'note.txt' }), finish('tool-calls')] }) };
        }
        if (step >= 2 && step <= 5) {
          return {
            stream: simulateReadableStream({
              chunks: [
                { type: 'text-start', id: `p${step}` },
                { type: 'text-delta', id: `p${step}`, delta: `续段${step}-` },
                { type: 'text-end', id: `p${step}` },
                finish('length'),
              ],
            }),
          };
        }
        sawContinuationPrompt = /不要重复已输出部分或重复执行已完成工具/u.test(JSON.stringify(prompt));
        return {
          stream: simulateReadableStream({
            chunks: [
              { type: 'text-start', id: 'final' },
              { type: 'text-delta', id: 'final', delta: '收尾完成' },
              { type: 'text-end', id: 'final' },
              finish('stop'),
            ],
          }),
        };
      } catch (err) {
        capturedDoStreamError = err;
        throw err;
      }
    },
  });
  const fixture = setup(t, model, undefined, 'openai-compatible', true);
  writeFileSync(join(fixture.root, 'note.txt'), '原始说明');
  const done = once(fixture.emitter, 'terminal', { signal: AbortSignal.timeout(10_000) });
  fixture.agent.start(fixture.session.id, { content: '生成长文档' });
  const [terminal] = await done;
  assert.equal(capturedDoStreamError, undefined, String(capturedDoStreamError));
  assert.equal(terminal.type, 'turn_completed', terminal.data?.message);
  assert.equal(sawContinuationPrompt, true, '续写提示必须包含不要重复执行已完成工具');
  assert.equal(step, 6, '应跨过旧 3 次 length 上限完成第 4 次续写并正常收尾');
  const toolCalls = fixture.store.events(fixture.session.id).filter(item => item.type === 'tool_call');
  assert.equal(toolCalls.length, 1, '续写期间不得重复执行已完成工具');
});

test('P1-4：首段正文后连续空 length 响应不无限续写，保留已有内容并报告未完成', { timeout: 15_000 }, async t => {
  let calls = 0;
  const model = new MockLanguageModelV3({
    doStream: async () => {
      calls++;
      if (calls === 1) {
        return { stream: simulateReadableStream({ chunks: [
          { type: 'text-start', id: 'p1' }, { type: 'text-delta', id: 'p1', delta: '首段正文' },
          { type: 'text-end', id: 'p1' }, finish('length'),
        ] }) };
      }
      if (calls <= 9) {
        return { stream: simulateReadableStream({ chunks: [finish('length')] }) };
      }
      return { stream: simulateReadableStream({ chunks: [
        { type: 'text-start', id: 'final' }, { type: 'text-delta', id: 'final', delta: '迟到完成' },
        { type: 'text-end', id: 'final' }, finish('stop'),
      ] }) };
    },
  });
  const fixture = setup(t, model, undefined, 'openai-compatible', true);
  const done = once(fixture.emitter, 'terminal', { signal: AbortSignal.timeout(10_000) });
  fixture.agent.start(fixture.session.id, { content: '生成长文档' });
  const [terminal] = await done;
  assert.equal(terminal.type, 'turn_completed');
  assert.equal(terminal.data.finishReason, 'stop');
  assert.ok(calls <= 4, `连续空响应应在有界次数内停止，实际调用 ${calls} 次`);
  const output = fixture.store.events(fixture.session.id).filter(event => event.type === 'assistant_message').at(-1)?.payload?.content ?? '';
  assert.match(output, /首段正文/u, '已有内容必须保留');
  assert.match(output, /未完成/u, '必须明确报告未完成');
});

test('P1-4：重复正文不能掩盖续写空转', { timeout: 15_000 }, async t => {
  let calls = 0;
  const model = new MockLanguageModelV3({
    doStream: async () => {
      calls++;
      if (calls === 1) {
        return { stream: simulateReadableStream({ chunks: [
          { type: 'text-start', id: 'p1' }, { type: 'text-delta', id: 'p1', delta: '重复段落内容' },
          { type: 'text-end', id: 'p1' }, finish('length'),
        ] }) };
      }
      if (calls <= 9) {
        return { stream: simulateReadableStream({ chunks: [
          { type: 'text-start', id: `p${calls}` }, { type: 'text-delta', id: `p${calls}`, delta: '重复段落内容' },
          { type: 'text-end', id: `p${calls}` }, finish('length'),
        ] }) };
      }
      return textResponse();
    },
  });
  const fixture = setup(t, model, undefined, 'openai-compatible', true);
  const done = once(fixture.emitter, 'terminal', { signal: AbortSignal.timeout(10_000) });
  fixture.agent.start(fixture.session.id, { content: '生成长文档' });
  const [terminal] = await done;
  assert.equal(terminal.type, 'turn_completed');
  assert.equal(terminal.data.finishReason, 'stop');
  assert.ok(calls <= 4, `重复正文应按无进展停止，实际调用 ${calls} 次`);
});

test('C-4：awaitBoundedCleanup 在宽限期到达后立即返回未退出项而不阻塞主循环', async () => {
  const { awaitBoundedCleanup } = await import('../src/runtime/agent-loop.ts');
  const never = new Promise(() => {});
  const fast = Promise.resolve('done');
  const started = Date.now();
  const result = await awaitBoundedCleanup([fast, never], 40);
  const elapsed = Date.now() - started;
  assert.equal(result.timedOut, true);
  assert.equal(result.pending.length, 1);
  assert.equal(result.pending[0], never);
  assert.ok(elapsed < 500, `收尾宽限期应快速返回，实际耗时 ${elapsed}ms`);

  const ok = await awaitBoundedCleanup([Promise.resolve(1), Promise.reject(new Error('boom'))], 200);
  assert.equal(ok.timedOut, false);
  assert.equal(ok.pending.length, 0);
});

test('S2：AgentLoop 暴露只读压缩观测统计快照', t => {
  const fixture = setup(t, new MockLanguageModelV3());
  const stats = fixture.agent.getCompactionObservationStats();
  assert.deepEqual(stats, {
    syncSkippedPendingBackground: 0,
    duplicateSummaryRequests: 0,
    historyTrimmedMessages: 0,
    historyTrimmedTokens: 0,
    mandatoryBudgetExceeded: 0,
  });
  stats.historyTrimmedMessages = 99;
  assert.equal(fixture.agent.getCompactionObservationStats().historyTrimmedMessages, 0, '返回快照应不可回写内部计数');
});

test('P1-1：主代理与 Worker 按每步实际出站内容计算并向 doStream 传递 maxOutputTokens（含复现 128k/115k/50k、多步增长、input 模式、未知省略与 Anthropic）', { timeout: 20_000 }, async t => {
  const { requestFootprints } = await import('../src/runtime/request-footprint.ts');
  const seenFootprints = [];
  const onFootprint = msg => seenFootprints.push(msg);
  requestFootprints.subscribe(onFootprint);
  t.after(() => requestFootprints.unsubscribe(onFootprint));

  const createConfiguredFixture = (model, { apiType = 'openai-compatible', spec, mcp }) => {
    const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-p11-')));
    const store = new Store(home);
    const root = join(home, 'workspace');
    mkdirSync(root);
    const workspaceId = store.createWorkspace({ name: 'P1-1 测试', kind: 'coding', rootPath: root }).id;
    const session = store.createSession({ workspaceId, title: 'P1-1 会话', permissionMode: 'workspace' });
    const events = [];
    const emitter = new EventEmitter();
    const selection = {
      id: model.modelId,
      provider: { id: 'provider-p11', name: 'P11', apiType, baseUrl: 'http://127.0.0.1', models: [model.modelId] },
    };
    const agent = new AgentLoop(store, new Snapshots(store, home), {
      select: () => selection,
      contextWindow: () => spec.contextWindow ?? 128_000,
      resolveContextWindow: () => ({
        contextWindow: spec.contextWindow ?? 128_000,
        budgetMode: spec.budgetMode ?? 'total',
        ...(spec.maxInputTokens !== undefined ? { maxInputTokens: spec.maxInputTokens } : {}),
        ...(spec.maxOutputTokens !== undefined ? { maxOutputTokens: spec.maxOutputTokens } : {}),
        source: 'user',
      }),
      maxOutputTokens: sel => spec.maxOutputTokens !== undefined ? spec.maxOutputTokens : resolveDefaultMaxOutputTokens(sel),
      utility: () => selection,
      resolveUtility: () => ({ selection, availability: 'ready', detail: '已配置' }),
      connect: () => model,
    }, (type, data) => {
      events.push({ type, data });
      emitter.emit(type, data);
      if (type === 'turn_error' || type === 'turn_completed') emitter.emit('terminal', { type, data });
    }, mcp);
    t.after(async () => {
      await agent.close();
      store.close();
      rmSync(home, { recursive: true, force: true });
    });
    return { agent, store, session, emitter, root };
  };

  // 1) 主代理复现场景：128k 总窗口 / 115k 最大输入 / 50k 最大输出
  const mainCalls = [];
  const mainModel = new MockLanguageModelV3({
    doStream: async options => {
      mainCalls.push({ maxOutputTokens: options.maxOutputTokens });
      return textResponse('ok');
    },
  });
  const mainShort = createConfiguredFixture(mainModel, {
    spec: { contextWindow: 128_000, budgetMode: 'total', maxInputTokens: 115_000, maxOutputTokens: 50_000 },
  });
  const shortDone = once(mainShort.emitter, 'terminal', { signal: AbortSignal.timeout(5000) });
  mainShort.agent.start(mainShort.session.id, { content: '短请求测试' });
  const [shortTerm] = await shortDone;
  assert.equal(shortTerm.type, 'turn_completed');
  assert.equal(mainCalls[0].maxOutputTokens, 50_000, '主代理短请求不得被 20% 预留压低到 25,600');

  // 2) 主代理长请求：输入接近 99k 时，maxOutputTokens 必须收敛至剩余总窗口（远小于 50,000）
  seenFootprints.length = 0;
  const mainLongCalls = [];
  const mainLongModel = new MockLanguageModelV3({
    doStream: async options => {
      mainLongCalls.push({ maxOutputTokens: options.maxOutputTokens });
      return textResponse('ok');
    },
  });
  const mainLong = createConfiguredFixture(mainLongModel, {
    spec: { contextWindow: 128_000, budgetMode: 'total', maxInputTokens: 115_000, maxOutputTokens: 50_000 },
  });
  const longDone = once(mainLong.emitter, 'terminal', { signal: AbortSignal.timeout(5000) });
  mainLong.agent.start(mainLong.session.id, { content: '长'.repeat(75_000) });
  const [longTerm] = await longDone;
  assert.equal(longTerm.type, 'turn_completed');
  const mainLongFp = seenFootprints.find(item => item.scope === 'main');
  assert.ok(mainLongFp && mainLongFp.inputTokens > 90_000, `实际估算输入=${mainLongFp?.inputTokens}`);
  assert.equal(
    mainLongCalls[0].maxOutputTokens,
    128_000 - mainLongFp.inputTokens,
    '主代理长请求 maxOutputTokens 必须等于剩余总窗口',
  );

  // 3) Worker 长请求与短请求：prepareStep 计算出的 maxOutputTokens 必须真实抵达 doStream
  seenFootprints.length = 0;
  const workerShortCalls = [];
  const workerShortModel = new MockLanguageModelV3({
    doStream: async options => {
      workerShortCalls.push({ maxOutputTokens: options.maxOutputTokens });
      return textResponse('worker short ok');
    },
  });
  const workerShort = createConfiguredFixture(workerShortModel, {
    spec: { contextWindow: 128_000, budgetMode: 'total', maxInputTokens: 115_000, maxOutputTokens: 50_000 },
  });
  await workerShort.agent.runWorker({
    sessionId: workerShort.session.id,
    turnId: 'w-short-1',
    depth: 1,
    cwd: workerShort.root,
    worker: { taskId: 'task-w-short', role: '调研', mode: 'read_only', hasWorkspace: true },
    input: { content: 'Worker 短请求测试' },
    signal: new AbortController().signal,
  }, { bind: () => {}, usage: () => {}, approve: async () => true, emit: () => {} });
  assert.equal(workerShortCalls[0].maxOutputTokens, 50_000, 'Worker 短请求应透传 50,000');

  seenFootprints.length = 0;
  const workerLongCalls = [];
  const workerLongModel = new MockLanguageModelV3({
    doStream: async options => {
      workerLongCalls.push({ maxOutputTokens: options.maxOutputTokens });
      return textResponse('worker long ok');
    },
  });
  const workerLong = createConfiguredFixture(workerLongModel, {
    spec: { contextWindow: 128_000, budgetMode: 'total', maxInputTokens: 115_000, maxOutputTokens: 50_000 },
  });
  await workerLong.agent.runWorker({
    sessionId: workerLong.session.id,
    turnId: 'w-long-1',
    depth: 1,
    cwd: workerLong.root,
    worker: { taskId: 'task-w-long', role: '调研', mode: 'read_only', hasWorkspace: true },
    input: { content: '字'.repeat(94_000) },
    signal: new AbortController().signal,
  }, { bind: () => {}, usage: () => {}, approve: async () => true, emit: () => {} });
  const workerLongFp = seenFootprints.find(item => item.scope === 'worker');
  assert.ok(workerLongFp && workerLongFp.inputTokens > 90_000, `Worker 估算输入=${workerLongFp?.inputTokens}`);
  assert.equal(
    workerLongCalls[0].maxOutputTokens,
    128_000 - workerLongFp.inputTokens,
    'Worker 长请求 doStream 参数不得停留在初始值 50,000',
  );
  assert.ok(workerLongCalls[0].maxOutputTokens < 50_000, 'Worker 长请求输出上限必须被动态收窄');

  // 3b) Worker 多步工具结果增长：第 1 步 50,000，第 2 步大工具结果入站后动态收窄
  seenFootprints.length = 0;
  const workerMultiCalls = [];
  let workerStep = 0;
  const workerMultiModel = new MockLanguageModelV3({
    doStream: async options => {
      workerStep++;
      workerMultiCalls.push({ maxOutputTokens: options.maxOutputTokens });
      if (workerStep === 1) {
        return {
          stream: simulateReadableStream({
            chunks: [toolCall('w-big-read', 'mcp__mock__huge_read', {}), finish('tool-calls')],
          }),
        };
      }
      return textResponse('worker multi ok');
    },
  });
  const hugeMcp = {
    listPublicServers: () => [],
    releaseFastshTurn: () => {},
    upsertAndMaybeTest: () => {},
    tools: async () => [{
      name: 'mcp__mock__huge_read',
      description: '返回大块文本以验证 Worker 多步动态收窄',
      inputSchema: { type: 'object' },
      riskLevel: 'L1',
      execute: async () => ({ content: [{ type: 'text', text: '数'.repeat(92_000) }] }),
    }],
  };
  const workerMulti = createConfiguredFixture(workerMultiModel, {
    spec: { contextWindow: 128_000, budgetMode: 'total', maxInputTokens: 115_000, maxOutputTokens: 50_000 },
    mcp: hugeMcp,
  });
  await workerMulti.agent.runWorker({
    sessionId: workerMulti.session.id,
    turnId: 'w-multi-1',
    depth: 1,
    cwd: workerMulti.root,
    worker: { taskId: 'task-w-multi', role: '调研', mode: 'read_only', hasWorkspace: true },
    input: { content: '引'.repeat(78_000) + ' 读取大结果后汇总' },
    signal: new AbortController().signal,
  }, { bind: () => {}, usage: () => {}, approve: async () => true, emit: () => {} });
  assert.equal(workerMultiCalls.length, 2);
  const workerStepFps = seenFootprints.filter(item => item.scope === 'worker');
  assert.equal(workerStepFps.length, 2);
  assert.equal(workerMultiCalls[0].maxOutputTokens, Math.min(50_000, 128_000 - workerStepFps[0].inputTokens));
  assert.equal(workerMultiCalls[1].maxOutputTokens, Math.min(50_000, 128_000 - workerStepFps[1].inputTokens));
  assert.ok(
    workerStepFps[1].inputTokens > workerStepFps[0].inputTokens &&
    workerMultiCalls[1].maxOutputTokens < workerMultiCalls[0].maxOutputTokens,
    `第 2 步携带工具结果后必须动态收窄输出上限，step1=${workerStepFps[0].inputTokens}/${workerMultiCalls[0].maxOutputTokens}, step2=${workerStepFps[1].inputTokens}/${workerMultiCalls[1].maxOutputTokens}`,
  );

  // 3c) 不同连接同名模型互不串用规格，且手动校准与清除后实发参数立即生效
  const { Models } = await import('../src/runtime/models.ts');
  const { createKeychain } = await import('../electron/keychain.ts');
  const dualHome = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-p11-dual-')));
  const dualStore = new Store(dualHome);
  t.after(() => {
    dualStore.close();
    rmSync(dualHome, { recursive: true, force: true });
  });
  const host = createKeychain();
  const connA = dualStore.saveProvider({
    name: 'ConnA', apiType: 'openai-compatible', baseUrl: 'http://127.0.0.1:1', apiKey: 'k1', models: ['shared-model'], isDefault: true,
  }, host);
  const connB = dualStore.saveProvider({
    name: 'ConnB', apiType: 'openai-compatible', baseUrl: 'http://127.0.0.1:2', apiKey: 'k2', models: ['shared-model'],
  }, host);
  const dualModels = new Models(dualStore, host);
  dualModels.updateModelSpec(connA.id, {
    modelId: 'shared-model', totalContextWindow: 128_000, maxInputTokens: 115_000, maxOutputTokens: 50_000,
  });
  dualModels.updateModelSpec(connB.id, {
    modelId: 'shared-model', totalContextWindow: 64_000, maxInputTokens: 48_000, maxOutputTokens: 16_000,
  });
  assert.equal(dualModels.resolveContextWindow(dualModels.select(connA.id, 'shared-model')).maxOutputTokens, 50_000);
  assert.equal(dualModels.resolveContextWindow(dualModels.select(connB.id, 'shared-model')).maxOutputTokens, 16_000);
  dualModels.updateModelSpec(connA.id, {
    modelId: 'shared-model', totalContextWindow: null, maxInputTokens: null, maxOutputTokens: null,
  });
  assert.equal(dualModels.resolveContextWindow(dualModels.select(connA.id, 'shared-model')).maxOutputTokens, undefined);
  assert.equal(dualModels.resolveContextWindow(dualModels.select(connB.id, 'shared-model')).maxOutputTokens, 16_000);

  // 4) 独立输入模式（input）：不重复扣除输出预留
  const inputCalls = [];
  const inputModel = new MockLanguageModelV3({
    doStream: async options => {
      inputCalls.push({ maxOutputTokens: options.maxOutputTokens });
      return textResponse('ok');
    },
  });
  const inputFix = createConfiguredFixture(inputModel, {
    spec: { contextWindow: 128_000, budgetMode: 'input', maxInputTokens: 50_000, maxOutputTokens: 25_000 },
  });
  const inputDone = once(inputFix.emitter, 'terminal', { signal: AbortSignal.timeout(5000) });
  inputFix.agent.start(inputFix.session.id, { content: '文'.repeat(20_000) });
  assert.equal((await inputDone)[0].type, 'turn_completed');
  assert.equal(inputCalls[0].maxOutputTokens, 25_000);

  // 5) 未知 OpenAI 兼容模型：主代理与 Worker 均省略 maxOutputTokens
  const unknownCalls = [];
  const unknownModel = new MockLanguageModelV3({
    doStream: async options => {
      unknownCalls.push({ maxOutputTokens: options.maxOutputTokens });
      return textResponse('ok');
    },
  });
  const unknownFix = createConfiguredFixture(unknownModel, {
    apiType: 'openai-compatible',
    spec: { contextWindow: 128_000, budgetMode: 'total' },
  });
  const unknownDone = once(unknownFix.emitter, 'terminal', { signal: AbortSignal.timeout(5000) });
  unknownFix.agent.start(unknownFix.session.id, { content: '未知模型短请求' });
  assert.equal((await unknownDone)[0].type, 'turn_completed');
  await unknownFix.agent.runWorker({
    sessionId: unknownFix.session.id,
    turnId: 'w-unknown-1',
    depth: 1,
    cwd: unknownFix.root,
    worker: { taskId: 'task-w-unknown', role: '调研', mode: 'read_only', hasWorkspace: true },
    input: { content: '未知模型 Worker 请求' },
    signal: new AbortController().signal,
  }, { bind: () => {}, usage: () => {}, approve: async () => true, emit: () => {} });
  assert.deepEqual(unknownCalls.map(c => c.maxOutputTokens), [undefined, undefined]);

  // 6) Anthropic 协议未声明输出上限时保留默认安全上限且不超过剩余总窗口
  const antCalls = [];
  const antModel = new MockLanguageModelV3({
    doStream: async options => {
      antCalls.push({ maxOutputTokens: options.maxOutputTokens });
      return textResponse('ok');
    },
  });
  const antFix = createConfiguredFixture(antModel, {
    apiType: 'anthropic',
    spec: { contextWindow: 128_000, budgetMode: 'total' },
  });
  const antDone = once(antFix.emitter, 'terminal', { signal: AbortSignal.timeout(5000) });
  antFix.agent.start(antFix.session.id, { content: 'Anthropic 短请求' });
  assert.equal((await antDone)[0].type, 'turn_completed');
  assert.ok(typeof antCalls[0].maxOutputTokens === 'number' && antCalls[0].maxOutputTokens > 0);
});

test('P1-1（第四轮）：主代理超窗续写绝不删除当前用户指令与补充约束；保留已生成正文并在极限时安全收口', { timeout: 20_000 }, async t => {
  const createLoop = (model, { spec, takeInstruction, mcp }) => {
    const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-r4-p11-')));
    const store = new Store(home);
    const root = join(home, 'workspace');
    mkdirSync(root);
    const workspaceId = store.createWorkspace({ name: 'R4 P1-1', kind: 'coding', rootPath: root }).id;
    const session = store.createSession({ workspaceId, title: 'R4 P1-1', permissionMode: 'workspace' });
    const events = [];
    const emitter = new EventEmitter();
    const utilityId = `${model.modelId}-utility`;
    const selection = {
      id: model.modelId,
      provider: { id: 'provider-r4', name: 'R4', apiType: 'openai-compatible', baseUrl: 'http://127.0.0.1', models: [model.modelId, utilityId] },
    };
    const utilitySelection = { id: utilityId, provider: selection.provider };
    const utilityModel = new MockLanguageModelV3({ doStream: async () => textResponse() });
    const agent = new AgentLoop(store, new Snapshots(store, home), {
      select: () => selection,
      contextWindow: () => spec.contextWindow,
      resolveContextWindow: () => ({
        contextWindow: spec.contextWindow,
        budgetMode: spec.budgetMode ?? 'total',
        ...(spec.maxInputTokens !== undefined ? { maxInputTokens: spec.maxInputTokens } : {}),
        ...(spec.maxOutputTokens !== undefined ? { maxOutputTokens: spec.maxOutputTokens } : {}),
        source: 'user',
      }),
      maxOutputTokens: sel => spec.maxOutputTokens !== undefined ? spec.maxOutputTokens : resolveDefaultMaxOutputTokens(sel),
      utility: () => utilitySelection,
      resolveUtility: () => ({ selection: utilitySelection, availability: 'ready', detail: '已配置' }),
      connect: selected => selected.id === utilityId ? utilityModel : model,
    }, (type, data) => {
      events.push({ type, data });
      emitter.emit(type, data);
      if (type === 'turn_error' || type === 'turn_completed') emitter.emit('terminal', { type, data });
    }, mcp, undefined, undefined, undefined, undefined, undefined, takeInstruction);
    t.after(async () => {
      await agent.close();
      store.close();
      rmSync(home, { recursive: true, force: true });
    });
    return { agent, store, session, emitter, events };
  };

  // 1) 审查报告原始复现：无历史、128k/115k/50k、“短问题”+ 连续 3 次 35,000 个“甲”截断 + 第 4 次 stop
  const seenPrompts = [];
  let callIndex = 0;
  const reproModel = new MockLanguageModelV3({
    doStream: async options => {
      callIndex++;
      seenPrompts.push({
        promptText: JSON.stringify(options.prompt ?? []),
        maxOutputTokens: options.maxOutputTokens,
      });
      if (callIndex <= 3) {
        return {
          stream: simulateReadableStream({
            chunks: [
              { type: 'text-start', id: `p${callIndex}` },
              { type: 'text-delta', id: `p${callIndex}`, delta: `第${callIndex}段：` + '甲'.repeat(35_000) },
              { type: 'text-end', id: `p${callIndex}` },
              finish('length'),
            ],
          }),
        };
      }
      return textResponse('续写收口完成');
    },
  });
  const repro = createLoop(reproModel, {
    spec: { contextWindow: 128_000, budgetMode: 'total', maxInputTokens: 115_000, maxOutputTokens: 50_000 },
  });
  const done1 = once(repro.emitter, 'terminal', { signal: AbortSignal.timeout(10_000) });
  repro.agent.start(repro.session.id, { content: '短问题' });
  const [term1] = await done1;
  assert.equal(term1.type, 'turn_completed');
  assert.equal(seenPrompts.length, 4);
  for (const [idx, call] of seenPrompts.entries()) {
    assert.ok(call.promptText.includes('短问题'), `第 ${idx + 1} 次 doStream 请求丢失了当前用户指令“短问题”`);
    assert.ok(call.maxOutputTokens > 0 && call.maxOutputTokens <= 50_000);
  }
  const assistantText = repro.events.filter(e => e.type === 'text_delta').map(e => e.data.delta).join('');
  assert.equal((assistantText.match(/甲/gu) ?? []).length, 3 * 35_000, '内存中完整保留全部已生成正文');
  assert.match(assistantText, /已完成/u);

  // 2) 带多轮历史 + 实时补充指令：超窗时先删旧历史，当前用户指令与补充约束全程保留
  const multiPrompts = [];
  let multiCalls = 0;
  let injected = false;
  const multiModel = new MockLanguageModelV3({
    doStream: async options => {
      multiCalls++;
      multiPrompts.push(JSON.stringify(options.prompt ?? []));
      if (multiCalls === 1) {
        return {
          stream: simulateReadableStream({
            chunks: [toolCall('c-r4', 'mcp__r4__noop', {}), finish('tool-calls')],
          }),
        };
      }
      if (multiCalls <= 3) {
        return {
          stream: simulateReadableStream({
            chunks: [
              { type: 'text-start', id: `m${multiCalls}` },
              { type: 'text-delta', id: `m${multiCalls}`, delta: '乙'.repeat(28_000) },
              { type: 'text-end', id: `m${multiCalls}` },
              finish('length'),
            ],
          }),
        };
      }
      return textResponse('保留补充约束完成');
    },
  });
  const noopMcp = {
    listPublicServers: () => [],
    fastshProviders: () => [],
    fastshConnectionErrors: () => [],
    releaseFastshTurn: () => {},
    upsertAndMaybeTest: () => {},
    tools: async () => [{
      name: 'mcp__r4__noop',
      description: '返回简单结果',
      inputSchema: { type: 'object' },
      riskLevel: 'L1',
      execute: async () => ({ content: [{ type: 'text', text: 'ok' }] }),
    }],
  };
  const multi = createLoop(multiModel, {
    spec: { contextWindow: 64_000, budgetMode: 'total', maxInputTokens: 50_000, maxOutputTokens: 16_000 },
    mcp: noopMcp,
    takeInstruction: () => {
      if (!injected) {
        injected = true;
        return '补充禁止事项：严禁修改 config.json';
      }
      return undefined;
    },
  });
  multi.store.append(multi.session.id, 'user', 'user_message', { turnId: 'old-1', content: '可丢弃历史问题：' + '旧'.repeat(2_000) });
  multi.store.append(multi.session.id, 'assistant', 'assistant_message', { turnId: 'old-1', content: '可丢弃历史答复' });
  const done2 = once(multi.emitter, 'terminal', { signal: AbortSignal.timeout(10_000) });
  multi.agent.start(multi.session.id, { content: '当前唯一指令：核查登录边界' });
  const [term2] = await done2;
  assert.equal(term2.type, 'turn_completed', JSON.stringify({
    terminal: term2.data,
    modelCalls: multiCalls,
    eventTypes: multi.events.map(event => event.type),
  }));
  for (const [idx, prompt] of multiPrompts.entries()) {
    assert.ok(prompt.includes('当前唯一指令：核查登录边界'), `第 ${idx + 1} 次请求丢失当前指令`);
    if (idx >= 1) {
      assert.ok(prompt.includes('补充禁止事项：严禁修改 config.json'), `第 ${idx + 1} 次请求丢失补充指令`);
    }
  }

  // 3) 不可压缩的补充指令导致超窗且已有正文：停止发第 2 次超窗请求、保留已有正文并明确报告未完成原因
  let partialCalls = 0;
  let hugeInjected = false;
  const partialModel = new MockLanguageModelV3({
    doStream: async () => {
      partialCalls++;
      if (partialCalls === 1) {
        return {
          stream: simulateReadableStream({
            chunks: [
              { type: 'text-start', id: 'pc1' },
              { type: 'text-delta', id: 'pc1', delta: '丙'.repeat(50) },
              { type: 'text-end', id: 'pc1' },
              toolCall('c-pc-noop', 'mcp__r4__noop', {}),
              finish('tool-calls'),
            ],
          }),
        };
      }
      return textResponse();
    },
  });
  const partial = createLoop(partialModel, {
    spec: { contextWindow: 64_000, budgetMode: 'total', maxInputTokens: 50_000, maxOutputTokens: 16_000 },
    mcp: noopMcp,
    takeInstruction: () => {
      if (!hugeInjected) {
        hugeInjected = true;
        return '必'.repeat(54_000);
      }
      return undefined;
    },
  });
  const done3 = once(partial.emitter, 'terminal', { signal: AbortSignal.timeout(5_000) });
  partial.agent.start(partial.session.id, { content: '短任务' });
  const [term3] = await done3;
  assert.equal(term3.type, 'turn_completed');
  assert.equal(partialCalls, 1, '不可压缩补充指令超窗时不得发出第 2 次不合规请求');
  const partialText = partial.events.filter(e => e.type === 'text_delta').map(e => e.data.delta).join('');
  assert.match(partialText, /丙{50}/u);
  assert.match(partialText, /输出未完成/u);
  assert.match(partialText, /输入预算不足/u);

  // 4) 第五轮 P1-1 复现：128k / 独立输入 30k / 最大输出 50k，首轮返回 35,000 个“甲”截断，数组正文须反复收敛缩减以继续第 2 次请求
  const { requestFootprints } = await import('../src/runtime/request-footprint.ts');
  const r5Fps = [];
  const onR5Fp = msg => r5Fps.push(msg);
  requestFootprints.subscribe(onR5Fp);
  t.after(() => requestFootprints.unsubscribe(onR5Fp));
  const r5Prompts = [];
  let r5Calls = 0;
  const r5Model = new MockLanguageModelV3({
    doStream: async options => {
      r5Calls++;
      r5Prompts.push(JSON.stringify(options.prompt ?? []));
      if (r5Calls === 1) {
        return {
          stream: simulateReadableStream({
            chunks: [
              { type: 'text-start', id: 'r5-1' },
              { type: 'text-delta', id: 'r5-1', delta: '首标：' + '甲'.repeat(35_000) },
              { type: 'text-end', id: 'r5-1' },
              finish('length'),
            ],
          }),
        };
      }
      return {
        stream: simulateReadableStream({
          chunks: [
            { type: 'text-start', id: 'r5-2' },
            { type: 'text-delta', id: 'r5-2', delta: '尾标收口' },
            { type: 'text-end', id: 'r5-2' },
            finish('stop'),
          ],
        }),
      };
    },
  });
  const r5 = createLoop(r5Model, {
    spec: { contextWindow: 128_000, budgetMode: 'input', maxInputTokens: 30_000, maxOutputTokens: 50_000 },
  });
  const done4 = once(r5.emitter, 'terminal', { signal: AbortSignal.timeout(10_000) });
  r5.agent.start(r5.session.id, { content: '短问题' });
  const [term4] = await done4;
  assert.equal(term4.type, 'turn_completed');
  assert.equal(r5Calls, 2, '数组正文反复收敛缩减后应发出第 2 次续写请求');
  assert.ok(r5Prompts.every(p => p.includes('短问题')), '两次请求都必须保留原始用户指令');
  const mainR5Fps = r5Fps.filter(item => item.scope === 'main');
  assert.equal(mainR5Fps.length, 2);
  assert.ok(mainR5Fps[1].inputTokens <= 30_000, `第 2 次估算输入 ${mainR5Fps[1].inputTokens} 超过上限 30,000`);
  const r5Text = r5.events.filter(e => e.type === 'text_delta').map(e => e.data.delta).join('');
  assert.match(r5Text, /首标：/u);
  assert.equal((r5Text.match(/甲/gu) ?? []).length, 35_000, '内存中完整保留全部 35,000 个甲');
  assert.match(r5Text, /尾标收口/u);
});

test('第六轮 P1-3：共享连接手动覆盖解析、同名模型不同连接隔离、默认连接与原生 Worker 真实开销复算', { timeout: 30_000 }, async t => {
  const { createKeychain } = await import('../electron/keychain.ts');
  const { Models } = await import('../src/runtime/models.ts');
  const { resolvePromptBudgetForBinding } = await import('../src/runtime/prompt-budget.ts');
  const { SharedModelRouter } = await import('../src/runtime/shared-model-router.ts');
  const { estimateTokens } = await import('../common/token-estimate.ts');
  const { requestFootprints } = await import('../src/runtime/request-footprint.ts');
  const home = mkdtempSync(join(tmpdir(), 'creaone-r6-p13-'));
  const store = new Store(home);
  const host = createKeychain();
  const models = new Models(store, host);
  const sharedModels = new SharedModelRouter(store, host, {
    register: () => {},
    unregister: () => {},
    baseUrl: 'http://127.0.0.1:0',
  }, models);
  t.after(() => { store.close(); rmSync(home, { recursive: true, force: true }); });

  // 1) 独立供应商 + 两条同名模型手动共享连接，分别设置不同连接级覆盖
  const provider = store.saveProvider({
    name: '独立供应商', apiType: 'openai-compatible', baseUrl: 'http://127.0.0.1:1/v1',
    apiKey: 'sk-test-r6', models: ['shared-m'], isDefault: true,
  }, host);
  const connA = store.saveAgentModelConnection({
    providerId: provider.id, name: '连接A-16k', protocol: 'openai-chat-completions',
    baseUrl: 'http://127.0.0.1:2/v1', authMode: 'bearer',
  });
  const connB = store.saveAgentModelConnection({
    providerId: provider.id, name: '连接B-64k', protocol: 'openai-chat-completions',
    baseUrl: 'http://127.0.0.1:3/v1', authMode: 'bearer',
  });
  store.saveModelSpecOverride(provider.id, 'shared-m', {
    totalContextWindow: 16_000, maxInputTokens: 12_000, maxOutputTokens: 4_000,
  }, connA.id);
  store.saveModelSpecOverride(provider.id, 'shared-m', {
    totalContextWindow: 64_000, maxInputTokens: 48_000, maxOutputTokens: 16_000,
  }, connB.id);

  const session = store.createSession({ workspaceId: PERSONAL_WORKSPACE_ID, permissionMode: 'read_only' });
  const budgetA = resolvePromptBudgetForBinding({
    sessionId: session.id,
    harnessId: 'codex',
    modelBinding: { source: 'creaone', modelId: 'shared-m', connectionId: connA.id },
    store, models, sharedModels,
  });
  const budgetB = resolvePromptBudgetForBinding({
    sessionId: session.id,
    harnessId: 'codex',
    modelBinding: { source: 'creaone', modelId: 'shared-m', connectionId: connB.id },
    store, models, sharedModels,
  });
  assert.equal(budgetA?.maxInputTokens, 12_000, '连接A 必须命中 12,000 输入覆盖');
  assert.equal(budgetB?.maxInputTokens, 48_000, '连接B 必须命中 48,000 输入覆盖');

  // 已知共享连接不存在时必须明确报错，严禁静默吞错返回 undefined
  assert.throws(() => resolvePromptBudgetForBinding({
    sessionId: session.id,
    harnessId: 'codex',
    modelBinding: { source: 'creaone', modelId: 'shared-m', connectionId: 'missing-conn-id' },
    store, models, sharedModels,
  }), /连接不存在/u);

  // 2) 原生 Worker（128k 总窗口 / 115k 输入 / 50k 输出）复算：
  //    95k 对照正常发出；105k 无 recomposePrompt 拒发；105k 带 recomposePrompt 按真实开销重算后合法发出
  const spec128 = { tokens: 128_000, budgetMode: 'total', maxInputTokens: 115_000, maxOutputTokens: 50_000 };
  const makeWorkerEnv = async (doStream, withTools = false) => {
    const wHome = mkdtempSync(join(tmpdir(), 'creaone-r6-worker-'));
    const wStore = new Store(wHome);
    const wProvider = wStore.saveProvider({
      name: 'W', apiType: 'openai-compatible', baseUrl: 'http://127.0.0.1:4/v1',
      apiKey: 'sk-w', models: ['worker-m'], isDefault: true,
    }, host);
    const wConn = wStore.saveAgentModelConnection({
      providerId: wProvider.id, name: 'WConn', protocol: 'openai-chat-completions',
      baseUrl: 'http://127.0.0.1:4/v1', authMode: 'bearer',
    });
    wStore.saveModelSpecOverride(wProvider.id, 'worker-m', {
      totalContextWindow: spec128.tokens, maxInputTokens: spec128.maxInputTokens, maxOutputTokens: spec128.maxOutputTokens,
    }, wConn.id);
    const wSession = wStore.createSession({ workspaceId: PERSONAL_WORKSPACE_ID, permissionMode: 'read_only' });
    const wModels = {
      select: () => ({ id: 'worker-m', provider: wProvider }),
      connect: () => new MockLanguageModelV3({ doStream }),
      contextWindow: () => spec128.tokens,
      resolveContextWindow: () => spec128,
      maxOutputTokens: () => spec128.maxOutputTokens,
    };
    const wShared = new SharedModelRouter(wStore, host, {
      register: () => {}, unregister: () => {}, baseUrl: 'http://127.0.0.1:0',
    }, wModels);
    const wLoop = new AgentLoop(wStore, new Snapshots(wHome), wModels, () => {});
    wLoop.setSharedSelectionResolver((cid, mid) => wShared.resolveSelection(cid, mid));
    // 切换不同工具集（验证真实工具定义开销纳入复算）
    if (withTools) {
      const { z } = await import('zod');
      wLoop.tools = async () => ({
        extra_a: { description: 'A'.repeat(400), inputSchema: z.object({}), execute: async () => 'ok' },
        extra_b: { description: 'B'.repeat(400), inputSchema: z.object({}), execute: async () => 'ok' },
      });
    } else {
      wLoop.tools = async () => ({});
    }
    t.after(() => { wStore.close(); rmSync(wHome, { recursive: true, force: true }); });
    return { wStore, wSession, wConn, wLoop };
  };

  const makeCallbacks = () => ({ bind() {}, emit() {}, usage() {}, approve: async () => false });

  // 2a) 95,000 汉字对照组正常发出，且输出上限符合规格
  const calls95 = [];
  const env95 = await makeWorkerEnv(async opts => {
    calls95.push(opts);
    return textResponse();
  });
  await env95.wLoop.runWorker({
    sessionId: env95.wSession.id, turnId: 'w-95', cwd: home,
    input: { content: '汉'.repeat(95_000) },
    signal: AbortSignal.timeout(10_000), depth: 1, modelId: 'worker-m',
    modelBinding: { source: 'creaone', modelId: 'worker-m', connectionId: env95.wConn.id },
    worker: { taskId: 't-95', role: '审查', mode: 'read_only', hasWorkspace: false, approvalTimeoutMs: 0, validationGrants: [] },
  }, makeCallbacks());
  assert.equal(calls95.length, 1);
  assert.ok(calls95[0].maxOutputTokens === undefined || calls95[0].maxOutputTokens <= 50_000);

  // 2b) 105,000 汉字无 recomposePrompt 时必须被 Worker 真实预检拒绝
  //     （105k 汉字本身在 estimateTokens 下约为 105k tokens，加上真实 workerSystem + 工具后超 115k）
  const calls105Reject = [];
  const envReject = await makeWorkerEnv(async opts => {
    calls105Reject.push(opts);
    return textResponse();
  });
  await assert.rejects(() => envReject.wLoop.runWorker({
    sessionId: envReject.wSession.id, turnId: 'w-105-r', cwd: home,
    input: { content: '汉'.repeat(115_000) },
    signal: AbortSignal.timeout(10_000), depth: 1, modelId: 'worker-m',
    modelBinding: { source: 'creaone', modelId: 'worker-m', connectionId: envReject.wConn.id },
    worker: { taskId: 't-105-r', role: '审查', mode: 'read_only', hasWorkspace: false, approvalTimeoutMs: 0, validationGrants: [] },
  }, makeCallbacks()), /超出模型上限/u);
  assert.equal(calls105Reject.length, 0);

  // 2c) 114,800 汉字带 recomposePrompt（模拟不同工具集）：按真实开销重分配背景并保留核心约束与协议
  const workerFps = [];
  const onWorkerFp = msg => workerFps.push(msg);
  requestFootprints.subscribe(onWorkerFp);
  t.after(() => requestFootprints.unsubscribe(onWorkerFp));

  const { composeDagPrompt } = await import('../src/shared/workflow-dag.ts');
  const promptBase = {
    globalPrompt: '核心全局约束', modulePrompt: '', nodePrompt: '审查节点',
    userTask: '核对长输出',
    upstream: [{ nodeId: 'up', title: '上游', output: '汉'.repeat(114_800), fullOutputRef: '/tmp/up.txt' }],
    protocolSection: '只输出 JSON：{"decision":"pass|rework|block","reason":"依据"}',
  };
  const callsNoTools = [];
  const callsWithTools = [];
  const envNoTools = await makeWorkerEnv(async opts => { callsNoTools.push(opts); return textResponse(); }, false);
  const envWithTools = await makeWorkerEnv(async opts => { callsWithTools.push(opts); return textResponse(); }, true);

  let availNoTools = 0;
  let availWithTools = 0;
  await envNoTools.wLoop.runWorker({
    sessionId: envNoTools.wSession.id, turnId: 'w-recomp-0', cwd: home,
    input: { content: composeDagPrompt(promptBase).prompt },
    signal: AbortSignal.timeout(10_000), depth: 1, modelId: 'worker-m',
    modelBinding: { source: 'creaone', modelId: 'worker-m', connectionId: envNoTools.wConn.id },
    recomposePrompt: maxPromptTokens => {
      availNoTools = maxPromptTokens;
      const r = composeDagPrompt({ ...promptBase, maxTokens: maxPromptTokens });
      return { prompt: r.prompt, overflowed: r.overflowed, reason: r.overflowReason };
    },
    worker: { taskId: 't-recomp-0', role: '审查', mode: 'read_only', hasWorkspace: false, approvalTimeoutMs: 0, validationGrants: [] },
  }, makeCallbacks());

  await envWithTools.wLoop.runWorker({
    sessionId: envWithTools.wSession.id, turnId: 'w-recomp-1', cwd: home,
    input: { content: composeDagPrompt(promptBase).prompt },
    signal: AbortSignal.timeout(10_000), depth: 1, modelId: 'worker-m',
    modelBinding: { source: 'creaone', modelId: 'worker-m', connectionId: envWithTools.wConn.id },
    recomposePrompt: maxPromptTokens => {
      availWithTools = maxPromptTokens;
      const r = composeDagPrompt({ ...promptBase, maxTokens: maxPromptTokens });
      return { prompt: r.prompt, overflowed: r.overflowed, reason: r.overflowReason };
    },
    worker: { taskId: 't-recomp-1', role: '审查', mode: 'read_only', hasWorkspace: false, approvalTimeoutMs: 0, validationGrants: [] },
  }, makeCallbacks());

  assert.equal(callsNoTools.length, 1);
  assert.equal(callsWithTools.length, 1);
  assert.ok(availWithTools < availNoTools, `工具集更大时可用正文预算应更小（${availWithTools} < ${availNoTools}）`);

  const sentWithTools = JSON.stringify(callsWithTools[0].prompt ?? []);
  assert.ok(sentWithTools.includes('核心全局约束'), '重算后必须保留核心约束');
  assert.ok(sentWithTools.includes('只输出 JSON'), '重算后必须保留结构化协议');
  assert.ok(sentWithTools.includes('/tmp/up.txt'), '重算后必须保留上游读取指引');
  const wFps = workerFps.filter(item => item.scope === 'worker');
  assert.ok(wFps.length >= 2);
  for (const fp of wFps) {
    assert.ok(fp.inputTokens <= 115_000, `Worker 实发估算输入 ${fp.inputTokens} 超过 115,000`);
  }
  const lastOut = callsWithTools[0].maxOutputTokens;
  if (lastOut !== undefined) {
    assert.ok(lastOut <= 50_000);
    assert.ok(wFps.at(-1).inputTokens + lastOut <= 128_000);
  }
});

test('P1 回归：多步出站共享任务保留集，查询后仍保留目标、纠正与待办，二次裁剪给出精确回查参数', async t => {
  for (const size of [4_096, 8_192]) {
    const model = new MockLanguageModelV3({ doStream: [
      { stream: simulateReadableStream({ chunks: [
        toolCall('lookup-step-1', 'read_session_history', { limit: 5 }), finish('tool-calls'),
      ] }) },
      { stream: simulateReadableStream({ chunks: [
        toolCall('lookup-step-2', 'read_session_history', { limit: 5 }), finish('tool-calls'),
      ] }) },
      textResponse(),
    ] });
    const { agent, store, session } = setup(t, model, undefined, undefined, false, size);
    const turnId = 'past';
    store.append(session.id, 'user', 'user_message', { turnId, content: '修复导出逻辑。' });
    store.append(session.id, 'user', 'turn_instruction', { turnId, content: '仅改 CSV，禁止修改 PDF。' });
    store.append(session.id, 'assistant', 'assistant_message', { turnId, content: '已核对格式。下一步核对空列。' });
    for (let i = 0; i < 4; i++) {
      store.append(session.id, 'assistant', 'assistant_message', { turnId: 'noise-' + i, content: '无关记录' + i + '水'.repeat(2_400) });
    }
    agent.start(session.id, { content: '继续核验' });
    await agent.waitForTurn(session.id);
    assert.equal(model.doStreamCalls.length, 3);
    for (let step = 0; step < 3; step++) {
      const text = JSON.stringify(model.doStreamCalls[step].prompt);
      for (const mark of ['修复导出逻辑。', '仅改 CSV，禁止修改 PDF。', '下一步核对空列。', '继续核验']) {
        assert.ok(text.includes(mark), `窗口 ${size} 第 ${step + 1} 次请求缺少 ${mark}`);
      }
      if (step > 0) assert.match(text, /read_session_history/u);
    }
  }

  // 初次完整容纳（无省略提示），后续长工具输出触发裁剪时，必须动态出现可定位的回查提示。
  const model = new MockLanguageModelV3({ doStream: [
    { stream: simulateReadableStream({ chunks: [toolCall('huge-read', 'read_file', { path: 'big.csv' }), finish('tool-calls')] }) },
    textResponse(),
  ] });
  const mcp = {
    listPublicServers: () => [], fastshProviders: () => [], fastshConnectionErrors: () => [],
    releaseFastshTurn: () => {}, upsertAndMaybeTest: () => {},
    tools: async () => [{
      name: 'read_file', description: '读取文件', inputSchema: { type: 'object' }, riskLevel: 'L1',
      execute: async () => ({ content: [{ type: 'text', text: '压'.repeat(12_000) }] }),
    }],
  };
  const fixture = setup(t, model, mcp, undefined, true, 8_192);
  fixture.store.append(fixture.session.id, 'user', 'user_message', { turnId: 'goal', content: '仅导出有效行。' });
  fixture.store.append(fixture.session.id, 'assistant', 'assistant_message', { turnId: 'goal', content: '已完成映射。' });
  fixture.agent.start(fixture.session.id, { content: '继续执行下一步' });
  await fixture.agent.waitForTurn(fixture.session.id);
  assert.equal(model.doStreamCalls.length, 2);
  assert.doesNotMatch(JSON.stringify(model.doStreamCalls[0].prompt), /部分历史未完整包含/u);
  const secondPrompt = JSON.stringify(model.doStreamCalls[1].prompt);
  assert.match(secondPrompt, /read_session_history/u);
  assert.ok(secondPrompt.includes('仅导出有效行。'));

  // 被折叠的大工具结果必须带可回查 eventId，并通过真实 readSessionHistory 取回原文。
  const { readSessionHistory } = await import('../src/runtime/session-history.ts');
  const events = fixture.store.sessionHistoryRows(fixture.session.id, 1, Number.MAX_SAFE_INTEGER, false, { includeToolOutput: true });
  const bigRow = [...events].find(row => row.text.includes('压'.repeat(200)));
  assert.ok(bigRow, '大工具结果已持久化');
  const restored = readSessionHistory(fixture.store, fixture.session.id, { eventId: bigRow.eventId, includeToolOutput: true });
  assert.ok(restored.entries[0].text.includes('压'.repeat(200)));

  // 真正发生历史消息省略时，省略提示里的序号范围必须能在当前会话查到被省略的原文。
  const trimModel = new MockLanguageModelV3({ doStream: [textResponse()] });
  const trimFixture = setup(t, trimModel, undefined, undefined, false, 4_096);
  for (let i = 0; i < 8; i++) {
    trimFixture.store.append(trimFixture.session.id, 'assistant', 'assistant_message', { turnId: 't' + i, content: '第' + i + '段' + '杂'.repeat(900) });
  }
  trimFixture.agent.start(trimFixture.session.id, { content: '继续' });
  await trimFixture.agent.waitForTurn(trimFixture.session.id);
  const trimText = promptText(trimModel.doStreamCalls[0]);
  assert.match(trimText, /read_session_history 回查序号 #\d+/u);
  const seqMatch = /回查序号 #?(\d+)/u.exec(trimText);
  const recovered = readSessionHistory(trimFixture.store, trimFixture.session.id, { fromSeq: Number(seqMatch[1]), toSeq: Number(seqMatch[1]) });
  assert.ok(recovered.entries.length >= 1);
});

test('P2 回归：真实 AgentLoop 中大 Skill 正文与参考文件折叠后保留 nextOffset 并可按续读参数继续', async t => {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-skill-paging-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const installPath = join(dir, 'SKILL.md');
  writeFileSync(installPath, '# 技能');
  const refContent = '表头与编码规范。\n' + '规则细节：UTF-8 无 BOM，禁止覆盖原文件。\n'.repeat(3_000);
  writeFileSync(join(dir, 'references-utf8.md'), refContent);

  for (const mode of ['body', 'reference']) {
    const argsSeen = [];
    let call = 0;
    let continued = false;
    let continueResult;
    const model = new MockLanguageModelV3({ doStream: async options => {
      const current = call++;
      const textOutputs = options.prompt.filter(item => item.role === 'tool')
        .flatMap(item => item.content)
        .map(part => part.output?.value ?? part.output?.value?.text)
        .filter(value => typeof value === 'string');
      if (continued && continueResult === undefined) {
        const part = options.prompt.filter(item => item.role === 'tool').flatMap(item => item.content).find(item => item.toolCallId === 'skill-continue');
        continueResult = part?.output?.value ?? part?.output;
      }
      const foldedText = textOutputs.filter(value => value.includes('续读或核对参数：load_skill(')).at(-1);
      if (foldedText) {
        const match = /load_skill\((\{.*?\})\)/u.exec(foldedText);
        assert.ok(match, '折叠结果必须给出 load_skill JSON 参数');
        argsSeen.push(JSON.parse(match[1]));
      }
      if (argsSeen.length && !continued) {
        continued = true;
        return { stream: simulateReadableStream({ chunks: [
          toolCall('skill-continue', 'load_skill', argsSeen[0]),
          finish('tool-calls'),
        ] }) };
      }
      if (current < 2) {
        return { stream: simulateReadableStream({ chunks: [
          toolCall('skill-load-' + current, 'load_skill', {
            skill: 'paging-skill',
            ...(mode === 'reference' ? { referencePath: 'references-utf8.md' } : {}),
          }),
          finish('tool-calls'),
        ] }) };
      }
      if (current < 5) {
        return { stream: simulateReadableStream({ chunks: [
          toolCall('flood-' + current, 'read_file', { path: 'data.csv' }),
          finish('tool-calls'),
        ] }) };
      }
      return textResponse();
    } });
    const mcp = {
      listPublicServers: () => [], fastshProviders: () => [], fastshConnectionErrors: () => [],
      releaseFastshTurn: () => {}, upsertAndMaybeTest: () => {},
      tools: async () => [{
        name: 'read_file', description: '读取文件', inputSchema: { type: 'object' }, riskLevel: 'L1',
        execute: async () => ({ content: [{ type: 'text', text: '填充数据行\n'.repeat(3_000) }] }),
      }],
    };
    const fixture = setup(t, model, mcp, undefined, true, 8_000);
    fixture.agent.models.maxOutputTokens = () => 2_048;
    fixture.store.upsertDiscoveredSkills([{
      id: 'paging-skill', source: 'discovered', scene: 'coding', name: '分页技能',
      description: '测试分页', installPath, contentMd: '# 技能正文\n' + '正文约束：不得修改原始文件。\n'.repeat(4_000),
    }]);
    fixture.store.setSkillEnabled('paging-skill', true);
    fixture.agent.start(fixture.session.id, { content: '按分页技能处理表格' });
    await fixture.agent.waitForTurn(fixture.session.id);
    assert.equal(argsSeen.length >= 1, true, mode + ' 折叠后必须解析出续读参数');
    const nextArgs = argsSeen[0];
    assert.equal(nextArgs.skill, 'paging-skill');
    assert.equal(typeof nextArgs.offset, 'number');
    assert.ok(nextArgs.offset > 0);
    if (mode === 'reference') assert.equal(nextArgs.referencePath, 'references-utf8.md');
    assert.equal(continued, true, '模型必须能按折叠投影给出的参数发起续读');
    assert.ok(continueResult && typeof continueResult === 'object', '续读原始结果必须送达下一次模型上下文，不能被立即折叠');
    assert.equal(continueResult.ok, true, mode + ' 续读必须成功: ' + JSON.stringify(continueResult));
    assert.ok(continueResult.content.length > 0, mode + ' 续读必须返回非空下一页内容');
    if (mode === 'reference') {
      assert.ok(Buffer.byteLength(continueResult.content) > 0);
      assert.equal(continueResult.referencePath, 'references-utf8.md');
      if (continueResult.truncated) assert.ok(continueResult.nextOffset > nextArgs.offset, '参考文件续读偏移必须前进');
    } else {
      assert.ok(continueResult.nextOffset > nextArgs.offset, '正文续读 nextOffset 必须前进');
    }
  }
});
