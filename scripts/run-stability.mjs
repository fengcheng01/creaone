import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { firstFailure } from './run-stage.mjs';

const targets = process.platform === 'win32'
  ? [
      ['test/windows-stability.test.mjs', 'Windows 子进程树|Windows 中文'],
      ['test/acp-adapter.test.mjs', 'Windows ACP 父进程先退出时回收子进程|ACP 取消审批和轮次|JSON-RPC 以进程 close|MiMo 无凭据静默结束'],
      ['test/pi-adapter.test.mjs', 'Pi 等待模型时响应停止请求|Pi 停止后旧进程退出|停止时仍在 Pi 队列里的引导'],
      ['test/database-writer.test.mjs', 'DatabaseWriter 只在真实 busy|DatabaseWriter 在 1.5 秒外部写锁|1.5 秒外部写锁期间真实 SessionRouter|提交已落库但 Worker 丢失回执'],
      ['test/workflow-queue.test.mjs', '队列预检失败|运行时重启后保留编排队列|第一项运行中断|编排在启动返回前结束|编排创建运行记录'],
    ]
  : [
      ['test/package-cancel-cleanup.test.mjs', '打包取消与超时'],
      ['test/acp-adapter.test.mjs', 'ACP 取消审批和轮次|JSON-RPC 以进程 close|MiMo 无凭据静默结束'],
      ['test/pi-adapter.test.mjs', 'Pi 等待模型时响应停止请求|Pi 停止后旧进程退出|停止时仍在 Pi 队列里的引导'],
      ['test/database-writer.test.mjs', 'DatabaseWriter 只在真实 busy|DatabaseWriter 在 1.5 秒外部写锁|1.5 秒外部写锁期间真实 SessionRouter|提交已落库但 Worker 丢失回执'],
      ['test/workflow-queue.test.mjs', '队列预检失败|运行时重启后保留编排队列|第一项运行中断|编排在启动返回前结束|编排创建运行记录'],
    ];

const iterations = Math.max(10, Number(process.env.CREAONE_STABILITY_ITERATIONS || 10));
const reportPath = process.argv[2] || 'stability-report.json';
const runName = basename(reportPath, '.json');
const results = [];
const startedAt = new Date();

function run(command, args) {
  return new Promise(resolve => {
    const child = spawn(command, args, {
      stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
    });
    let output = '';
    const collect = chunk => {
      const text = String(chunk);
      output = (output + text).slice(-512 * 1024);
      process.stdout.write(text);
    };
    child.stdout.on('data', collect);
    child.stderr.on('data', collect);
    child.once('error', error => resolve({ exitCode: 1, output: error.message }));
    child.once('close', code => resolve({ exitCode: code ?? 1, output }));
  });
}

for (const [targetIndex, [file, pattern]] of targets.entries()) {
  for (let iteration = 1; iteration <= iterations; iteration++) {
    const started = performance.now();
    const startedAt = new Date().toISOString();
    const args = ['--test', '--test-reporter=tap', '--test-name-pattern', pattern, file];
    const execution = await run(process.execPath, args);
    const passed = Number(execution.output.match(/^# pass (\d+)/mu)?.[1] || 0);
    const noMatch = execution.exitCode === 0 && passed === 0;
    const exitCode = noMatch ? 1 : execution.exitCode;
    const iterationReportPath = join(
      dirname(reportPath),
      `${runName}-${process.platform}-${process.arch}-${String(targetIndex + 1).padStart(2, '0')}-${
        basename(file, '.mjs')
      }-${iteration}.json`,
    );
    const result = {
      file,
      pattern,
      iteration,
      status: exitCode === 0 ? 'passed' : 'failed',
      exitCode,
      startedAt,
      completedAt: new Date().toISOString(),
      durationMs: Math.round(performance.now() - started),
      reportFile: basename(iterationReportPath),
      ...(exitCode === 0 ? {} : noMatch
        ? { testName: null, firstError: `测试名模式未匹配任何可执行用例：${pattern}` }
        : { ...firstFailure(output), outputTail: output.slice(-16_384) }),
    };
    mkdirSync(dirname(iterationReportPath), { recursive: true });
    writeFileSync(iterationReportPath, JSON.stringify({
      schemaVersion: 1,
      kind: 'creaone-stability-iteration',
      platform: process.platform,
      arch: process.arch,
      iterations,
      ...result,
    }, null, 2) + '\n');
    results.push(result);
    console.log(`STABILITY ${file} ${iteration}/${iterations}: ${result.status} ${result.durationMs}ms`);
    if (exitCode !== 0) {
      if (noMatch) console.error(`STABILITY PATTERN_MATCHED_NO_TESTS ${file}: ${pattern}`);
      // 不重试整轮稳定化执行；真实的不稳定必须保留并让门禁失败。
      break;
    }
  }
}

const failed = results.filter(result => result.status === 'failed');
const report = {
  schemaVersion: 1,
  platform: process.platform,
  arch: process.arch,
  startedAt: startedAt.toISOString(),
  completedAt: new Date().toISOString(),
  iterations,
  status: failed.length ? 'failed' : 'passed',
  targets: targets.map(([file, pattern]) => ({ file, pattern })),
  results,
  iterationReports: results.map(result => result.reportFile),
  flakyFailures: failed,
};
mkdirSync(dirname(reportPath), { recursive: true });
writeFileSync(reportPath, JSON.stringify(report, null, 2) + '\n');
if (failed.length) {
  console.error(`稳定性门禁失败：${failed.length} 次真实失败，未自动重跑掩盖`);
  process.exitCode = 1;
}
