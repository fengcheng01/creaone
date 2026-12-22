import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { firstFailure } from './run-stage.mjs';
import { MIN_STABILITY_ITERATIONS, stabilityTargets } from './stability-evidence.mjs';

const targets = stabilityTargets(process.platform);

const iterations = Math.max(MIN_STABILITY_ITERATIONS, Number(process.env.CREAONE_STABILITY_ITERATIONS || 10));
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

for (const [targetIndex, { file, pattern }] of targets.entries()) {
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
  targets,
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
