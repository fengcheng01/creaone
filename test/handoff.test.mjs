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
  assert.doesNotMatch(full.prefix, /问题[0-4](?!\d)/u);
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
  assert.doesNotMatch(full.prefix, /已压缩旧问题/u);
  assert.match(full.prefix, /近轮次0/u);
});
