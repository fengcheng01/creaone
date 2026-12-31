import assert from 'node:assert/strict';
import test from 'node:test';
import { HandoffBuilder, handoffMaxBytes, resumeFitsContextWindow } from '../src/runtime/harnesses/handoff.ts';
import { NativeAdapter } from '../src/runtime/harnesses/native-adapter.ts';
import { buildTaskStateBlocks } from '../src/runtime/task-state-recovery.ts';
import { redactSensitiveText } from '../src/shared/redaction.ts';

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
  assert.match(full.prefix, /后续用户原话[\s\S]*\[用户消息 #2 [^\]]+\]：问题1/u);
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

test('交接与任务补缺一致地保留业务约束并隐藏嵌套凭据，不重复注入已送达目标', () => {
  for (const goal of [
    'ERROR: token=abc-123 保留旧接口并跑回归',
    'alpha beta: token=abc-123 保留旧接口并跑回归',
    'ERROR: token=abc-123，保留旧接口并跑回归',
  ]) {
    const events = [
      { seq: 1, sessionId: 's', type: 'user_message', payload: { turnId: 'old', content: goal },
        createdAt: '2026-12-30T00:00:00.000Z' },
      { seq: 2, sessionId: 's', type: 'turn_completed', payload: { turnId: 'old', finishReason: 'stop' },
        createdAt: '2026-12-30T00:00:01.000Z' },
    ];
    const handoff = new HandoffBuilder();
    const full = handoff.build({ summaryText: null, compactedBeforeSeq: 0 }, undefined, events);
    assert.doesNotMatch(full.prefix ?? '', /abc-123/u, '嵌套在普通文本中的敏感值也必须隐藏');
    assert.match(full.prefix ?? '', /保留旧接口并跑回归/u, '脱敏不得连同业务约束一起删除');
    assert.deepEqual(buildTaskStateBlocks({
      events, sessionId: 's', startTurnId: 'old', currentTurnId: 'now',
      currentContent: '继续处理', visible: [full.prefix ?? '', '继续处理'],
    }), [], '真实交接中已经完整脱敏并包含的目标不应被再次补投');
  }
});

test('交接遇到中文标点时不吞掉敏感赋值后的业务约束', () => {
  for (const goal of [
    '部署 release：token=abc-123；保留旧接口并跑回归',
    '修复导出错误：token=abc-123，不要截断业务数据',
    'ERROR: token=abc-123。继续核对失败退出码',
  ]) {
    const events = [
      { seq: 1, sessionId: 's', type: 'user_message', payload: { turnId: 'old', content: goal },
        createdAt: '2026-12-30T00:00:00.000Z' },
      { seq: 2, sessionId: 's', type: 'turn_completed', payload: { turnId: 'old', finishReason: 'stop' },
        createdAt: '2026-12-30T00:00:01.000Z' },
    ];
    const prefix = new HandoffBuilder().build({ summaryText: null, compactedBeforeSeq: 0 }, undefined, events).prefix ?? '';
    assert.doesNotMatch(prefix, /abc-123/u);
    assert.match(prefix, /(?:保留旧接口并跑回归|不要截断业务数据|继续核对失败退出码)/u);
  }
});

test('脱敏不二次消费已有占位符，并保持输出幂等', () => {
  for (const value of [
    'token=[已隐藏]；保留旧接口并跑回归',
    'Authorization: Bearer [已隐藏]，保留旧接口',
    'password="[已隐藏]" 保留旧接口',
    'Bearer [已隐藏] 保留旧接口',
    '{"token":"[已隐藏]","ok":true}',
  ]) {
    assert.equal(redactSensitiveText(value), value);
    assert.equal(redactSensitiveText(redactSensitiveText(value)), value);
  }
  for (const [input, expected] of [
    ['Authorization: Bearer abc:def，保留旧接口', '[已隐藏]，保留旧接口'],
    ['password=)abc:def，保留旧接口', '[已隐藏]，保留旧接口'],
    ['prefix sk-proj-abc:def 保留旧接口', 'prefix [已隐藏] 保留旧接口'],
  ]) {
    const once = redactSensitiveText(input);
    assert.equal(once, expected);
    assert.equal(redactSensitiveText(once), once);
  }
});

test('脱敏覆盖 Bearer、Authorization、sk-* 与字段值的内部冒号', () => {
  for (const [input, expected] of [
    ['Authorization: Bearer abc:def，保留旧接口', '[已隐藏]，保留旧接口'],
    ['Authorization: Basic abc:def 保留旧接口', '[已隐藏] 保留旧接口'],
    ['prefix Bearer abc:def:ghi, keep suffix', 'prefix Bearer [已隐藏], keep suffix'],
    ['OPENAI_API_KEY=sk-proj-abc:def；保留旧接口', '[已隐藏]；保留旧接口'],
    ['prefix sk-abc:def 保留旧接口', 'prefix [已隐藏] 保留旧接口'],
    ['password=abc:def:ghi，保留旧接口', '[已隐藏]，保留旧接口'],
    ['token=abc：def；保留旧接口', '[已隐藏]；保留旧接口'],
    ['token=abc：保留旧接口', '[已隐藏]：保留旧接口'],
  ]) {
    assert.equal(redactSensitiveText(input), expected);
  }
});

test('脱敏保守处理边界标点开头的值，同时保留后续业务约束', () => {
  for (const [input, expected] of [
    ['password=)abc123，保留旧接口', '[已隐藏]，保留旧接口'],
    ['password=]abc123 保留旧接口', '[已隐藏] 保留旧接口'],
    ['password=；abc123；保留旧接口', '[已隐藏]；保留旧接口'],
    ['password=）abc123）保留旧接口', '[已隐藏]）保留旧接口'],
    ['password=(abc123)，保留旧接口', '[已隐藏]，保留旧接口'],
    ['password=[abc123] 保留旧接口', '[已隐藏] 保留旧接口'],
    ['password=“abc123” 保留旧接口', '[已隐藏] 保留旧接口'],
    ['password=‘abc123’ 保留旧接口', '[已隐藏] 保留旧接口'],
    ['token=abc123；保留旧接口并跑回归', '[已隐藏]；保留旧接口并跑回归'],
    ['token=abc123）保留旧接口', '[已隐藏]）保留旧接口'],
  ]) {
    assert.equal(redactSensitiveText(input), expected);
  }
  assert.equal(redactSensitiveText('status=ready；保留旧接口'), 'status=ready；保留旧接口');
  assert.equal(redactSensitiveText('docs: 保留旧接口'), 'docs: 保留旧接口');
});

test('交接统一采用内部冒号和边界标点脱敏，不制造多余占位符括号', () => {
  const goals = [
    'Authorization: Bearer header:secret，保留旧接口并跑回归',
    '部署凭据 password=)body-secret，保留业务数据',
    '摘要令牌 sk-proj-abc:def；继续核对失败退出码',
    '人工占位 token=[已隐藏]；保留既有约束',
  ];
  const events = goals.map((content, index) => ({
    id: 'u' + index, sessionId: 's', seq: index + 1, type: 'user_message',
    payload: { turnId: 'old', content }, createdAt: `2026-12-30T00:00:0${index}Z`,
  })).concat([{
    id: 'done', sessionId: 's', seq: goals.length + 1, type: 'turn_completed',
    payload: { turnId: 'old', finishReason: 'stop' }, createdAt: '2026-12-30T00:00:05Z',
  }]);
  const prefix = new HandoffBuilder().build({ summaryText: null, compactedBeforeSeq: 0 }, undefined, events).prefix ?? '';
  assert.doesNotMatch(prefix, /header:secret|body-secret|sk-proj-abc|abc:def/u);
  assert.match(prefix, /保留旧接口并跑回归/u);
  assert.match(prefix, /保留业务数据/u);
  assert.match(prefix, /继续核对失败退出码/u);
  assert.match(prefix, /人工占位 token=\[已隐藏\]/u);
  assert.match(prefix, /保留既有约束/u);
  assert.doesNotMatch(prefix, /\[已隐藏\]\]/u);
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
  assert.match(full.prefix, /历史附件（按来源轮次区分）/u);
  assert.match(full.prefix, /第 2 轮 · 设计稿\.png（图片，image\/png）/u);
  assert.match(full.prefix, /第 1 轮 · 设计稿\.png（图片，image\/png）/u);
  assert.match(full.prefix, /第 1 轮 · 报告\.pdf（文件，application\/pdf）/u);
  assert.match(full.prefix, /旧附件仅保留引用清单，不会自动重传；如本轮确实需要读取某个缺失附件，请提示用户重新附上。/u);
  assert.doesNotMatch(full.prefix, /切换卡|明确选择后随下一条消息交接/u);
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

test('异常中止或轮次报错触发增量交接，普通完成与标题更新保持续接', () => {
  const handoff = new HandoffBuilder();
  const session = { summaryText: null, compactedBeforeSeq: 0 };
  const synced = [
    { seq: 1, type: 'user_message', payload: { content: '已同步的问题' } },
    { seq: 2, type: 'assistant_message', payload: { content: '已同步的回答' } },
  ];
  const binding = { externalSessionId: 'remote', lastSyncedSeq: 2 };
  const stop = [
    ...synced,
    { seq: 3, type: 'turn_completed', payload: { finishReason: 'stop' } },
    { seq: 4, type: 'session_title_updated', payload: { title: '普通标题' } },
  ];
  assert.deepEqual(handoff.build(session, binding, stop), { mode: 'resume' });

  const aborted = [
    ...synced,
    { seq: 3, type: 'turn_completed', payload: { finishReason: 'aborted' } },
  ];
  const abortedBuild = handoff.build(session, binding, aborted);
  assert.equal(abortedBuild.mode, 'delta_handoff');
  assert.match(abortedBuild.prefix, /上轮已中止/u);

  const failed = [
    ...synced,
    { seq: 3, type: 'turn_error', payload: { code: 50001, message: '连接失败 token=error-secret-value' } },
  ];
  const failedBuild = handoff.build(session, binding, failed);
  assert.equal(failedBuild.mode, 'delta_handoff');
  assert.match(failedBuild.prefix, /上轮异常/u);
  assert.match(failedBuild.prefix, /50001/u);
  assert.match(failedBuild.prefix, /\[已隐藏\]/u);
  assert.doesNotMatch(failedBuild.prefix, /error-secret-value/u);

  const latestNormalStop = [
    { seq: 1, type: 'user_message', payload: { content: '目标' } },
    { seq: 2, type: 'turn_error', payload: { code: 50001, message: '旧错误' } },
    { seq: 3, type: 'turn_completed', payload: { finishReason: 'stop' } },
  ];
  assert.doesNotMatch(handoff.build(session, undefined, latestNormalStop).prefix, /上轮已中止|上轮异常/u);

  const latestError = [
    { seq: 1, type: 'user_message', payload: { content: '目标' } },
    { seq: 2, type: 'turn_completed', payload: { finishReason: 'stop' } },
    { seq: 3, type: 'turn_error', payload: { code: 50002, message: '最新错误' } },
  ];
  assert.match(handoff.build(session, undefined, latestError).prefix, /上轮异常：最新错误/u);
  assert.equal(handoff.mode({ summaryText: null }, undefined, [{ seq: 1, type: 'turn_error', payload: {} }]), 'full_handoff');
  assert.equal(
    handoff.mode({ summaryText: null }, undefined, [{ seq: 1, type: 'turn_completed', payload: { finishReason: 'stop' } }]),
    'none',
  );
});

test('用户改口保留前后原话与时间，紧预算仍优先保留后续纠正', () => {
  const handoff = new HandoffBuilder();
  const session = { summaryText: null, compactedBeforeSeq: 0 };
  const firstAt = '2026-12-16T01:00:00.000Z';
  const correctionAt = '2026-12-16T02:00:00.000Z';
  const events = [
    { seq: 1, type: 'user_message', payload: { content: '首轮目标：整理交接。\n不要改后端。' }, createdAt: firstAt },
    { seq: 2, type: 'assistant_message', payload: { content: '先按不改后端处理。' }, createdAt: '2026-12-16T01:30:00.000Z' },
    { seq: 3, type: 'user_message', payload: { content: '现在可以改后端。' }, createdAt: correctionAt },
  ];
  const full = handoff.build(session, undefined, events);
  assert.match(full.prefix,
    new RegExp('用户约束与更正摘录[\\s\\S]*\\[用户消息 #1 · ' + firstAt + '\\]：不要改后端。[\\s\\S]*\\[用户消息 #3 · ' + correctionAt + '\\]：现在可以改后端。', 'u'));
  const delta = handoff.build(session, { externalSessionId: 'remote', lastSyncedSeq: 2 }, events);
  assert.equal(delta.mode, 'delta_handoff');
  assert.match(delta.prefix, new RegExp('\\[用户消息 #3 · ' + correctionAt + '\\]：现在可以改后端', 'u'));
  assert.doesNotMatch(delta.prefix, /不要改后端/u);

  const longTarget = [
    {
      seq: 1, type: 'user_message', createdAt: firstAt,
      payload: { content: '首轮长期目标：' + '目'.repeat(10_000) + '。不要改后端。' },
    },
    { seq: 3, type: 'user_message', payload: { content: '现在可以改后端。' }, createdAt: correctionAt },
  ];
  const bounded = handoff.build(session, undefined, longTarget, undefined, 1_200);
  assert.ok(Buffer.byteLength(bounded.prefix) <= 1_200);
  assert.match(bounded.prefix, /现在可以改后端/u);
  assert.doesNotMatch(bounded.prefix, /目{100}/u);
});

test('完整交接保留显式撤回，并声明较早要求只能追溯、不得恢复执行', () => {
  const handoff = new HandoffBuilder();
  const built = handoff.build({ summaryText: null, compactedBeforeSeq: 0 }, undefined, [
    { seq: 1, type: 'user_message', payload: { content: '目标：保留旧接口。\n约束：禁止修改后端。' } },
    { seq: 2, type: 'user_message', payload: { content: '撤回上一条“禁止修改后端”，这项不再生效。' } },
  ]);
  assert.ok(built.prefix);
  assert.match(built.prefix, /较早原话仅供追溯，不得恢复为待执行要求/u);
  assert.ok(built.prefix.indexOf('禁止修改后端') < built.prefix.indexOf('撤回上一条'));
});

test('长会话掉出近期窗口后仍用独立原话层保留不含关键词的用户改口', () => {
  const handoff = new HandoffBuilder();
  const session = { summaryText: null, compactedBeforeSeq: 0 };
  const firstAt = '2026-12-16T01:00:00.000Z';
  const correctionAt = '2026-12-16T02:00:00.000Z';
  const events = [
    {
      seq: 1, type: 'user_message', createdAt: firstAt,
      payload: { turnId: 'first', content: '先整理现有实现。\n不要改后端。' },
    },
    {
      seq: 2, type: 'user_message', createdAt: correctionAt,
      payload: { turnId: 'correction', content: '后端也一起改。' },
    },
    ...Array.from({ length: 21 }, (_, index) => ({
      seq: index + 3,
      type: 'user_message',
      createdAt: new Date(Date.parse(correctionAt) + (index + 1) * 60_000).toISOString(),
      payload: { turnId: 'later-' + index, content: '后续普通对话 ' + index },
    })),
  ];
  const full = handoff.build(session, undefined, events);
  assert.match(full.prefix, /用户约束与更正摘录[\s\S]*不要改后端/u);
  assert.match(full.prefix,
    new RegExp('后续用户原话（未进入近期对话；较新发言优先保留）：[\\s\\S]*\\[用户消息 #2 · ' + correctionAt + '\\]：后端也一起改。', 'u'));
  assert.equal(full.prefix.match(/后端也一起改/g)?.length, 1);

  const bounded = handoff.build(session, undefined, events, undefined, 1_600);
  assert.ok(Buffer.byteLength(bounded.prefix) <= 1_600);
  assert.match(bounded.prefix,
    new RegExp('后续用户原话[\\s\\S]*\\[用户消息 #2 · ' + correctionAt + '\\]：后端也一起改。', 'u'));
});

test('改口仍在最近 20 轮内时，近期用户原话先占用预算，不被长助手回复挤掉', () => {
  const handoff = new HandoffBuilder();
  const session = { summaryText: null, compactedBeforeSeq: 0 };
  const firstAt = '2026-12-16T01:00:00.000Z';
  const correctionAt = '2026-12-16T02:00:00.000Z';
  const events = [
    {
      seq: 1, type: 'user_message', createdAt: firstAt,
      payload: { turnId: 'first', content: '先整理现有实现。\n不要改后端。' },
    },
    {
      seq: 2, type: 'user_message', createdAt: correctionAt,
      payload: { turnId: 'correction', content: '后端也一起改。' },
    },
    ...Array.from({ length: 7 }, (_, index) => ({
      seq: index + 3,
      type: 'assistant_message',
      createdAt: new Date(Date.parse(correctionAt) + (index + 1) * 60_000).toISOString(),
      payload: { turnId: 'reply-' + index, content: '长助手回复 ' + index + '。' + '复'.repeat(6_000) },
    })),
  ];
  const full = handoff.build(session, undefined, events);
  assert.match(full.prefix, /不要改后端/u);
  assert.match(full.prefix, /近期用户原话[\s\S]*\[用户消息 #2 · .*?\]：后端也一起改。/u);
  assert.equal(full.prefix.match(/后端也一起改/g)?.length, 1);

  const delta = handoff.build(session, { externalSessionId: 'remote', lastSyncedSeq: 1 }, events);
  assert.equal(delta.mode, 'delta_handoff');
  assert.match(delta.prefix, /近期用户原话[\s\S]*\[用户消息 #2 · .*?\]：后端也一起改。/u);
  assert.equal(delta.prefix.match(/后端也一起改/g)?.length, 1);
  assert.doesNotMatch(delta.prefix, /不要改后端/u);
});

test('近期用户原话只按实际写入内容去重，不改写或重复其他原句', () => {
  const handoff = new HandoffBuilder();
  const session = { summaryText: null, compactedBeforeSeq: 0 };
  const events = [
    { seq: 1, type: 'user_message', payload: { turnId: 'first', content: '先整理现有实现。' } },
    {
      seq: 2, type: 'user_message',
      payload: { turnId: 'correction', content: '不要改后端。\n后端也一起改。' },
    },
  ];
  for (const [name, binding] of [
    ['full', undefined],
    ['delta', { externalSessionId: 'remote', lastSyncedSeq: 1 }],
  ]) {
    const result = handoff.build(session, binding, events);
    assert.equal(result.mode, name === 'full' ? 'full_handoff' : 'delta_handoff');
    assert.equal(result.prefix.match(/不要改后端/g)?.length, 1);
    assert.equal(result.prefix.match(/后端也一起改/g)?.length, 1);
  }
});

test('同一原话在不同用户消息中再次出现时保留最新改口，只去重同一句位置', () => {
  const handoff = new HandoffBuilder();
  const session = { summaryText: null, compactedBeforeSeq: 0 };
  const events = [
    { seq: 1, type: 'user_message', payload: { turnId: 'first', content: '后端也一起改。' } },
    { seq: 2, type: 'user_message', payload: { turnId: 'frontend', content: '只改前端。' } },
    { seq: 3, type: 'user_message', payload: { turnId: 'restore', content: '后端也一起改。' } },
  ];
  const full = handoff.build(session, undefined, events);
  assert.equal(full.mode, 'full_handoff');
  assert.equal(full.prefix.match(/后端也一起改/g)?.length, 2);
  assert.match(full.prefix, /用户消息 #2[^\n]*：只改前端。[\s\S]*用户消息 #3[^\n]*：后端也一起改。/u);

  const delta = handoff.build(session, { externalSessionId: 'remote', lastSyncedSeq: 1 }, events);
  assert.equal(delta.mode, 'delta_handoff');
  assert.equal(delta.prefix.match(/后端也一起改/g)?.length, 1);
  assert.match(delta.prefix, /用户消息 #2[^\n]*：只改前端。[\s\S]*用户消息 #3[^\n]*：后端也一起改。/u);
});

test('用户引导中的约束进入增量摘录并保留来源时间', () => {
  const handoff = new HandoffBuilder();
  const session = { summaryText: null, compactedBeforeSeq: 0 };
  const instructionAt = '2026-12-16T03:00:00.000Z';
  const events = [
    { seq: 1, type: 'user_message', payload: { content: '先实现基础流程。' } },
    {
      seq: 2, type: 'turn_instruction', createdAt: instructionAt,
      payload: { content: '必须保留 turn instruction 约束。' },
    },
  ];
  const delta = handoff.build(session, { externalSessionId: 'remote', lastSyncedSeq: 1 }, events);
  assert.equal(delta.mode, 'delta_handoff');
  assert.match(delta.prefix, /用户引导 #2 · 2026-12-16T03:00:00\.000Z/u);
  assert.match(delta.prefix, /必须保留 turn instruction 约束/u);
});

test('增量交接的首条新增用户消息中，普通决定也会进入高优先摘录', () => {
  const handoff = new HandoffBuilder();
  const session = { summaryText: null, compactedBeforeSeq: 0 };
  const events = [
    { seq: 1, type: 'user_message', payload: { content: '先讨论方案。' } },
    { seq: 2, type: 'user_message', payload: { content: '决定采用方案 B。' } },
    ...Array.from({ length: 10 }, (_, index) => ({
      seq: index + 3,
      type: 'assistant_message',
      payload: { content: '第 ' + index + ' 段长回复：' + '细'.repeat(12_000) },
    })),
  ];
  const delta = handoff.build(session, { externalSessionId: 'remote', lastSyncedSeq: 1 }, events);
  assert.equal(delta.mode, 'delta_handoff');
  assert.ok(Buffer.byteLength(delta.prefix) <= 40_000);
  assert.match(delta.prefix, /目标与最新决定[\s\S]*决定采用方案 B/u);
});

test('验证结果只有退出码或结构化状态才算通过，ok 单独成功标为未确认', () => {
  const handoff = new HandoffBuilder();
  const session = { summaryText: null, compactedBeforeSeq: 0 };
  const verificationEvents = results => {
    const events = [{ seq: 1, type: 'user_message', payload: { content: '执行验证' } }];
    let seq = 2;
    for (const result of results) {
      events.push({
        seq: seq++, type: 'tool_call', payload: {
          callId: result.callId, toolName: result.toolName || 'Bash',
          args: result.command === undefined ? { marker: 'unavailable' } : { command: result.command },
          ...(result.argsRef ? { argsRef: result.argsRef } : {}),
        },
      });
      events.push({
        seq: seq++, type: 'tool_result',
        payload: {
          callId: result.callId, toolName: result.toolName, ok: result.ok,
          summary: result.summary || '', output: result.output || {},
          ...(result.code !== undefined ? { code: result.code } : {}),
        },
      });
    }
    return events;
  };
  const lines = prefix => prefix.split('\n');
  const lineFor = (prefix, marker) => lines(prefix).find(line => line.includes(marker)) || '';

  const mixed = handoff.build(session, undefined, verificationEvents([
    { callId: 'old', command: 'npm test', ok: true, output: { exitCode: 0 }, summary: 'old-result' },
    { callId: 'exit', command: 'npm test', argsRef: 'args-ref', ok: true, output: { exitCode: 0, summary: '3 tests passed' } },
    { callId: 'ok-only', command: 'pnpm lint', ok: true, summary: '验证通过', output: { summary: '验证通过' } },
    { callId: 'api-code', command: 'npx tsc --noEmit', ok: true, code: 127, output: { status: 'completed' } },
  ]));
  assert.doesNotMatch(mixed.prefix, /old-result/u, '验证结果只取最近 3 条');
  const exitLine = lineFor(mixed.prefix, 'npm test');
  assert.match(exitLine, /通过（退出码 0）/u);
  assert.match(exitLine, /3 tests passed/u);
  const okOnlyLine = lineFor(mixed.prefix, 'pnpm lint');
  assert.match(okOnlyLine, /未确认（仅工具成功回执，无明确退出码或验证状态）/u);
  assert.doesNotMatch(okOnlyLine, /验证通过|通过（/u);
  const apiCodeLine = lineFor(mixed.prefix, 'npx tsc --noEmit');
  assert.match(apiCodeLine, /未确认/u);
  assert.doesNotMatch(apiCodeLine, /通过（|127/u, '顶层 API 错误码不能当作退出码');

  const structured = handoff.build(session, undefined, verificationEvents([
    { callId: 'status', command: 'npm test', ok: true, output: { status: 'passed' } },
    { callId: 'action', toolName: 'run_project_action', command: 'npm test', ok: true, output: { status: 'passed', summary: '项目验证通过' } },
    { callId: 'completed', command: 'npm run build', ok: true, output: { status: 'completed' } },
  ]));
  assert.match(lineFor(structured.prefix, 'npm test · 通过（结构化状态 passed）'), /通过（结构化状态 passed）/u);
  assert.match(lineFor(structured.prefix, 'run_project_action'), /项目验证通过/u);
  const completedLine = lineFor(structured.prefix, 'npm run build');
  assert.match(completedLine, /未确认/u);
  assert.doesNotMatch(completedLine, /通过（/u);

  const failed = handoff.build(session, undefined, verificationEvents([
    { callId: 'exit-code', command: 'npm test', ok: false, code: 50001, output: { exit_code: 2, summary: 'assertion failed' } },
    { callId: 'timeout', command: 'npm run build', ok: true, output: { timedOut: true } },
    { callId: 'explicit', command: 'pnpm lint', ok: false, output: { status: 'failed' } },
  ]));
  const exitFailure = lineFor(failed.prefix, 'npm test');
  assert.match(exitFailure, /失败（退出码 2）/u);
  assert.doesNotMatch(exitFailure, /50001/u);
  assert.match(lineFor(failed.prefix, 'npm run build'), /失败（命令超时）/u);
  assert.match(lineFor(failed.prefix, 'pnpm lint'), /失败（状态 failed）/u);

  const skippedWithZero = handoff.build(session, undefined, verificationEvents([
    { callId: 'skipped', command: 'npm test', ok: false, output: { status: 'skipped', exitCode: 0 } },
  ]));
  const skippedLine = lineFor(skippedWithZero.prefix, 'npm test');
  assert.match(skippedLine, /失败（状态 skipped）/u);
  assert.doesNotMatch(skippedLine, /退出码 0/u);
});

test('缺少可核实的命令投影时，不把 shell 成功回执误判为验证事件', () => {
  const handoff = new HandoffBuilder();
  const session = { summaryText: null, compactedBeforeSeq: 0 };
  const events = [
    { seq: 1, type: 'user_message', payload: { content: '执行命令' } },
    {
      seq: 2, type: 'tool_call',
      payload: { callId: 'call-1', toolName: 'Bash', args: {}, argsRef: 'large-event-id' },
    },
    {
      seq: 3, type: 'tool_result',
      payload: { callId: 'call-1', toolName: 'Bash', ok: true, output: { exitCode: 0, summary: '完成' } },
    },
  ];
  assert.deepEqual(
    handoff.build(session, { externalSessionId: 'remote', lastSyncedSeq: 2 }, events),
    { mode: 'resume' },
  );
  const unrelatedJson = structuredClone(events);
  unrelatedJson[1].payload.args = JSON.stringify({ description: 'npm test' });
  assert.deepEqual(
    handoff.build(session, { externalSessionId: 'remote', lastSyncedSeq: 2 }, unrelatedJson),
    { mode: 'resume' },
  );
  const withResultCommand = structuredClone(events);
  withResultCommand[2].payload.output.command = 'npm test';
  assert.equal(
    handoff.build(session, { externalSessionId: 'remote', lastSyncedSeq: 2 }, withResultCommand).mode,
    'delta_handoff',
  );
});

test('助手待办标为上轮未核实报告，长回复和新增字段均先完整脱敏再裁剪', () => {
  const handoff = new HandoffBuilder();
  const session = { summaryText: '历史摘要 password=history-secret-value', compactedBeforeSeq: 0 };
  const events = [
    {
      seq: 1, type: 'user_message', createdAt: '2026-12-16T00:00:00.000Z',
      payload: { content: '首轮目标：' + '目'.repeat(10_000) + ' password=first-secret-value' },
    },
    {
      seq: 2, type: 'assistant_message',
      payload: { content: '回答开头' + '答'.repeat(20_000) + ' 回答结尾' },
    },
    { seq: 3, type: 'user_message', payload: { content: '不要改后端。' } },
    {
      seq: 4, type: 'snapshot_created',
      payload: { snapshot: { filePath: 'src/changed.ts' } },
    },
    {
      seq: 5, type: 'tool_call',
      payload: { callId: 'verify', toolName: 'Bash', args: { command: 'npm test --token=command-secret-value' } },
    },
    {
      seq: 6, type: 'tool_result',
      payload: {
        callId: 'verify', toolName: 'Bash', ok: true,
        output: { exitCode: 0, summary: 'password=summary-secret-value 验证完成' },
      },
    },
    {
      seq: 7, type: 'user_message', createdAt: '2026-12-16T02:00:00.000Z',
      payload: { content: '现在可以改后端。' },
    },
    {
      seq: 8, type: 'assistant_message',
      payload: {
        content: '上轮结论。\n下一步：处理 Windows 待办\n待验证：api_key=' + 'S'.repeat(600),
      },
    },
    {
      seq: 9, type: 'turn_error',
      payload: { code: 50001, message: 'Authorization: Bearer error-secret-value' },
    },
  ];
  const built = handoff.build(
    session,
    undefined,
    events,
    'M src/foo.ts\napi_key=' + 'G'.repeat(700),
    6_000,
  );
  assert.ok(Buffer.byteLength(built.prefix) <= 6_000);
  assert.match(built.prefix, /用户约束与更正摘录[\s\S]*不要改后端[\s\S]*现在可以改后端/u);
  assert.match(built.prefix, /首轮目标/u);
  assert.match(built.prefix, /回答开头[\s\S]*回答结尾/u);
  assert.match(built.prefix, /上轮异常[\s\S]*\[已隐藏\]/u);
  assert.match(built.prefix, /上轮助手报告（未核实）：下一步：处理 Windows 待办/u);
  assert.match(built.prefix, /上轮助手报告（未核实）：待验证：\[已隐藏\]/u);
  assert.match(built.prefix, /当前 Git 变更：[\s\S]*\[已隐藏\]/u);
  assert.match(built.prefix, /历史摘要：\n历史摘要 \[已隐藏\]/u);
  assert.doesNotMatch(
    built.prefix,
    /first-secret-value|command-secret-value|summary-secret-value|history-secret-value|error-secret-value|S{20}|G{20}/u,
  );
  assert.ok(built.prefix.indexOf('现在可以改后端') < built.prefix.indexOf('回答开头'));
});

test('改动文件与编排结果分别限制为最近 12 项和 3 项，并保留脱敏后的 Git 状态', () => {
  const handoff = new HandoffBuilder();
  const events = Array.from({ length: 14 }, (_, index) => ({
    seq: index + 1, type: 'snapshot_created',
    payload: { snapshot: { filePath: 'src/file-' + (index + 1) + '.ts', diffText: '大差异'.repeat(500) } },
  }));
  events.push(
    {
      seq: 15, type: 'task_completed',
      payload: { task: { role: '旧任务一', status: 'completed', summary: '结果一' } },
    },
    {
      seq: 16, type: 'task_completed',
      payload: { task: { role: '旧任务二', status: 'completed', summary: '结果二' } },
    },
    {
      seq: 17, type: 'task_completed',
      payload: { task: { role: '旧任务三', status: 'completed', summary: '结果三' } },
    },
    {
      seq: 18, type: 'task_completed',
      payload: { task: { role: '最新任务', status: 'completed', summary: '最新结果' } },
    },
  );
  const full = handoff.build(
    { summaryText: null, compactedBeforeSeq: 0 },
    undefined,
    events,
    'M src/foo.ts\napi_key=' + 'G'.repeat(500),
  );
  assert.match(full.prefix, /src\/file-14\.ts/u);
  assert.match(full.prefix, /src\/file-3\.ts/u);
  assert.doesNotMatch(full.prefix, /src\/file-2\.ts|src\/file-1\.ts/u);
  assert.match(full.prefix, /旧任务二[\s\S]*旧任务三[\s\S]*最新任务[\s\S]*最新结果/u);
  assert.doesNotMatch(full.prefix, /旧任务一|结果一/u);
  assert.match(full.prefix, /当前 Git 变更：[\s\S]*api_key=\[已隐藏\]|当前 Git 变更：[\s\S]*\[已隐藏\]/u);
  assert.doesNotMatch(full.prefix, /G{20}|大差异/u);
});
