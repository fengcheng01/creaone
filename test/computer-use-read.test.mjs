import assert from 'node:assert/strict';
import test from 'node:test';
import { mergeReadPage, newReadState, readCompleteness } from '../src/integrations/computer-use/reader.ts';

const limits = { maxRows: 2000, maxPages: 50 };
const at = '2026-12-26T00:00:00.000Z';
const row = (index, values, id = null) => ({ id, index, values });

function page(rows, extra = {}) {
  return {
    capturedAt: at, dataVersion: 'v1', headers: ['编号', '金额', '备注'], rows,
    visibleRange: { start: rows[0]?.index ?? 0, end: (rows.at(-1)?.index ?? -1) + 1 },
    expectedTotal: null, endReached: null, pageKey: null, completeness: 'complete', truncatedReason: null, redactions: [],
    ...extra,
  };
}

test('表格直读保留前导零、小数精度、空值与本地化格式，不转换数值类型', () => {
  const state = mergeReadPage(newReadState('table'), page([
    row(0, ['007', '12.50', '']), row(1, ['1,234.00', '0', '备注']), row(2, ['', '3.10', '重复']),
  ], { expectedTotal: 3, endReached: true }), limits);
  assert.deepEqual(state.rows, [['007', '12.50', ''], ['1,234.00', '0', '备注'], ['', '3.10', '重复']]);
  assert.deepEqual(readCompleteness(state), { completeness: 'complete', truncatedReason: undefined });
});

test('跨页只按可靠身份去重：内容相同的合法多条记录不会按值合并', () => {
  const first = mergeReadPage(newReadState('table'), page([
    row(0, ['008', '3.10', '重复'], 'r2'), row(1, ['009', '3.10', '重复'], 'r3'),
  ], { pageKey: 'p0' }), limits);
  const second = mergeReadPage(first, page([
    row(1, ['009', '3.10', '重复'], 'r3'), row(2, ['010', '3.10', '重复'], 'r4'),
  ], { pageKey: 'p1' }), limits);
  assert.equal(second.rows.length, 3, '重叠的一行按行标识去重');
  assert.equal(second.deduped, true);
  assert.deepEqual(second.rows.map(item => item[0]), ['008', '009', '010'], '值相同的不同记录全部保留');
});

test('没有可靠身份的行如实标记歧义：跨页只去掉首尾重叠的可见窗口，不按值合并也不虚构缺失行', () => {
  // 没有行号、行标识与可见范围：辅助功能只给当前可访问条目时的真实形状。
  const loose = (values, extra = {}) => page(values.map(value => row(null, [value])), {
    headers: null, pageKey: null, visibleRange: null, ...extra,
  });
  const first = mergeReadPage(newReadState('list'), loose(['A', 'A']), limits);
  assert.equal(first.rows.length, 2);
  assert.equal(first.ambiguousIdentity, true);
  assert.equal(first.deduped, false);
  assert.equal(readCompleteness(first).completeness, 'unknown', '总数与末尾都未知时不能声明完整');

  // 滚动翻页后可见窗口只平移了一行：重叠的一行去掉，新出现的一行追加。
  const second = mergeReadPage(first, loose(['A', 'B']), limits);
  assert.deepEqual(second.rows, [['A'], ['A'], ['B']]);
  assert.equal(second.deduped, true);
  assert.deepEqual(readCompleteness(second), { completeness: 'unknown', truncatedReason: 'ambiguous_identity' },
    '跨页行没有可靠身份：重叠只是推断，不能证明每行都准确');

  // 与已合并行不重叠的相同记录原样保留，不按值合并。
  const fresh = mergeReadPage(first, loose(['C', 'C']), limits);
  assert.deepEqual(fresh.rows, [['A'], ['A'], ['C'], ['C']]);

  // 翻页后没有任何新行、helper 也没确认末尾：再翻也不会有新内容。
  const stuck = mergeReadPage(second, loose(['B']), limits);
  assert.equal(stuck.stopped, 'repeated_page');
  assert.deepEqual(stuck.rows, [['A'], ['A'], ['B']], '停止时已合并的行保留');

  // 再次读到同一页，但滚动步骤已确认翻不动：这是正常收尾，不是重复页。
  const done = mergeReadPage(second, loose(['B'], { endReached: true }), limits);
  assert.equal(done.stopped, undefined);
  assert.equal(done.endReached, true);
  assert.deepEqual(done.rows, [['A'], ['A'], ['B']]);
  assert.deepEqual(readCompleteness(done), { completeness: 'unknown', truncatedReason: 'ambiguous_identity' });
});

test('complete 需要总量与末尾同时有依据：只确认末尾或只给出总量都是 unknown，行数对不上是 partial', () => {
  const endOnly = mergeReadPage(newReadState('table'), page([row(0, ['a'])], { endReached: true }), limits);
  assert.deepEqual(readCompleteness(endOnly), { completeness: 'unknown', truncatedReason: undefined },
    '虚拟化列表翻到底也拿不到总量');

  const totalOnly = mergeReadPage(newReadState('tree'), page([row(null, ['a'])], { expectedTotal: 1 }), limits);
  assert.deepEqual(readCompleteness(totalOnly), { completeness: 'unknown', truncatedReason: undefined },
    '总量已知但末尾未确认');

  const both = mergeReadPage(newReadState('table'), page([row(null, ['a'])], { expectedTotal: 1, endReached: true }), limits);
  assert.deepEqual(readCompleteness(both), { completeness: 'complete', truncatedReason: undefined });

  const extra = mergeReadPage(newReadState('list'), page([row(null, ['a']), row(null, ['b'])], { expectedTotal: 1, endReached: true }), limits);
  assert.deepEqual(readCompleteness(extra), { completeness: 'partial', truncatedReason: 'page_mismatch' });
});

test('表头变化、数据版本变化、重复页、顺序变化与范围回退都停止合并并注明原因', () => {
  const first = mergeReadPage(newReadState('table'), page([row(0, ['a'])], { pageKey: 'p0' }), limits);
  assert.equal(mergeReadPage(first, page([row(1, ['b'])], { headers: ['X'], pageKey: 'p1' }), limits).stopped, 'header_changed');
  assert.equal(mergeReadPage(first, page([row(1, ['b'])], { dataVersion: 'v2', pageKey: 'p1' }), limits).stopped, 'page_mismatch');
  assert.equal(mergeReadPage(first, page([row(0, ['a'])], { pageKey: 'p0' }), limits).stopped, 'repeated_page');
  assert.equal(mergeReadPage(first, page([row(0, ['changed'])], { pageKey: 'p1' }), limits).stopped, 'order_changed');
  const ranged = mergeReadPage(first, page([row(10, ['a'])], {
    pageKey: 'p1', visibleRange: { start: 10, end: 20 },
  }), limits);
  assert.equal(mergeReadPage(ranged, page([row(5, ['b'])], { pageKey: 'p2', visibleRange: { start: 0, end: 5 } }), limits).stopped, 'page_mismatch');
});

test('分页未结束、行数与页数预算用尽时只能声明部分，并保留已合并的行', () => {
  const partial = mergeReadPage(newReadState('table'), page([row(0, ['a'])], { endReached: false }), limits);
  assert.deepEqual(readCompleteness(partial), { completeness: 'partial', truncatedReason: 'page_budget' });

  const budget = mergeReadPage(newReadState('table'), page([row(0, ['a']), row(1, ['b'])]), { maxRows: 1, maxPages: 50 });
  assert.equal(budget.stopped, 'row_budget');
  assert.equal(budget.rows.length, 2, '预算用尽时已读到的行保留');

  const paged = mergeReadPage(newReadState('table'), page([row(0, ['a'])], { pageKey: 'p0' }), { maxRows: 2000, maxPages: 1 });
  assert.equal(paged.stopped, 'page_budget');

  const missing = mergeReadPage(newReadState('table'), page([row(0, ['a'])], { expectedTotal: 5, endReached: true }), limits);
  assert.deepEqual(readCompleteness(missing), { completeness: 'partial', truncatedReason: 'unsupported_virtualized' });
});
