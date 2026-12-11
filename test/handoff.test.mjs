import assert from 'node:assert/strict';
import test from 'node:test';
import { HandoffBuilder } from '../src/runtime/harnesses/handoff.ts';
import { NativeAdapter } from '../src/runtime/harnesses/native-adapter.ts';

test('内置轮次中止或失败仍同步已经接收的用户消息', async () => {
  for (const type of ['turn_completed', 'turn_error']) {
    const loop = { start: () => ({ turnId: 'turn' }), waitForTurn: async () => {} };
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
