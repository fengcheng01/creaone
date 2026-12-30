import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveWorkflowHaltReasonLabel, resolveWorkflowStatusMeta } from '../src/utils/orchestration.ts';

test('前端文案准确显示预算暂停状态与原因', () => {
  assert.deepEqual(resolveWorkflowStatusMeta('halted', 'budget_exhausted'), {
    label: '预算已暂停',
    tone: 'halted',
    isActive: false,
  });
  assert.match(resolveWorkflowHaltReasonLabel('budget_exhausted'), /费用预算上限.*追加或清除费用预算/u);
});
