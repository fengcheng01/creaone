import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const packageStep = /package|打包|build|构建|icon|图标/i;
const testStep = /test|测试|stability|稳定|typecheck|typescript|类型|lint|acceptance|验收|reader|smoke|verify|校验/i;

export function executionFingerprint(job) {
  return JSON.stringify([
    job.started_at || '',
    job.completed_at || '',
    job.runner_name || '',
  ]);
}

function durationMs(start, end) {
  if (!start || !end) return null;
  const value = Date.parse(end) - Date.parse(start);
  return Number.isFinite(value) ? Math.max(0, value) : null;
}

export function classifyTimingStage(name) {
  if (packageStep.test(name)) return 'package';
  if (testStep.test(name)) return 'test';
  return 'other';
}

function annotationMessages(annotations) {
  if (!Array.isArray(annotations)) return [];
  return annotations.map(item => String(item?.message || '')).filter(Boolean);
}

export function classifyJobOutcome(job, annotations = []) {
  if (job.status !== 'completed') return 'pending';
  if (job.conclusion === 'success') return 'success';
  if (job.conclusion === 'skipped') return 'skipped';
  const messages = annotationMessages(annotations).join('\n');
  if (/not acquired by runner|runner capacity|capacity constraints|hosted runner|runner.*unavailable|lost communication|service unavailable|network is unreachable|temporarily unavailable/iu.test(messages)) {
    return 'infrastructure';
  }
  if (job.conclusion === 'cancelled') return 'cancelled';
  if (!Array.isArray(job.steps) || job.steps.length === 0) return 'infrastructure';
  return 'software';
}

/**
 * GitHub 在后续 attempt 的 jobs 列表中会复制已复用的成功作业记录。
 * 同一执行指纹表示未重新执行；只有指纹变化才算该作业真的重跑。
 * 已经成功的作业再次执行没有治理允许的场景，直接视为无故全量重跑。
 */
export function auditReleaseAttempts(attempts, {
  annotationsByJob = {},
  recordedAt = new Date(),
  governedNames,
  ignoredNames = [],
} = {}) {
  const ordered = [...attempts].sort((left, right) => Number(left.attempt) - Number(right.attempt));
  const latestByName = new Map();
  const events = [];
  const executions = [];
  const violations = [];
  const governed = governedNames ? new Set(governedNames) : null;
  const ignored = new Set(ignoredNames);
  const isIgnored = name => ignored.has(name) || name === 'timing' || name.endsWith(' / timing');
  for (const attempt of ordered) {
    const seen = new Set();
    for (const job of attempt.jobs || []) {
      const name = String(job.name || '');
      if (!name) throw new Error(`attempt ${attempt.attempt} 中存在无名称作业`);
      if (seen.has(name)) throw new Error(`attempt ${attempt.attempt} 中作业重复：${name}`);
      seen.add(name);
      const previous = latestByName.get(name);
      const fingerprint = executionFingerprint(job);
      let action = 'initial';
      if (previous) {
        if (previous.fingerprint === fingerprint) {
          action = 'reused';
        } else if (previous.job.conclusion === 'success'
          && !isIgnored(name)
          && (!governed || governed.has(name))) {
          action = 'unapproved-rerun';
          violations.push({
            name,
            previousAttempt: previous.attempt,
            attempt: attempt.attempt,
            message: `作业 ${name} 在 attempt ${previous.attempt} 已成功，却在 attempt ${attempt.attempt} 再次执行`,
          });
        } else if (previous.job.conclusion === 'success') {
          action = 'rerun-meta';
        } else {
          action = 'rerun-failed';
        }
      }
      if (action !== 'reused') {
        executions.push({
          attempt: attempt.attempt,
          action,
          job: { ...job, attempt: attempt.attempt },
        });
      }
      events.push({
        name,
        attempt: attempt.attempt,
        action,
        previousAttempt: previous?.attempt ?? null,
        previousConclusion: previous?.job.conclusion ?? null,
        conclusion: job.conclusion,
        queueMs: durationMs(job.created_at, job.started_at),
        durationMs: durationMs(job.started_at, job.completed_at),
      });
      latestByName.set(name, { attempt: attempt.attempt, fingerprint, job });
    }
  }
  const timing = analyzeReleaseTiming({
    jobs: executions.map(item => item.job),
    annotationsByJob,
    recordedAt,
  });
  return {
    ok: violations.length === 0,
    policy: '后续 attempt 只能重新执行此前未成功的作业；复用记录不计入执行耗时',
    violations,
    events,
    executions: executions.map(item => ({
      name: item.job.name,
      attempt: item.attempt,
      action: item.action,
      conclusion: item.job.conclusion,
    })),
    totals: timing.totals,
    failureKinds: timing.failureKinds,
  };
}

export function verifyReleaseAttempts(attempts, options = {}) {
  const audit = auditReleaseAttempts(attempts, options);
  if (!audit.ok) {
    throw new Error(audit.violations.map(item => item.message).join('；'));
  }
  return audit;
}

export function analyzeReleaseTiming({
  jobs,
  annotationsByJob = {},
  recordedAt = new Date(),
}) {
  const now = recordedAt.getTime();
  const totals = {
    queuedMs: 0,
    executedMs: 0,
    testMs: 0,
    packageMs: 0,
    otherMs: 0,
  };
  const failureKinds = {
    success: 0,
    software: 0,
    cancelled: 0,
    infrastructure: 0,
    skipped: 0,
    pending: 0,
  };
  const records = jobs.map(job => {
    const created = Date.parse(job.created_at);
    const started = Date.parse(job.started_at);
    const completed = Date.parse(job.completed_at);
    const queueMs = Number.isFinite(created)
      ? Math.max(0, (Number.isFinite(started) ? started : now) - created)
      : null;
    const duration = Number.isFinite(started)
      ? Math.max(0, (Number.isFinite(completed) ? completed : now) - started)
      : null;
    const steps = (job.steps || [])
      .filter(step => step.started_at)
      .map(step => {
        const category = classifyTimingStage(String(step.name || ''));
        const value = durationMs(step.started_at, step.completed_at);
        return {
          name: step.name,
          conclusion: step.conclusion,
          category,
          durationMs: value,
        };
      });
    if (queueMs !== null) totals.queuedMs += queueMs;
    if (duration !== null) totals.executedMs += duration;
    for (const step of steps) {
      if (step.durationMs === null) continue;
      totals[`${step.category}Ms`] += step.durationMs;
    }
    const failureKind = classifyJobOutcome(job, annotationsByJob[String(job.id)] || []);
    failureKinds[failureKind] += 1;
    return {
      id: job.id,
      name: job.name,
      status: job.status,
      conclusion: job.conclusion,
      failureKind,
      queueMs,
      durationMs: duration,
      steps,
    };
  });
  return {
    schemaVersion: 1,
    workflow: 'ci-or-validation-or-candidate-or-release',
    recordedAt: recordedAt.toISOString(),
    totals,
    failureKinds,
    jobs: records,
  };
}

async function readJsonDirectory(directory) {
  if (!directory) return {};
  let names;
  try {
    names = await readdir(directory);
  } catch (error) {
    if (error && error.code === 'ENOENT') return {};
    throw error;
  }
  const result = {};
  for (const name of names) {
    if (!/^(?:attempt-)?\d+\.json$/u.test(name)) continue;
    const id = name.slice(0, -5);
    result[id] = JSON.parse(await readFile(join(directory, name), 'utf8'));
  }
  return result;
}

async function readAttempts(directory) {
  if (!directory) return [];
  const names = (await readdir(directory))
    .filter(name => /^attempt-\d+\.json$/u.test(name))
    .sort((left, right) => Number(left.match(/\d+/u)[0]) - Number(right.match(/\d+/u)[0]));
  return Promise.all(names.map(async name => ({
    attempt: Number(name.match(/\d+/u)[0]),
    jobs: JSON.parse(await readFile(join(directory, name), 'utf8')).jobs || [],
  })));
}

async function main() {
  const values = Object.fromEntries(process.argv.slice(2).reduce((pairs, value, index, all) => {
    if (value.startsWith('--')) pairs.push([value.slice(2), all[index + 1]]);
    return pairs;
  }, []));
  if (!values.run || !values.output) throw new Error('需要 --run <jobs.json> --output <report.json>');
  const payload = JSON.parse(await readFile(values.run, 'utf8'));
  const annotationsByJob = await readJsonDirectory(values['annotations-dir']);
  const report = analyzeReleaseTiming({
    jobs: payload.jobs || [],
    annotationsByJob,
  });
  if (values.workflow) report.workflow = values.workflow;
  if (values['attempts-dir']) {
    const audit = verifyReleaseAttempts(await readAttempts(values['attempts-dir']), {
      annotationsByJob,
      ignoredNames: ['timing'],
    });
    report.attemptAudit = audit;
  }
  const output = resolve(values.output);
  await mkdir(dirname(output), { recursive: true });
  await writeFile(output, JSON.stringify(report, null, 2) + '\n');
  console.log(`已记录排队、测试、打包与失败分类：${output}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
