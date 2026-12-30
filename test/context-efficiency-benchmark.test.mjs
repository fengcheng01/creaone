import assert from 'node:assert/strict';
import test from 'node:test';
import { anthropicToChatCompletionRequest } from '../src/runtime/anthropic-chat-bridge.ts';
import { TurnProgressGuard } from '../src/runtime/progress-guard.ts';
import {
  canReuseNativeSession,
  compactToolOutput,
  extractStructuredPlanSummary,
  formatImplementationPlanDigest,
  formatReworkMinimalContext,
} from '../src/runtime/task-context.ts';
import { compareSimulatedPrefix, inspectOutboundSegments } from './helpers/mock-model-upstream.mjs';

test('验收5：中等规模编程任务上下文与前缀修复前后实测对比（保证同等交付质量）', () => {
  // 模拟同一个中等规模多文件编程任务：规划 -> 实现(6步) -> 审测 -> 返工(2步)
  const specMd = [
    '# 规格书',
    '修改 src/runtime/orders.ts、src/runtime/payments.ts、src/runtime/ledger.ts。',
    '## 接口契约',
    '- createOrder(input) 必须返回 id 与 status',
    '- settlePayment(orderId) 必须幂等且不重复扣款',
    '## 验收清单',
    '- 重复调用 settlePayment 只扣款一次',
    '- 订单取消后状态正确回滚',
    '- 全部单元测试通过',
  ].join('\n');
  const tasksMd = '- 实现订单创建\n- 实现幂等结算\n- 补充回归测试\n';
  const fullHistoryNoise = 'FULL_REPO_SCAN_LOG_LINE\n'.repeat(200) + 'ERROR: AssertionError expected 1 to equal 2\n' + 'BUILD_OK_NOISE\n'.repeat(200);
  const issues = [
    { id: 'i1', severity: 'major', owner: 'backend', summary: 'settlePayment 缺少并发锁', file: 'src/runtime/payments.ts', line: 42 },
    { id: 'i2', severity: 'minor', owner: 'frontend', summary: '注释排版可微调', file: 'src/ui/order.tsx', line: 10 },
    { id: 'i3', severity: 'blocker', owner: 'backend', summary: '账本未记录退款流水', file: 'src/runtime/ledger.ts', line: 88 },
  ];

  const staticSystem = 'SYSTEM_RULES_' + 'R'.repeat(8_000);
  const dynamicReminder = '<system-reminder>当前时间 16:45，工作区存在未提交变更</system-reminder>';
  const bigContext = 'MODULE_SUMMARY_' + 'M'.repeat(12_000);

  // 1) 修复前模拟：动态 system 回迁首条 + 返工重复全量日志与 minor 问题
  const beforeReq1 = {
    model: 'mimo-v2.6-flash',
    messages: [
      { role: 'system', content: staticSystem },
      { role: 'user', content: bigContext + '\n\n' + fullHistoryNoise },
      { role: 'assistant', content: '已完成首轮分析。' },
    ],
  };
  const beforeReq2 = {
    model: 'mimo-v2.6-flash',
    messages: [
      { role: 'system', content: staticSystem + '\n\n' + dynamicReminder },
      { role: 'user', content: bigContext + '\n\n' + fullHistoryNoise },
      { role: 'assistant', content: '已完成首轮分析。' },
      { role: 'user', content: JSON.stringify(issues) + '\n\n' + fullHistoryNoise },
    ],
  };
  const beforePrefix = compareSimulatedPrefix(
    inspectOutboundSegments('openai-chat-completions', beforeReq1),
    inspectOutboundSegments('openai-chat-completions', beforeReq2),
  );

  // 2) 修复后链路：稳定首部前缀 + 结构化计划摘要 + 最小返工上下文 + 重复输出折叠
  const planSummary = extractStructuredPlanSummary(specMd, tasksMd);
  assert.deepEqual(planSummary.targetFiles, ['src/runtime/orders.ts', 'src/runtime/payments.ts', 'src/runtime/ledger.ts']);
  assert.equal(planSummary.contractPoints.length, 2);
  assert.equal(planSummary.acceptanceItems.length, 3);

  const implDigest = formatImplementationPlanDigest(planSummary);
  const compactedLog = compactToolOutput(fullHistoryNoise, 1_500);
  assert.equal(compactedLog.compacted, true);
  assert.ok(compactedLog.collapsedLines >= 390);
  assert.match(compactedLog.text, /AssertionError expected 1 to equal 2/u, '必须保留关键错误证据');

  const reworkCtx = formatReworkMinimalContext({
    issues,
    changedFiles: ['src/runtime/payments.ts', 'src/runtime/ledger.ts'],
    validationEvidence: [{ actionId: 'npm_test', label: '测试（npm run test）', state: 'passed', status: 'passed', summary: 'orders.test passed', exitCode: 0, runs: 1 }],
    validationResults: [{ actionId: 'npm_test', status: 'passed', summary: 'orders.test passed', exitCode: 0, executedAt: '2026-12-29T00:00:00Z', recordedAt: '2026-12-29T00:00:00Z' }],
  });
  assert.match(reworkCtx, /settlePayment 缺少并发锁/u);
  assert.match(reworkCtx, /账本未记录退款流水/u);
  assert.doesNotMatch(reworkCtx, /注释排版可微调/u, 'minor 问题不应混入返工最小上下文');
  assert.match(reworkCtx, /可优先复用[\s\S]*npm_test: orders\.test passed/u, '应提示复用未受影响的已通过验证证据');

  const afterReq1 = anthropicToChatCompletionRequest({
    model: 'mimo-v2.6-flash',
    system: [{ type: 'text', text: staticSystem }],
    messages: [
      { role: 'user', content: bigContext + '\n\n' + implDigest + '\n\n' + compactedLog.text },
      { role: 'assistant', content: '已完成首轮分析。' },
    ],
  }, 'mimo-v2.6-flash');
  const afterReq2 = anthropicToChatCompletionRequest({
    model: 'mimo-v2.6-flash',
    system: [{ type: 'text', text: staticSystem }],
    messages: [
      { role: 'user', content: bigContext + '\n\n' + implDigest + '\n\n' + compactedLog.text },
      { role: 'assistant', content: '已完成首轮分析。' },
      { role: 'system', content: [{ type: 'text', text: dynamicReminder }] },
      { role: 'user', content: reworkCtx },
    ],
  }, 'mimo-v2.6-flash');
  const afterPrefix = compareSimulatedPrefix(
    inspectOutboundSegments('openai-chat-completions', afterReq1),
    inspectOutboundSegments('openai-chat-completions', afterReq2),
  );

  // 量化对比（明确为离线模拟字节与前缀指标）
  const beforeUncachedBytes = beforePrefix.totalBytes - beforePrefix.stablePrefixBytes;
  const afterUncachedBytes = afterPrefix.totalBytes - afterPrefix.stablePrefixBytes;
  console.log(
    `BENCH_CONTEXT_COMPARE: beforeTotal=${beforePrefix.totalBytes}B beforeStable=${beforePrefix.stablePrefixBytes}B(${beforePrefix.simulatedPrefixRatio}%) beforeUncached=${beforeUncachedBytes}B | ` +
    `afterTotal=${afterPrefix.totalBytes}B afterStable=${afterPrefix.stablePrefixBytes}B(${afterPrefix.simulatedPrefixRatio}%) afterUncached=${afterUncachedBytes}B | ` +
    `logCompacted=${fullHistoryNoise.length}->${compactedLog.text.length}ch`,
  );
  assert.equal(beforePrefix.simulatedPrefixRatio, 0);
  assert.ok(afterPrefix.simulatedPrefixRatio !== null && afterPrefix.simulatedPrefixRatio > 95);
  assert.ok(afterUncachedBytes < beforeUncachedBytes * 0.1, '修复后模拟未命中增量字节应大幅低于修复前');
});

test('验收6：跨模型、跨权限、跨引擎禁止盲目复用原生会话；上下文暴涨只观察不收敛', () => {
  const base = {
    role: 'backend',
    harnessId: 'claude-code',
    modelSource: 'creaone',
    modelId: 'mimo-v2.6-flash',
    connectionIdentity: 'conn-1',
    permissionCap: 'workspace_write',
    cwd: '/repo',
  };
  assert.equal(canReuseNativeSession(base, { ...base }), true);
  assert.equal(canReuseNativeSession(base, { ...base, modelId: 'deepseek-flash' }), false);
  assert.equal(canReuseNativeSession(base, { ...base, permissionCap: 'read_only' }), false);
  assert.equal(canReuseNativeSession(base, { ...base, harnessId: 'codex' }), false);
  assert.equal(canReuseNativeSession(base, { ...base, role: 'reviewer' }), false);
  assert.equal(canReuseNativeSession(base, { ...base, connectionIdentity: 'conn-2' }), false);

  // 输入暴涨只记录为观察：三次命中均计入 contextGrowthObservations，不提醒、不收敛、不计入执行干预。
  const guard = new TurnProgressGuard();
  assert.deepEqual([20_000, 40_000, 80_000, 160_000].map(n => guard.recordContextGrowth(n, false).action),
    ['continue', 'continue', 'continue', 'continue']);
  assert.equal(guard.contextGrowthObservationCount, 3);
  assert.equal(guard.interventionCount, 0);
  // 只调用工具、没有正文的步骤属于正常探索，不计为暴涨；增长不足 1.5 倍或不足 15,000 也不计。
  assert.equal(guard.recordContextGrowth(320_000, true).action, 'continue');
  assert.equal(guard.recordContextGrowth(325_000, false).action, 'continue');
  assert.equal(guard.contextGrowthObservationCount, 3);
});

test('只读长任务可以继续翻页和取新证据，完全相同的空转仍会收敛', () => {
  const guard = new TurnProgressGuard();
  const read = (offset, output) => guard.record({
    toolName: 'read_file', input: { path: 'notes.md', offset }, ok: true, summary: '读取成功', output,
  });
  for (let index = 0; index < 100; index++) {
    assert.equal(read(index, '相同文本').action, 'continue');
    assert.equal(read(index, '新版本').action, 'continue');
  }
  assert.equal(guard.interventionCount, 0);
  for (let index = 0; index < 11; index++) assert.notEqual(read(index, '新版本').action, 'stop');
  assert.equal(read(11, '新版本').action, 'stop');
  assert.equal(read(12, '更多新证据').action, 'continue');
});
