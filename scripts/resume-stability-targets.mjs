import assert from 'node:assert/strict';
import { appendFileSync, existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { verifyStabilityEvidenceManifest } from './evidence-ledger.mjs';

function options(argv) {
  return Object.fromEntries(argv.reduce((pairs, value, index, all) => {
    if (value.startsWith('--')) pairs.push([value.slice(2), all[index + 1]]);
    return pairs;
  }, []));
}

export function resumeStabilityTargets({
  planned,
  evidenceRoot,
  platform,
  arch,
  environment,
  repository,
  gateId = null,
  now = new Date(),
}) {
  assert.ok(Array.isArray(planned) && planned.length, '缺少待执行的稳定性目标');
  const done = new Set();
  if (existsSync(evidenceRoot)) {
    const visit = directory => {
      for (const entry of readdirSync(directory, { withFileTypes: true })) {
        const path = join(directory, entry.name);
        if (entry.isDirectory()) {
          visit(path);
          continue;
        }
        if (!entry.isFile() || entry.name !== 'evidence.json') continue;
        const manifest = JSON.parse(readFileSync(path, 'utf8'));
        if (manifest.suite !== 'stability') continue;
        if (gateId && manifest.gateId && manifest.gateId !== gateId) continue;
        verifyStabilityEvidenceManifest({
          manifest,
          platform,
          arch,
          environment,
          repository,
          directory: directory,
          now,
        });
        for (const id of Object.keys(manifest.targets || {})) {
          if (planned.includes(id)) done.add(id);
        }
      }
    };
    visit(resolve(evidenceRoot));
  }
  const remaining = planned.filter(id => !done.has(id));
  return { done: planned.filter(id => done.has(id)), remaining };
}

async function main() {
  const values = options(process.argv.slice(2));
  const planned = JSON.parse(process.env.CREAONE_PLANNED_STABILITY_TARGETS || '[]');
  const result = resumeStabilityTargets({
    planned,
    evidenceRoot: values['evidence-root'],
    platform: values.platform,
    arch: values.arch,
    environment: {
      platform: values.platform,
      arch: values.arch,
      nodeVersion: values['node-version'],
      runnerImage: values['runner-image'],
    },
    repository: values.repository,
    gateId: values['gate-id'],
  });
  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(process.env.GITHUB_OUTPUT, [
      `remaining=${JSON.stringify(result.remaining)}`,
      `has_remaining=${result.remaining.length > 0}`,
      `done=${JSON.stringify(result.done)}`,
    ].join('\n') + '\n');
  }
  console.log(JSON.stringify({ ok: true, ...result }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
