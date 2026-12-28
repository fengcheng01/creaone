import assert from 'node:assert/strict';
import test from 'node:test';
import {
  evaluateExternalCompareTask,
  evaluateExternalProbe,
  evaluateTableReadComplete,
  evaluateTableReadPartialPreserved,
} from '../scripts/computer-use-verify-criteria.mjs';

test('完整表格读取校验全量唯一行 ID、关键单元格与真实跨页', () => {
  const rows15 = Array.from({ length: 15 }, (_, idx) => {
    const n = idx + 1;
    return { id: `row-${n}`, index: idx, values: [String(n).padStart(3, '0'), n === 7 ? '12.50' : n === 15 ? '99.90' : `${n}.10`] };
  });
  const ok = evaluateTableReadComplete({
    ok: true, completeness: 'complete', endReached: true, pagesRead: 3, rowsTotal: 15, approvals: 1, screenshots: 0, rows: rows15,
  }, {
    rowsTotal: 15,
    requirePagination: true,
    approvals: 1,
    screenshots: 0,
    rowIds: rows15.map(row => row.id),
    keyCells: [{ rowId: 'row-1', col: 0, value: '001' }, { rowId: 'row-7', col: 1, value: '12.50' }, { rowId: 'row-15', col: 1, value: '99.90' }],
  });
  assert.equal(ok.ok, true, ok.issues.join('; '));

  // 重复页
  const dup = evaluateTableReadComplete({
    ok: true, completeness: 'complete', endReached: true, pagesRead: 2, rowsTotal: 15, approvals: 1, screenshots: 0,
    rows: [...rows15, rows15[0]],
  }, { rowsTotal: 15, requirePagination: true, rowIds: rows15.map(row => row.id) });
  assert.equal(dup.ok, false);
  assert.ok(dup.issues.some(item => item.includes('重复行')));

  // 缺末行
  const missingLast = evaluateTableReadComplete({
    ok: true, completeness: 'complete', endReached: true, pagesRead: 2, rowsTotal: 14, approvals: 1, screenshots: 0,
    rows: rows15.slice(0, 14),
  }, { rowsTotal: 15, requirePagination: true, rowIds: rows15.map(row => row.id) });
  assert.equal(missingLast.ok, false);
  assert.ok(missingLast.issues.some(item => item.includes('row-15')));

  // 5 行单页完整
  const rows5 = rows15.slice(0, 5);
  const ok5 = evaluateTableReadComplete({
    ok: true, completeness: 'complete', endReached: true, pagesRead: 1, rowsTotal: 5, approvals: 1, screenshots: 0, rows: rows5,
  }, { rowsTotal: 5, requirePagination: false, rowIds: rows5.map(row => row.id) });
  assert.equal(ok5.ok, true);
});

test('受限 partial 保留必须明确标记 partial 与原因，不能冒充完整跨页通过', () => {
  const rows5 = Array.from({ length: 5 }, (_, idx) => ({ id: `r-${idx}`, index: idx, values: [String(idx)] }));
  const partialOk = evaluateTableReadPartialPreserved({
    ok: true, completeness: 'partial', truncatedReason: 'pagination_unavailable', rowsTotal: 5, rows: rows5,
  }, 5);
  assert.equal(partialOk.ok, true);
  assert.equal(partialOk.category, 'partial_preserved');

  const completeRejectsPartial = evaluateTableReadComplete({
    ok: true, completeness: 'partial', endReached: false, pagesRead: 1, rowsTotal: 15, rows: rows5,
  }, { rowsTotal: 15, requirePagination: true });
  assert.equal(completeRejectsPartial.ok, false);

  const missingReason = evaluateTableReadPartialPreserved({
    ok: true, completeness: 'partial', truncatedReason: '', rowsTotal: 5, rows: rows5,
  }, 5);
  assert.equal(missingReason.ok, false);

  // F06 反例 1：真机 1 页 1 行 complete 不得对 15 行预期判为通过
  const singleRowComplete = evaluateTableReadComplete({
    ok: true, completeness: 'complete', endReached: true, pagesRead: 1, rowsTotal: 1, approvals: 1, screenshots: 0,
    rows: [['001', '1.10', '条目1']],
  }, {
    rowsTotal: 15,
    expectedTotal: 15,
    requirePagination: true,
    approvals: 1,
    screenshots: 0,
    primaryKeyCol: 0,
    primaryKeys: Array.from({ length: 15 }, (_, idx) => String(idx + 1).padStart(3, '0')),
    rowIds: Array.from({ length: 15 }, (_, idx) => `row-${idx + 1}`),
  });
  assert.equal(singleRowComplete.ok, false);

  // F06 反例 2：rows 为空但虚报 rowsTotal=15 的 partial 不得判为保留通过
  const emptyRowsPartial = evaluateTableReadPartialPreserved({
    ok: true, completeness: 'partial', truncatedReason: 'pagination_unavailable', rowsTotal: 15, rows: [],
    approvals: 1, screenshots: 0,
  }, 5, { primaryKeyCol: 0, approvals: 1, screenshots: 0 });
  assert.equal(emptyRowsPartial.ok, false);

  // G06 反例集合：5 个空数组、5 行全空字符串、重复主键、未知编号、缺失金额列全部拒绝；合法 5 行通过
  const expectedKeys = Array.from({ length: 15 }, (_, idx) => String(idx + 1).padStart(3, '0'));
  const partialOpts = { primaryKeyCol: 0, primaryKeys: expectedKeys, requiredNonEmptyCols: [0, 1], approvals: 1, screenshots: 0 };
  const basePartial = rows => ({
    ok: true, completeness: 'partial', truncatedReason: 'pagination_unavailable', approvals: 1, screenshots: 0, rows,
  });

  assert.equal(evaluateTableReadPartialPreserved(basePartial([[], [], [], [], []]), 5, partialOpts).ok, false);
  assert.equal(evaluateTableReadPartialPreserved(basePartial(Array.from({ length: 5 }, () => ['', '', ''])), 5, partialOpts).ok, false);
  assert.equal(evaluateTableReadPartialPreserved(basePartial(Array.from({ length: 5 }, () => ['001', '1.10', '条目1'])), 5, partialOpts).ok, false);
  assert.equal(evaluateTableReadPartialPreserved(basePartial(Array.from({ length: 5 }, (_, idx) => [`n${idx}`, '1.10', '未知'])), 5, partialOpts).ok, false);
  assert.equal(evaluateTableReadPartialPreserved(basePartial(Array.from({ length: 5 }, (_, idx) => [String(idx + 1).padStart(3, '0'), '', '缺金额'])), 5, partialOpts).ok, false);

  const validPartialRows = Array.from({ length: 5 }, (_, idx) => [String(idx + 1).padStart(3, '0'), `${idx + 1}.10`, `条目${idx + 1}`]);
  assert.equal(evaluateTableReadPartialPreserved(basePartial(validPartialRows), 5, partialOpts).ok, true);

  // H06：15 行夹具清空 002 金额时，完整读取与部分读取必须一致判为失败；仅 007 备注为空时仍通过。
  const rows15 = expectedKeys.map((key, idx) => [
    key,
    idx === 6 ? '12.50' : idx === 14 ? '99.90' : `${idx + 1}.10`,
    idx === 6 ? '' : `条目${idx + 1}`,
  ]);
  const fullOpts = {
    ...partialOpts,
    rowsTotal: 15,
    expectedTotal: 15,
    requirePagination: true,
    rowIds: expectedKeys.map((_, idx) => `row-${idx + 1}`),
    keyCells: [
      { rowId: 'row-1', matchCol: 0, matchValue: '001', col: 0, value: '001' },
      { rowId: 'row-7', matchCol: 0, matchValue: '007', col: 1, value: '12.50' },
      { rowId: 'row-15', matchCol: 0, matchValue: '015', col: 1, value: '99.90' },
    ],
  };
  const baseComplete = rows => ({
    ok: true, completeness: 'complete', endReached: true, pagesRead: 3, rowsTotal: 15, expectedTotal: 15, approvals: 1, screenshots: 0, rows,
  });
  assert.equal(evaluateTableReadComplete(baseComplete(rows15), fullOpts).ok, true);

  const missingAmountRows = rows15.map((row, idx) => (idx === 1 ? [row[0], '', row[2]] : row));
  assert.equal(evaluateTableReadPartialPreserved(basePartial(missingAmountRows.slice(0, 5)), 5, partialOpts).ok, false);
  assert.equal(evaluateTableReadComplete(baseComplete(missingAmountRows), fullOpts).ok, false);
});

test('外部探测区分仅列举窗口与实际读取字段；对照任务强制要求 turn.completed', () => {
  const listOnly = evaluateExternalProbe({
    completed: true,
    desktopToolCalls: 1,
    toolNames: ['desktop_list_targets'],
    assistantText: '姓名、部门、项目、预算、负责人、备注',
    expectedFields: ['姓名', '部门'],
  });
  assert.equal(listOnly.channelConnected, true);
  assert.equal(listOnly.ok, false);

  const observed = evaluateExternalProbe({
    completed: true,
    desktopToolCalls: 2,
    toolNames: ['desktop_list_targets', 'desktop_observe'],
    assistantText: '可见字段：姓名、部门、项目、预算、负责人、备注',
    expectedFields: ['姓名', '部门', '项目', '预算', '负责人', '备注'],
  });
  assert.equal(observed.ok, true);

  const expectedValues = { 姓名: '张三', 部门: '研发部' };
  const abortedAfterSave = evaluateExternalCompareTask({
    completed: false,
    beforeState: { saveCount: 0, fields: { 姓名: '', 部门: '' } },
    afterState: { saveCount: 1, fields: { 姓名: '张三', 部门: '研发部' } },
    expectedValues,
    desktopKind: 'simulated',
  });
  assert.equal(abortedAfterSave.fieldsMatched, true);
  assert.equal(abortedAfterSave.saveDelta, 1);
  assert.equal(abortedAfterSave.correct, false, '保存后轮次中止不得判为通过');

  const realRequiredGotSim = evaluateExternalCompareTask({
    completed: true,
    beforeState: { saveCount: 0, fields: { 姓名: '', 部门: '' } },
    afterState: { saveCount: 1, fields: { 姓名: '张三', 部门: '研发部' } },
    expectedValues,
    desktopKind: 'simulated (fallback)',
    requireRealDesktop: true,
  });
  assert.equal(realRequiredGotSim.correct, false, '要求真机时模拟结果不得计为真机通过');
});
