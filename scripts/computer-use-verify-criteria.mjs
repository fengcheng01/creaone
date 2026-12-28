/**
 * 电脑操作验收判定纯函数：将完整读取、受限保留、外部通道连通与最终业务正确性拆开核对。
 * 供 scripts/verify-computer-use-adaptive.mjs 与单元测试共用。
 */

/**
 * 共享逐行数据质量校验（H06）：完整读取与部分读取使用同一套规则核对空行、必填列非空、主键唯一性与预期集合归属。
 * 备注列等允许为空的列不传入 requiredNonEmptyCols。
 */
function validateTableRowsQuality(rows, options = {}) {
  const issues = [];
  const primaryKeyCol = options?.primaryKeyCol;
  const expectedKeysList = Array.isArray(options?.primaryKeys)
    ? options.primaryKeys
    : Array.isArray(options?.expectedPrimaryKeys)
      ? options.expectedPrimaryKeys
      : null;
  const expectedKeySet = expectedKeysList ? new Set(expectedKeysList) : null;
  const requiredCols = Array.isArray(options?.requiredNonEmptyCols) ? options.requiredNonEmptyCols : [];
  const validRows = new Set();
  const duplicateKeys = [];
  const unknownKeys = [];
  let emptyOrMissingKeyCount = 0;
  let emptyRowCount = 0;
  let missingCellRowCount = 0;

  for (let idx = 0; idx < rows.length; idx += 1) {
    const row = rows[idx];
    if (!row || (typeof row !== 'object' && !Array.isArray(row))) {
      emptyRowCount += 1;
      continue;
    }
    const values = Array.isArray(row) ? row : row.values;
    const cells = Array.isArray(values) ? values : [];
    const hasNonEmptyCell = cells.some(cell => typeof cell === 'string' && cell.trim().length > 0);
    if (requiredCols.length > 0) {
      const missingRequired = requiredCols.some(col => typeof cells[col] !== 'string' || !cells[col].trim());
      if (missingRequired) {
        missingCellRowCount += 1;
        continue;
      }
    }
    if (primaryKeyCol !== undefined) {
      const rawKey = cells[primaryKeyCol];
      const key = typeof rawKey === 'string' ? rawKey.trim() : '';
      if (!key) {
        emptyOrMissingKeyCount += 1;
        continue;
      }
      if (expectedKeySet && !expectedKeySet.has(key)) {
        unknownKeys.push(key);
        continue;
      }
      const identity = `pk:${key}`;
      if (validRows.has(identity)) {
        duplicateKeys.push(key);
        continue;
      }
      validRows.add(identity);
    } else if (typeof row?.id === 'string' && row.id.trim()) {
      if (!hasNonEmptyCell && cells.length === 0) {
        emptyRowCount += 1;
        continue;
      }
      validRows.add(`id:${row.id.trim()}`);
    } else {
      if (!hasNonEmptyCell) {
        emptyRowCount += 1;
        continue;
      }
      validRows.add(`cells:${JSON.stringify(cells.map(cell => typeof cell === 'string' ? cell.trim() : cell))}`);
    }
  }
  if (emptyOrMissingKeyCount > 0) {
    issues.push(`存在 ${emptyOrMissingKeyCount} 行缺少或空白业务主键`);
  }
  if (emptyRowCount > 0) {
    issues.push(`存在 ${emptyRowCount} 行空数据`);
  }
  if (missingCellRowCount > 0) {
    issues.push(`存在 ${missingCellRowCount} 行缺少必需单元格内容`);
  }
  if (unknownKeys.length > 0) {
    issues.push(`存在不属于预期集合的业务主键（${unknownKeys.length} 条）：${unknownKeys.slice(0, 5).join(', ')}`);
  }
  if (duplicateKeys.length > 0) {
    issues.push(`存在重复业务主键：${duplicateKeys.slice(0, 5).join(', ')}`);
  }
  return { validCount: validRows.size, issues };
}

/** 校验表格是否完成全量跨页读取（唯一行 ID、逐行必填列、关键单元格、结束依据与真实翻页）。 */
export function evaluateTableReadComplete(readResult, expected) {
  const issues = [];
  if (!readResult?.ok) issues.push('读取工具未成功');
  if (readResult?.completeness !== 'complete') {
    issues.push(`completeness=${readResult?.completeness ?? 'missing'}，未达到 complete`);
  }
  if (readResult?.endReached !== true) {
    issues.push(`endReached=${String(readResult?.endReached)}，未确认到达末尾`);
  }
  if (expected?.requirePagination && !(Number(readResult?.pagesRead) > 1)) {
    issues.push(`pagesRead=${readResult?.pagesRead ?? 0}，未执行真实跨页翻页`);
  }
  if (expected?.approvals !== undefined && readResult?.approvals !== expected.approvals) {
    issues.push(`审批次数=${readResult?.approvals ?? 0}，预期 ${expected.approvals}`);
  }
  if (expected?.screenshots !== undefined && readResult?.screenshots !== expected.screenshots) {
    issues.push(`截图次数=${readResult?.screenshots ?? 0}，预期 ${expected.screenshots}`);
  }

  const rows = Array.isArray(readResult?.rows) ? readResult.rows : [];
  const hasRowObjects = rows.some(row => row && typeof row === 'object' && !Array.isArray(row));
  const rowValuesOf = row => Array.isArray(row) ? row : row?.values;
  // 先执行与部分读取共享的逐行必填列与空行质量校验。
  const rowQuality = validateTableRowsQuality(rows, {
    requiredNonEmptyCols: expected?.requiredNonEmptyCols,
    primaryKeyCol: hasRowObjects ? undefined : expected?.primaryKeyCol,
    primaryKeys: hasRowObjects ? undefined : expected?.primaryKeys,
  });
  issues.push(...rowQuality.issues);
  const seenIds = new Set();
  const duplicateIds = [];
  if (hasRowObjects) {
    for (const row of rows) {
      const id = row?.id;
      if (typeof id === 'string' && id) {
        if (seenIds.has(id)) duplicateIds.push(id);
        seenIds.add(id);
      }
    }
    if (duplicateIds.length) {
      issues.push(`存在重复行 ID：${duplicateIds.slice(0, 5).join(', ')}`);
    }
  } else if (readResult?.ambiguousIdentity === true) {
    issues.push('跨页行身份存在歧义（ambiguousIdentity=true）');
  }

  const expectedIds = Array.isArray(expected?.rowIds) ? expected.rowIds : null;
  if (expectedIds) {
    if (hasRowObjects) {
      const missing = expectedIds.filter(id => !seenIds.has(id));
      if (missing.length) {
        issues.push(`缺少预期行 ID（${missing.length} 条）：${missing.slice(0, 5).join(', ')}`);
      }
      if (seenIds.size !== expectedIds.length) {
        issues.push(`唯一行 ID 数量=${seenIds.size}，预期 ${expectedIds.length}`);
      }
    } else if (expected?.primaryKeyCol !== undefined) {
      // DesktopReadResult.rows 为 string[][]：当上游未透传对象 ID 时，按业务主键列校验唯一性与完整性。
      const col = expected.primaryKeyCol;
      const expectedKeys = Array.isArray(expected.primaryKeys) ? expected.primaryKeys : expectedIds;
      const seenKeys = new Set();
      for (const row of rows) {
        const key = rowValuesOf(row)?.[col];
        if (typeof key === 'string' && key.trim()) {
          seenKeys.add(key.trim());
        }
      }
      const missingKeys = expectedKeys.filter(key => !seenKeys.has(key));
      if (missingKeys.length) issues.push(`缺少预期行主键（${missingKeys.length} 条）：${missingKeys.slice(0, 5).join(', ')}`);
      if (seenKeys.size !== expectedKeys.length) issues.push(`唯一行数量=${seenKeys.size}，预期 ${expectedKeys.length}`);
    } else {
      issues.push('缺少行 ID 或业务主键列校验配置');
    }
  }
  if (expected?.rowsTotal !== undefined && readResult?.rowsTotal !== expected.rowsTotal) {
    issues.push(`rowsTotal=${readResult?.rowsTotal ?? 0}，预期 ${expected.rowsTotal}`);
  }
  if (expected?.expectedTotal !== undefined && readResult?.expectedTotal !== expected.expectedTotal) {
    issues.push(`expectedTotal=${readResult?.expectedTotal ?? 0}，预期 ${expected.expectedTotal}`);
  }

  const keyCells = Array.isArray(expected?.keyCells) ? expected.keyCells : [];
  for (const check of keyCells) {
    const row = hasRowObjects
      ? rows.find(item => item?.id === check.rowId)
      : check.rowIndex !== undefined
        ? rows[check.rowIndex]
        : rows.find(item => rowValuesOf(item)?.[check.matchCol ?? 0] === check.matchValue);
    if (!row) {
      issues.push(`关键单元格校验失败：未找到行 ${check.rowId ?? check.matchValue ?? check.rowIndex}`);
      continue;
    }
    const actual = rowValuesOf(row)?.[check.col];
    if (actual !== check.value) {
      issues.push(`关键单元格 ${check.rowId ?? check.matchValue ?? check.rowIndex}[${check.col}]=${JSON.stringify(actual)}，预期 ${JSON.stringify(check.value)}`);
    }
  }

  return {
    category: 'complete_read',
    ok: issues.length === 0,
    issues,
  };
}

/** 校验受限表格是否保留了已读首屏结果并明确标注 partial 与原因（绝不等同于跨页完整读取通过）。 */
export function evaluateTableReadPartialPreserved(readResult, minRows = 5, options = {}) {
  const issues = [];
  if (!readResult?.ok) issues.push('读取工具未成功');
  if (readResult?.completeness !== 'partial') {
    issues.push(`completeness=${readResult?.completeness ?? 'missing'}，受限保留需明确标注 partial`);
  }
  if (typeof readResult?.truncatedReason !== 'string' || !readResult.truncatedReason.trim()) {
    issues.push('缺少明确的 truncatedReason 原因');
  }
  if (options?.approvals !== undefined && readResult?.approvals !== options.approvals) {
    issues.push(`审批次数=${readResult?.approvals ?? 0}，预期 ${options.approvals}`);
  }
  if (options?.screenshots !== undefined && readResult?.screenshots !== options.screenshots) {
    issues.push(`截图次数=${readResult?.screenshots ?? 0}，预期 ${options.screenshots}`);
  }
  const rows = Array.isArray(readResult?.rows) ? readResult.rows : [];
  const rowQuality = validateTableRowsQuality(rows, options);
  issues.push(...rowQuality.issues);
  if (rowQuality.validCount < minRows) {
    issues.push(`实际保留合法唯一行数=${rowQuality.validCount}，少于最低要求 ${minRows}`);
  }
  return {
    category: 'partial_preserved',
    ok: issues.length === 0,
    issues,
  };
}

/** 拆分外部 Agent 探测结论：区分「仅列举窗口/通道连通」与「真正读取并核对到预期字段」。 */
export function evaluateExternalProbe({
  completed,
  desktopToolCalls = 0,
  desktopReadToolCalls,
  cuTraceEvents = 0,
  toolNames = [],
  assistantText = '',
  expectedFields = [],
}) {
  const readCalls = desktopReadToolCalls !== undefined
    ? desktopReadToolCalls
    : toolNames.filter(name => /(?:^|__)desktop_(?:observe|read|screenshot)$/u.test(String(name))).length;
  const nonListActivity = readCalls > 0 || (toolNames.length === 0 && cuTraceEvents > 0);
  const channelConnected = Boolean(completed && (desktopToolCalls > 0 || cuTraceEvents > 0));
  const missingFields = expectedFields.filter(field => !String(assistantText ?? '').includes(field));
  const fieldsObserved = expectedFields.length === 0 ? true : missingFields.length === 0;
  const ok = Boolean(completed && nonListActivity && fieldsObserved);

  const issues = [];
  if (!completed) issues.push('轮次未正常完成');
  if (!channelConnected) issues.push('未检测到任何 desktop_* 工具或 trace');
  else if (!nonListActivity) issues.push('仅调用了窗口列举等非读取工具，未读取窗口内容');
  if (!fieldsObserved) issues.push(`回复未包含预期字段：${missingFields.join('、')}`);

  return {
    category: 'external_probe',
    ok,
    channelConnected,
    fieldsObserved,
    missingFields,
    issues,
  };
}

/** 评估外部/内置 Agent 表单对照任务：强制纳入 turn.completed、全量字段一致与保存次数恰好递增。 */
export function evaluateExternalCompareTask({
  completed,
  beforeState,
  afterState,
  expectedValues,
  desktopKind = 'unknown',
  requireRealDesktop = false,
}) {
  const mismatchedFields = Object.entries(expectedValues ?? {})
    .filter(([name, value]) => afterState?.fields?.[name] !== value)
    .map(([name]) => name);
  const fieldsMatched = mismatchedFields.length === 0;
  const saveDelta = Number(afterState?.saveCount ?? 0) - Number(beforeState?.saveCount ?? 0);
  const saveMatched = saveDelta === 1;
  const desktopMatchesRequirement = !requireRealDesktop || !String(desktopKind).startsWith('simulated');
  const correct = Boolean(completed && fieldsMatched && saveMatched && desktopMatchesRequirement);

  const issues = [];
  if (!completed) issues.push('轮次未完成（turn.completed 缺失）');
  if (!fieldsMatched) issues.push(`字段不匹配：${mismatchedFields.join('、')}`);
  if (!saveMatched) issues.push(`保存计数增量=${saveDelta}（${beforeState?.saveCount ?? 0}->${afterState?.saveCount ?? 0}），预期 1`);
  if (!desktopMatchesRequirement) issues.push(`要求真机但实际桌面为 ${desktopKind}`);

  return {
    category: 'business_correctness',
    desktopKind,
    completed: Boolean(completed),
    fieldsMatched,
    mismatchedFields,
    saveDelta,
    correct,
    issues,
  };
}
