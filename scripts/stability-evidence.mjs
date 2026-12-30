import assert from 'node:assert/strict';
import { basename } from 'node:path';
import { firstFailure } from './run-stage.mjs';

export const MIN_STABILITY_ITERATIONS = 10;

const windowsTargets = [
  {
    id: 'windows-stability',
    file: 'test/windows-stability.test.mjs',
    pattern: 'Windows 子进程树|Windows 中文',
  },
  {
    id: 'acp-adapter',
    file: 'test/acp-adapter.test.mjs',
    pattern: 'Windows ACP 父进程先退出时回收子进程|ACP 取消审批和轮次|JSON-RPC 以进程 close|MiMo 无凭据静默结束',
  },
  {
    id: 'pi-adapter',
    file: 'test/pi-adapter.test.mjs',
    pattern: 'Pi 等待模型时响应停止请求|Pi 停止后旧进程退出|停止时仍在 Pi 队列里的引导',
  },
  {
    id: 'database-writer',
    file: 'test/database-writer.test.mjs',
    pattern: 'DatabaseWriter 只在真实 busy|DatabaseWriter 在 1.5 秒外部写锁|1.5 秒外部写锁期间真实 SessionRouter|提交已落库但 Worker 丢失回执',
  },
  {
    id: 'workflow-queue',
    file: 'test/workflow-queue.test.mjs',
    pattern: '队列预检失败|运行时重启后保留编排队列|第一项运行中断|编排在启动返回前结束|编排创建运行记录',
  },
  {
    id: 'context-delivery-recovery',
    file: 'test/context-delivery-efficiency.test.mjs',
    pattern: 'ContextDeliveryTracker 原生压缩按需恢复|真实 SessionRouter 续发|投递确认以计划生成时的代次为准|任务状态补缺开启后|任务状态补缺按业务目标隔离|任务状态补缺只按完整原文判断|任务状态恢复拒绝未锚定|用户撤回关闭旧业务段|迟到 turn_instruction|任务状态补缺只按当前有效目标|任务状态补缺在中文标点|任务状态补缺按完整业务段|任务状态补缺隔离工作流|任务状态补缺使用高精度|任务状态补缺保留完整多行|会话事件投影保留快照与检查点|真实 Store 投影保留失败|取消英文报告并改做中文日报后|只读 Claude Code 单 Agent 不提示不可用的历史回查|只读 Codex 与 Pi 保留实际可用的编排 MCP|真实 SessionRouter 全场景边界回归',
  },
  {
    id: 'workflow-rework-recovery',
    file: 'test/workflow-pipeline-recovery.test.mjs',
    pattern: '后端返工后在本轮重新确认前端|返工中断恢复保留有效失败审测|审测通过后恢复前修改工作区|自动重审稳定的结论仍按真实问题触发返工|恢复后的重审期间再次修改文件|返工上下文的验证结论与交付门禁同源',
  },
];

const macTargets = [
  {
    id: 'package-cancel-cleanup',
    file: 'test/package-cancel-cleanup.test.mjs',
    pattern: '打包取消与超时',
  },
  {
    id: 'acp-adapter',
    file: 'test/acp-adapter.test.mjs',
    pattern: 'ACP 取消审批和轮次|JSON-RPC 以进程 close|MiMo 无凭据静默结束',
  },
  {
    id: 'pi-adapter',
    file: 'test/pi-adapter.test.mjs',
    pattern: 'Pi 等待模型时响应停止请求|Pi 停止后旧进程退出|停止时仍在 Pi 队列里的引导',
  },
  {
    id: 'database-writer',
    file: 'test/database-writer.test.mjs',
    pattern: 'DatabaseWriter 只在真实 busy|DatabaseWriter 在 1.5 秒外部写锁|1.5 秒外部写锁期间真实 SessionRouter|提交已落库但 Worker 丢失回执',
  },
  {
    id: 'workflow-queue',
    file: 'test/workflow-queue.test.mjs',
    pattern: '队列预检失败|运行时重启后保留编排队列|第一项运行中断|编排在启动返回前结束|编排创建运行记录',
  },
  {
    id: 'context-delivery-recovery',
    file: 'test/context-delivery-efficiency.test.mjs',
    pattern: 'ContextDeliveryTracker 原生压缩按需恢复|真实 SessionRouter 续发|投递确认以计划生成时的代次为准|任务状态补缺开启后|任务状态补缺按业务目标隔离|任务状态补缺只按完整原文判断|任务状态恢复拒绝未锚定|用户撤回关闭旧业务段|迟到 turn_instruction|任务状态补缺只按当前有效目标|任务状态补缺在中文标点|任务状态补缺按完整业务段|任务状态补缺隔离工作流|任务状态补缺使用高精度|任务状态补缺保留完整多行|会话事件投影保留快照与检查点|真实 Store 投影保留失败|取消英文报告并改做中文日报后|只读 Claude Code 单 Agent 不提示不可用的历史回查|只读 Codex 与 Pi 保留实际可用的编排 MCP|真实 SessionRouter 全场景边界回归',
  },
  {
    id: 'workflow-rework-recovery',
    file: 'test/workflow-pipeline-recovery.test.mjs',
    pattern: '后端返工后在本轮重新确认前端|返工中断恢复保留有效失败审测|审测通过后恢复前修改工作区|自动重审稳定的结论仍按真实问题触发返工|恢复后的重审期间再次修改文件|返工上下文的验证结论与交付门禁同源',
  },
];

export function stabilityTargets(platform) {
  return (platform === 'win32' ? windowsTargets : macTargets)
    .map(({ id, file, pattern }) => ({ id, file, pattern }));
}

export function stabilityTargetIds(platform) {
  return stabilityTargets(platform).map(target => target.id);
}

export function stabilityTargetById(platform, id) {
  const target = stabilityTargets(platform).find(item => item.id === id);
  if (!target) throw new Error(`${platform} 不存在稳定性目标：${id}`);
  return target;
}

export function stabilityTargetsByIds(platform, ids) {
  if (!Array.isArray(ids)) throw new Error('稳定性目标列表必须是数组');
  const unique = [...new Set(ids)];
  return unique.map(id => stabilityTargetById(platform, id));
}

export function classifyStabilityExecution(execution, pattern) {
  const passed = Number(execution.output.match(/^# pass (\d+)/mu)?.[1] || 0);
  const noMatch = execution.exitCode === 0 && passed === 0;
  const exitCode = noMatch ? 1 : execution.exitCode;
  const failure = exitCode === 0 ? null : noMatch
    ? { testName: null, firstError: `测试名模式未匹配任何可执行用例：${pattern}` }
    : { ...firstFailure(execution.output), outputTail: execution.output.slice(-16_384) };
  return { exitCode, noMatch, failure };
}

function targetKey(file, pattern) {
  return `${file}\0${pattern}`;
}

function assertExecutionTiming(record, label) {
  assert.equal(typeof record.startedAt, 'string', `${label} 缺少开始时间`);
  assert.equal(typeof record.completedAt, 'string', `${label} 缺少完成时间`);
  const startedAt = Date.parse(record.startedAt);
  const completedAt = Date.parse(record.completedAt);
  assert.ok(Number.isFinite(startedAt), `${label} 开始时间无效`);
  assert.ok(Number.isFinite(completedAt) && completedAt >= startedAt, `${label} 完成时间无效`);
  assert.ok(Number.isFinite(record.durationMs) && record.durationMs >= 0, `${label} 耗时无效`);
}

export async function verifyStabilityEvidence({
  report, platform, arch, loadIteration,
}) {
  const label = `${platform}/${arch}`;
  assert.ok(platform === 'win32' || platform === 'darwin', `${label} 不是候选平台`);
  assert.equal(arch, platform === 'win32' ? 'x64' : 'arm64',
    `${label} 不是后续版本的候选架构，仅支持 Windows x64 与 macOS ARM64`);
  assert.equal(report.schemaVersion, 1, `${label} 稳定性报告版本不符`);
  assert.equal(report.platform, platform, `${label} 稳定性报告平台不符`);
  assert.equal(report.arch, arch, `${label} 稳定性报告架构不符`);
  assert.equal(report.status, 'passed', `${label} 稳定性报告未通过`);
  assert.ok(Number.isInteger(report.iterations) && report.iterations >= MIN_STABILITY_ITERATIONS,
    `${label} 稳定性报告声明轮次必须为至少 ${MIN_STABILITY_ITERATIONS}`);
  assert.deepEqual(report.flakyFailures, [], `${label} 稳定性报告记录了偶发失败`);

  const expectedTargets = stabilityTargets(platform);
  assert.deepEqual(report.targets, expectedTargets, `${label} 稳定性目标与规范清单不一致`);
  assert.ok(Array.isArray(report.results), `${label} 稳定性报告缺少逐次结果`);
  const expectedCount = expectedTargets.length * report.iterations;
  assert.equal(report.results.length, expectedCount,
    `${label} 稳定性结果应为 ${expectedCount} 次（${expectedTargets.length} 个目标 × ${report.iterations} 轮），实际 ${report.results.length} 次`);
  assert.ok(Array.isArray(report.iterationReports), `${label} 稳定性报告缺少逐次报告列表`);
  assert.deepEqual(report.iterationReports, report.results.map(item => item?.reportFile),
    `${label} 稳定性报告与逐次报告列表不一致`);

  const allowedTargets = new Set(expectedTargets.map(item => targetKey(item.file, item.pattern)));
  const seenExecutions = new Set();
  const seenReportFiles = new Set();
  const expectedExecutions = [];
  for (const target of expectedTargets) {
    for (let iteration = 1; iteration <= report.iterations; iteration++) {
      expectedExecutions.push({ ...target, iteration });
    }
  }

  for (const [index, record] of report.results.entries()) {
    const recordLabel = `${label} 稳定性结果 #${index + 1}`;
    assert.ok(record && typeof record === 'object', `${recordLabel} 无效`);
    assert.equal(allowedTargets.has(targetKey(record.file, record.pattern)), true,
      `${recordLabel} 不属于规范性测试目标`);
    assert.ok(Number.isInteger(record.iteration) && record.iteration >= 1 && record.iteration <= report.iterations,
      `${recordLabel} 轮次无效`);
    const executionKey = `${targetKey(record.file, record.pattern)}\0${record.iteration}`;
    assert.equal(seenExecutions.has(executionKey), false,
      `${label} 稳定性结果重复：${record.file} / ${record.pattern} / 第 ${record.iteration} 次`);
    seenExecutions.add(executionKey);
    assert.equal(record.status, 'passed', `${recordLabel} 未通过`);
    assert.equal(record.exitCode, 0, `${recordLabel} 退出码不是 0`);
    assertExecutionTiming(record, recordLabel);
    assert.equal(typeof record.reportFile, 'string', `${recordLabel} 缺少逐次报告名`);
    assert.equal(basename(record.reportFile), record.reportFile, `${recordLabel} 逐次报告名越界`);
    assert.equal(record.reportFile.includes('\\'), false, `${recordLabel} 逐次报告名越界`);
    assert.equal(seenReportFiles.has(record.reportFile), false,
      `${label} 逐次稳定性报告重复：${record.reportFile}`);
    seenReportFiles.add(record.reportFile);
  }

  for (const expected of expectedExecutions) {
    const executionKey = `${targetKey(expected.file, expected.pattern)}\0${expected.iteration}`;
    assert.equal(seenExecutions.has(executionKey), true,
      `${label} 稳定性结果遗漏：${expected.file} / ${expected.pattern} / 第 ${expected.iteration} 次`);
  }

  for (const result of report.results) {
    const iteration = await loadIteration(result.reportFile);
    const iterationLabel = `${label} ${result.reportFile}`;
    assert.ok(iteration && typeof iteration === 'object', `${iterationLabel} 报告内容无效`);
    assert.equal(iteration.schemaVersion, 1, `${iterationLabel} 报告版本不符`);
    assert.equal(iteration.kind, 'creaone-stability-iteration', `${iterationLabel} 报告类型不符`);
    assert.equal(iteration.platform, platform, `${iterationLabel} 平台不符`);
    assert.equal(iteration.arch, arch, `${iterationLabel} 架构不符`);
    assert.equal(iteration.iterations, report.iterations, `${iterationLabel} 声明轮次不一致`);
    assert.equal(iteration.file, result.file, `${iterationLabel} 测试文件不一致`);
    assert.equal(iteration.pattern, result.pattern, `${iterationLabel} 测试目标不一致`);
    assert.equal(iteration.iteration, result.iteration, `${iterationLabel} 轮次不一致`);
    assert.equal(iteration.status, 'passed', `${iterationLabel} 未通过`);
    assert.equal(iteration.exitCode, 0, `${iterationLabel} 退出码不是 0`);
    assert.equal(iteration.reportFile, result.reportFile, `${iterationLabel} 报告名不一致`);
    assert.equal(iteration.startedAt, result.startedAt, `${iterationLabel} 开始时间不一致`);
    assert.equal(iteration.completedAt, result.completedAt, `${iterationLabel} 完成时间不一致`);
    assert.equal(iteration.durationMs, result.durationMs, `${iterationLabel} 耗时不一致`);
    assertExecutionTiming(iteration, iterationLabel);
  }

  return { targets: expectedTargets.length, iterations: report.iterations, records: report.results.length };
}

async function assertStabilityIterationDocument({
  iteration, result, platform, arch, iterations, loadIteration, label,
}) {
  const document = await loadIteration(result.reportFile);
  assert.ok(document && typeof document === 'object', `${label} 报告内容无效`);
  assert.equal(document.schemaVersion, 1, `${label} 报告版本不符`);
  assert.equal(document.kind, 'creaone-stability-iteration', `${label} 报告类型不符`);
  assert.equal(document.platform, platform, `${label} 平台不符`);
  assert.equal(document.arch, arch, `${label} 架构不符`);
  assert.equal(document.iterations, iterations, `${label} 声明轮次不一致`);
  assert.equal(document.file, result.file, `${label} 测试文件不一致`);
  assert.equal(document.pattern, result.pattern, `${label} 测试目标不一致`);
  assert.equal(document.iteration, result.iteration, `${label} 轮次不一致`);
  assert.equal(document.status, 'passed', `${label} 未通过`);
  assert.equal(document.exitCode, 0, `${label} 退出码不是 0`);
  assert.equal(document.reportFile, result.reportFile, `${label} 报告名不一致`);
  assert.equal(document.startedAt, result.startedAt, `${label} 开始时间不一致`);
  assert.equal(document.completedAt, result.completedAt, `${label} 完成时间不一致`);
  assert.equal(document.durationMs, result.durationMs, `${label} 耗时不一致`);
  assertExecutionTiming(document, label);
  return document;
}

export async function verifyStabilityTargetEvidence({
  report, platform, arch, loadIteration,
}) {
  const label = `${platform}/${arch}`;
  assert.ok(platform === 'win32' || platform === 'darwin', `${label} 不是候选平台`);
  assert.equal(arch, platform === 'win32' ? 'x64' : 'arm64',
    `${label} 不是后续版本的候选架构，仅支持 Windows x64 与 macOS ARM64`);
  assert.equal(report.schemaVersion, 1, `${label} 稳定性目标报告版本不符`);
  assert.equal(report.kind, 'creaone-stability-target', `${label} 稳定性目标报告类型不符`);
  assert.equal(report.platform, platform, `${label} 稳定性目标报告平台不符`);
  assert.equal(report.arch, arch, `${label} 稳定性目标报告架构不符`);
  assert.equal(report.status, 'passed', `${label} 稳定性目标报告未通过`);
  assert.ok(Number.isInteger(report.iterations) && report.iterations >= MIN_STABILITY_ITERATIONS,
    `${label} 稳定性目标声明轮次必须为至少 ${MIN_STABILITY_ITERATIONS}`);
  assert.deepEqual(report.flakyFailures, [], `${label} 稳定性目标报告记录了偶发失败`);
  const expected = stabilityTargets(platform).find(target =>
    target.id === report.target?.id
    && target.file === report.target?.file
    && target.pattern === report.target?.pattern);
  assert.ok(expected, `${label} 稳定性目标不属于规范性测试目标`);
  assert.ok(Array.isArray(report.results), `${label} 稳定性目标报告缺少逐次结果`);
  assert.equal(report.results.length, report.iterations,
    `${label} 稳定性目标结果应为 ${report.iterations} 次，实际 ${report.results.length} 次`);
  assert.ok(Array.isArray(report.iterationReports), `${label} 稳定性目标报告缺少逐次报告列表`);
  assert.deepEqual(report.iterationReports, report.results.map(item => item?.reportFile),
    `${label} 稳定性目标报告与逐次报告列表不一致`);
  const seenIterations = new Set();
  const seenReportFiles = new Set();
  for (const [index, record] of report.results.entries()) {
    const recordLabel = `${label} ${expected.id} 稳定性结果 #${index + 1}`;
    assert.ok(record && typeof record === 'object', `${recordLabel} 无效`);
    assert.equal(record.file, expected.file, `${recordLabel} 测试文件不属于目标`);
    assert.equal(record.pattern, expected.pattern, `${recordLabel} 测试模式不属于目标`);
    assert.ok(Number.isInteger(record.iteration) && record.iteration >= 1
      && record.iteration <= report.iterations, `${recordLabel} 轮次无效`);
    assert.equal(seenIterations.has(record.iteration), false, `${label} 稳定性目标结果重复：${expected.id} / 第 ${record.iteration} 次`);
    seenIterations.add(record.iteration);
    assert.equal(record.status, 'passed', `${recordLabel} 未通过`);
    assert.equal(record.exitCode, 0, `${recordLabel} 退出码不是 0`);
    assertExecutionTiming(record, recordLabel);
    assert.equal(typeof record.reportFile, 'string', `${recordLabel} 缺少逐次报告名`);
    assert.equal(basename(record.reportFile), record.reportFile, `${recordLabel} 逐次报告名越界`);
    assert.equal(record.reportFile.includes('\\'), false, `${recordLabel} 逐次报告名越界`);
    assert.equal(seenReportFiles.has(record.reportFile), false,
      `${label} 稳定性目标逐次报告重复：${record.reportFile}`);
    seenReportFiles.add(record.reportFile);
    await assertStabilityIterationDocument({
      iteration: record.iteration,
      result: record,
      platform,
      arch,
      iterations: report.iterations,
      loadIteration,
      label: `${label} ${record.reportFile}`,
    });
  }
  for (let iteration = 1; iteration <= report.iterations; iteration++) {
    assert.equal(seenIterations.has(iteration), true,
      `${label} 稳定性目标结果遗漏：${expected.id} / 第 ${iteration} 次`);
  }
  return { target: expected, iterations: report.iterations, records: report.results.length };
}

export async function verifyStabilityEvidenceSet({
  reports, platform, arch, loadIteration,
}) {
  const label = `${platform}/${arch}`;
  assert.ok(Array.isArray(reports) && reports.length, `${label} 缺少稳定性目标报告`);
  const expected = stabilityTargets(platform);
  const seen = new Map();
  for (const report of reports) {
    const result = await verifyStabilityTargetEvidence({ report, platform, arch, loadIteration });
    assert.equal(seen.has(result.target.id), false, `${label} 稳定性目标报告重复：${result.target.id}`);
    seen.set(result.target.id, result);
  }
  for (const target of expected) {
    assert.equal(seen.has(target.id), true, `${label} 稳定性目标覆盖不完整：${target.id}`);
  }
  assert.equal(seen.size, expected.length, `${label} 稳定性目标集合与规范清单不一致`);
  return {
    targets: seen.size,
    records: [...seen.values()].reduce((sum, item) => sum + item.records, 0),
  };
}
