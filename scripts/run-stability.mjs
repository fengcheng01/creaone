import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import {
  classifyStabilityExecution, MIN_STABILITY_ITERATIONS, stabilityTargets, stabilityTargetsByIds,
} from './stability-evidence.mjs';
import {
  createTestRunTempRoot, measureDirectory, removeTestRunTempRoot, testTempEnvironment,
} from './test-temp-root.mjs';
import { trackProcessTree } from './test-process-tree.mjs';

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
let interruptedSignal = null;
let activeChild = null;
let activeTracker = null;

const stop = signal => {
  if (interruptedSignal) return;
  interruptedSignal = signal;
  activeTracker?.terminate();
};
const onSigint = () => stop('SIGINT');
const onSigterm = () => stop('SIGTERM');
process.once('SIGINT', onSigint);
process.once('SIGTERM', onSigterm);

function run(command, args, environment, ownerToken) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      env: environment,
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
    });
    activeChild = child;
    const tracker = child.pid ? trackProcessTree(child.pid, { ownerToken }) : null;
    activeTracker = tracker;
    let output = '';
    let settled = false;
    const collect = chunk => {
      const text = String(chunk);
      output = (output + text).slice(-512 * 1024);
      process.stdout.write(text);
    };
    const finish = async (exitCode, error) => {
      if (settled) return;
      settled = true;
      try {
        await tracker?.terminate();
      } catch (terminationError) {
        if (activeChild === child) activeChild = null;
        if (activeTracker === tracker) activeTracker = null;
        reject(terminationError);
        return;
      }
      if (activeChild === child) activeChild = null;
      if (activeTracker === tracker) activeTracker = null;
      resolve({ exitCode, output: error ? error.message : output });
    };
    child.stdout.on('data', collect);
    child.stderr.on('data', collect);
    child.once('error', error => { void finish(1, error); });
    child.once('close', code => { void finish(code ?? 1); });
  });
}

try {
  targetLoop: for (const { target, index } of targets) {
    for (let iteration = 1; iteration <= iterations; iteration++) {
      if (interruptedSignal) break targetLoop;
      const started = performance.now();
      const iterationStartedAt = new Date().toISOString();
      const tempRoot = createTestRunTempRoot();
      const ownerToken = randomUUID();
      const args = ['--test', '--test-reporter=tap', '--test-name-pattern', target.pattern, target.file];
      let execution;
      let tempStorage;
      execution = await run(
        process.execPath,
        args,
        testTempEnvironment(tempRoot, process.env, process.platform, { ownerToken }),
        ownerToken,
      );
      const usage = measureDirectory(tempRoot);
      removeTestRunTempRoot(tempRoot);
      tempStorage = {
        ...usage,
        cleaned: true,
        remaining: measureDirectory(tempRoot),
      };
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
        tempStorage,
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
      if (interruptedSignal) break;
      if (exitCode !== 0) {
        if (noMatch) console.error(`STABILITY PATTERN_MATCHED_NO_TESTS ${target.file}: ${target.pattern}`);
        // 不重试整轮稳定化执行；真实的不稳定必须保留并让门禁失败。
        break;
      }
    }
  }
} finally {
  process.off('SIGINT', onSigint);
  process.off('SIGTERM', onSigterm);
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
if (interruptedSignal) {
  console.error(`稳定性执行已取消：${interruptedSignal}`);
  process.exitCode = interruptedSignal === 'SIGINT' ? 130 : 143;
}
