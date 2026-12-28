/**
 * CreaOne Computer Use 专项验收严格判定纯函数模块：
 * - 统一组装任务结果，禁止外部指标字段覆盖最终 completed / status 判定；
 * - 严格校验证实浏览器导航后的目标标题与正文特征（拒绝仅凭动作发出或长度 > 0 误判成功）；
 * - 严格校验 15 行合成表格全部行内容、顺序、重复值、小数精度、空值与末行，区分 complete 与 partial。
 */

/** 15 行合成明细的标准期望数据（与 WinForms DataGridView / ListView 完全一致）。 */
export const EXPECTED_15_ROWS = Array.from({ length: 15 }, (_, idx) => {
  const i = idx + 1;
  const id = String(i).padStart(3, '0');
  const amount = i === 7 ? '12.50' : i === 15 ? '99.90' : '3.10';
  const note = i === 1 ? '' : i <= 4 ? '重复' : `合成行${id}`;
  return [id, amount, note];
});

/**
 * 组装任务结果：先展开运行指标 metrics，最后显式写入业务判定字段，
 * 彻底杜绝 ...metrics 覆盖 completed / status。
 */
export function assembleTaskResult(base, metrics, verdict) {
  const passed = Boolean(metrics?.completed && verdict?.passed);
  const reasons = [];
  if (!metrics?.completed) {
    reasons.push(metrics?.errorText ? `运行未完成：${metrics.errorText}` : '运行未完成');
  }
  if (Array.isArray(verdict?.reasons) && verdict.reasons.length > 0) {
    reasons.push(...verdict.reasons);
  }
  const status = !passed
    ? 'failed'
    : (verdict?.status ?? 'passed');
  return {
    ...base,
    ...metrics,
    ...(verdict?.extra ?? {}),
    completed: passed,
    status,
    ...(reasons.length > 0 ? { failureDetails: reasons } : {}),
  };
}

/**
 * 严格校验本机 Edge 语义导航结果：
 * 不仅要求动作已发出、无 precondition_failed、未误用 browser_*，
 * 还要求导航前后标题确实切换至目标轮次标题，且正文包含该轮次唯一标题、唯一校验串与表格特征。
 */
export function evaluateEdgeNavigation({
  round,
  titleBefore,
  titleAfter,
  readText,
  hadPreconditionFailed,
  sawBrowserTool,
  actState,
}) {
  const reasons = [];
  const expectedTitle = `CreaOne 合成公开测试页 R${round}`;
  const expectedHeading = `合成公开测试页标题 R${round}`;
  const expectedMarker = `合成公开正文校验串-ROUND-${round}`;

  if (actState !== 'verified' && actState !== 'dispatched') {
    reasons.push(`地址栏动作未执行（state=${actState ?? 'none'}）`);
  }
  if (hadPreconditionFailed) {
    reasons.push('出现 precondition_failed');
  }
  if (sawBrowserTool) {
    reasons.push('误调用了工作浏览器 browser_* 工具');
  }
  if (String(titleBefore ?? '').includes(expectedTitle)) {
    reasons.push(`导航前窗口标题已包含目标标题「${expectedTitle}」，无法证明本次发生了真实跳转`);
  }
  if (!String(titleAfter ?? '').includes(expectedTitle)) {
    reasons.push(`导航后窗口标题「${titleAfter ?? ''}」未包含目标标题「${expectedTitle}」`);
  }
  const text = String(readText ?? '');
  if (!text.includes(expectedHeading)) {
    reasons.push(`页面正文缺少目标标题「${expectedHeading}」`);
  }
  if (!text.includes(expectedMarker)) {
    reasons.push(`页面正文缺少轮次校验串「${expectedMarker}」`);
  }
  for (const token of ['001', '12.50', '重复']) {
    if (!text.includes(token)) {
      reasons.push(`页面正文缺少表格校验项「${token}」`);
    }
  }
  return {
    passed: reasons.length === 0,
    status: reasons.length === 0 ? 'passed' : 'failed',
    reasons,
    extra: {
      hadPreconditionFailed: Boolean(hadPreconditionFailed),
      sawBrowserTool: Boolean(sawBrowserTool),
      actState: actState ?? null,
      titleBefore: titleBefore ?? '',
      titleAfter: titleAfter ?? '',
      expectedTitle,
      readLen: text.length,
    },
  };
}

/** 归一化表格/列表单行单元格为 3 列字符串数组（兼容 desktop_read 真实二维数组格式以及 { cells } / { text } 对象）。 */
function normalizeRowCells(row) {
  if (Array.isArray(row)) {
    return row.map(cell => (cell === null || cell === undefined ? '' : String(cell).trim()));
  }
  if (Array.isArray(row?.cells)) {
    return row.cells.map(cell => (cell === null || cell === undefined ? '' : String(cell).trim()));
  }
  if (typeof row?.text === 'string') {
    return row.text.split(/\t|\s*\|\s*/u).map(part => part.trim());
  }
  return [];
}

/** 严格校验 15 行合成数据：行数、逐行顺序、前导零、小数精度、空值、3 行重复值与末行内容。 */
export function verifyExpected15Rows(rows) {
  const reasons = [];
  const list = Array.isArray(rows) ? rows : [];
  if (list.length !== EXPECTED_15_ROWS.length) {
    reasons.push(`行数不符：期望 ${EXPECTED_15_ROWS.length} 行，实际 ${list.length} 行`);
  }
  const checkCount = Math.min(list.length, EXPECTED_15_ROWS.length);
  let dupCount = 0;
  for (let idx = 0; idx < checkCount; idx++) {
    const actual = normalizeRowCells(list[idx]);
    const expected = EXPECTED_15_ROWS[idx];
    if (actual.length === 1 && expected.length > 1) {
      // 部分 ListView 无障碍仅暴露首列文本时，明确报错而不是放过列校验。
      reasons.push(`第 ${idx + 1} 行缺少完整列数据：实际仅 1 列（${JSON.stringify(actual)}），期望 ${JSON.stringify(expected)}`);
      break;
    }
    const trimmedActual = actual.slice(0, 3);
    while (trimmedActual.length < 3) trimmedActual.push('');
    if (
      trimmedActual[0] !== expected[0]
      || trimmedActual[1] !== expected[1]
      || trimmedActual[2] !== expected[2]
    ) {
      reasons.push(`第 ${idx + 1} 行内容或顺序不符：期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(trimmedActual)}`);
      if (reasons.length >= 6) break;
    }
    if (trimmedActual[2] === '重复') dupCount += 1;
  }
  if (list.length === EXPECTED_15_ROWS.length && reasons.length === 0 && dupCount !== 3) {
    reasons.push(`重复值数量不符：期望 3 行，实际 ${dupCount} 行`);
  }
  return { ok: reasons.length === 0, rowCount: list.length, dupCount, reasons };
}

/**
 * 严格评估跨页表格/列表读取结果：
 * - 数据必须严格匹配全部 15 行顺序、前导零、小数、空值、3 行重复值与末行 015；
 * - completeness === 'complete' 记为 status: 'complete'；
 * - completeness === 'partial' 且 truncatedReason === 'pagination_unavailable'：
 *   - requireComplete === true 时判为失败（passed: false, status: 'failed'），不得把不支持分页误算为完整跨页通过；
 *   - requireComplete === false 时如实标记 status: 'partial'（passed: true 仅代表诚实降级验收通过，绝不混标为 complete）。
 */
export function evaluatePagedTableRead({ readResult, requireComplete = true }) {
  const rows = readResult?.rows ?? [];
  const rowsTotal = readResult?.rowsTotal ?? rows.length;
  const pagesRead = readResult?.pagesRead ?? 0;
  const completeness = readResult?.completeness ?? '';
  const truncatedReason = readResult?.truncatedReason ?? null;
  const rowCheck = verifyExpected15Rows(rows);
  const reasons = [...rowCheck.reasons];

  if (rowsTotal !== EXPECTED_15_ROWS.length) {
    reasons.push(`rowsTotal 不符：期望 ${EXPECTED_15_ROWS.length}，实际 ${rowsTotal}`);
  }

  let status = 'failed';
  let passed = false;
  if (completeness === 'complete') {
    if (reasons.length === 0) {
      status = 'complete';
      passed = true;
    }
  } else if (
    completeness === 'partial'
    && (truncatedReason === 'pagination_unavailable' || truncatedReason === 'repeated_page')
  ) {
    if (requireComplete) {
      reasons.push(`目标控件未完成完整跨页（partial + ${truncatedReason}），未满足完整跨页要求`);
      status = 'failed';
      passed = false;
    } else if (reasons.length === 0) {
      status = 'partial';
      passed = true;
    }
  } else {
    reasons.push(`完整性状态不符合预期：completeness=${completeness || 'empty'}, truncatedReason=${truncatedReason ?? 'null'}`);
  }

  return {
    passed,
    status,
    reasons,
    extra: {
      rowsTotal,
      rowsReturned: rows.length,
      dupCount: rowCheck.dupCount,
      pagesRead,
      completeness,
      truncatedReason,
      requireComplete,
    },
  };
}
