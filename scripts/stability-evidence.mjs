import assert from 'node:assert/strict';
import { basename } from 'node:path';
import { firstFailure } from './run-stage.mjs';

export const MIN_STABILITY_ITERATIONS = 10;

const windowsTargets = [
  ['test/windows-stability.test.mjs', 'Windows 子进程树|Windows 中文'],
  ['test/acp-adapter.test.mjs', 'Windows ACP 父进程先退出时回收子进程|ACP 取消审批和轮次|JSON-RPC 以进程 close|MiMo 无凭据静默结束'],
  ['test/pi-adapter.test.mjs', 'Pi 等待模型时响应停止请求|Pi 停止后旧进程退出|停止时仍在 Pi 队列里的引导'],
  ['test/database-writer.test.mjs', 'DatabaseWriter 只在真实 busy|DatabaseWriter 在 1.5 秒外部写锁|1.5 秒外部写锁期间真实 SessionRouter|提交已落库但 Worker 丢失回执'],
  ['test/workflow-queue.test.mjs', '队列预检失败|运行时重启后保留编排队列|第一项运行中断|编排在启动返回前结束|编排创建运行记录'],
];

const macTargets = [
  ['test/package-cancel-cleanup.test.mjs', '打包取消与超时'],
  ['test/acp-adapter.test.mjs', 'ACP 取消审批和轮次|JSON-RPC 以进程 close|MiMo 无凭据静默结束'],
  ['test/pi-adapter.test.mjs', 'Pi 等待模型时响应停止请求|Pi 停止后旧进程退出|停止时仍在 Pi 队列里的引导'],
  ['test/database-writer.test.mjs', 'DatabaseWriter 只在真实 busy|DatabaseWriter 在 1.5 秒外部写锁|1.5 秒外部写锁期间真实 SessionRouter|提交已落库但 Worker 丢失回执'],
  ['test/workflow-queue.test.mjs', '队列预检失败|运行时重启后保留编排队列|第一项运行中断|编排在启动返回前结束|编排创建运行记录'],
];

export function stabilityTargets(platform) {
  return (platform === 'win32' ? windowsTargets : macTargets)
    .map(([file, pattern]) => ({ file, pattern }));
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
