import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';

const values = Object.fromEntries(process.argv.slice(2).reduce((pairs, value, index, all) => {
  if (value.startsWith('--')) pairs.push([value.slice(2), all[index + 1]]);
  return pairs;
}, []));
if (!values.run || !values.output) throw new Error('需要 --run <jobs.json> --output <report.json>');
const payload = JSON.parse(await readFile(values.run, 'utf8'));
const jobs = payload.jobs || [];
const stagePattern = /install|安装|typecheck|test|测试|stability|稳定|acceptance|验收|build|reader|smoke|package|打包|assemble|prepare|verify|签名|sign|manifest|upload|上传|release/i;
const report = {
  schemaVersion: 1,
  workflow: 'ci-or-candidate-or-release',
  recordedAt: new Date().toISOString(),
  totals: {
    queuedMs: jobs.reduce((sum, job) => sum + (job.started_at ? Math.max(0, Date.parse(job.started_at) - Date.parse(job.created_at)) : 0), 0),
    executedMs: jobs.reduce((sum, job) => sum + (job.started_at && job.completed_at
      ? Math.max(0, Date.parse(job.completed_at) - Date.parse(job.started_at)) : 0), 0),
  },
  jobs: jobs.map(job => ({
    name: job.name,
    status: job.status,
    conclusion: job.conclusion,
    queueMs: job.started_at ? Math.max(0, Date.parse(job.started_at) - Date.parse(job.created_at)) : null,
    durationMs: job.started_at && job.completed_at
      ? Math.max(0, Date.parse(job.completed_at) - Date.parse(job.started_at)) : null,
    stages: (job.steps || []).filter(step => stagePattern.test(step.name)).map(step => ({
      name: step.name,
      conclusion: step.conclusion,
      durationMs: step.started_at && step.completed_at
        ? Math.max(0, Date.parse(step.completed_at) - Date.parse(step.started_at)) : null,
    })),
  })),
};
const output = resolve(values.output);
await mkdir(dirname(output), { recursive: true });
await writeFile(output, JSON.stringify(report, null, 2) + '\n');
console.log(`已记录排队与各阶段耗时：${output}`);
