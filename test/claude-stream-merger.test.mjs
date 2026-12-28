import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ClaudeStreamMerger } from '../src/runtime/harnesses/claude-stream-merger.ts';

test('部分流式 delta 后完整 assistant 快照只补发缺失尾部且零重复', () => {
  const merger = new ClaudeStreamMerger();
  merger.startMessage('msg-1');
  merger.startBlock(0, 'text');
  const d1 = merger.applyStreamDelta({ index: 0, delta: { type: 'text_delta', text: '你好，' } });
  assert.equal(d1?.delta, '你好，');

  const filled = merger.applyAssistantSnapshot(
    { type: 'assistant', message: { id: 'msg-1', content: [{ type: 'text', text: '你好，世界！' }] } },
    [{ type: 'text', text: '你好，世界！' }],
  );
  assert.equal(filled.length, 1);
  assert.equal(filled[0].delta, '世界！');
  assert.equal(filled[0].fromSnapshot, true);
  assert.equal(merger.snapshotFilled, true);
  assert.equal(merger.effectiveTextLength, '你好，世界！'.length);

  // 再次收到同一快照不得重复输出
  const dup = merger.applyAssistantSnapshot(
    { type: 'assistant', message: { id: 'msg-1', content: [{ type: 'text', text: '你好，世界！' }] } },
    [{ type: 'text', text: '你好，世界！' }],
  );
  assert.equal(dup.length, 0);
});

test('snapshot-only 场景完整补齐多文本块与思考块', () => {
  const merger = new ClaudeStreamMerger();
  const filled = merger.applyAssistantSnapshot(
    { type: 'assistant', message: { id: 'msg-snap' } },
    [
      { type: 'thinking', thinking: '先分析问题' },
      { type: 'text', text: '第一段。' },
      { type: 'text', text: '第二段。' },
    ],
  );
  assert.deepEqual(filled.map(item => [item.kind, item.delta]), [
    ['reasoning_delta', '先分析问题'],
    ['text_delta', '第一段。'],
    ['text_delta', '第二段。'],
  ]);
  assert.equal(merger.snapshotFilled, true);
  assert.equal(merger.effectiveTextLength, '第一段。第二段。'.length);
  assert.equal(merger.effectiveReasoningLength, '先分析问题'.length);
});

test('result-only 成功终态作为补充来源输出，已有完整正文时不重复也不覆盖', () => {
  const mergerOnly = new ClaudeStreamMerger();
  const fallback = mergerOnly.applyResult({ type: 'result', subtype: 'success', is_error: false, result: '最终答复文本' });
  assert.equal(fallback?.delta, '最终答复文本');
  assert.equal(fallback?.fromResultFallback, true);
  assert.equal(mergerOnly.resultFallbackUsed, true);
  assert.equal(mergerOnly.effectiveTextLength, '最终答复文本'.length);

  // 已有完整正文时忽略 result 汇总
  const mergerFull = new ClaudeStreamMerger();
  mergerFull.startMessage('msg-full');
  mergerFull.applyStreamDelta({ index: 0, delta: { type: 'text_delta', text: '完整的流式正文内容非常长' } });
  const ignored = mergerFull.applyResult({ type: 'result', subtype: 'success', is_error: false, result: '短摘要' });
  assert.equal(ignored, null);
  assert.equal(mergerFull.resultFallbackUsed, false);
});

test('错误 result 绝不当正文输出', () => {
  const merger = new ClaudeStreamMerger();
  assert.equal(merger.applyResult({ type: 'result', subtype: 'error_during_execution', is_error: true, result: 'API 500 error' }), null);
  assert.equal(merger.applyResult({ type: 'result', subtype: 'success', is_error: true, result: 'Unauthorized' }), null);
  assert.equal(merger.applyResult({ type: 'result', subtype: 'error_max_turns', is_error: false, result: 'stopped' }), null);
  assert.equal(merger.effectiveTextLength, 0);
  assert.equal(merger.resultFallbackUsed, false);
});

test('父 Agent 与子 Agent 严格隔离，子 Agent 输出不计入父正文', () => {
  const merger = new ClaudeStreamMerger();
  const isSub = ClaudeStreamMerger.isSubagentEvent({ parent_tool_use_id: 'toolu_sub_1' });
  assert.equal(isSub, true);
  assert.equal(merger.startMessage('sub-msg-1', isSub), '');
  assert.equal(merger.applyStreamDelta({ index: 0, delta: { type: 'text_delta', text: '子代理内部输出' } }, isSub), null);
  assert.deepEqual(
    merger.applyAssistantSnapshot(
      { parent_tool_use_id: 'toolu_sub_1', message: { id: 'sub-msg-1' } },
      [{ type: 'text', text: '子代理快照输出' }],
    ),
    [],
  );
  assert.equal(merger.effectiveTextLength, 0);
  assert.equal(merger.snapshotFilled, false);

  // 父消息不受子代理影响
  merger.startMessage('parent-msg-1', false);
  const parentDelta = merger.applyStreamDelta({ index: 0, delta: { type: 'text_delta', text: '父代理正文' } }, false);
  assert.equal(parentDelta?.delta, '父代理正文');
  assert.equal(merger.effectiveTextLength, '父代理正文'.length);
});

test('多消息与工具调用前后切换互不污染且去重', () => {
  const merger = new ClaudeStreamMerger();
  merger.startMessage('m1');
  merger.applyStreamDelta({ index: 0, delta: { type: 'text_delta', text: '我先查一下。' } });
  merger.endCurrentMessage();

  merger.startMessage('m2');
  const filled = merger.applyAssistantSnapshot(
    { message: { id: 'm2' } },
    [{ type: 'text', text: '查询完成，结果正常。' }],
  );
  assert.equal(filled.length, 1);
  assert.equal(filled[0].delta, '查询完成，结果正常。');
  assert.equal(merger.effectiveTextLength, '我先查一下。查询完成，结果正常。'.length);

  // m1 重复快照仍不重复输出
  const dupM1 = merger.applyAssistantSnapshot(
    { message: { id: 'm1' } },
    [{ type: 'text', text: '我先查一下。' }],
  );
  assert.equal(dupM1.length, 0);
});

test('P1-3A 先输出过程正文“开始处理”，随后只有最终 result 时不得丢失最终回复', () => {
  const merger = new ClaudeStreamMerger();
  merger.startMessage('m-proc');
  const d1 = merger.applyStreamDelta({ index: 0, delta: { type: 'text_delta', text: '开始处理' } });
  assert.equal(d1?.delta, '开始处理');
  // 模拟工具或换消息活动后，最终轮没有任何 assistant 文本，仅返回终态 result
  merger.markIntermediateActivity();
  const finalDelta = merger.applyResult({
    type: 'result',
    subtype: 'success',
    is_error: false,
    result: '最终完整结论：已修复全部 3 个问题。',
  });
  assert.equal(finalDelta?.delta, '最终完整结论：已修复全部 3 个问题。');
  assert.equal(finalDelta?.fromResultFallback, true);
  assert.equal(merger.resultFallbackUsed, true);

  // 即使没有显式 markIntermediateActivity，未收到完整终态快照且 result 与过程正文不同也补发
  const merger2 = new ClaudeStreamMerger();
  merger2.startMessage('m-proc-2');
  merger2.applyStreamDelta({ index: 0, delta: { type: 'text_delta', text: '开始处理' } });
  const finalDelta2 = merger2.applyResult({
    type: 'result',
    subtype: 'success',
    is_error: false,
    result: '最终完整结论：完成',
  });
  assert.equal(finalDelta2?.delta, '最终完整结论：完成');
});

test('P1-3B 同一消息包含两个相同文本块时两块均完整保留，不被错误去重', () => {
  const merger = new ClaudeStreamMerger();
  const filled = merger.applyAssistantSnapshot(
    { type: 'assistant', message: { id: 'm-dup-blocks' } },
    [
      { type: 'text', text: 'OK' },
      { type: 'text', text: 'OK' },
    ],
  );
  assert.equal(filled.length, 2);
  assert.deepEqual(filled.map(item => [item.blockIndex, item.delta]), [
    [0, 'OK'],
    [1, 'OK'],
  ]);
  assert.equal(merger.effectiveTextLength, 4);

  // 再次收到同一快照时不重复发射
  const repeat = merger.applyAssistantSnapshot(
    { type: 'assistant', message: { id: 'm-dup-blocks' } },
    [
      { type: 'text', text: 'OK' },
      { type: 'text', text: 'OK' },
    ],
  );
  assert.equal(repeat.length, 0);

  // 流式先发出 index 0 的 "OK"，快照包含 index 0 和 index 1 两个 "OK"：只补发 index 1
  const mergerStream = new ClaudeStreamMerger();
  mergerStream.startMessage('m-stream-dup');
  mergerStream.startBlock(0, 'text');
  mergerStream.applyStreamDelta({ index: 0, delta: { type: 'text_delta', text: 'OK' } });
  const rest = mergerStream.applyAssistantSnapshot(
    { type: 'assistant', message: { id: 'm-stream-dup' } },
    [
      { type: 'text', text: 'OK' },
      { type: 'text', text: 'OK' },
    ],
  );
  assert.equal(rest.length, 1);
  assert.equal(rest[0].blockIndex, 1);
  assert.equal(rest[0].delta, 'OK');
});
