import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import {
  classifyStabilityExecution, MIN_STABILITY_ITERATIONS, stabilityTargets, stabilityTargetsByIds,
} from './stability-evidence.mjs';

const allTargets = stabilityTargets(process.platform);
const requested = String(process.env.CREAONE_STABILITY_TARGET_IDS || '').trim();
const selectedIds = requested ? JSON.parse(requested) : allTargets.map(target => target.id);
const targets = stabilityTargetsByIds(process.platform, selectedIds)
  .map(target => ({ target, index: allTargets.findIndex(item => item.id === target.id) }));
if (!targets.length) throw new Error('稳定性目标列表为空，拒绝把空测试集视为通过');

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

for (const { target, index } of targets) {
  for (let iteration = 1; iteration <= iterations; iteration++) {
    const started = performance.now();
    const iterationStartedAt = new Date().toISOString();
    const args = ['--test', '--test-reporter=tap', '--test-name-pattern', target.pattern, target.file];
    const execution = await run(process.execPath, args);
    const { exitCode, noMatch, failure } = classifyStabilityExecution(execution, target.pattern);
    const iterationReportPath = join(
      dirname(reportPath),
      `${runName}-${process.platform}-${process.arch}-${String(index + 1).padStart(2, '0')}-${
        basename(target.file, '.mjs')
      }-${iteration}.json`,
    );
    const result = {
      id: target.id,
      file: target.file,
      pattern: target.pattern,
      iteration,
      status: exitCode === 0 ? 'passed' : 'failed',
      exitCode,
      startedAt: iterationStartedAt,
      completedAt: new Date().toISOString(),
      durationMs: Math.round(performance.now() - started),
      reportFile: basename(iterationReportPath),
      ...(failure ?? {}),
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
    results.push({ target, result });
    console.log(`STABILITY ${target.file} ${iteration}/${iterations}: ${result.status} ${result.durationMs}ms`);
    if (exitCode !== 0) {
      if (noMatch) console.error(`STABILITY PATTERN_MATCHED_NO_TESTS ${target.file}: ${target.pattern}`);
      // 不重试整轮稳定化执行；真实的不稳定必须保留并让门禁失败。
      break;
    }
  }
}

const failed = results.map(item => item.result).filter(result => result.status === 'failed');
const report = {
  schemaVersion: 1,
  platform: process.platform,
  arch: process.arch,
  startedAt: startedAt.toISOString(),
  completedAt: new Date().toISOString(),
  iterations,
  status: failed.length ? 'failed' : 'passed',
  targets: targets.map(({ target }) => target),
  results: results.map(item => item.result),
  iterationReports: results.map(item => item.result.reportFile),
  flakyFailures: failed,
};
mkdirSync(dirname(reportPath), { recursive: true });
writeFileSync(reportPath, JSON.stringify(report, null, 2) + '\n');
for (const { target } of targets) {
  const targetResults = results.filter(item => item.target.id === target.id).map(item => item.result);
  const targetFailed = targetResults.filter(result => result.status === 'failed');
  const targetReport = {
    schemaVersion: 1,
    kind: 'creaone-stability-target',
    platform: process.platform,
    arch: process.arch,
    startedAt: report.startedAt,
    completedAt: report.completedAt,
    iterations,
    status: targetFailed.length ? 'failed' : (targetResults.length === iterations ? 'passed' : 'failed'),
    target,
    results: targetResults,
    iterationReports: targetResults.map(result => result.reportFile),
    flakyFailures: targetFailed,
  };
  writeFileSync(
    join(dirname(reportPath), `stability-target-${process.platform}-${process.arch}-${target.id}.json`),
    JSON.stringify(targetReport, null, 2) + '\n',
  );
}
if (failed.length) {
  console.error(`稳定性门禁失败：${failed.length} 次真实失败，未自动重跑掩盖`);
  process.exitCode = 1;
}
