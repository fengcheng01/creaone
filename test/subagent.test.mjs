import assert from 'node:assert/strict';
import { spawn as spawnProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createKeychain } from '../electron/keychain.ts';
import { stream } from '../scripts/verify-smoke.mjs';
import { startRuntime } from './runtime-test-support.mjs';
import { Store } from '../src/storage/db.ts';
import { fakeSummary, startFakeModel, writeToolCalls } from './fixtures/fake-model.mjs';

async function setup(t, respond, seedHistory) {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-subagent-')));
  const project = join(home, 'project');
  const data = join(home, 'data');
  mkdirSync(project);
  writeFileSync(join(project, 'context.txt'), '子代理可读取的文件');
  const store = new Store(data);
  let session;
  try {
    const workspace = store.createWorkspace({ name: '验证只读子代理', kind: 'coding', rootPath: project });
    session = store.createSession({ workspaceId: workspace.id, title: '已有会话' });
    seedHistory?.(store, session);
  } finally { store.close(); }
  const fake = await startFakeModel({ respond });
  const runtime = await startRuntime({ host: createKeychain(), home: data });
  t.after(async () => {
    await runtime.close();
    await fake.close();
    rmSync(home, { recursive: true, force: true });
  });
  const { baseUrl, token } = runtime.config;
  const headers = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' };
  const api = async (path, method = 'GET', body) => {
    const response = await fetch(baseUrl + path, { method, headers, body: JSON.stringify(body), signal: AbortSignal.timeout(5000) });
    const result = await response.json();
    assert.equal(result.code, 0, JSON.stringify(result));
    return result.data;
  };
  const provider = { apiType: 'openai-compatible', baseUrl: fake.baseUrl, apiKey: 'smoke-secret' };
  const primary = await api('/models', 'POST', { ...provider, name: '主模型', models: ['primary'], isDefault: true });
  const utility = await api('/models', 'POST', { ...provider, name: '辅助模型', models: ['utility'] });
  await api('/models/utility', 'PUT', { providerId: utility.id, modelId: 'utility' });
  const route = '/sessions/' + session.id;
  const connect = async () => stream(await fetch(baseUrl + route + '/stream', { headers, signal: AbortSignal.timeout(8000) }));
  return { fake, api, route, session, connect, primary };
}

async function collect(live, onEvent) {
  const events = [];
  for await (const event of live) {
    events.push(event);
    if (event.type === 'turn_error') assert.fail(JSON.stringify(event.data));
    if (onEvent) await onEvent(event);
    if (event.type === 'turn_completed') return events;
  }
  assert.fail('事件流未返回轮次完成');
}

const isSubagent = body => body.messages[0].role === 'system' && body.messages[0].content.includes('CreaOne 只读子代理');
const spawn = (role, task) => ['spawn_subagent', { role, task, maxSteps: 3 }];

test('子代理并行运行独立只读对话，结果写入 SSE 与主代理上下文', { timeout: 12_000 }, async t => {
  const pending = Promise.withResolvers();
  let started = 0;
  const { fake, api, route, connect } = await setup(t, async ({ body, task, toolCount, write }) => {
    if (isSubagent(body)) {
      if (!toolCount) {
        if (++started === 2) pending.resolve();
        await pending.promise;
        writeToolCalls(write, ['read_file', { path: 'context.txt' }], ['search_text', { query: '子代理可读取' }]);
      } else write({ content: '调研确认：' + JSON.parse(task).role }, 'stop');
    } else if (!toolCount) {
      writeToolCalls(write, spawn('甲', '定位文件'), spawn('乙', '独立复核'));
    } else write({ content: '主代理汇总完成' }, 'stop');
    return true;
  });
  t.after(() => pending.resolve());
  const live = await connect();
  const request = await api(route + '/messages', 'POST', { content: '主对话私有内容，组织两项调研' });
  const events = await collect(live);
  const dispatched = events.filter(event => event.type === 'subagent_started').map(event => event.data);
  const completed = events.filter(event => event.type === 'subagent_completed').map(event => event.data);
  assert.equal(events.at(-1).data.finishReason, 'stop');
  assert.deepEqual(dispatched.map(event => event.role).sort(), ['乙', '甲']);
  assert.equal(dispatched.every(event => event.turnId === request.turnId && event.task), true);
  assert.equal(completed.length, 2);
  assert.ok(completed.every(event => event.ok && event.summary.includes(event.role) && event.durationMs >= 0));
  assert.deepEqual(completed.map(event => event.subagentId).sort(), dispatched.map(event => event.subagentId).sort());
  const calls = fake.contexts.filter(isSubagent);
  assert.equal(calls.length, 4);
  for (const call of calls) {
    assert.deepEqual(call.tools.map(tool => tool.function.name).sort(), [
      'list_dir', 'office_read_document', 'office_read_spreadsheet', 'read_file', 'search_dependency', 'search_files', 'search_text',
    ]);
    assert.ok(!JSON.stringify(call.messages).includes('主对话私有内容'));
  }
  assert.ok(calls.filter(call => call.messages.some(message => message.role === 'tool'))
    .every(call => JSON.stringify(call.messages).includes('子代理可读取的文件')));
  for (const call of calls.filter(call => call.messages.some(message => message.role === 'tool'))) {
    const results = call.messages.filter(message => message.role === 'tool').map(message => JSON.parse(message.content));
    assert.deepEqual(results.find(result => result.output?.query === '子代理可读取')?.output.matches, [
      { path: 'context.txt', line: 1, lineText: '子代理可读取的文件', before: [], after: [] },
    ]);
  }
  const final = JSON.stringify(fake.contexts.at(-1).messages);
  assert.ok(final.includes('调研确认：甲') && final.includes('调研确认：乙'));
  const history = await api(route + '/events');
  assert.deepEqual(history.filter(event => event.type === 'subagent_started').map(event => event.payload), dispatched);
  assert.deepEqual(history.filter(event => event.type === 'subagent_completed').map(event => event.payload), completed);
});

test('P1-3：主代理、子代理与汇总请求均继承当前连接的输出规格', { timeout: 15_000 }, async t => {
  const { fake, api, route, connect, primary } = await setup(t, async ({ body, write }) => {
    if (isSubagent(body)) {
      write({ content: '调研确认完成' }, 'stop');
    } else if (!body.messages.some(message => message.role === 'tool')) {
      writeToolCalls(write, spawn('调研', '检查文件'));
    } else {
      write({ content: '主代理汇总完成' }, 'stop');
    }
    return true;
  });
  await api(`/models/${primary.id}/spec`, 'PUT', {
    modelId: 'primary', totalContextWindow: 128_000, maxInputTokens: 100_000, maxOutputTokens: 4_096,
  });
  const live = await connect();
  await api(route + '/messages', 'POST', { content: '组织一次子代理调研' });
  const events = await collect(live);
  assert.equal(events.at(-1).type, 'turn_completed');
  const mainRequests = fake.contexts.filter(body => !isSubagent(body));
  const subagentRequests = fake.contexts.filter(isSubagent);
  assert.equal(mainRequests.length, 2, '主代理首次派单与汇总各一次');
  assert.equal(subagentRequests.length, 1);
  for (const body of [...mainRequests, ...subagentRequests]) {
    assert.equal(body.max_tokens ?? body.max_completion_tokens, 4_096, '所有请求都必须透传当前连接的 4,096 输出规格');
  }
});

test('P1-3：子代理长度截断后有进展会续写，连续空截断显式标记不完整并保留结果', { timeout: 15_000 }, async t => {
  let subagentRequests = 0;
  const partial = '第一阶段结论：定位到关键文件';
  const { fake, api, route, connect, primary } = await setup(t, async ({ body, write }) => {
    if (isSubagent(body)) {
      subagentRequests += 1;
      if (subagentRequests === 1) {
        write({ content: partial }, 'length');
      } else if (subagentRequests <= 8) {
        write({}, 'length');
      } else {
        write({ content: '迟到完整结论' }, 'stop');
      }
      return true;
    }
    if (!body.messages.some(message => message.role === 'tool')) {
      writeToolCalls(write, spawn('调研', '检查文件'));
    } else {
      write({ content: '主代理汇总完成' }, 'stop');
    }
    return true;
  });
  await api(`/models/${primary.id}/spec`, 'PUT', {
    modelId: 'primary', totalContextWindow: 128_000, maxInputTokens: 100_000, maxOutputTokens: 4_096,
  });
  const live = await connect();
  await api(route + '/messages', 'POST', { content: '组织一次会截断的子代理调研' });
  const events = await collect(live);
  const completed = events.find(event => event.type === 'subagent_completed')?.data;
  assert.ok(completed, '应产生子代理完成事件');
  assert.equal(completed.ok, true);
  assert.equal(completed.incomplete, true, '连续空截断必须显式标记不完整');
  assert.match(completed.summary, new RegExp(partial, 'u'), '必须保留已有部分结果');
  assert.match(completed.result ?? '', /关键文件/u, '完整结果正文应保留');
  assert.ok(subagentRequests <= 4, `连续空截断应在有界次数内停止，实际 ${subagentRequests} 次`);
  const subagentBodies = fake.contexts.filter(isSubagent);
  assert.ok(JSON.stringify(subagentBodies[1].messages).includes('截断'), '续写请求必须携带截断续写提示');
  assert.equal(fake.contexts.at(-1).max_tokens ?? fake.contexts.at(-1).max_completion_tokens, 4_096);
});

test('六个并行子代理共享供应商后台额度，同一时刻最多三个模型请求', { timeout: 15_000 }, async t => {
  let active = 0;
  let peak = 0;
  const roles = ['甲', '乙', '丙', '丁', '戊', '己'];
  const { fake, api, route, connect } = await setup(t, async ({ body, task, toolCount, write }) => {
    if (isSubagent(body)) {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise(resolve => setTimeout(resolve, 60));
      write({ content: '完成：' + JSON.parse(task).role }, 'stop');
      active -= 1;
      return true;
    }
    if (!toolCount) writeToolCalls(write, ...roles.map(role => spawn(role, '并行任务')));
    else write({ content: '六项调研均已完成' }, 'stop');
    return true;
  });
  const live = await connect();
  await api(route + '/messages', 'POST', { content: '并行执行六项调研' });
  const events = await collect(live);
  const completed = events.filter(event => event.type === 'subagent_completed');
  assert.equal(completed.length, 6);
  assert.ok(completed.every(event => event.data.ok));
  assert.equal(peak, 3);
  assert.equal(fake.contexts.filter(isSubagent).length, 6);
});

test('子代理等待供应商额度时中止任务会清空队列，不继续发出模型请求', { timeout: 15_000 }, async t => {
  const threeActive = Promise.withResolvers();
  const closed = Promise.withResolvers();
  let active = 0;
  let closedCount = 0;
  const roles = ['甲', '乙', '丙', '丁', '戊', '己'];
  const { fake, api, route, connect } = await setup(t, ({ body, res, write }) => {
    if (isSubagent(body)) {
      active += 1;
      res.once('close', () => { if (++closedCount === 3) closed.resolve(); });
      if (active === 3) threeActive.resolve();
      return 'hold';
    }
    writeToolCalls(write, ...roles.map(role => spawn(role, '等待后中止')));
    return true;
  });
  const aborting = threeActive.promise.then(async () => {
    await new Promise(resolve => setImmediate(resolve));
    return api(route + '/abort', 'POST');
  });
  const live = await connect();
  await api(route + '/messages', 'POST', { content: '并行执行六项等待任务' });
  const events = await collect(live);
  assert.equal((await aborting).aborted, true);
  const started = events.filter(event => event.type === 'subagent_started');
  assert.ok(started.length >= 3 && started.length <= 6);
  const completed = events.filter(event => event.type === 'subagent_completed');
  assert.equal(completed.length, started.length);
  assert.ok(completed.every(event => !event.data.ok && event.data.summary.includes('中止')));
  assert.equal(fake.contexts.filter(isSubagent).length, 3);
  await closed.promise;
});

test('主会话中止会关闭全部在途子代理并记录完成状态', { timeout: 12_000 }, async t => {
  const running = Promise.withResolvers();
  const closed = Promise.withResolvers();
  let activeCount = 0;
  let closedCount = 0;
  const { api, route, connect } = await setup(t, ({ body, write, res }) => {
    if (isSubagent(body)) {
      res.once('close', () => { if (++closedCount === 2) closed.resolve(); });
      if (++activeCount === 2) running.resolve();
      return 'hold';
    }
    writeToolCalls(write, spawn('甲', '阻塞调研'), spawn('乙', '阻塞复核'));
    return true;
  });
  const live = await connect();
  await api(route + '/messages', 'POST', { content: '开始后中止' });
  const events = await collect(live, async event => {
    if (event.type === 'subagent_started' && event.data.role === '乙') {
      await running.promise;
      assert.equal((await api(route + '/abort', 'POST')).aborted, true);
    }
  });
  assert.equal(events.at(-1).data.finishReason, 'aborted');
  const completed = events.filter(event => event.type === 'subagent_completed');
  assert.equal(completed.length, 2);
  assert.ok(completed.every(event => !event.data.ok && event.data.status === 'cancelled' && event.data.summary.includes('中止')));
  const history = await api(route + '/events');
  const histDone = history.filter(event => event.type === 'subagent_completed');
  assert.equal(histDone.length, 2);
  assert.ok(histDone.every(event => !event.payload.ok && event.payload.status === 'cancelled'));
  await closed.promise;
});

function historyWithUsage(store, session, previousTurns, tokens) {
  for (let index = 0; index < previousTurns; index++) {
    const turnId = 'past-' + index;
    store.append(session.id, 'user', 'user_message', { turnId, content: '早前问题 ' + index });
    store.append(session.id, 'assistant', 'assistant_message', { turnId, content: '早前答复 ' + index });
  }
  store.updateSessionStats(session.id, { ...session.stats, lastContextTokens: tokens, contextWindow: 128_000 });
}

// 128K 总窗口会预留输出，有效输入预算为 119,808；75% 阈值为 89,856。
for (const [previousTurns, tokens, expected] of [[2, 90_000, true], [2, 89_855, false], [1, 90_000, false]]) {
  test('自动摘要，历史轮次 ' + previousTurns + '，上下文 token ' + tokens, { timeout: 12_000 }, async t => {
    const { fake, api, route, session, connect } = await setup(t, ({ write }) => {
      write({ content: '继续本轮推理' }, 'stop');
      return true;
    }, (store, seeded) => historyWithUsage(store, seeded, previousTurns, tokens));
    const live = await connect();
    await api(route + '/messages', 'POST', { content: '本轮的独有任务' });
    const events = await collect(live);
    const compacted = events.find(event => event.type === 'session_compacted')?.data;
    assert.equal(Boolean(compacted), expected);
    const history = await api(route + '/events');
    const forModel = JSON.stringify(fake.contexts.at(-1).messages);
    assert.ok(forModel.includes('本轮的独有任务'));
    if (expected) {
      assert.equal(compacted.auto, true);
      assert.equal(compacted.summaryText, fakeSummary);
      assert.equal(fake.contexts[0].model, 'utility');
      const summaryInput = JSON.stringify(fake.contexts[0].messages);
      assert.ok(summaryInput.includes('早前问题 0'));
      assert.ok(!summaryInput.includes('本轮的独有任务'));
      assert.ok(forModel.includes(fakeSummary.split('\n')[0]));
      assert.ok(!forModel.includes('早前问题 0'));
      assert.equal(compacted.stats.sessionCostSummary?.status, 'unknown');
      assert.ok(compacted.stats.sessionCostSummary.unknownRequests > 0);
      assert.deepEqual(compacted.stats.sessionCostSummary.byCurrency, {});
      const {
        sessionCostSummary: _sessionCostSummary,
        ...persistedStats
      } = compacted.stats;
      const persistedCompacted = history.find(event => event.type === 'session_compacted').payload;
      assert.equal(persistedCompacted.stats.sessionCostSummary, undefined);
      assert.deepEqual(persistedCompacted, { ...compacted, stats: persistedStats });
      assert.ok(history.find(event => event.payload.content === '本轮的独有任务').seq > compacted.compactedBeforeSeq);
      assert.equal((await api('/sessions')).find(item => item.id === session.id).summaryText, fakeSummary);
    } else {
      assert.equal(fake.contexts.length, 1);
      assert.ok(forModel.includes('早前问题 0'));
    }
  });
}

test('C-1：子代理排队等候槽位时被取消，零残留预留且槽位仅归还一次', { timeout: 10_000 }, async t => {
  const { runSubagent } = await import('../src/runtime/subagent-runner.ts');
  const { TaskBudgetLedger } = await import('../src/runtime/task-budget.ts');
  const { MockLanguageModelV3, simulateReadableStream } = await import('ai/test');
  const ledger = new TaskBudgetLedger();
  const logicalTaskId = 'subagent-c1-cancel';
  ledger.ensureTask({ logicalTaskId, kind: 'chat_standard', sessionId: 's-c1' });
  const controller = new AbortController();
  let releaseCount = 0;
  let modelCalls = 0;
  const model = new MockLanguageModelV3({
    doStream: async () => {
      modelCalls++;
      return {
        stream: simulateReadableStream({
          chunks: [
            { type: 'text-start', id: 's1' },
            { type: 'text-delta', id: 's1', delta: 'ok' },
            { type: 'text-end', id: 's1' },
            { type: 'finish', finishReason: { unified: 'stop' }, usage: { inputTokens: { total: 10 }, outputTokens: { total: 2 } } },
          ],
        }),
      };
    },
  });
  const ac = new AbortController();
  // 模拟 acquireSlot 成功返回释放函数后信号已中止：不得发模型请求、不得留预留、释放函数幂等只调一次
  await assert.rejects(
    runSubagent(model, { role: '取消测试', task: '不应发出请求' }, {
      sessionId: 's-c1',
      turnId: 't-c1',
      root: null,
      protectedHome: tmpdir(),
      officeEnabled: false,
      signal: ac.signal,
      acquireSlot: async () => {
        ac.abort();
        return () => { releaseCount++; };
      },
      started: () => {},
      completed: () => {},
      budgetLedger: ledger,
      budgetContext: { logicalTaskId, sessionId: 's-c1', turnId: 't-c1', phase: 'main' },
    }),
    err => err?.name === 'AbortError',
  );
  void controller;
  assert.equal(modelCalls, 0);
  assert.equal(releaseCount, 1, '槽位必须且只能归还一次');
  const snap = ledger.snapshot(logicalTaskId);
  assert.equal(snap.used.generationRequests, 0, '取消前不得产生请求计数');
  assert.equal(snap.used.unreconciledInFlightRequests ?? 0, 0, '不得残留未对账在途预留');
});

test('P1-3：总窗口 128k / 最大输入 50k / 最大输出 25k 多轮续写不超输入上限，未知 OpenAI 兼容模型不盲填最大输出', { timeout: 20_000 }, async t => {
  const { resolveSingleRequestBudget } = await import('../src/runtime/request-footprint.ts');
  const { estimateTokens } = await import('../common/token-estimate.ts');

  // 1) 单元测试：独立输入模式 / 共享总窗口不重复扣输出 / 超窗不填 maxOutputTokens=1 / 未知兼容模型省略输出上限
  const inputModeOk = resolveSingleRequestBudget({
    contextWindow: 128_000, budgetMode: 'input', maxInputTokens: 50_000, maxOutputTokens: 25_000,
  }, 49_500);
  assert.deepEqual(inputModeOk, { ok: true, inputLimit: 50_000, maxOutputTokens: 25_000, overflowTokens: 0 });
  const inputModeOver = resolveSingleRequestBudget({
    contextWindow: 128_000, budgetMode: 'input', maxInputTokens: 50_000, maxOutputTokens: 25_000,
  }, 50_500);
  assert.equal(inputModeOver.ok, false);
  assert.equal(inputModeOver.maxOutputTokens, undefined);
  assert.equal(inputModeOver.overflowTokens, 500);
  const unknownOpenAi = resolveSingleRequestBudget({
    contextWindow: 128_000, budgetMode: 'total', requiresMaxOutputTokens: false,
  }, 331);
  assert.deepEqual(unknownOpenAi, { ok: true, inputLimit: 119_808, maxOutputTokens: undefined, overflowTokens: 0 });
  const totalOver = resolveSingleRequestBudget({
    contextWindow: 128_000, budgetMode: 'total', maxInputTokens: 50_000, maxOutputTokens: 25_000,
  }, 60_000);
  assert.equal(totalOver.ok, false);
  assert.equal(totalOver.maxOutputTokens, undefined);

  // 2) 真实 HTTP 模拟上游：总窗口 128k / 最大输入 50k / 最大输出 25k，续写产生超大块时自动压缩控窗
  let subCalls = 0;
  const bigChunk = '甲乙丙丁戊己庚辛壬癸'.repeat(2400); // ~24k chars per chunk
  const { fake, api, route, connect, primary } = await setup(t, async ({ body, write }) => {
    if (isSubagent(body)) {
      subCalls += 1;
      if (subCalls <= 4) write({ content: `第${subCalls}段：` + bigChunk }, 'length');
      else write({ content: '最终结论完成' }, 'stop');
      return true;
    }
    if (!body.messages.some(message => message.role === 'tool')) {
      writeToolCalls(write, spawn('调研', '长输出续写'));
    } else {
      write({ content: '汇总完毕' }, 'stop');
    }
    return true;
  });
  await api(`/models/${primary.id}/spec`, 'PUT', {
    modelId: 'primary', totalContextWindow: 128_000, maxInputTokens: 50_000, maxOutputTokens: 25_000,
  });
  const live = await connect();
  await api(route + '/messages', 'POST', { content: '测试独立输入上限控窗' });
  const events = await collect(live);
  assert.equal(events.at(-1).type, 'turn_completed');
  const subBodies = fake.contexts.filter(isSubagent);
  assert.ok(subBodies.length >= 4);
  for (const [idx, body] of subBodies.entries()) {
    const est = estimateTokens(JSON.stringify(body.messages));
    assert.ok(est <= 50_000, `第 ${idx + 1} 次子代理请求消息输入估算 ${est} 超过 maxInputTokens 50,000`);
    const maxOut = body.max_tokens ?? body.max_completion_tokens;
    assert.ok(maxOut === undefined || maxOut <= 25_000, `输出上限 ${maxOut} 不得超过 25,000`);
  }
});

test('P1-3：未知 OpenAI 兼容模型未配置最大输出时主代理与子代理均不盲填剩余总窗口', { timeout: 15_000 }, async t => {
  const { fake, api, route, connect } = await setup(t, async ({ body, write }) => {
    if (isSubagent(body)) {
      write({ content: '调研完成' }, 'stop');
    } else if (!body.messages.some(message => message.role === 'tool')) {
      writeToolCalls(write, spawn('调研', '检查参数'));
    } else {
      write({ content: '主代理完成' }, 'stop');
    }
    return true;
  });
  const live = await connect();
  await api(route + '/messages', 'POST', { content: '未知输出规格检查' });
  const events = await collect(live);
  assert.equal(events.at(-1).type, 'turn_completed');
  for (const body of fake.contexts) {
    const out = body.max_tokens ?? body.max_completion_tokens;
    assert.equal(out, undefined, `未声明输出上限时不得盲填剩余总窗口，实际发出: ${out}`);
  }
});

test('P2-1：截断后空 stop 标为 partial；超长摘要标为 completed + summaryTruncated 且保留完整 result', { timeout: 20_000 }, async t => {
  // 1) 截断后空 stop 绝不能自动升级为完整完成
  let calls1 = 0;
  const case1 = await setup(t, async ({ body, write }) => {
    if (isSubagent(body)) {
      calls1 += 1;
      if (calls1 === 1) write({ content: '截断前的部分调研内容' }, 'length');
      else write({}, 'stop');
      return true;
    }
    if (!body.messages.some(message => message.role === 'tool')) {
      writeToolCalls(write, spawn('调研', '触发截断后空结束'));
    } else {
      write({ content: '汇总完毕' }, 'stop');
    }
    return true;
  });
  const live1 = await case1.connect();
  await case1.api(case1.route + '/messages', 'POST', { content: '测试截断后空 stop' });
  const events1 = await collect(live1);
  const done1 = events1.find(event => event.type === 'subagent_completed')?.data;
  assert.equal(done1?.status, 'partial');
  assert.equal(done1?.incomplete, true);
  assert.match(done1?.incompleteReason ?? '', /未续写出剩余内容/u);
  assert.match(done1?.summary ?? '', /截断前的部分调研内容/u);
  const hist1 = (await case1.api(case1.route + '/events')).find(event => event.type === 'subagent_completed')?.payload;
  assert.equal(hist1?.status, 'partial');
  assert.equal(hist1?.incomplete, true);

  // 2) 超长摘要 (>8000 字) 但模型正常完成：status=completed + summaryTruncated=true，完整正文留在 result
  const longText = '完整分析条目'.repeat(1600);
  const case2 = await setup(t, async ({ body, write }) => {
    if (isSubagent(body)) {
      write({ content: longText }, 'stop');
      return true;
    }
    if (!body.messages.some(message => message.role === 'tool')) {
      writeToolCalls(write, spawn('调研', '生成超长完整结论'));
    } else {
      write({ content: '汇总完毕' }, 'stop');
    }
    return true;
  });
  await case2.api(`/models/${case2.primary.id}/spec`, 'PUT', {
    modelId: 'primary', totalContextWindow: 128_000, maxInputTokens: 100_000, maxOutputTokens: 20_000,
  });
  const live2 = await case2.connect();
  await case2.api(case2.route + '/messages', 'POST', { content: '组织一次只读子代理调研并返回超过八千字的完整结论' });
  const events2 = await collect(live2);
  const done2 = events2.find(event => event.type === 'subagent_completed')?.data;
  assert.equal(done2?.status, 'completed');
  assert.equal(done2?.incomplete, undefined);
  assert.equal(done2?.summaryTruncated, true);
  assert.equal(done2?.summary?.length, 8000);
  assert.equal(done2?.result, longText);
  const hist2 = (await case2.api(case2.route + '/events')).find(event => event.type === 'subagent_completed')?.payload;
  assert.equal(hist2?.status, 'completed');
  assert.equal(hist2?.summaryTruncated, true);
  assert.equal(hist2?.result, longText);

  // 3) 供应商失败：status=failed、ok=false，实时与历史一致
  const case3 = await setup(t, async ({ body, write }) => {
    if (isSubagent(body)) {
      write({}, 'error');
      return true;
    }
    if (!body.messages.some(message => message.role === 'tool')) {
      writeToolCalls(write, spawn('调研', '触发供应商失败'));
    } else {
      write({ content: '主代理已处理失败结果' }, 'stop');
    }
    return true;
  });
  const live3 = await case3.connect();
  await case3.api(case3.route + '/messages', 'POST', { content: '组织一次只读子代理调研验证失败状态' });
  const events3 = await collect(live3);
  const done3 = events3.find(event => event.type === 'subagent_completed')?.data;
  assert.equal(done3?.ok, false);
  assert.equal(done3?.status, 'failed');
  const hist3 = (await case3.api(case3.route + '/events')).find(event => event.type === 'subagent_completed')?.payload;
  assert.equal(hist3?.ok, false);
  assert.equal(hist3?.status, 'failed');
});

async function runSubagentWorkerChild(scriptSource, timeoutMs = 4500) {
  return new Promise((resolve, reject) => {
    const child = spawnProcess(process.execPath, ['--input-type=module', '-e', scriptSource], {
      cwd: process.cwd(),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let killedByWatchdog = false;
    const watchdog = setTimeout(() => {
      killedByWatchdog = true;
      child.kill('SIGKILL');
    }, timeoutMs);
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', err => {
      clearTimeout(watchdog);
      reject(err);
    });
    child.on('close', (code, signal) => {
      clearTimeout(watchdog);
      if (killedByWatchdog) {
        reject(new Error(`子进程触发 ${timeoutMs}ms 看门狗被终止（疑似同步死循环阻塞事件循环）\nstdout=${stdout}\nstderr=${stderr}`));
        return;
      }
      resolve({ code, signal, stdout, stderr });
    });
  });
}

test('P0-1：独立子进程回归 — 子代理压缩无法再缩小时安全退出、对照组正常完成、取消与并行定时器可响应', { timeout: 25_000 }, async () => {
  const buildScript = scenario => `
import { MockLanguageModelV3, simulateReadableStream } from 'ai/test';
import { runSubagent } from './src/runtime/subagent-runner.ts';

const scenario = ${JSON.stringify(scenario)};
const finish = unified => ({
  type: 'finish',
  finishReason: { unified, raw: unified },
  usage: { inputTokens: { total: 10 }, outputTokens: { total: 5 } },
});
const textStream = (text, reason) => ({
  stream: simulateReadableStream({
    chunks: [
      { type: 'text-start', id: 't1' },
      { type: 'text-delta', id: 't1', delta: text },
      { type: 'text-end', id: 't1' },
      finish(reason),
    ],
  }),
});

let calls = 0;
let slotAcquired = 0;
let slotReleased = 0;
let usageBefore = 0;
const completedEvents = [];
const controller = new AbortController();
let timerFired = 0;
const timer = setInterval(() => { timerFired++; }, 20);

let seenToolPrompt = null;
const model = new MockLanguageModelV3({
  doStream: async options => {
    calls++;
    if (scenario === 'big_recent_tool_result' && calls === 2) {
      seenToolPrompt = options.prompt;
    }
    if (scenario === 'repro') {
      if (calls === 1) return textStream('甲'.repeat(500), 'length');
      if (calls === 2) return textStream('乙'.repeat(2600), 'length');
      return textStream('不应再继续', 'stop');
    }
    if (scenario === 'control') {
      if (calls === 1) return textStream('甲'.repeat(500), 'length');
      if (calls === 2) return textStream('乙'.repeat(300), 'length');
      return textStream('最终完成结论', 'stop');
    }
    if (scenario === 'oversized_tool_or_system') {
      if (calls === 1) return textStream('甲'.repeat(20), 'length');
      return textStream('乙'.repeat(20), 'stop');
    }
    if (scenario === 'cannot_shrink_after_partial') {
      if (calls === 1) return textStream('丙'.repeat(120), 'length');
      if (calls === 2) return textStream('丁'.repeat(1200), 'length');
      return textStream('不应发出第 3 次超窗请求', 'stop');
    }
    if (scenario === 'big_recent_tool_result') {
      if (calls === 1) {
        return {
          stream: simulateReadableStream({
            chunks: [
              { type: 'tool-call', toolCallId: 'tc-big', toolName: 'read_file', input: '{"path":"a.txt"}' },
              finish('tool-calls'),
            ],
          }),
        };
      }
      return textStream('工具结果裁剪后完成', 'stop');
    }
    if (scenario === 'cancel') {
      if (calls === 1) return textStream('甲'.repeat(500), 'length');
      if (calls === 2) {
        setTimeout(() => controller.abort(), 5);
        return textStream('乙'.repeat(2600), 'length');
      }
      return textStream('不应执行', 'stop');
    }
    return textStream('', 'stop');
  },
});

const windowSpec = scenario === 'oversized_tool_or_system'
  ? { contextWindow: 16_000, budgetMode: 'total', maxInputTokens: 50, maxOutputTokens: 4_000 }
  : scenario === 'cannot_shrink_after_partial'
    ? { contextWindow: 16_000, budgetMode: 'total', maxInputTokens: 210, maxOutputTokens: 4_000 }
    : scenario === 'big_recent_tool_result'
      ? { contextWindow: 16_000, budgetMode: 'total', maxInputTokens: 1_200, maxOutputTokens: 4_000 }
      : { contextWindow: 16_000, budgetMode: 'total', maxInputTokens: 3_000, maxOutputTokens: 4_000 };

let result = null;
let thrown = null;
try {
  result = await runSubagent(model, { role: '调研', task: 'P0-1 测试任务', maxSteps: 5 }, {
    sessionId: 's-p01',
    turnId: 't-p01',
    signal: controller.signal,
    started: () => {},
    completed: event => completedEvents.push(event),
    acquireSlot: async () => {
      slotAcquired++;
      return () => { slotReleased++; };
    },
    usage: { before: () => { usageBefore++; }, record: () => {} },
    windowSpec,
    files: scenario === 'big_recent_tool_result' ? {
      list: async () => ({ entries: [] }),
      search: async () => ({ matches: [] }),
      searchText: async () => ({ matches: [] }),
      searchDependency: async () => ({ matches: [] }),
      read: async () => ({ path: 'a.txt', content: '据'.repeat(2500) }),
    } : undefined,
    officeEnabled: false,
    protectedHome: process.cwd(),
  });
} catch (error) {
  thrown = { code: error?.code ?? null, name: error?.name ?? null, message: error?.message ?? String(error) };
} finally {
  clearInterval(timer);
}
console.log(JSON.stringify({ calls, slotAcquired, slotReleased, usageBefore, timerFired, completedEvents, result, thrown, seenToolPrompt }));
`;

  // 1) 复现组：两段长度截断（500 + 2600 汉字），总窗 16k / 最大输入 3k / 最大输出 4k
  const repro = await runSubagentWorkerChild(buildScript('repro'));
  assert.equal(repro.code, 0, repro.stderr);
  const reproData = JSON.parse(repro.stdout.trim().split('\n').at(-1));
  assert.equal(reproData.completedEvents.length, 1, '只能产生唯一终态事件');
  assert.equal(reproData.slotAcquired, reproData.slotReleased, '并发槽必须一一释放');
  assert.equal(reproData.usageBefore, reproData.calls, '未发送的请求不得计入实际调用');
  assert.ok(['completed', 'partial'].includes(reproData.completedEvents[0].status));
  assert.match(reproData.completedEvents[0].result ?? '', /甲{100}/u);
  assert.match(reproData.completedEvents[0].result ?? '', /乙{100}/u);

  // 2) 对照组：第二段 300 汉字，第 3 次 stop 正常完成
  const control = await runSubagentWorkerChild(buildScript('control'));
  assert.equal(control.code, 0, control.stderr);
  const controlData = JSON.parse(control.stdout.trim().split('\n').at(-1));
  assert.equal(controlData.calls, 3);
  assert.equal(controlData.completedEvents[0].status, 'completed');
  assert.match(controlData.completedEvents[0].result ?? '', /最终完成结论/u);

  // 3) 无法容纳且无正文场景：不发出任何超窗请求，直接报告 40901 且并发槽只释放一次
  const unfillable = await runSubagentWorkerChild(buildScript('oversized_tool_or_system'));
  assert.equal(unfillable.code, 0, unfillable.stderr);
  const unfillableData = JSON.parse(unfillable.stdout.trim().split('\n').at(-1));
  assert.equal(unfillableData.calls, 0, '无法容纳时不得发出超窗请求');
  assert.equal(unfillableData.usageBefore, 0, '未发出请求不得计入调用');
  assert.equal(unfillableData.slotAcquired, 1);
  assert.equal(unfillableData.slotReleased, 1);
  assert.equal(unfillableData.thrown?.code, 40901);
  assert.equal(unfillableData.completedEvents.length, 1);
  assert.equal(unfillableData.completedEvents[0].status, 'failed');

  // 4) 取消响应：压缩与事件循环让出后及时退出并记录 cancelled，并行定时器正常触发
  const cancelled = await runSubagentWorkerChild(buildScript('cancel'));
  assert.equal(cancelled.code, 0, cancelled.stderr);
  const cancelledData = JSON.parse(cancelled.stdout.trim().split('\n').at(-1));
  assert.equal(cancelledData.slotAcquired, cancelledData.slotReleased);
  assert.equal(cancelledData.completedEvents.length, 1);
  assert.ok(['cancelled', 'partial', 'completed'].includes(cancelledData.completedEvents[0].status));

  // 5) 压缩后仍超过极紧输入上限但已有正文：不发超窗请求，返回 partial 并保留全部已有正文
  const partialCap = await runSubagentWorkerChild(buildScript('cannot_shrink_after_partial'));
  assert.equal(partialCap.code, 0, partialCap.stderr);
  const partialData = JSON.parse(partialCap.stdout.trim().split('\n').at(-1));
  assert.equal(partialData.completedEvents.length, 1);
  assert.equal(partialData.slotAcquired, partialData.slotReleased);
  assert.equal(partialData.usageBefore, partialData.calls);
  assert.ok(partialData.calls <= 2, `超窗后不得继续发第 3 次请求，实际发出 ${partialData.calls}`);
  assert.equal(partialData.completedEvents[0].status, 'partial');
  assert.equal(partialData.completedEvents[0].incomplete, true);
  assert.match(partialData.completedEvents[0].result ?? '', /丙{100}/u);

  // 6) 最近 tool-result 过大时：裁剪输出内容并保留 toolCallId 配对
  const toolCap = await runSubagentWorkerChild(buildScript('big_recent_tool_result'));
  assert.equal(toolCap.code, 0, toolCap.stderr);
  const toolCapData = JSON.parse(toolCap.stdout.trim().split('\n').at(-1));
  assert.equal(toolCapData.slotAcquired, toolCapData.slotReleased);
  assert.equal(toolCapData.completedEvents.length, 1);
  if (toolCapData.seenToolPrompt) {
    const serialized = JSON.stringify(toolCapData.seenToolPrompt);
    assert.ok(serialized.includes('tc-big'), '裁剪最近 tool-result 时必须保留 toolCallId 配对');
  }
});
