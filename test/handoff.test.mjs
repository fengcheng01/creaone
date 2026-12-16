import assert from 'node:assert/strict';
import test from 'node:test';
import { HandoffBuilder, handoffMaxBytes, resumeFitsContextWindow } from '../src/runtime/harnesses/handoff.ts';
import { NativeAdapter } from '../src/runtime/harnesses/native-adapter.ts';

test('内置轮次中止或失败仍同步已经接收的用户消息', async () => {
  for (const type of ['turn_completed', 'turn_error']) {
    const loop = { start: (_sessionId, _input, options) => {
      options.onDelivered?.();
      return { turnId: 'turn' };
    }, waitForTurn: async () => {} };
    const store = { events: () => [
      { type: 'user_message', payload: { turnId: 'turn' } },
      { type, payload: { turnId: 'turn', finishReason: 'aborted' } },
    ] };
    const synced = [];
    const adapter = new NativeAdapter(loop, store, {});
    await adapter.run({ sessionId: 'session', input: {} }, { bind: id => synced.push(id) });
    assert.deepEqual(synced, ['session']);
  }
});

test('内置轮次在首个上游有效事件前失败时不确认送达或绑定会话', async () => {
  const loop = { start: () => ({ turnId: 'turn' }), waitForTurn: async () => {} };
  const store = { events: () => [{ type: 'user_message', payload: { turnId: 'turn' } }] };
  let delivered = 0;
  let bound = 0;
  const adapter = new NativeAdapter(loop, store, {});
  await adapter.run({ sessionId: 'session', input: {} }, {
    delivered: () => { delivered++; },
    bind: () => { bound++; },
  });
  assert.equal(delivered, 0);
  assert.equal(bound, 0);
});

test('内置轮次收到首个响应事件后确认送达，并在随后失败时保留一次绑定', async () => {
  const loop = { start: (_sessionId, _input, options) => {
    options.onDelivered?.();
    return { turnId: 'turn' };
  }, waitForTurn: async () => {} };
  const store = { events: () => [{ type: 'user_message', payload: { turnId: 'turn' } }] };
  let delivered = 0;
  const bound = [];
  const adapter = new NativeAdapter(loop, store, {});
  await adapter.run({ sessionId: 'session', input: {} }, {
    delivered: () => { delivered++; },
    bind: id => bound.push(id),
  });
  assert.equal(delivered, 1);
  assert.deepEqual(bound, ['session']);
});

test('交接区分首轮、首次切换、增量同步和直接续接', () => {
  const handoff = new HandoffBuilder();
  const session = { summaryText: '历史摘要', compactedBeforeSeq: 0 };
  const events = Array.from({ length: 25 }, (_, index) => ({
    seq: index + 1, type: 'user_message', payload: { turnId: String(index), content: '问题' + index + '长'.repeat(3000) },
  }));
  const binding = { externalSessionId: 'thread-1', lastSyncedSeq: 24 };
  assert.equal(handoff.build({ summaryText: null }, undefined, []).mode, 'none');
  const full = handoff.build(session, undefined, events);
  assert.equal(full.mode, 'full_handoff');
  assert.match(full.prefix, /历史摘要/u);
  assert.match(full.prefix, /问题24/u);
  assert.match(full.prefix, /问题0/u);
  assert.doesNotMatch(full.prefix, /问题[1-4](?!\d)/u);
  assert.ok(full.prefix.length <= 48_000);
  const delta = handoff.build(session, binding, events);
  assert.equal(delta.mode, 'delta_handoff');
  assert.match(delta.prefix, /问题24/u);
  assert.doesNotMatch(delta.prefix, /问题23|历史摘要/u);
  assert.deepEqual(handoff.build(session, { ...binding, lastSyncedSeq: 25 }, events), { mode: 'resume' });
});

test('标题与轮次状态不作为新的交接内容，执行完成元数据不会把直接续接误判为增量', () => {
  const handoff = new HandoffBuilder();
  const session = { summaryText: null, compactedBeforeSeq: 0 };
  const events = [
    { seq: 1, type: 'user_message', payload: { turnId: 'turn', content: '已同步的问题' } },
    { seq: 2, type: 'assistant_message', payload: { turnId: 'turn', content: '已同步的回答' } },
    { seq: 3, type: 'turn_completed', payload: { turnId: 'turn' } },
    { seq: 4, type: 'session_title_updated', payload: { title: '自动标题' } },
  ];
  assert.deepEqual(
    handoff.build(session, { externalSessionId: 'remote', lastSyncedSeq: 3 }, events),
    { mode: 'resume' },
  );
  assert.equal(
    handoff.build(session, { externalSessionId: 'remote', lastSyncedSeq: 1 }, events).mode,
    'delta_handoff',
  );
});

test('交接优先完整保留最新长回复并优先取压缩点之后的未压缩对话', () => {
  const handoff = new HandoffBuilder();
  const longAnswer = '核心分析：' + '细'.repeat(5000) + '结尾标记';
  const events = [
    { seq: 1, type: 'user_message', payload: { turnId: 'old', content: '已压缩旧问题' } },
    { seq: 2, type: 'assistant_message', payload: { turnId: 'old', content: '已压缩旧回答' } },
    ...Array.from({ length: 18 }, (_, index) => ({
      seq: index + 3, type: 'user_message', payload: { turnId: 't-' + index, content: '近轮次' + index + '文'.repeat(400) },
    })),
    { seq: 21, type: 'assistant_message', payload: { turnId: 't-17', content: longAnswer } },
  ];
  const full = handoff.build({ summaryText: '旧摘要', compactedBeforeSeq: 2 }, undefined, events);
  assert.equal(full.mode, 'full_handoff');
  assert.match(full.prefix, /核心分析/u);
  assert.match(full.prefix, /结尾标记/u);
  assert.match(full.prefix, /已压缩旧问题/u);
  assert.doesNotMatch(full.prefix, /已压缩旧回答/u);
  assert.match(full.prefix, /近轮次0/u);
});

test('交接保留超长回复首尾和回查位置，合入事件可单独触发增量交接', () => {
  const handoff = new HandoffBuilder();
  const session = { summaryText: null, compactedBeforeSeq: 0 };
  const events = [
    { seq: 1, type: 'user_message', payload: { content: '原始目标' } },
    { seq: 2, type: 'assistant_message', payload: { content: '分析开头' + '文'.repeat(24_000) + '分析结尾' } },
    { seq: 3, type: 'snapshot_created', payload: { snapshot: { filePath: 'src/changed.ts', diffText: '大型差异' } } },
    { seq: 4, type: 'tool_result', payload: { toolName: 'run_project_action', ok: true, summary: '验证通过', output: { testStats: { run: 3 } } } },
    { seq: 5, type: 'task_merged', payload: { mergedFiles: ['src/worker.ts'], task: { summary: 'Worker 已补齐检查' } } },
  ];
  const full = handoff.build(session, undefined, events);
  assert.match(full.prefix, /原始目标[\s\S]*分析开头[\s\S]*分析结尾/u);
  assert.match(full.prefix, /src\/changed\.ts/u);
  assert.match(full.prefix, /验证通过/u);
  assert.match(full.prefix, /read_session_history[\s\S]*#2/u);
  assert.doesNotMatch(full.prefix, /大型差异/u);
  const delta = handoff.build(session, { externalSessionId: 'remote', lastSyncedSeq: 4 }, events);
  assert.equal(delta.mode, 'delta_handoff');
  assert.match(delta.prefix, /src\/worker\.ts[\s\S]*Worker 已补齐检查/u);
  assert.doesNotMatch(delta.prefix, /验证通过|分析开头/u);
});

test('后台只读任务进入在途清单，迟到结果触发增量交接且不重复', () => {
  const handoff = new HandoffBuilder();
  const session = { summaryText: null, compactedBeforeSeq: 0 };
  const task = {
    id: 'task-late', sessionId: 's', parentTurnId: 't1', masterHarness: 'creaone-native',
    workerHarness: 'creaone-native', role: '核对依赖', taskPrompt: '查找组件引用', mode: 'read_only',
    modelId: '', status: 'running', worktreePath: null, worktreeBranch: null, summary: null,
    errorMessage: null, files: [], createdAt: '2026-12-16T00:00:00.000Z', startedAt: '2026-12-16T00:00:01.000Z',
    finishedAt: null, mergedAt: null,
  };
  const first = handoff.build(session, undefined,
    [{ seq: 1, type: 'user_message', payload: { content: '先切换引擎' } }],
    undefined, undefined, true, [], [task]);
  assert.match(first.prefix, /后台任务/u);
  assert.match(first.prefix, /task-late · 核对依赖 · 执行中 · 只读/u);

  const completed = { ...task, status: 'completed', summary: '唯一结果：组件引用在 B 文件', finishedAt: '2026-12-16T00:01:00.000Z' };
  const events = [
    { seq: 1, type: 'user_message', payload: { content: '先切换引擎' } },
    { seq: 2, type: 'task_completed', payload: { task: completed } },
  ];
  const binding = { externalSessionId: 'remote', lastSyncedSeq: 1, receiverVersion: 0 };
  const delta = handoff.build(session, binding, events);
  assert.equal(delta.mode, 'delta_handoff');
  assert.match(delta.prefix, /核对依赖 · 已完成（未合入） · 唯一结果/u);
  assert.deepEqual(
    handoff.build(session, { ...binding, lastSyncedSeq: 2 }, events),
    { mode: 'resume' },
  );
});

test('目标引擎拿不到历史回查工具时，交接只说明历史有省略，不提示用工具回查', () => {
  const handoff = new HandoffBuilder(1_200);
  const session = { summaryText: null, compactedBeforeSeq: 0 };
  const events = Array.from({ length: 6 }, (_, index) => ({
    seq: index + 1, type: 'user_message', payload: { turnId: String(index), content: '问题' + index + '长'.repeat(300) },
  }));
  const withTool = handoff.build(session, undefined, events);
  assert.match(withTool.prefix, /历史有省略，可用 read_session_history 按序号回查 #1 至 #\d+。/u);
  const withoutTool = handoff.build(session, undefined, events, undefined, undefined, false);
  assert.match(withoutTool.prefix, /历史有省略：更早的对话未包含在本次交接中。$/u);
  assert.doesNotMatch(withoutTool.prefix, /read_session_history/u);
});

test('按目标模型窗口收紧交接预算，未知窗口保留默认上限，空间不足时跳过历史', () => {
  assert.equal(handoffMaxBytes({}), 40_000);
  const small = handoffMaxBytes({
    contextWindow: 8_000,
    systemText: '系统规则'.repeat(200),
    currentInput: '本轮指令'.repeat(120),
  });
  assert.ok(small > 0 && small < 10_000);
  assert.equal(handoffMaxBytes({ contextWindow: 4_000, systemText: '规'.repeat(2_500), currentInput: '指令'.repeat(600) }), 0);
  assert.equal(handoffMaxBytes({ contextWindow: 32_000, retainedContextTokens: 25_000 }), 0);

  const handoff = new HandoffBuilder();
  const history = Array.from({ length: 12 }, (_, index) => ({
    seq: index + 1, type: 'user_message',
    payload: { turnId: String(index), content: '历史问题' + index + '文'.repeat(1_500) },
  }));
  const bounded = handoff.build({ summaryText: null }, undefined, history, undefined, small);
  assert.ok(Buffer.byteLength(bounded.prefix) <= small);
  assert.equal(handoff.build({ summaryText: null }, undefined, history, undefined, 0).prefix, undefined);
});

test('同引擎换模型时仅在窗口和旧上下文都已知且明确放不下时重建会话', () => {
  assert.equal(resumeFitsContextWindow({}), undefined);
  assert.equal(resumeFitsContextWindow({ contextWindow: 4_000 }), undefined);
  assert.equal(resumeFitsContextWindow({
    contextWindow: 4_000,
    retainedContextTokens: 1_000,
    currentInput: '继续',
  }), true);
  assert.equal(resumeFitsContextWindow({
    contextWindow: 4_000,
    retainedContextTokens: 5_450,
    currentInput: '继续',
  }), false);
  assert.equal(resumeFitsContextWindow({
    contextWindow: 1_500,
    retainedContextTokens: 200,
    systemText: '规则'.repeat(200),
    currentInput: '继续',
  }), false);
});

test('历史附件只交接去重清单与数量，不暴露路径也不重复发送内容', () => {
  const handoff = new HandoffBuilder();
  const events = [
    {
      seq: 1, type: 'user_message', payload: {
        content: '查看附件',
        attachments: [
          { id: 'aaa', kind: 'image', name: '/Users/demo/private/设计稿.png', mime: 'image/png', path: '/tmp/private.png' },
          { id: 'bbb', kind: 'file', name: 'C:\\Users\\demo\\报告.pdf', mime: 'application/pdf', path: 'C:\\Users\\demo\\报告.pdf' },
        ],
        attachedFiles: ['C:\\Users\\demo\\报告.pdf'],
      },
    },
    {
      seq: 2, type: 'user_message', payload: {
        content: '再看一次',
        attachments: [
          { id: 'ccc', kind: 'image', name: '设计稿.png', mime: 'image/png', path: '/another/secret.png' },
        ],
      },
    },
  ];
  const full = handoff.build({ summaryText: null }, undefined, events);
  assert.match(full.prefix, /历史附件（仅清单，按来源轮次区分；不会自动重新发送）/u);
  assert.match(full.prefix, /第 2 轮 · 设计稿\.png（图片，image\/png）/u);
  assert.match(full.prefix, /第 1 轮 · 设计稿\.png（图片，image\/png）/u);
  assert.match(full.prefix, /第 1 轮 · 报告\.pdf（文件，application\/pdf）/u);
  assert.match(full.prefix, /不会自动复制|不会自动重新发送|重新附加/u);
  assert.doesNotMatch(full.prefix, /\/Users\/|\/tmp\/|C:\\Users|secret\.png/u);

  const delta = handoff.build(
    { summaryText: null },
    { externalSessionId: 'remote', lastSyncedSeq: 1 },
    events,
  );
  assert.equal(delta.mode, 'delta_handoff');
  assert.match(delta.prefix, /设计稿\.png/u);
  assert.doesNotMatch(delta.prefix, /报告\.pdf/u);
});

test('全量和增量自动交接先对完整字段脱敏再裁剪，截断不会留下凭据前缀', () => {
  const handoff = new HandoffBuilder();
  const credentials = {
    api: 'api_key=' + 'A'.repeat(600),
    password: 'password=summary-secret-value',
    bearer: 'Authorization: Bearer delta-secret-value',
  };
  const events = [
    { seq: 1, type: 'user_message', payload: { content: '首轮约束 ' + credentials.api } },
    { seq: 2, type: 'assistant_message', payload: { content: credentials.password } },
    { seq: 3, type: 'user_message', payload: { content: '继续 ' + credentials.bearer } },
  ];
  const full = handoff.build({ summaryText: '摘要 ' + credentials.password }, undefined, events, undefined, 1_200);
  assert.match(full.prefix, /\[已隐藏\]/u);
  assert.doesNotMatch(full.prefix, /AAAAAAAA|[A-Z]+$|summary-secret-value|delta-secret-value/u);

  const delta = handoff.build(
    { summaryText: null },
    { externalSessionId: 'remote', lastSyncedSeq: 2 },
    events,
    undefined,
    1_200,
  );
  assert.equal(delta.mode, 'delta_handoff');
  assert.match(delta.prefix, /\[已隐藏\]/u);
  assert.doesNotMatch(delta.prefix, /delta-secret-value/u);
});
