import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { MockLanguageModelV3, simulateReadableStream } from 'ai/test';
import { AgentLoop } from '../src/runtime/agent-loop.ts';
import { resolveDefaultMaxOutputTokens } from '../src/runtime/models.ts';
import { COMPACTION_SYSTEM_PROMPT, SUMMARY_SUPPLEMENT_HEADER, buildSummarySupplement, estimateCompactionInputTokens, shouldCompactHistory, summaryInputFits, supplementSummaryText, uncompressedMessages } from '../src/runtime/history-messages.ts';
import { TaskBudgetLedger } from '../src/runtime/task-budget.ts';
import { PERSONAL_WORKSPACE_ID } from '../src/shared/contract.ts';
import { Store } from '../src/storage/db.ts';
import { Snapshots } from '../src/storage/snapshots.ts';

function finish(unified) {
  return { type: 'finish', finishReason: { unified }, usage: { inputTokens: { total: 10 }, outputTokens: { total: 5 } } };
}

function textResponse() {
  return { stream: simulateReadableStream({ chunks: [
    { type: 'text-start', id: 'answer' }, { type: 'text-delta', id: 'answer', delta: '已完成' },
    { type: 'text-end', id: 'answer' }, finish('stop'),
  ] }) };
}

/** 让本轮上报给定 prompt token 数，用于模拟“轮次结束后上下文接近压缩阈值”。 */
function textResponseWithPrompt(promptTokens) {
  return { stream: simulateReadableStream({ chunks: [
    { type: 'text-start', id: 'answer' }, { type: 'text-delta', id: 'answer', delta: '已完成' },
    { type: 'text-end', id: 'answer' },
    { type: 'finish', finishReason: { unified: 'stop' }, usage: { inputTokens: { total: promptTokens }, outputTokens: { total: 5 } } },
  ] }) };
}

function summaryResponse(text = '预生成摘要') {
  return {
    content: [{ type: 'text', text }],
    finishReason: { unified: 'stop' },
    usage: { inputTokens: { total: 10 }, outputTokens: { total: 5 } },
    warnings: [],
  };
}

function setup(t, model, { enabled = false, resolution, acquireRequestSlot, budgetLedger = false, taskStateRecovery = false } = {}) {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-bg-summary-')));
  const store = new Store(home);
  const session = store.createSession({ workspaceId: PERSONAL_WORKSPACE_ID, title: '后台摘要测试', permissionMode: 'standard' });
  if (enabled) store.patchAgentConfig({ backgroundSummaryEnabled: true });
  if (taskStateRecovery) store.patchAgentConfig({ taskStateRecoveryEnabled: true });
  const events = [];
  const emitter = new EventEmitter();
  let utilitySelection;
  const models = {
    select: () => ({ id: model.modelId, provider: { id: 'provider-a', apiType: 'openai-compatible', baseUrl: 'http://127.0.0.1', keyCipher: 'cipher-a' } }),
    contextWindow: () => 128_000,
    ...(resolution ? { resolveContextWindow: () => resolution } : {}),
    maxOutputTokens: selection => resolveDefaultMaxOutputTokens(selection),
    utility: () => utilitySelection,
    connect: () => model,
    acquireRequestSlot: acquireRequestSlot ?? (async () => () => {}),
  };
  utilitySelection = models.select();
  const ledger = budgetLedger ? new TaskBudgetLedger({ persistence: store }) : undefined;
  const agent = new AgentLoop(store, new Snapshots(store, home), models, (type, data) => {
    events.push({ type, data });
    emitter.emit(type, data);
    if (type === 'turn_error' || type === 'turn_completed') emitter.emit('terminal', { type, data });
  }, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, ledger);
  t.after(async () => {
    await agent.close();
    store.close();
    rmSync(home, { recursive: true, force: true });
  });
  return {
    agent, store, session, events, emitter, models, ledger,
    setUtilitySelection: next => { utilitySelection = next; },
  };
}

function seedHistory(store, session, count = 4) {
  for (let index = 0; index < count; index++) {
    const user = index % 2 === 0;
    store.append(session.id, user ? 'user' : 'assistant', user ? 'user_message' : 'assistant_message',
      { turnId: 'h' + index, content: '历史消息 ' + index });
  }
}

function setHighContext(store, session) {
  store.updateSessionStats(session.id,
    { ...store.session(session.id).stats, contextWindow: 128_000, lastContextTokens: 120_000, rounds: 2 });
}

/** 大段中文历史：按字符数除以 4 估算会低估近四倍，用来对照前后台摘要预留口径。 */
function seedChineseHistory(store, session) {
  for (let index = 0; index < 4; index++) {
    const user = index % 2 === 0;
    store.append(session.id, user ? 'user' : 'assistant', user ? 'user_message' : 'assistant_message',
      { turnId: 'zh' + index, content: '请保留用户约束并验证结果'.repeat(250) });
  }
}

/** 四条足够长的历史，首条用户消息带有摘要不会逐字复述的明确约束。 */
const SUMMARY_INSTRUCTION = '不要改动公开接口，并补并发回归测试。' + '其余实现细节由你决定，保持现有调用方式不变。'.repeat(8);
function seedInstructionHistory(store, session) {
  store.append(session.id, 'user', 'user_message', { turnId: 'i0', content: SUMMARY_INSTRUCTION });
  store.append(session.id, 'assistant', 'assistant_message', { turnId: 'i0', content: '好的，我先梳理现有结算调用链。'.repeat(30) });
  store.append(session.id, 'user', 'user_message', { turnId: 'i1', content: '继续排查支付模块' });
  store.append(session.id, 'assistant', 'assistant_message', { turnId: 'i1', content: '已定位到重复扣款发生在结算分支。'.repeat(30) });
}

test('摘要补缺默认关闭：开启后只补摘要未逐字带到的最近用户要求，前后台共用入口且不拒用摘要', { timeout: 15_000 }, async t => {
  // 纯函数：逐字核对、最新优先、字节上限，以及“补入后不得长于被归档历史”的守卫。
  const history = [
    { role: 'user', content: '修复订单重复扣款，并且不要改动公开接口', turnId: 'a', seq: 1 },
    { role: 'assistant', content: '我先看一下支付模块。', turnId: 'a', seq: 2 },
    { role: 'user', content: '再补一条并发回归测试', turnId: 'b', seq: 3 },
    { role: 'user', content: '测试文件放在 test/orders/', turnId: 'c', seq: 5 },
  ];
  const quoted = buildSummarySupplement('待办与约束：修复订单重复扣款，并且不要改动公开接口；其余略。', history);
  assert.doesNotMatch(quoted, /修复订单重复扣款/u, '摘要已逐字带到的要求不重复');
  assert.match(quoted, new RegExp(`^${SUMMARY_SUPPLEMENT_HEADER}\\n`), '补缺文本带固定标题');
  assert.match(quoted, /- 用户要求（序号 3）：再补一条并发回归测试\n- 用户要求（序号 5）：测试文件放在 test\/orders\//u, '每条一行带项目符号，按原序号从旧到新列出');
  assert.equal(buildSummarySupplement('摘要', [{ role: 'assistant', content: '只有助手过渡语', turnId: 'a', seq: 1 }]), '', '没有用户要求时不补');
  const capHistory = [
    { role: 'user', content: '很'.repeat(60), turnId: 'a', seq: 1 },
    { role: 'user', content: '短要求', turnId: 'b', seq: 2 },
  ];
  const cap = Buffer.byteLength(SUMMARY_SUPPLEMENT_HEADER + '\n- 用户要求（序号 2）：短要求', 'utf8') + 8;
  const capped = buildSummarySupplement('摘要', capHistory, { maxBytes: cap });
  assert.match(capped, /序号 2）：短要求/u, '装不下时从最早的一条开始丢');
  assert.doesNotMatch(capped, /很{10}/u);
  assert.ok(Buffer.byteLength(capped, 'utf8') <= cap);
  assert.match(supplementSummaryText('一段很长的摘要'.repeat(50), [{ role: 'user', content: '短要求', turnId: 'a', seq: 1 }]),
    /短要求/u, '候选合并时不能静默丢掉要求，净收益由提交前统一核对');

  // 前台路径：开关关闭保持原行为；开启后补缺并随游标同事务提交，摘要本身不被拒用。
  const runFront = async taskStateRecovery => {
    const model = new MockLanguageModelV3({ doGenerate: [summaryResponse('压缩摘要：已完成支付模块排查。')], doStream: [textResponse()] });
    const fixture = setup(t, model, { taskStateRecovery });
    seedInstructionHistory(fixture.store, fixture.session);
    setHighContext(fixture.store, fixture.session);
    const done = once(fixture.emitter, 'terminal', { signal: AbortSignal.timeout(5000) });
    fixture.agent.start(fixture.session.id, { content: '继续' });
    const [terminal] = await done;
    assert.equal(terminal.type, 'turn_completed');
    return fixture;
  };
  const off = await runFront(false);
  assert.equal(off.store.session(off.session.id).summaryText, '压缩摘要：已完成支付模块排查。', '默认关闭时不改写摘要');
  assert.ok(off.store.session(off.session.id).compactedBeforeSeq > 0);
  const on = await runFront(true);
  const supplemented = on.store.session(on.session.id).summaryText;
  assert.match(supplemented, /^压缩摘要：已完成支付模块排查。\n\n摘要未逐字带到的最近用户要求/u);
  assert.ok(supplemented.includes('不要改动公开接口，并补并发回归测试。'), '摘要漏掉的明确约束按原话补回');
  assert.ok(on.store.session(on.session.id).compactedBeforeSeq > 0, '补缺不拒用摘要，游标照常推进');
  assert.ok(on.events.some(event => event.type === 'session_compacted' && event.data.summaryText === supplemented), '事件与落库一致');

  // 后台命中路径共用同一入口：预生成摘要漏掉的要求同样补回，且不额外调用摘要模型。
  const model = new MockLanguageModelV3({ doGenerate: [summaryResponse('预生成摘要：排查完成。')], doStream: [textResponse()] });
  const cached = setup(t, model, { enabled: true, taskStateRecovery: true });
  seedInstructionHistory(cached.store, cached.session);
  setHighContext(cached.store, cached.session);
  await cached.agent.backgroundSummaries.runNow(cached.session.id, cached.models.select());
  const done = once(cached.emitter, 'terminal', { signal: AbortSignal.timeout(5000) });
  cached.agent.start(cached.session.id, { content: '继续' });
  await done;
  assert.equal(model.doGenerateCalls.length, 1, '复用预生成摘要，不额外调用模型');
  assert.match(cached.store.session(cached.session.id).summaryText,
    /预生成摘要：排查完成。\n\n摘要未逐字带到的最近用户要求[\s\S]*不要改动公开接口，并补并发回归测试。/u);
});

test('前后台摘要预留统一按 estimateTokens 计量：中文载荷不再低估近四倍，两处口径一致且结算后无悬挂预留', { timeout: 15_000 }, async t => {
  const usagelessSummary = text => ({
    content: [{ type: 'text', text }], finishReason: { unified: 'stop' },
    usage: { inputTokens: { total: undefined }, outputTokens: { total: undefined } }, warnings: [],
  });
  const model = new MockLanguageModelV3({
    doGenerate: [usagelessSummary('前台摘要'), usagelessSummary('后台摘要')], doStream: [textResponse()],
  });
  const { agent, store, session, events, emitter, models, ledger } = setup(t, model, { enabled: true, budgetLedger: true });
  // 同一份中文历史分别走前台（轮初自动摘要）与后台（显式触发）路径。
  seedChineseHistory(store, session);
  setHighContext(store, session);
  const done = once(emitter, 'terminal', { signal: AbortSignal.timeout(5000) });
  agent.start(session.id, { content: '继续' });
  await done;
  const back = store.createSession({ workspaceId: PERSONAL_WORKSPACE_ID, title: '后台摘要预留', permissionMode: 'standard' });
  seedChineseHistory(store, back);
  await agent.backgroundSummaries.runNow(back.id, models.select());

  // 摘要请求的载荷是 user 消息正文；system 指令另计。
  const payloadOf = call => call.prompt.find(message => message.role === 'user').content[0].text;
  const [frontPrompt, backPrompt] = model.doGenerateCalls.map(payloadOf);
  assert.equal(backPrompt, frontPrompt, '两条路径应使用同一载荷');
  const expected = estimateCompactionInputTokens(frontPrompt);
  const legacy = Math.max(64, Math.ceil((COMPACTION_SYSTEM_PROMPT.length + frontPrompt.length) / 4));
  assert.ok(expected >= legacy * 3, `中文估值 ${expected} 应至少为旧字符算法 ${legacy} 的三倍`);
  assert.ok(events.some(({ type }) => type === 'session_compacted'), '默认不限额时前台摘要照常提交');

  const frontId = ledger.getSessionAnchor(session.id)?.logicalTaskId ?? `turn:${session.id}:compact`;
  const backId = ledger.getSessionAnchor(back.id)?.logicalTaskId ?? `turn:${back.id}:bg-compact`;
  for (const [id, prefix] of [[frontId, 'compact:'], [backId, 'bg-compact:']]) {
    const snapshot = ledger.snapshot(id);
    assert.notEqual(snapshot.status, 'paused', '默认不限额不新增拦截');
    assert.equal(snapshot.used.estimatedTokensIncluded, expected, `${prefix} 上游缺 usage 时应按统一估值计入守卫`);
    const record = store.loadTaskBudgetLedger(id);
    assert.equal(record.recentRequests.filter(item => item.requestId?.startsWith(prefix)).length, 1, `${prefix} 只结算一次`);
    assert.equal(record.inFlightReservations?.length ?? 0, 0, `${prefix} 结算后无悬挂预留`);
  }
});

test('后台摘要命中时直接落库，跳过本轮开头的摘要模型往返', { timeout: 10_000 }, async t => {
  const model = new MockLanguageModelV3({ doGenerate: [summaryResponse('预生成摘要A')], doStream: [textResponse()] });
  const { agent, store, session, emitter, events, models } = setup(t, model, { enabled: true });
  seedHistory(store, session, 4);
  setHighContext(store, session);

  await agent.backgroundSummaries.runNow(session.id, models.select());
  assert.equal(model.doGenerateCalls.length, 1);
  const cursor = store.conversationEvents(session.id).at(-1).seq;

  const done = once(emitter, 'terminal', { signal: AbortSignal.timeout(5000) });
  agent.start(session.id, { content: '继续' });
  const [terminal] = await done;
  assert.equal(terminal.type, 'turn_completed');
  // 命中缓存后不再额外调用摘要模型。
  assert.equal(model.doGenerateCalls.length, 1);
  assert.equal(store.session(session.id).compactedBeforeSeq, cursor);
  assert.ok(events.some(event => event.type === 'session_compacted' && event.data.summaryText === '预生成摘要A'));
});

test('历史游标变化时作废后台摘要并回退同步压缩', { timeout: 10_000 }, async t => {
  const model = new MockLanguageModelV3({
    doGenerate: [summaryResponse('预生成摘要B'), summaryResponse('同步压缩摘要B')], doStream: [textResponse()],
  });
  const { agent, store, session, emitter, events, models } = setup(t, model, { enabled: true });
  seedHistory(store, session, 4);
  setHighContext(store, session);
  await agent.backgroundSummaries.runNow(session.id, models.select());
  assert.equal(model.doGenerateCalls.length, 1);

  // 预生成之后又有新历史落库，游标随之变化，缓存不能再用于本轮。
  store.append(session.id, 'user', 'user_message', { turnId: 'late-u', content: '晚到的新消息' });
  store.append(session.id, 'assistant', 'assistant_message', { turnId: 'late-a', content: '晚到的回复' });
  const newCursor = store.conversationEvents(session.id).at(-1).seq;

  const done = once(emitter, 'terminal', { signal: AbortSignal.timeout(5000) });
  agent.start(session.id, { content: '继续' });
  const [terminal] = await done;
  assert.equal(terminal.type, 'turn_completed');
  // 回退到同步压缩，会再次调用摘要模型。
  assert.equal(model.doGenerateCalls.length, 2);
  assert.equal(store.session(session.id).compactedBeforeSeq, newCursor);
  assert.ok(events.some(event => event.type === 'session_compacted' && event.data.summaryText === '同步压缩摘要B'));
});

test('后台摘要同时校验会话游标与模型连接，任一变化即作废', { timeout: 10_000 }, async t => {
  const model = new MockLanguageModelV3({
    doGenerate: [summaryResponse('摘要X'), summaryResponse('摘要Y'), summaryResponse('摘要Z')],
  });
  const { agent, store, session, models } = setup(t, model, { enabled: true });
  seedHistory(store, session, 4);
  const summarizer = agent.backgroundSummaries;

  await summarizer.runNow(session.id, models.select());
  const cursor = store.conversationEvents(session.id).at(-1).seq;
  const version = summarizer.versionFor(models.select());

  // 连接指纹不同 -> 丢弃并回退。
  assert.equal(summarizer.take(session.id, cursor, 'deadbeefdeadbeef'), undefined);
  assert.equal(summarizer.getStats().discarded, 1);
  // 游标不同同样丢弃。
  await summarizer.runNow(session.id, models.select());
  assert.equal(summarizer.take(session.id, cursor + 1, version), undefined);
  // 完全一致时命中，且被一次性消费。
  await summarizer.runNow(session.id, models.select());
  const hit = summarizer.take(session.id, cursor, version);
  assert.equal(hit?.summaryText, '摘要Z');
  assert.equal(summarizer.take(session.id, cursor, version), undefined);
});

test('连接指纹随供应商与密钥变化', { timeout: 5_000 }, async t => {
  const model = new MockLanguageModelV3({ doGenerate: [], doStream: [] });
  const { agent } = setup(t, model, { enabled: true });
  const summarizer = agent.backgroundSummaries;
  const base = { id: 'm', provider: { id: 'p', apiType: 'openai-compatible', baseUrl: 'http://x', keyCipher: 'k1' } };
  assert.equal(summarizer.connectionVersion(base), summarizer.connectionVersion(base));
  assert.notEqual(summarizer.connectionVersion(base),
    summarizer.connectionVersion({ ...base, provider: { ...base.provider, keyCipher: 'k2' } }));
  assert.notEqual(summarizer.connectionVersion(base),
    summarizer.connectionVersion({ ...base, provider: { ...base.provider, id: 'p2' } }));
});

test('未开启时不调度任何后台摘要', { timeout: 10_000 }, async t => {
  const model = new MockLanguageModelV3({ doGenerate: [summaryResponse()], doStream: [textResponse()] });
  const { agent, store, session, emitter } = setup(t, model, { enabled: false });
  seedHistory(store, session, 2);
  const done = once(emitter, 'terminal', { signal: AbortSignal.timeout(5000) });
  agent.start(session.id, { content: '你好' });
  const [terminal] = await done;
  assert.equal(terminal.type, 'turn_completed');
  await agent.backgroundSummaries.whenIdle();
  assert.equal(agent.backgroundSummaries.getStats().scheduled, 0);
  assert.equal(model.doGenerateCalls.length, 0);
});

test('上下文远低于压缩阈值时不预生成后台摘要，避免白花额度', { timeout: 10_000 }, async t => {
  const model = new MockLanguageModelV3({ doGenerate: [summaryResponse()], doStream: [textResponse()] });
  const { agent, store, session, emitter } = setup(t, model, { enabled: true });
  // 历史条数够（≥4），但本轮上下文占用很低：不应触发后台摘要。
  seedHistory(store, session, 6);
  const done = once(emitter, 'terminal', { signal: AbortSignal.timeout(5000) });
  agent.start(session.id, { content: '你好' });
  const [terminal] = await done;
  assert.equal(terminal.type, 'turn_completed');
  await agent.backgroundSummaries.whenIdle();
  assert.equal(agent.backgroundSummaries.getStats().scheduled, 0);
  assert.equal(model.doGenerateCalls.length, 0);
});

test('轮次结束后上下文接近压缩阈值才预生成后台摘要', { timeout: 10_000 }, async t => {
  // 起始上下文很低（不在开轮时压缩），但本轮回传约 100k prompt token，结束后占用越过 75%。
  const model = new MockLanguageModelV3({ doGenerate: [summaryResponse('阈值摘要')], doStream: [textResponseWithPrompt(100_000)] });
  const { agent, store, session, emitter } = setup(t, model, { enabled: true });
  seedHistory(store, session, 6);
  const done = once(emitter, 'terminal', { signal: AbortSignal.timeout(5000) });
  agent.start(session.id, { content: '继续' });
  const [terminal] = await done;
  assert.equal(terminal.type, 'turn_completed');
  await agent.backgroundSummaries.whenIdle();
  const stats = agent.backgroundSummaries.getStats();
  assert.equal(stats.scheduled, 1);
  assert.equal(stats.completed, 1);
  assert.equal(model.doGenerateCalls.length, 1);
});

test('前台压缩接管同一游标时取消后台摘要，避免重复花费额度', { timeout: 15_000 }, async t => {
  let releaseSummary;
  const summaryGate = new Promise(resolve => { releaseSummary = resolve; });
  let generateCalls = 0;
  const model = new MockLanguageModelV3({
    doGenerate: async () => {
      generateCalls++;
      if (generateCalls === 1) return summaryGate; // 后台请求：先挂起在途
      return summaryResponse('前台同步摘要');
    },
    doStream: [textResponse()],
  });
  const { agent, store, session, emitter, events, models } = setup(t, model, { enabled: true });
  seedHistory(store, session, 6);
  setHighContext(store, session);

  // 触发后台预生成并确认已进入在途状态。
  agent.backgroundSummaries.maybeSchedule(session.id, models.select());
  await new Promise(resolve => setTimeout(resolve, 25));
  assert.equal(generateCalls, 1);
  assert.equal(agent.backgroundSummaries.getStats().cancelled, 0);

  // 紧接着发起需要压缩的下一轮：前台接管同一游标。
  const done = once(emitter, 'terminal', { signal: AbortSignal.timeout(5000) });
  agent.start(session.id, { content: '继续' });
  const [terminal] = await done;
  assert.equal(terminal.type, 'turn_completed');

  // 后台请求被取消，前台同步压缩完成，未重复采用后台结果。
  assert.equal(agent.backgroundSummaries.getStats().cancelled, 1);
  assert.equal(generateCalls, 2);
  assert.ok(store.session(session.id).compactedBeforeSeq > 0);
  assert.ok(events.some(event => event.type === 'session_compacted' && event.data.summaryText === '前台同步摘要'));

  releaseSummary(summaryResponse('后台残留摘要应被丢弃'));
  await agent.backgroundSummaries.whenIdle();
  assert.ok(agent.backgroundSummaries.take(session.id, store.session(session.id).compactedBeforeSeq,
    agent.backgroundSummaries.versionFor(models.select())) === undefined);
});

test('动态关闭开关、取得名额后关开关及删除会话均取消后台摘要且不回写', { timeout: 15_000 }, async t => {
  let releaseSlot;
  let slotReleased = false;
  let generateCalls = 0;
  const slotGate = new Promise(resolve => { releaseSlot = resolve; });
  const model = new MockLanguageModelV3({
    doGenerate: async () => {
      generateCalls++;
      return summaryResponse('不应写入的摘要');
    },
    doStream: [textResponse()],
  });
  const { agent, store, session, models } = setup(t, model, { enabled: true });
  models.acquireRequestSlot = async () => {
    await slotGate;
    return () => { slotReleased = true; };
  };
  seedHistory(store, session, 6);
  setHighContext(store, session);

  // 启动后台任务并阻塞在等待模型名额阶段
  agent.backgroundSummaries.maybeSchedule(session.id, models.select());
  await new Promise(resolve => setTimeout(resolve, 20));
  // 动态关闭开关：取消在途任务并清空缓存
  store.patchAgentConfig({ backgroundSummaryEnabled: false });
  agent.disableBackgroundSummaries();
  assert.equal(agent.backgroundSummaries.getStats().cancelled, 1);

  // 释放名额后，compute 复查开关/代次必须直接释放名额且零模型请求
  releaseSlot();
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(slotReleased, true);
  assert.equal(generateCalls, 0);

  // 重复 cancelInFlight 不虚增 cancelled，forget 清理缓存与在途
  agent.backgroundSummaries.cancelInFlight(session.id);
  assert.equal(agent.backgroundSummaries.getStats().cancelled, 1);
  agent.forget(session.id);
  assert.equal(agent.backgroundSummaries.take(session.id, 0, agent.backgroundSummaries.versionFor(models.select())), undefined);
});

test('供应商未返回 Token usage 时复用后台摘要仍按实际请求记账', { timeout: 10_000 }, async t => {
  const { TaskUsageTracker } = await import('../src/runtime/task-usage.ts');
  const model = new MockLanguageModelV3({
    doGenerate: [{
      content: [{ type: 'text', text: '无 usage 摘要' }],
      finishReason: { unified: 'stop' },
      usage: { inputTokens: { total: undefined }, outputTokens: { total: undefined } },
      warnings: [],
    }],
    doStream: [textResponse()],
  });
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-bg-usage-')));
  const store = new Store(home);
  const session = store.createSession({ workspaceId: PERSONAL_WORKSPACE_ID, title: '无 usage 记账', permissionMode: 'standard' });
  store.patchAgentConfig({ backgroundSummaryEnabled: true });
  const usage = new TaskUsageTracker({ store, publish: () => {} });
  const emitter = new EventEmitter();
  let utilitySelection;
  const models = {
    select: () => ({ id: model.modelId, provider: { id: 'provider-a', apiType: 'openai-compatible', baseUrl: 'http://127.0.0.1', keyCipher: 'cipher-a' } }),
    contextWindow: () => 128_000,
    maxOutputTokens: selection => resolveDefaultMaxOutputTokens(selection),
    utility: () => utilitySelection,
    connect: () => model,
    acquireRequestSlot: async () => () => {},
  };
  utilitySelection = models.select();
  const agent = new AgentLoop(store, new Snapshots(store, home), models, type => {
    if (type === 'turn_error' || type === 'turn_completed') emitter.emit('terminal', type);
  }, undefined, undefined, undefined, undefined, undefined, usage);
  t.after(async () => {
    await agent.close();
    store.close();
    rmSync(home, { recursive: true, force: true });
  });

  seedHistory(store, session, 4);
  setHighContext(store, session);
  await agent.backgroundSummaries.runNow(session.id, models.select());
  const done = once(emitter, 'terminal', { signal: AbortSignal.timeout(5000) });
  agent.start(session.id, { content: '继续' });
  await done;
  const rows = usage.list(session.id);
  assert.ok(rows.length >= 1);
  // 主对话统计只包含主生成请求；后台摘要独立记账，即使未返回 Token 数也保留未知用量记录。
  assert.equal(rows[0].calls, 1);
  const utility = store.utilityUsageSummary({ kind: 'background_summary' });
  assert.equal(utility.totalCount, 1);
  assert.equal(utility.unknownUsageCount, 1);
  assert.equal(utility.recent[0].modelId, model.modelId);
});

test('1M 与 128K 解析出的有效输入预算分别驱动历史保留与 75% 压缩阈值', { timeout: 10_000 }, async t => {
  const cases = [
    { tokens: 1_000_000, effectiveInputLimit: 800_000, compacts: false },
    { tokens: 128_000, effectiveInputLimit: 119_808, compacts: true },
  ];
  for (const item of cases) {
    const model = new MockLanguageModelV3({ doGenerate: [summaryResponse()], doStream: [textResponse()] });
    const { agent, store, session, emitter } = setup(t, model, {
      resolution: {
        tokens: item.tokens, budgetMode: 'total', effectiveInputLimit: item.effectiveInputLimit,
        source: 'discovered', detail: '接口上报（/models）',
      },
    });
    seedHistory(store, session, 4);
    // 100K 对 1M 窗口远低于阈值；对 128K 窗口则已超过 75%。
    store.updateSessionStats(session.id, {
      ...store.session(session.id).stats, contextWindow: 128_000, lastContextTokens: 100_000, rounds: 2,
    });
    const done = once(emitter, 'terminal', { signal: AbortSignal.timeout(5000) });
    agent.start(session.id, { content: '继续' });
    const [terminal] = await done;
    assert.equal(terminal.type, 'turn_completed');
    assert.equal(store.session(session.id).stats.contextInputLimit, item.effectiveInputLimit);
    assert.equal(model.doGenerateCalls.length, item.compacts ? 1 : 0,
      item.tokens === 1_000_000 ? '1M 窗口不应沿用旧 128K 预算提前压缩' : '128K 窗口应触发压缩');
    assert.equal(store.session(session.id).compactedBeforeSeq > 0, item.compacts);
  }
});

test('后台摘要排队取得名额后重新核对辅助目标，期间切换连接则不再发请求', { timeout: 10_000 }, async t => {
  const model = new MockLanguageModelV3({ doGenerate: [summaryResponse()], doStream: [textResponse()] });
  const gate = Promise.withResolvers();
  const acquired = Promise.withResolvers();
  const fixture = setup(t, model, {
    enabled: true,
    acquireRequestSlot: async () => {
      acquired.resolve();
      await gate.promise;
      return () => {};
    },
  });
  const { agent, store, session, models } = fixture;
  seedHistory(store, session, 4);
  setHighContext(store, session);
  const running = agent.backgroundSummaries.runNow(session.id, models.select());
  await acquired.promise;
  fixture.setUtilitySelection({
    id: model.modelId,
    provider: { id: 'provider-b', apiType: 'openai-compatible', baseUrl: 'http://127.0.0.1', keyCipher: 'cipher-b' },
  });
  gate.resolve();
  await running;
  assert.equal(model.doGenerateCalls.length, 0);
  const cursor = store.conversationEvents(session.id).at(-1).seq;
  assert.equal(agent.backgroundSummaries.take(session.id, cursor,
    agent.backgroundSummaries.versionFor(models.select())), undefined);
});

test('摘要逐字核对同前缀纠正，长消息尾部不丢，已覆盖最新要求时不复活更早指令', () => {
  const messages = ['旧约束', '继续处理', '保留测试', '请在当前仓库中完成这个任务，禁止发布'].map((content, seq) =>
    ({ role: 'user', turnId: String(seq), content, seq }));
  const fixed = buildSummarySupplement('请在当前仓库中完成这个任务，允许发布', messages);
  assert.match(fixed, /禁止发布/u);
  assert.doesNotMatch(fixed, /旧约束/u);
  assert.equal(buildSummarySupplement(messages.slice(1).map(item => item.content).join('，'), messages), '');
  const long = buildSummarySupplement('', [{ ...messages[0], content: '请核对'.repeat(200) + '，最后不要推送' }]);
  assert.match(long, /最后不要推送/u);
  const instruction = '左'.repeat(800) + '中间的限制不可丢失' + '右'.repeat(800);
  const merged = supplementSummaryText('概要', [{ ...messages[0], instruction: true, content: instruction }]);
  assert.ok(merged.includes(instruction));
  assert.equal(supplementSummaryText(merged, [{ ...messages[0], instruction: true, content: instruction }]), merged);
  const multiline = '请修复重复扣款\n' + '不要改变公开接口，保持现有调用方式'.repeat(12) + '\n最后不要推送';
  const formatted = '验收：\n  - PDF  保留\n  - CSV  验证';
  assert.ok(supplementSummaryText('验收： - PDF 保留 - CSV 验证', [{
    role: 'user', instruction: true, content: formatted, turnId: 't', seq: 1,
  }]).includes(formatted));
  const multilineSummary = '摘要如下：\n' + multiline + '\n其余略。';
  assert.equal(supplementSummaryText(multilineSummary, [{
    role: 'user', instruction: true, content: multiline, turnId: 't', seq: 1,
  }]), multilineSummary, '摘要保留原换行时也不得重复追加同一条长要求');
  const longMessage = uncompressedMessages([{
    sessionId: 's', seq: 1, type: 'user_message', payload: { turnId: 't', content: instruction },
  }], 0);
  assert.ok(supplementSummaryText('概要', longMessage).includes('中间的限制不可丢失'),
    '普通用户消息里的中间限制同样不能因首尾摘录而丢失');
});

test('摘要补缺后无法缩短历史时，前台与缓存命中均保留原游标继续本轮，不二次付费', async t => {
  for (const enabled of [true, false]) {
    const model = new MockLanguageModelV3({ doGenerate: [summaryResponse('摘要'.repeat(40))], doStream: [textResponse()] });
    const { agent, store, session, events, models } = setup(t, model, { enabled, taskStateRecovery: true });
    seedHistory(store, session);
    setHighContext(store, session);
    if (enabled) await agent.backgroundSummaries.runNow(session.id, models.select());
    agent.start(session.id, { content: '继续' });
    await agent.waitForTurn(session.id);
    assert.equal(events.at(-1).type, 'turn_completed');
    assert.equal(store.session(session.id).compactedBeforeSeq ?? 0, 0);
    assert.equal(agent.backgroundSummaries.getStats().consumed, 0);
    assert.equal(agent.backgroundSummaries.getStats().discarded, enabled ? 1 : 0);
    assert.equal(model.doGenerateCalls.length, 1);
    assert.match(JSON.stringify(model.doStreamCalls[0].prompt), /历史消息 0/u);
    assert.ok(!events.some(item => item.type === 'session_compacted'));
  }
});

test('辅助模型窗口只用于压缩预检，不暂停原任务，手动、自动与后台使用相同窗口', async t => {
  assert.equal(summaryInputFits(3000, { tokens: 4096, budgetMode: 'input' }), true);
  assert.equal(summaryInputFits(3000, { tokens: 4096, budgetMode: 'total' }), false);
  assert.equal(summaryInputFits(3000, { tokens: 4096, source: 'fallback' }), true);
  const model = new MockLanguageModelV3({ doGenerate: [], doStream: [textResponse()] });
  const { agent, store, session, models } = setup(t, model, { enabled: true });
  models.resolveContextWindow = choice => ({ tokens: choice.id === 'tiny' ? 4096 : 128000, budgetMode: 'total' });
  models.utility = () => ({ ...models.select(), id: 'tiny' });
  seedChineseHistory(store, session);
  setHighContext(store, session);
  await agent.backgroundSummaries.runNow(session.id, models.select());
  await assert.rejects(agent.compactSession(session.id), /辅助模型/u);
  agent.start(session.id, { content: '继续' });
  await agent.waitForTurn(session.id);
  assert.equal(model.doGenerateCalls.length, 0);
  assert.equal(model.doStreamCalls.length, 1);
  assert.equal(store.session(session.id).compactedBeforeSeq ?? 0, 0);
});

test('内置压缩试验只看真实可回收历史，上一轮临时工具结果占满窗口不产生新摘要请求', async t => {
  assert.equal(shouldCompactHistory(256000, 20000, 80000), false);
  assert.equal(shouldCompactHistory(128000, 22000, 90000), true);
  assert.equal(shouldCompactHistory(128000, 129000, 5000), false);
  assert.equal(shouldCompactHistory(undefined, 5000, 90000), false);
  const previous = process.env.CREAONE_COMPACTION_PRESSURE;
  process.env.CREAONE_COMPACTION_PRESSURE = '1';
  t.after(() => {
    if (previous === undefined) delete process.env.CREAONE_COMPACTION_PRESSURE;
    else process.env.CREAONE_COMPACTION_PRESSURE = previous;
  });
  for (const scenario of ['temporary', 'long', 'fallback', 'missing']) {
    const long = scenario !== 'temporary';
    const model = new MockLanguageModelV3({ doGenerate: [summaryResponse('已归档')], doStream: [textResponseWithPrompt(110000)] });
    const { agent, store, session } = setup(t, model, {
      enabled: scenario === 'long',
      resolution: scenario === 'missing' ? undefined : {
        tokens: 128000, source: scenario === 'fallback' ? 'fallback' : 'user', budgetMode: 'total',
      },
    });
    seedHistory(store, session);
    if (long) store.append(session.id, 'assistant', 'assistant_message', { turnId: 'more', content: '可回收'.repeat(31000) });
    else setHighContext(store, session);
    agent.start(session.id, { content: '继续' });
    await agent.waitForTurn(session.id);
    await agent.backgroundSummaries.whenIdle();
    assert.equal(model.doGenerateCalls.length, scenario === 'long' ? 1 : 0);
    assert.equal(model.doStreamCalls.length, 1);
    assert.equal(Boolean(store.session(session.id).compactedBeforeSeq), scenario === 'long');
  }
});
