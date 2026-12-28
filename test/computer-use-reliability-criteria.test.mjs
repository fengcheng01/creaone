import assert from 'node:assert/strict';
import test from 'node:test';
import {
  EXPECTED_15_ROWS,
  assembleTaskResult,
  evaluateEdgeNavigation,
  evaluatePagedTableRead,
} from '../scripts/computer-use-reliability-criteria.mjs';

test('故障注入：metrics.completed=true 但业务断言失败时，assembleTaskResult 不得被覆盖为成功', () => {
  const result = assembleTaskResult(
    { task: '1-读取公开测试页(Edge)', round: 1 },
    { completed: true, wallMs: 1200, modelRequests: 5, toolCalls: 4, failures: 0, approvals: 1, screenshots: 0, tokens: 1000 },
    { passed: false, status: 'failed', reasons: ['页面正文缺少轮次校验串'] },
  );
  assert.equal(result.completed, false, '业务断言失败时最终 completed 必须为 false');
  assert.equal(result.status, 'failed');
  assert.deepEqual(result.failureDetails, ['页面正文缺少轮次校验串']);
  assert.equal(result.wallMs, 1200);
});

test('Edge 导航严格断言：仅动作返回与读到旧页面内容必须判失败，目标标题与正文全匹配才通过', () => {
  // 假阳性场景 1：动作成功且读到旧页面非空正文，但标题仍是起始页且缺少 R1 校验串
  const stalePage = evaluateEdgeNavigation({
    round: 1,
    titleBefore: 'Edge 隔离起始页 - 个人 - Microsoft Edge',
    titleAfter: 'Edge 隔离起始页 - 个人 - Microsoft Edge',
    readText: '等待语义地址栏导航 001 12.50 重复',
    hadPreconditionFailed: false,
    sawBrowserTool: false,
    actState: 'verified',
  });
  assert.equal(stalePage.passed, false);
  assert.ok(stalePage.reasons.some(r => r.includes('未包含目标标题')));
  assert.ok(stalePage.reasons.some(r => r.includes('轮次校验串')));

  // 假阳性场景 2：导航前已停留在同一标题，无法证明真实跳转
  const noTransition = evaluateEdgeNavigation({
    round: 2,
    titleBefore: 'CreaOne 合成公开测试页 R2 - Microsoft Edge',
    titleAfter: 'CreaOne 合成公开测试页 R2 - Microsoft Edge',
    readText: '合成公开测试页标题 R2\n合成公开正文校验串-ROUND-2\n001 12.50 重复',
    hadPreconditionFailed: false,
    sawBrowserTool: false,
    actState: 'verified',
  });
  assert.equal(noTransition.passed, false);
  assert.ok(noTransition.reasons.some(r => r.includes('导航前窗口标题已包含目标标题')));

  // 正向场景：标题切换且正文完整匹配
  const valid = evaluateEdgeNavigation({
    round: 2,
    titleBefore: 'CreaOne 合成公开测试页 R1 - Microsoft Edge',
    titleAfter: 'CreaOne 合成公开测试页 R2 - Microsoft Edge',
    readText: '合成公开测试页标题 R2\n合成公开正文校验串-ROUND-2\n编号\n金额\n备注\n001\n12.50\n重复',
    hadPreconditionFailed: false,
    sawBrowserTool: false,
    actState: 'verified',
  });
  assert.equal(valid.passed, true);
  assert.equal(valid.status, 'passed');
});

test('跨页表格严格断言：3 行截断、顺序错乱、重复值丢失或不支持分页均不得误判为完整通过', () => {
  const fullRows = EXPECTED_15_ROWS.map(cells => ({ cells }));

  // 1. 仅 3 行 + partial 必须失败
  const truncated = evaluatePagedTableRead({
    readResult: {
      rows: fullRows.slice(0, 3),
      rowsTotal: 3,
      pagesRead: 1,
      completeness: 'partial',
      truncatedReason: 'pagination_unavailable',
    },
    requireComplete: false,
  });
  assert.equal(truncated.passed, false);
  assert.equal(truncated.status, 'failed');

  // 2. 顺序错乱（交换第 14 和第 15 行）必须失败
  const swapped = [...fullRows];
  [swapped[13], swapped[14]] = [swapped[14], swapped[13]];
  const wrongOrder = evaluatePagedTableRead({
    readResult: { rows: swapped, rowsTotal: 15, pagesRead: 3, completeness: 'complete', truncatedReason: null },
    requireComplete: true,
  });
  assert.equal(wrongOrder.passed, false);
  assert.ok(wrongOrder.reasons.some(r => r.includes('第 14 行内容或顺序不符')));

  // 3. 重复值被误去重（只剩 14 行）必须失败
  const deduped = fullRows.filter((_, idx) => idx !== 2);
  const missingDup = evaluatePagedTableRead({
    readResult: { rows: deduped, rowsTotal: 14, pagesRead: 2, completeness: 'complete', truncatedReason: null },
    requireComplete: true,
  });
  assert.equal(missingDup.passed, false);

  // 4. 15 行齐全但 completeness=partial(pagination_unavailable)：
  //    requireComplete=true 时判失败；requireComplete=false 时如实标记 status='partial'
  const partialStrict = evaluatePagedTableRead({
    readResult: { rows: fullRows, rowsTotal: 15, pagesRead: 1, completeness: 'partial', truncatedReason: 'pagination_unavailable' },
    requireComplete: true,
  });
  assert.equal(partialStrict.passed, false);
  assert.equal(partialStrict.status, 'failed');

  const partialHonest = evaluatePagedTableRead({
    readResult: { rows: fullRows, rowsTotal: 15, pagesRead: 1, completeness: 'partial', truncatedReason: 'pagination_unavailable' },
    requireComplete: false,
  });
  assert.equal(partialHonest.passed, true);
  assert.equal(partialHonest.status, 'partial');

  // 5. 15 行完整 + complete 判为完整通过（兼容 desktop_read 真实二维数组行结构）
  const complete = evaluatePagedTableRead({
    readResult: { rows: EXPECTED_15_ROWS, rowsTotal: 15, pagesRead: 3, completeness: 'complete', truncatedReason: null },
    requireComplete: true,
  });
  assert.equal(complete.passed, true);
  assert.equal(complete.status, 'complete');
  assert.equal(complete.extra.dupCount, 3);

  // 6. 15 行齐全但 partial(repeated_page)：requireComplete=true 判失败，requireComplete=false 如实标 partial
  const repeatedStrict = evaluatePagedTableRead({
    readResult: { rows: EXPECTED_15_ROWS, rowsTotal: 15, pagesRead: 1, completeness: 'partial', truncatedReason: 'repeated_page' },
    requireComplete: true,
  });
  assert.equal(repeatedStrict.passed, false);
  assert.equal(repeatedStrict.status, 'failed');

  const repeatedHonest = evaluatePagedTableRead({
    readResult: { rows: EXPECTED_15_ROWS, rowsTotal: 15, pagesRead: 1, completeness: 'partial', truncatedReason: 'repeated_page' },
    requireComplete: false,
  });
  assert.equal(repeatedHonest.passed, true);
  assert.equal(repeatedHonest.status, 'partial');
});
