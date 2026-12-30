import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { allStabilityTargets, planCi } from '../scripts/ci-plan.mjs';
import { collectStabilityEvidence } from '../scripts/collect-stability-evidence.mjs';
import {
  createEvidenceManifest,
  createStabilityEvidenceManifest,
  evidenceArtifactName,
  selectReusableEvidence,
  selectReusableStabilityTargets,
  stabilityEvidenceArtifactName,
  verifyEvidenceManifest,
  verifyStabilityEvidenceManifest,
} from '../scripts/evidence-ledger.mjs';
import {
  finalizeValidationEvidence,
  selectEvidenceJobId,
} from '../scripts/finalize-validation-evidence.mjs';
import {
  assertNoBlockingFailures,
  buildFailureBarriers,
  buildEvidencePlan,
  candidateFailureBlocks,
  stageReusedTargetEvidence,
  stabilityReuseBlockedTargets,
} from '../scripts/resolve-release-evidence.mjs';
import { resumeStabilityTargets } from '../scripts/resume-stability-targets.mjs';
import {
  STABILITY_FINGERPRINT_VERSION,
  computeStabilityTargetFingerprints,
} from '../scripts/stability-fingerprint.mjs';
import { stabilityTargets, verifyStabilityEvidenceSet } from '../scripts/stability-evidence.mjs';
import { verifyValidationManifest } from '../scripts/verify-release-validation.mjs';

const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);
const REPOSITORY = 'fengcheng01/creaone';
const NOW = new Date('2026-12-24T00:00:00Z');
const CREATED_AT = '2026-12-23T00:00:00Z';

function hash(value) {
  return createHash('sha256').update(value).digest('hex');
}

function environment(platform) {
  if (platform === 'win32') {
    return {
      platform, arch: 'x64', nodeVersion: '24.14.0', runnerImage: 'windows-2025',
    };
  }
  if (platform === 'linux') {
    return {
      platform, arch: 'x64', nodeVersion: '24.14.0', runnerImage: 'ubuntu-24.04',
    };
  }
  return {
    platform, arch: 'arm64', nodeVersion: '24.14.0', runnerImage: 'macos-15',
  };
}

function targetFingerprint(platform, id, { seed = 'a', files = null } = {}) {
  const target = stabilityTargets(platform).find(item => item.id === id);
  assert.ok(target);
  const records = files || [
    { path: target.file, digest: `test:${platform}:${id}` },
    { path: 'package.json', digest: 'package-base' },
    { path: 'package-lock.json', digest: 'lock-base' },
  ];
  return {
    algorithm: 'sha256',
    scopeVersion: STABILITY_FINGERPRINT_VERSION,
    scope: 'dependency-closure',
    targetId: id,
    platform,
    arch: environment(platform).arch,
    testSpec: { file: target.file, pattern: target.pattern },
    value: hash(JSON.stringify({ platform, id, seed, files: records })),
    files: records,
  };
}

function releaseFingerprints({ targetPaths = {} } = {}) {
  const stability = {};
  for (const platform of ['win32', 'darwin']) {
    stability[platform] = {};
    for (const target of stabilityTargets(platform)) {
      const path = targetPaths[`${platform}/${target.id}`];
      stability[platform][target.id] = targetFingerprint(platform, target.id, {
        files: [
          { path: target.file, digest: `test:${platform}:${target.id}` },
          { path: 'package.json', digest: 'package-base' },
          { path: 'package-lock.json', digest: 'lock-base' },
          ...(path ? [{ path, digest: 'old' }] : []),
        ],
      });
    }
  }
  return {
    full: {
      algorithm: 'sha256',
      scopeVersion: STABILITY_FINGERPRINT_VERSION,
      scope: 'repository',
      value: hash('full'),
      files: [{ path: 'src/index.ts', digest: 'old' }],
    },
    stability,
  };
}

function changeTargets(fingerprints, platform, ids, path, seed = 'changed') {
  const result = structuredClone(fingerprints);
  for (const id of ids) {
    const files = result.stability[platform][id].files.map(file =>
      file.path === path ? { ...file, digest: seed } : file);
    result.stability[platform][id] = targetFingerprint(platform, id, { seed, files });
  }
  return result;
}

function changeAllTargets(fingerprints, path, seed = 'changed-all') {
  let result = structuredClone(fingerprints);
  for (const platform of ['win32', 'darwin']) {
    result = changeTargets(
      result, platform, stabilityTargets(platform).map(target => target.id), path, seed,
    );
  }
  return result;
}

function write(root, path, content = `${path}\n`) {
  const target = join(root, path);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, content);
  return target;
}

function git(cwd, args) {
  return execFileSync('git', args, {
    cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function fingerprintRepository() {
  const root = mkdtempSync(join(tmpdir(), 'creaone-fingerprint-repo-'));
  const imports = {
    'test/windows-stability.test.mjs': '../src/windows.ts',
    'test/acp-adapter.test.mjs': '../src/acp.ts',
    'test/pi-adapter.test.mjs': '../src/pi.ts',
    'test/database-writer.test.mjs': '../src/database.ts',
    'test/workflow-queue.test.mjs': '../src/queue.ts',
    'test/package-cancel-cleanup.test.mjs': '../src/packager.ts',
    'test/context-delivery-efficiency.test.mjs': '../src/runtime/context-delivery.ts',
    'test/workflow-pipeline-recovery.test.mjs': '../src/runtime/workflow-pipeline.ts',
  };
  for (const file of Object.keys(imports)) {
    const extra = file === 'test/acp-adapter.test.mjs'
      ? "\nimport '../src/shared/contract.ts';\nconst fixture = new URL('./fixtures/fake-acp.mjs', import.meta.url);"
      : file === 'test/pi-adapter.test.mjs'
        ? "\nconst fixture = new URL('./fixtures/fake-acp.mjs', import.meta.url);" : '';
    write(root, file, `import '${imports[file]}';${extra}\n`);
  }
  for (const file of Object.values(imports)) {
    const path = file.replace('../', '');
    write(root, path, path === 'src/database.ts'
      ? "import { Worker } from 'node:worker_threads';\n"
        + "const url = new URL(import.meta.url.endsWith('.ts') ? './database-worker.ts' : './database-worker.js', import.meta.url);\n"
        + 'export const value = 1;\n'
      : 'export const value = 1;\n');
  }
  write(root, 'src/database-worker.ts', 'export const worker = 1;\n');
  write(root, 'test/fixtures/fake-acp.mjs', 'export const fixture = 1;\n');
  write(root, 'src/other.ts', 'export const other = 1;\n');
  write(root, 'src/shared/contract.ts',
    "export const VERSION = '1.0.0';\nexport const theme = 'dark';\n");
  write(root, 'package.json', JSON.stringify({
    version: '1.0.0', scripts: { test: 'node --test' }, dependencies: { foo: '1.0.0' },
  }, null, 2));
  write(root, 'package-lock.json', JSON.stringify({
    version: '1.0.0',
    lockfileVersion: 3,
    packages: {
      '': { version: '1.0.0', dependencies: { foo: '1.0.0' } },
      'node_modules/foo': { version: '1.0.0' },
    },
  }, null, 2));
  write(root, 'renderer/package.json', JSON.stringify({ version: '1.0.0' }));
  write(root, 'renderer/package-lock.json', JSON.stringify({
    version: '1.0.0', packages: { '': { version: '1.0.0' } },
  }));
  write(root, 'tsconfig.json', '{}\n');
  write(root, 'electron-builder.yml', 'appId: test\n');
  write(root, 'renderer/vite.config.ts', 'export default {};\n');
  write(root, 'release-compatibility.json', '{}\n');
  write(root, '.github/workflows/ci.yml', 'name: fixture\n');
  write(root, 'renderer/src/ui.css', '.card { padding: 8px; }\n');
  write(root, 'docs/guide.md', '# Guide\n');
  git(root, ['init', '-q']);
  git(root, ['config', 'user.email', 'ci@example.invalid']);
  git(root, ['config', 'user.name', 'CI']);
  git(root, ['add', '-A']);
  git(root, ['commit', '-q', '-m', 'baseline']);
  return {
    root,
    commit(message) {
      git(root, ['add', '-A']);
      git(root, ['commit', '-q', '-m', message]);
      return computeStabilityTargetFingerprints({ cwd: root });
    },
  };
}

function fingerprintValues(fingerprints) {
  return Object.fromEntries(['win32', 'darwin'].flatMap(platform =>
    Object.entries(fingerprints[platform]).map(([id, fingerprint]) => [
      `${platform}/${id}`, fingerprint.value,
    ])));
}

function changedFingerprintIds(before, after) {
  const left = fingerprintValues(before);
  const right = fingerprintValues(after);
  return Object.keys(left).filter(key => left[key] !== right[key]).sort();
}

test('稳定性指纹按真实依赖闭包计算：UI/版本不失效，依赖与混合文件变化正确失效', () => {
  const fixture = fingerprintRepository();
  try {
    const baseline = computeStabilityTargetFingerprints({ cwd: fixture.root });
    for (const platform of ['win32', 'darwin']) {
      for (const [id, fingerprint] of Object.entries(baseline[platform])) {
        const target = stabilityTargets(platform).find(item => item.id === id);
        assert.equal(fingerprint.scopeVersion, STABILITY_FINGERPRINT_VERSION);
        assert.equal(fingerprint.scope, 'dependency-closure');
        assert.equal(fingerprint.arch, environment(platform).arch);
        assert.equal(fingerprint.targetId, id);
        assert.equal(fingerprint.platform, platform);
        assert.deepEqual(fingerprint.testSpec, {
          file: target.file, pattern: target.pattern,
        });
      }
    }

    write(fixture.root, 'package.json', JSON.stringify({
      version: '1.0.1', scripts: { test: 'node --test' }, dependencies: { foo: '1.0.0' },
    }, null, 2));
    write(fixture.root, 'package-lock.json', JSON.stringify({
      version: '1.0.1',
      lockfileVersion: 3,
      packages: {
        '': { version: '1.0.1', dependencies: { foo: '1.0.0' } },
        'node_modules/foo': { version: '1.0.0' },
      },
    }, null, 2));
    write(fixture.root, 'renderer/package.json', JSON.stringify({ version: '1.0.1' }));
    write(fixture.root, 'renderer/package-lock.json', JSON.stringify({
      version: '1.0.1', packages: { '': { version: '1.0.1' } },
    }));
    write(fixture.root, 'src/shared/contract.ts',
      "export const VERSION = '1.0.1';\nexport const theme = 'dark';\n");
    write(fixture.root, 'renderer/src/ui.css', '.card { padding: 16px; }\n');
    write(fixture.root, 'docs/guide.md', '# Updated guide\n');
    const uiAndVersion = fixture.commit('ui and version only');
    assert.deepEqual(changedFingerprintIds(baseline, uiAndVersion), []);

    write(fixture.root, 'src/shared/contract.ts',
      "export const VERSION = '1.0.1';\nexport const theme = 'light';\n");
    const contractChange = fixture.commit('mixed contract behavior change');
    assert.deepEqual(changedFingerprintIds(uiAndVersion, contractChange), [
      'darwin/acp-adapter', 'win32/acp-adapter',
    ]);

    write(fixture.root, 'src/database.ts',
      "import { Worker } from 'node:worker_threads';\n"
      + "const url = new URL(import.meta.url.endsWith('.ts') ? './database-worker.ts' : './database-worker.js', import.meta.url);\n"
      + 'export const value = 2;\n');
    const databaseChange = fixture.commit('database module change');
    assert.deepEqual(changedFingerprintIds(contractChange, databaseChange), [
      'darwin/database-writer', 'win32/database-writer',
    ]);

    write(fixture.root, 'src/database-worker.ts', 'export const worker = 2;\n');
    const workerChange = fixture.commit('worker module change');
    assert.deepEqual(changedFingerprintIds(databaseChange, workerChange), [
      'darwin/database-writer', 'win32/database-writer',
    ], 'new URL 动态加载的 Worker 文件必须进入目标依赖闭包');

    write(fixture.root, 'test/fixtures/fake-acp.mjs', 'export const fixture = 2;\n');
    const fixtureChange = fixture.commit('acp fixture change');
    const fixtureChanged = changedFingerprintIds(workerChange, fixtureChange);
    assert.deepEqual(fixtureChanged, [
      'darwin/acp-adapter', 'darwin/pi-adapter',
      'win32/acp-adapter', 'win32/pi-adapter',
    ], 'new URL 引用的测试夹具变化必须使 ACP/Pi 稳定性证据失效');
    const fixturePlan = planCi(['test/fixtures/fake-acp.mjs'], {
      baseFingerprints: workerChange,
      headFingerprints: fixtureChange,
    });
    assert.deepEqual(
      fixturePlan.stabilityTargets.map(item => `${item.platform}/${item.id}`).sort(),
      fixtureChanged,
      'CI 与发布共用同一夹具依赖判定',
    );
    assert.ok(fixturePlan.platformTests.includes('test/acp-adapter.test.mjs'));
    assert.ok(fixturePlan.platformTests.includes('test/pi-adapter.test.mjs'));

    // 恢复专项：投递确认或返工依赖变化只使对应恢复目标的双平台证据失效，CI 计划与指纹判定一致。
    write(fixture.root, 'src/runtime/context-delivery.ts', 'export const value = 2;\n');
    const deliveryChange = fixture.commit('delivery recovery dependency change');
    assert.deepEqual(changedFingerprintIds(fixtureChange, deliveryChange), [
      'darwin/context-delivery-recovery', 'win32/context-delivery-recovery',
    ]);
    const deliveryPlan = planCi(['src/runtime/context-delivery.ts'], {
      baseFingerprints: fixtureChange, headFingerprints: deliveryChange,
    });
    assert.deepEqual(deliveryPlan.stabilityTargets.map(item => `${item.platform}/${item.id}`).sort(),
      ['darwin/context-delivery-recovery', 'win32/context-delivery-recovery']);
    write(fixture.root, 'src/runtime/workflow-pipeline.ts', 'export const value = 2;\n');
    const reworkChange = fixture.commit('rework recovery dependency change');
    assert.deepEqual(changedFingerprintIds(deliveryChange, reworkChange), [
      'darwin/workflow-rework-recovery', 'win32/workflow-rework-recovery',
    ]);
    const reworkTestPlan = planCi(['test/workflow-pipeline-recovery.test.mjs'], {
      baseFingerprints: deliveryChange, headFingerprints: reworkChange,
    });
    assert.deepEqual(reworkTestPlan.stabilityTargets.map(item => `${item.platform}/${item.id}`).sort(),
      ['darwin/workflow-rework-recovery', 'win32/workflow-rework-recovery']);

    write(fixture.root, 'package-lock.json', JSON.stringify({
      version: '1.0.1',
      lockfileVersion: 3,
      packages: {
        '': { version: '1.0.1', dependencies: { foo: '1.0.0' } },
        'node_modules/foo': { version: '2.0.0' },
      },
    }, null, 2));
    const dependencyChange = fixture.commit('locked dependency change');
    assert.equal(changedFingerprintIds(databaseChange, dependencyChange).length,
      stabilityTargets('win32').length + stabilityTargets('darwin').length);

    write(fixture.root, 'src/dynamic.ts',
      "export const target = new URL('./' + process.env.DYNAMIC_FILE, import.meta.url);\n");
    write(fixture.root, 'test/workflow-queue.test.mjs',
      "import '../src/queue.ts';\nimport '../src/dynamic.ts';\n");
    const dynamicBaseline = fixture.commit('dynamic local dependency');
    write(fixture.root, 'src/other.ts', 'export const other = 2;\n');
    const dynamicChange = fixture.commit('unrelated module after dynamic dependency');
    assert.deepEqual(changedFingerprintIds(dynamicBaseline, dynamicChange), [
      'darwin/workflow-queue', 'win32/workflow-queue',
    ], '无法静态界定的动态本地文件依赖必须保守扩大依赖范围');
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('CI 风险计划只运行受影响目标；公共依赖、未知与无法识别变更保守回退', () => {
  const baseline = releaseFingerprints({
    targetPaths: {
      'win32/database-writer': 'src/storage/database-writer.ts',
      'darwin/database-writer': 'src/storage/database-writer.ts',
      'win32/acp-adapter': 'src/runtime/message-queue.ts',
      'win32/pi-adapter': 'src/runtime/message-queue.ts',
      'win32/workflow-queue': 'src/runtime/message-queue.ts',
      'darwin/acp-adapter': 'src/runtime/message-queue.ts',
      'darwin/pi-adapter': 'src/runtime/message-queue.ts',
      'darwin/workflow-queue': 'src/runtime/message-queue.ts',
    },
  });
  let databaseHead = changeTargets(
    baseline, 'win32', ['database-writer'], 'src/storage/database-writer.ts',
  );
  databaseHead = changeTargets(
    databaseHead, 'darwin', ['database-writer'], 'src/storage/database-writer.ts',
  );
  const databasePlan = planCi(['src/storage/database-writer.ts'], {
    baseFingerprints: baseline,
    headFingerprints: databaseHead,
  });
  assert.deepEqual(databasePlan.stabilityTargets, [
    { platform: 'win32', id: 'database-writer' },
    { platform: 'darwin', id: 'database-writer' },
  ]);

  let queueHead = structuredClone(baseline);
  for (const platform of ['win32', 'darwin']) {
    queueHead = changeTargets(
      queueHead, platform, ['acp-adapter', 'pi-adapter', 'workflow-queue'],
      'src/runtime/message-queue.ts',
    );
  }
  const queuePlan = planCi(['src/runtime/message-queue.ts'], {
    baseFingerprints: baseline,
    headFingerprints: queueHead,
  });
  assert.equal(queuePlan.stabilityTargets.length, 6);
  assert.equal(queuePlan.stabilityTargets.some(target => target.id === 'database-writer'), false);

  const dependency = planCi(['package-lock.json'], {
    baseFingerprints: baseline,
    headFingerprints: changeAllTargets(baseline, 'package-lock.json'),
  });
  assert.equal(dependency.full, true);
  assert.equal(dependency.stabilityTargets.length, allStabilityTargets().length);

  const versionOnly = planCi(['package.json'], {
    baseFingerprints: baseline,
    headFingerprints: structuredClone(baseline),
  });
  assert.equal(versionOnly.full, true);
  assert.deepEqual(versionOnly.stabilityTargets, []);

  const ui = planCi(['renderer/src/ui.css'], {
    baseFingerprints: baseline,
    headFingerprints: structuredClone(baseline),
  });
  assert.deepEqual(ui.stabilityTargets, []);
  assert.equal(planCi(['docs/guide.md']).stability, false);

  const unknown = planCi(['src/unclassified/runtime.ts'], {
    baseFingerprints: baseline,
    headFingerprints: changeAllTargets(baseline, 'src/unclassified/runtime.ts'),
  });
  assert.equal(unknown.full, true);
  assert.equal(unknown.stabilityTargets.length, allStabilityTargets().length);

  const parserMiss = planCi(['src/storage/database-writer.ts'], {
    baseFingerprints: baseline,
    headFingerprints: structuredClone(baseline),
  });
  assert.equal(parserMiss.stabilityTargets.length, allStabilityTargets().length,
    '高风险文件未落入任何依赖闭包时必须回退到全部稳定性目标');

  for (const path of [
    'src/runtime/harnesses/acp-adapter.ts',
    'src/runtime/harnesses/pi-adapter.ts',
    'src/runtime/harnesses/omp-acp.ts',
    'src/runtime/harnesses/jsonrpc-stdio.ts',
  ]) {
    assert.equal(planCi([path]).stabilityTargets.length, allStabilityTargets().length,
      `无法取得指纹时 ACP/Pi 变更必须回退全部稳定性目标：${path}`);
  }
  assert.equal(
    planCi(['test/package-cancel-cleanup.test.mjs']).stabilityTargets.length, allStabilityTargets().length,
    '无法取得指纹时打包取消测试变更必须回退全部稳定性目标',
  );
});

test('跨 SHA 稳定性复用沿用 planCi 的未知依赖保守回退', () => {
  const base = releaseFingerprints({
    targetPaths: {
      'win32/database-writer': 'src/storage/database-writer.ts',
      'darwin/database-writer': 'src/storage/database-writer.ts',
    },
  });
  const blocked = (platform, changedPaths, releaseFingerprintsValue = base) =>
    stabilityReuseBlockedTargets({
      sourceSha: SHA_B,
      releaseSha: SHA_A,
      platform,
      changedPathsForRevisions: () => changedPaths,
      fingerprintsForRevision: () => structuredClone(base.stability),
      releaseFingerprints: releaseFingerprintsValue.stability,
    });

  assert.deepEqual(
    blocked('win32', ['src/shared/desktop-processes.ts']),
    stabilityTargets('win32').map(target => target.id),
    '未知路径即使没有指纹变化，也必须沿用 planCi 回退到该平台全部稳定性目标',
  );
  assert.deepEqual(
    blocked('win32', ['renderer/src/ui.css']),
    [],
    '指纹未变化的纯 UI/CSS 变更不得阻断无关稳定性证据',
  );

  const databaseHead = changeTargets(
    base, 'win32', ['database-writer'], 'src/storage/database-writer.ts',
  );
  assert.deepEqual(
    blocked('win32', ['src/storage/database-writer.ts'], databaseHead),
    ['database-writer'],
    '可识别的高风险变更只阻断受影响目标',
  );

  let lookups = 0;
  assert.deepEqual(stabilityReuseBlockedTargets({
    sourceSha: SHA_A,
    releaseSha: SHA_A,
    platform: 'win32',
    changedPathsForRevisions: () => {
      lookups += 1;
      return [];
    },
    fingerprintsForRevision: () => {
      lookups += 1;
      return base.stability;
    },
    releaseFingerprints: base.stability,
  }), [], '同 SHA 不执行跨 SHA 来源变更判定');
  assert.equal(lookups, 0);

  assert.deepEqual(stabilityReuseBlockedTargets({
    sourceSha: SHA_B,
    releaseSha: SHA_A,
    platform: 'darwin',
    changedPathsForRevisions: () => {
      throw new Error('来源提交不可读取');
    },
    fingerprintsForRevision: () => base.stability,
    releaseFingerprints: base.stability,
  }), stabilityTargets('darwin').map(target => target.id),
  '无法比较来源变更时必须保守阻断该平台全部稳定性目标');
});

test('较新的失败 CI 记录阻断旧证据复用，未知失败来源保守阻断全部目标', () => {
  const current = releaseFingerprints();
  const failedRun = (overrides = {}) => ({
    id: 200,
    run_attempt: 1,
    path: '.github/workflows/ci.yml',
    head_branch: 'main',
    head_sha: SHA_A,
    status: 'completed',
    conclusion: 'failure',
    created_at: new Date(NOW.getTime() - 60_000).toISOString(),
    ...overrides,
  });

  const sameSha = buildFailureBarriers({
    workflowRuns: [failedRun()],
    releaseSha: SHA_A,
    currentFingerprints: current,
    fingerprintsForRevision: () => {
      throw new Error('同 SHA 失败不需要读取其他提交指纹');
    },
    now: NOW,
  });
  const sameShaBlock = candidateFailureBlocks({
    runId: 100,
    runAttempt: 1,
    barriers: sameSha,
    platform: 'win32',
    targetIds: ['acp-adapter'],
  });
  assert.equal(sameShaBlock.full, true);
  assert.deepEqual(sameShaBlock.targets, ['acp-adapter']);
  assert.equal(candidateFailureBlocks({
    runId: 300,
    runAttempt: 1,
    barriers: sameSha,
  }).full, false, '失败之后重新通过的新 run 不受旧失败屏障影响');

  const crossSha = buildFailureBarriers({
    workflowRuns: [failedRun({ head_sha: SHA_B, conclusion: 'timed_out' })],
    releaseSha: SHA_A,
    currentFingerprints: current,
    fingerprintsForRevision: () => structuredClone(current.stability),
    now: NOW,
  });
  assert.deepEqual(
    candidateFailureBlocks({
      runId: 100,
      runAttempt: 1,
      barriers: crossSha,
      platform: 'win32',
      targetIds: ['acp-adapter'],
    }),
    { full: false, targets: ['acp-adapter'] },
  );
  const changedRevision = changeTargets(
    structuredClone(current), 'win32', ['acp-adapter'], 'src/acp.ts',
  );
  const changedBarrier = buildFailureBarriers({
    workflowRuns: [failedRun({ head_sha: SHA_B })],
    releaseSha: SHA_A,
    currentFingerprints: current,
    fingerprintsForRevision: () => changedRevision.stability,
    now: NOW,
  });
  assert.deepEqual(
    candidateFailureBlocks({
      runId: 100,
      runAttempt: 1,
      barriers: changedBarrier,
      platform: 'win32',
      targetIds: ['acp-adapter'],
    }).targets,
    [],
    '失败提交的目标指纹已变化时不影响当前目标复用',
  );
  const unknown = buildFailureBarriers({
    workflowRuns: [failedRun({ head_sha: SHA_B })],
    releaseSha: SHA_A,
    currentFingerprints: current,
    fingerprintsForRevision: () => {
      throw new Error('无法取得失败提交指纹');
    },
    now: NOW,
  });
  assert.equal(
    candidateFailureBlocks({
      runId: 100,
      runAttempt: 1,
      barriers: unknown,
      platform: 'darwin',
      targetIds: ['pi-adapter'],
    }).targets.length,
    1,
    '无法计算失败提交指纹时保守阻断该平台全部稳定性目标',
  );
});

test('真实产品测试失败在生成发版计划前阻断，仅基础设施失败允许自动补跑', () => {
  const current = releaseFingerprints();
  const failedRun = {
    id: 200,
    run_attempt: 2,
    path: '.github/workflows/ci.yml',
    head_branch: 'main',
    head_sha: SHA_A,
    status: 'completed',
    conclusion: 'failure',
    created_at: new Date(NOW.getTime() - 60_000).toISOString(),
  };
  const product = buildFailureBarriers({
    workflowRuns: [failedRun],
    releaseSha: SHA_A,
    currentFingerprints: current,
    fingerprintsForRevision: () => {
      throw new Error('同 SHA 失败不需要读取其他提交指纹');
    },
    jobsForRun: () => [{
      name: 'platform (windows-2025)',
      conclusion: 'failure',
      steps: [
        { name: '平台全量单元测试', conclusion: 'failure' },
        { name: '平台高风险用例连续 10 次', conclusion: 'skipped' },
      ],
    }],
    now: NOW,
  });
  assert.equal(product.full[0].failureKind, 'product');
  assert.match(product.full[0].failureReason, /真实产品验证失败/u);
  assert.throws(() => assertNoBlockingFailures(product, { releaseSha: SHA_A }),
    /run 200.*真实产品验证失败.*禁止自动补跑或复用旧证据/u,
    '真实产品测试失败必须在 buildEvidencePlan 之前终止自动发版');

  const infrastructure = buildFailureBarriers({
    workflowRuns: [failedRun],
    releaseSha: SHA_A,
    currentFingerprints: current,
    fingerprintsForRevision: () => {
      throw new Error('同 SHA 失败不需要读取其他提交指纹');
    },
    jobsForRun: () => [{
      name: 'platform (windows-2025)',
      conclusion: 'failure',
      steps: [{ name: '保存可复用全量证据', conclusion: 'failure' }],
    }],
    now: NOW,
  });
  assert.equal(infrastructure.full[0].failureKind, 'infrastructure');
  assert.doesNotThrow(() => assertNoBlockingFailures(infrastructure, { releaseSha: SHA_A }));
  assert.equal(candidateFailureBlocks({
    runId: 100,
    runAttempt: 1,
    barriers: infrastructure,
  }).full, true, '基础设施失败仍须使更早证据失效，由计划补跑缺失门禁');

  const unknown = buildFailureBarriers({
    workflowRuns: [failedRun],
    releaseSha: SHA_A,
    currentFingerprints: current,
    fingerprintsForRevision: () => {
      throw new Error('同 SHA 失败不需要读取其他提交指纹');
    },
    jobsForRun: () => {
      throw new Error('Actions jobs API 暂不可用');
    },
    now: NOW,
  });
  assert.equal(unknown.full[0].failureKind, 'unknown');
  assert.throws(() => assertNoBlockingFailures(unknown, { releaseSha: SHA_A }),
    /无法确认仅为基础设施失败.*禁止自动补跑/u,
    '无法归因的失败不得按基础设施失败自动续跑');
});

test('旧 SHA 产品失败保留旧证据屏障，新 SHA 通过证据可解除硬阻断', () => {
  const current = releaseFingerprints();
  const oldFailure = buildFailureBarriers({
    workflowRuns: [{
      id: 200,
      run_attempt: 1,
      path: '.github/workflows/ci.yml',
      head_branch: 'main',
      head_sha: SHA_B,
      status: 'completed',
      conclusion: 'failure',
      created_at: new Date(NOW.getTime() - 120_000).toISOString(),
    }],
    releaseSha: SHA_A,
    currentFingerprints: current,
    fingerprintsForRevision: () => structuredClone(current.stability),
    jobsForRun: () => [{
      name: 'platform (windows-2025)',
      conclusion: 'failure',
      steps: [{ name: '平台全量单元测试', conclusion: 'failure' }],
    }],
    now: NOW,
  });

  assert.doesNotThrow(
    () => assertNoBlockingFailures(oldFailure, { releaseSha: SHA_A }),
    '旧 SHA 的产品失败不得永久阻断已冻结的新 SHA',
  );
  assert.deepEqual(
    candidateFailureBlocks({
      runId: 100,
      runAttempt: 1,
      barriers: oldFailure,
      platform: 'win32',
      targetIds: ['acp-adapter'],
    }).targets,
    ['acp-adapter'],
    '失败前的旧稳定性证据仍必须拒绝复用',
  );
  assert.deepEqual(
    candidateFailureBlocks({
      runId: 300,
      runAttempt: 1,
      barriers: oldFailure,
      platform: 'win32',
      targetIds: ['acp-adapter'],
    }).targets,
    [],
    '失败后新 SHA 的同一受影响门禁通过证据必须可以解除旧屏障',
  );
});

test('目标稳定性证据收集只接受 10 次真实通过记录，并清理输出目录中的历史残留', async t => {
  const root = mkdtempSync(join(tmpdir(), 'creaone-collect-stability-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const target = stabilityTargets('win32').find(item => item.id === 'acp-adapter');
  const results = [];
  for (let iteration = 1; iteration <= 10; iteration += 1) {
    const reportFile = `iteration-${iteration}.json`;
    const startedAt = new Date(Date.UTC(2026, 0, 1, 0, 0, iteration * 2)).toISOString();
    const completedAt = new Date(Date.UTC(2026, 0, 1, 0, 0, iteration * 2 + 1)).toISOString();
    const result = {
      ...target,
      iteration,
      status: 'passed',
      exitCode: 0,
      startedAt,
      completedAt,
      durationMs: 1000,
      reportFile,
    };
    write(root, reportFile, JSON.stringify({
      schemaVersion: 1,
      kind: 'creaone-stability-iteration',
      platform: 'win32',
      arch: 'x64',
      iterations: 10,
      ...result,
    }));
    results.push(result);
  }
  const iterationReports = results.map(result => result.reportFile);
  write(root, 'stability-target-win32-x64-acp-adapter.json', JSON.stringify({
    schemaVersion: 1,
    kind: 'creaone-stability-target',
    platform: 'win32',
    arch: 'x64',
    startedAt: results[0].startedAt,
    completedAt: results.at(-1).completedAt,
    iterations: 10,
    status: 'passed',
    target,
    results,
    iterationReports,
    flakyFailures: [],
  }));
  const reportPath = write(root, 'stability-win32-x64.json', JSON.stringify({
    schemaVersion: 1,
    platform: 'win32',
    arch: 'x64',
    startedAt: results[0].startedAt,
    completedAt: results.at(-1).completedAt,
    iterations: 10,
    status: 'passed',
    targets: [target],
    results,
    iterationReports,
    flakyFailures: [],
  }));
  const outputRoot = join(root, 'evidence');
  write(root, 'evidence/stale.json', '{}\n');
  const fingerprints = releaseFingerprints();
  const manifest = await collectStabilityEvidence({
    reportPath,
    platform: 'win32',
    arch: 'x64',
    nodeVersion: '24.14.0',
    runnerImage: 'windows-2025',
    outputRoot,
    gateId: 'winStability',
    repository: REPOSITORY,
    workflow: '.github/workflows/ci.yml',
    runId: 919,
    runAttempt: 2,
    jobKey: 'platform',
    jobName: 'platform',
    sourceSha: SHA_A,
    fingerprints,
    jobId: 9190,
  });
  assert.deepEqual(Object.keys(manifest.targets), ['acp-adapter']);
  assert.equal(manifest.targets['acp-adapter'].files.length, 11);
  verifyStabilityEvidenceManifest({
    manifest,
    platform: 'win32',
    arch: 'x64',
    environment: environment('win32'),
    repository: REPOSITORY,
    directory: outputRoot,
    now: new Date(),
    expectedTargets: {
      'acp-adapter': {
        file: target.file,
        pattern: target.pattern,
        fingerprint: fingerprints.stability.win32['acp-adapter'],
      },
    },
  });
  assert.equal(existsSync(join(root, 'evidence', 'stale.json')), false,
    '历史残留文件必须被清理');

  const failedTarget = stabilityTargets('win32').find(item => item.id === 'pi-adapter');
  write(root, 'stability-target-win32-x64-pi-adapter.json', JSON.stringify({
    schemaVersion: 1,
    kind: 'creaone-stability-target',
    platform: 'win32',
    arch: 'x64',
    startedAt: results[0].startedAt,
    completedAt: results.at(-1).completedAt,
    iterations: 10,
    status: 'failed',
    target: failedTarget,
    results: [],
    iterationReports: [],
    flakyFailures: [{ target: failedTarget.id, iteration: 9 }],
  }));
  const failedReportPath = write(root, 'stability-win32-x64-failed.json', JSON.stringify({
    schemaVersion: 1,
    platform: 'win32',
    arch: 'x64',
    startedAt: results[0].startedAt,
    completedAt: results.at(-1).completedAt,
    iterations: 10,
    status: 'failed',
    targets: [target, failedTarget],
    results,
    iterationReports,
    flakyFailures: [{ target: failedTarget.id, iteration: 9 }],
  }));
  await assert.rejects(() => collectStabilityEvidence({
    reportPath: failedReportPath,
    platform: 'win32',
    arch: 'x64',
    nodeVersion: '24.14.0',
    runnerImage: 'windows-2025',
    outputRoot: join(root, 'evidence-failed'),
    gateId: 'winStability',
    repository: REPOSITORY,
    workflow: '.github/workflows/ci.yml',
    runId: 919,
    runAttempt: 2,
    jobKey: 'platform',
    jobName: 'platform',
    sourceSha: SHA_A,
    fingerprints,
    jobId: 9190,
  }), /稳定性运行报告未通过/u);
  const partial = await collectStabilityEvidence({
    reportPath: failedReportPath,
    platform: 'win32',
    arch: 'x64',
    nodeVersion: '24.14.0',
    runnerImage: 'windows-2025',
    outputRoot: join(root, 'evidence-partial'),
    gateId: 'winStability',
    repository: REPOSITORY,
    workflow: '.github/workflows/ci.yml',
    runId: 919,
    runAttempt: 2,
    jobKey: 'platform',
    jobName: 'platform',
    sourceSha: SHA_A,
    fingerprints,
    jobId: 9190,
    allowPartial: true,
  });
  assert.deepEqual(Object.keys(partial.targets), ['acp-adapter'],
    '稳定性部分失败时只保存已通过目标，失败目标留给下一 attempt 补跑');
});

test('稳定性续跑只重跑缺失目标，并校验上一 attempt 的证据完整性', async t => {
  const root = mkdtempSync(join(tmpdir(), 'creaone-resume-stability-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const fingerprints = releaseFingerprints();
  const prior = await stabilityEvidence({
    root, name: 'prior-attempt', platform: 'win32', fingerprints,
    runId: 930, id: 51, targetIds: ['acp-adapter'],
  });
  const resume = () => resumeStabilityTargets({
    planned: ['acp-adapter', 'pi-adapter'],
    evidenceRoot: root,
    platform: 'win32',
    arch: 'x64',
    environment: environment('win32'),
    repository: REPOSITORY,
    gateId: 'winStability',
    now: NOW,
  });
  assert.deepEqual(resume(), {
    done: ['acp-adapter'],
    remaining: ['pi-adapter'],
  });
  write(prior.directory, 'stability-target-win32-x64-acp-adapter.json', 'tampered');
  assert.throws(resume, /摘要被篡改|大小被篡改/u,
    '上一 attempt 的稳定性证据损坏时必须阻断续跑，不能静默重跑掩盖');
});

test('候选稳定性集合必须逐目标完整、唯一且每项十轮通过', async () => {
  const documents = new Map();
  const reports = stabilityTargets('win32').map((target, targetIndex) => {
    const results = [];
    for (let iteration = 1; iteration <= 10; iteration += 1) {
      const reportFile = `win-${targetIndex}-${iteration}.json`;
      const startedAt = new Date(Date.UTC(2026, 0, 1, 0, 0, iteration * 2)).toISOString();
      const completedAt = new Date(Date.UTC(2026, 0, 1, 0, 0, iteration * 2 + 1)).toISOString();
      const result = {
        ...target,
        iteration,
        status: 'passed',
        exitCode: 0,
        startedAt,
        completedAt,
        durationMs: 1000,
        reportFile,
      };
      results.push(result);
      documents.set(reportFile, {
        schemaVersion: 1,
        kind: 'creaone-stability-iteration',
        platform: 'win32',
        arch: 'x64',
        iterations: 10,
        ...result,
      });
    }
    return {
      schemaVersion: 1,
      kind: 'creaone-stability-target',
      platform: 'win32',
      arch: 'x64',
      startedAt: results[0].startedAt,
      completedAt: results.at(-1).completedAt,
      iterations: 10,
      status: 'passed',
      target,
      results,
      iterationReports: results.map(result => result.reportFile),
      flakyFailures: [],
    };
  });
  const loaded = await verifyStabilityEvidenceSet({
    reports,
    platform: 'win32',
    arch: 'x64',
    loadIteration: name => documents.get(name),
  });
  assert.equal(loaded.targets, stabilityTargets('win32').length);
  assert.equal(loaded.records, stabilityTargets('win32').length * 10);
  await assert.rejects(() => verifyStabilityEvidenceSet({
    reports: reports.slice(0, -1),
    platform: 'win32',
    arch: 'x64',
    loadIteration: name => documents.get(name),
  }), /覆盖不完整/u);
  await assert.rejects(() => verifyStabilityEvidenceSet({
    reports: [reports[0], reports[0], ...reports.slice(1, -1)],
    platform: 'win32',
    arch: 'x64',
    loadIteration: name => documents.get(name),
  }), /目标报告重复/u);
});

async function fullEvidence({
  root, name, gateId, platform, sourceSha = SHA_A, fingerprint, runId,
  id, runAttempt = 1, createdAt = CREATED_AT, retentionDays = 30,
}) {
  const directory = join(root, name);
  mkdirSync(directory, { recursive: true });
  const reportName = `report-${name}.json`;
  write(directory, reportName, `${name}\n`);
  const manifest = await createEvidenceManifest({
    suite: 'full',
    gateId,
    platform,
    arch: environment(platform).arch,
    sourceSha,
    repository: REPOSITORY,
    workflow: '.github/workflows/ci.yml',
    runId,
    runAttempt,
    jobId: 5000 + id,
    jobKey: 'quick',
    jobName: 'quick',
    environment: environment(platform),
    fingerprint,
    files: [reportName],
    directory,
    createdAt,
    retentionDays,
  });
  writeFileSync(join(directory, 'evidence.json'), JSON.stringify(manifest, null, 2) + '\n');
  return {
    manifest,
    reportName,
    directory,
    artifact: {
      id,
      name: evidenceArtifactName(
        platform, environment(platform).arch, 'full', fingerprint,
      ),
      workflow_run: { id: runId },
    },
  };
}

async function stabilityEvidence({
  root, name, platform, sourceSha = SHA_A, fingerprints, runId, runAttempt = 1,
  id, targetIds, createdAt = CREATED_AT, retentionDays = 30,
}) {
  const directory = join(root, name);
  mkdirSync(directory, { recursive: true });
  const targets = targetIds.map(targetId => {
    const target = stabilityTargets(platform).find(item => item.id === targetId);
    assert.ok(target);
    const report = `stability-target-${platform}-${environment(platform).arch}-${targetId}.json`;
    write(directory, report, `${name}/${targetId}\n`);
    return {
      target,
      fingerprint: fingerprints.stability[platform][targetId],
      files: [report],
    };
  });
  const manifest = await createStabilityEvidenceManifest({
    platform,
    arch: environment(platform).arch,
    sourceSha,
    repository: REPOSITORY,
    workflow: '.github/workflows/ci.yml',
    runId,
    runAttempt,
    jobId: 6000 + id,
    jobKey: 'platform',
    jobName: 'platform',
    environment: environment(platform),
    targets,
    directory,
    createdAt,
    retentionDays,
  });
  writeFileSync(join(directory, 'evidence.json'), JSON.stringify(manifest, null, 2) + '\n');
  return {
    manifest,
    directory,
    artifact: {
      id,
      name: stabilityEvidenceArtifactName(
        platform, environment(platform).arch, runId, runAttempt,
      ),
      workflow_run: { id: runId },
    },
  };
}

test('全量证据只允许同 SHA 复用；过期、环境不符、缺失和篡改均拒绝', async t => {
  const root = mkdtempSync(join(tmpdir(), 'creaone-full-evidence-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const fingerprints = releaseFingerprints();
  const candidate = await fullEvidence({
    root, name: 'win-full', gateId: 'winFull', platform: 'win32',
    fingerprint: fingerprints.full, runId: 300, id: 31,
  });
  const select = (overrides = {}) => selectReusableEvidence({
    releaseSha: SHA_A,
    suite: 'full',
    platform: 'win32',
    arch: 'x64',
    environment: environment('win32'),
    fingerprint: fingerprints.full,
    candidates: [candidate],
    repository: REPOSITORY,
    now: NOW,
    ...overrides,
  });
  assert.equal(select().selected.basis, 'same-sha');
  assert.equal(select({ releaseSha: SHA_B }).selected, null);

  const expired = await fullEvidence({
    root, name: 'expired', gateId: 'winFull', platform: 'win32',
    fingerprint: fingerprints.full, runId: 301, id: 32,
    createdAt: '2026-11-01T00:00:00Z',
  });
  assert.equal(select({ candidates: [expired] }).selected, null);
  assert.match(select({
    candidates: [{
      ...candidate,
      manifest: {
        ...candidate.manifest,
        environment: { ...candidate.manifest.environment, nodeVersion: '24.15.0' },
      },
    }],
  }).rejected[0].reason, /环境指纹不一致/u);
  const changedFingerprint = structuredClone(fingerprints.full);
  changedFingerprint.value = hash('other');
  assert.equal(select({ fingerprint: changedFingerprint }).selected, null);
  assert.equal(select({
    candidates: [{ ...candidate, blockedFull: true }],
  }).selected, null, '较新的同 SHA 失败 CI 记录必须阻断旧全量证据');

  write(candidate.directory, candidate.reportName, 'tampered');
  assert.throws(() => verifyEvidenceManifest({
    manifest: candidate.manifest,
    suite: 'full',
    platform: 'win32',
    arch: 'x64',
    environment: environment('win32'),
    fingerprint: fingerprints.full,
    repository: REPOSITORY,
    directory: candidate.directory,
    now: NOW,
  }), /摘要被篡改|大小被篡改/u);
  rmSync(join(candidate.directory, candidate.reportName));
  assert.throws(() => verifyEvidenceManifest({
    manifest: candidate.manifest,
    suite: 'full',
    platform: 'win32',
    arch: 'x64',
    environment: environment('win32'),
    fingerprint: fingerprints.full,
    repository: REPOSITORY,
    directory: candidate.directory,
    now: NOW,
  }), /证据文件缺失/u);
});

test('稳定性证据逐目标跨 SHA 复用；指纹、平台架构、环境、过期与篡改均拒绝', async t => {
  const root = mkdtempSync(join(tmpdir(), 'creaone-target-evidence-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const fingerprints = releaseFingerprints();
  const candidate = await stabilityEvidence({
    root, name: 'stable', platform: 'win32', fingerprints, runId: 400, id: 41,
    targetIds: ['acp-adapter', 'pi-adapter'],
  });
  const expected = Object.fromEntries(stabilityTargets('win32').map(target => [target.id, {
    file: target.file,
    pattern: target.pattern,
    fingerprint: fingerprints.stability.win32[target.id],
  }]));
  const select = (overrides = {}) => selectReusableStabilityTargets({
    releaseSha: SHA_B,
    platform: 'win32',
    arch: 'x64',
    environment: environment('win32'),
    targets: expected,
    candidates: [candidate],
    repository: REPOSITORY,
    now: NOW,
    ...overrides,
  });
  const selected = select();
  assert.equal(selected['acp-adapter'].action, 'reuse');
  assert.equal(selected['acp-adapter'].selection.basis, 'content-fingerprint');
  assert.equal(selected['database-writer'].action, 'run');
  assert.match(selected['database-writer'].rejected[0].reason, /缺少规定目标/u);

  const changedTargets = structuredClone(expected);
  changedTargets['acp-adapter'].fingerprint = {
    ...changedTargets['acp-adapter'].fingerprint,
    value: hash('different-target'),
  };
  assert.equal(select({ targets: changedTargets })['acp-adapter'].action, 'run');

  const wrongEnvironment = select({
    environment: { ...environment('win32'), runnerImage: 'windows-2022' },
  });
  assert.ok(Object.values(wrongEnvironment).every(item => item.action === 'run'));
  assert.throws(() => verifyStabilityEvidenceManifest({
    manifest: candidate.manifest,
    platform: 'darwin',
    arch: 'arm64',
    environment: environment('darwin'),
    repository: REPOSITORY,
    directory: candidate.directory,
    now: NOW,
  }), /平台不符/u);
  assert.throws(() => verifyStabilityEvidenceManifest({
    manifest: candidate.manifest,
    platform: 'win32',
    arch: 'arm64',
    environment: environment('win32'),
    repository: REPOSITORY,
    directory: candidate.directory,
    now: NOW,
  }), /架构不符/u);

  const expired = await stabilityEvidence({
    root, name: 'expired-stable', platform: 'win32', fingerprints, runId: 401,
    id: 42, targetIds: ['acp-adapter'], createdAt: '2026-11-01T00:00:00Z',
  });
  assert.equal(select({ candidates: [expired] })['acp-adapter'].action, 'run');
  assert.equal(select({
    candidates: [{ ...candidate, blockedTargets: ['acp-adapter'] }],
  })['acp-adapter'].action, 'run', '较新的相同指纹失败 CI 记录必须阻断旧稳定性证据');
  assert.equal(select({
    candidates: [{ ...candidate, blockedTargets: ['acp-adapter'] }],
  })['pi-adapter'].action, 'reuse', '未命中失败屏障的其他目标仍可复用');

  write(candidate.directory, 'stability-target-win32-x64-acp-adapter.json', 'tampered');
  assert.throws(() => verifyStabilityEvidenceManifest({
    manifest: candidate.manifest,
    platform: 'win32',
    arch: 'x64',
    environment: environment('win32'),
    repository: REPOSITORY,
    directory: candidate.directory,
    now: NOW,
  }), /摘要被篡改|大小被篡改/u);
});

test('同 SHA CI 全量完整通过时全部复用；部分稳定性目标缺失只补缺失目标', async t => {
  const root = mkdtempSync(join(tmpdir(), 'creaone-evidence-plan-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const fingerprints = releaseFingerprints();
  const candidates = {
    linuxFull: [await fullEvidence({
      root, name: 'linux', gateId: 'linuxFull', platform: 'linux',
      fingerprint: fingerprints.full, runId: 500, id: 51,
    })],
    winFull: [await fullEvidence({
      root, name: 'win-full', gateId: 'winFull', platform: 'win32',
      fingerprint: fingerprints.full, runId: 501, id: 52, runAttempt: 3,
    })],
    macFull: [await fullEvidence({
      root, name: 'mac-full', gateId: 'macFull', platform: 'darwin',
      fingerprint: fingerprints.full, runId: 502, id: 53,
    })],
    winStability: [await stabilityEvidence({
      root, name: 'win-stable', platform: 'win32', fingerprints, runId: 503,
      id: 54, targetIds: stabilityTargets('win32').map(target => target.id),
    })],
    macStability: [await stabilityEvidence({
      root, name: 'mac-stable', platform: 'darwin', fingerprints, runId: 504,
      id: 55, runAttempt: 2, targetIds: stabilityTargets('darwin').map(target => target.id),
    })],
  };
  const plan = buildEvidencePlan({
    releaseSha: SHA_A,
    repository: REPOSITORY,
    nodeVersion: '24.14.0',
    fingerprints,
    candidatesByGate: candidates,
    now: NOW,
  });
  for (const gate of Object.values(plan.gates)) {
    assert.equal(gate.action, 'reuse');
    if (gate.targets) {
      assert.ok(Object.values(gate.targets).every(target => target.action === 'reuse'));
    }
  }

  const partial = buildEvidencePlan({
    releaseSha: SHA_A,
    repository: REPOSITORY,
    nodeVersion: '24.14.0',
    fingerprints,
    candidatesByGate: {
      winStability: [await stabilityEvidence({
        root, name: 'partial', platform: 'win32', fingerprints, runId: 605,
        id: 56, targetIds: ['acp-adapter'],
      })],
    },
    now: NOW,
  });
  assert.equal(partial.gates.winStability.targets['acp-adapter'].action, 'reuse');
  assert.equal(partial.gates.winStability.targets['database-writer'].action, 'run');
  assert.equal(partial.gates.winStability.action, 'run');
});

test('跨 attempt 续跑按真实 artifact ID 逐目标复用，汇总后篡改与漏目标仍拒绝', async t => {
  const root = mkdtempSync(join(tmpdir(), 'creaone-attempt-evidence-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const fingerprints = releaseFingerprints();
  const candidates = {
    linuxFull: [await fullEvidence({
      root, name: 'linux', gateId: 'linuxFull', platform: 'linux',
      fingerprint: fingerprints.full, runId: 700, id: 71,
    })],
    winFull: [await fullEvidence({
      root, name: 'win', gateId: 'winFull', platform: 'win32',
      fingerprint: fingerprints.full, runId: 701, id: 72, runAttempt: 2,
    })],
    macFull: [await fullEvidence({
      root, name: 'mac', gateId: 'macFull', platform: 'darwin',
      fingerprint: fingerprints.full, runId: 702, id: 73,
    })],
  };
  const winTargets = stabilityTargets('win32').map(target => target.id);
  candidates.winStability = [];
  for (const [index, targetId] of winTargets.entries()) {
    candidates.winStability.push(await stabilityEvidence({
      root,
      name: `win-target-${targetId}`,
      platform: 'win32',
      fingerprints,
      runId: 710 + index,
      runAttempt: index % 3 + 1,
      id: 80 + index,
      targetIds: [targetId],
    }));
  }
  candidates.macStability = [await stabilityEvidence({
    root, name: 'mac-targets', platform: 'darwin', fingerprints, runId: 720,
    runAttempt: 3, id: 90,
    targetIds: stabilityTargets('darwin').map(target => target.id),
  })];
  const plan = buildEvidencePlan({
    releaseSha: SHA_A,
    repository: REPOSITORY,
    nodeVersion: '24.14.0',
    fingerprints,
    candidatesByGate: candidates,
    now: NOW,
  });
  const reusedRoot = join(root, 'reused');
  for (const gateId of ['linuxFull', 'winFull', 'macFull']) {
    const selected = plan.gates[gateId].selection;
    const source = candidates[gateId].find(item =>
      Number(item.artifact.id) === Number(selected.artifact.id));
    const destination = join(reusedRoot, gateId);
    cpSync(source.directory, destination, { recursive: true });
    const manifestPath = join(destination, 'evidence.json');
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    writeFileSync(manifestPath, JSON.stringify({
      ...manifest,
      sourceArtifact: { id: Number(source.artifact.id), name: source.artifact.name },
    }, null, 2) + '\n');
  }
  for (const [gateId, platform] of [['winStability', 'win32'], ['macStability', 'darwin']]) {
    for (const target of stabilityTargets(platform)) {
      const selected = plan.gates[gateId].targets[target.id].selection;
      const source = candidates[gateId].find(item =>
        Number(item.artifact.id) === Number(selected.artifact.id));
      const staged = stageReusedTargetEvidence({
        destinationRoot: reusedRoot,
        gateId,
        targetId: target.id,
        candidate: source,
        artifact: source.artifact,
      });
      assert.equal(staged.manifest.targets[target.id].id, target.id);
      assert.deepEqual(staged.manifest.sourceArtifact, {
        id: Number(source.artifact.id), name: source.artifact.name,
      });
      assert.equal(staged.manifest.runAttempt, source.manifest.runAttempt);
    }
  }
  const manifest = await finalizeValidationEvidence({
    plan,
    newRoot: join(root, 'empty-new'),
    reusedRoot,
    output: join(root, 'validation'),
    attemptAudit: { ok: true, violations: [] },
    version: '1.3.21',
    sha: SHA_A,
    repository: REPOSITORY,
    runId: 900,
    runAttempt: 3,
    now: NOW,
  });
  assert.equal(manifest.schemaVersion, 2);
  assert.equal(manifest.gates.length, 5);
  assert.equal(new Set(manifest.gates.find(gate => gate.id === 'winStability')
    .targets.map(target => target.runAttempt)).size, 3);
  verifyValidationManifest({
    manifest,
    version: '1.3.21',
    sha: SHA_A,
    repository: REPOSITORY,
    runId: 900,
  });

  const source = candidates.winStability[0];
  const tampered = join(
    reusedRoot,
    'winStability',
    `artifact-${source.artifact.id}-${winTargets[0]}`,
    `stability-target-win32-x64-${winTargets[0]}.json`,
  );
  writeFileSync(tampered, 'tampered after freeze\n');
  await assert.rejects(() => finalizeValidationEvidence({
    plan,
    newRoot: join(root, 'empty-new'),
    reusedRoot,
    output: join(root, 'validation-tampered'),
    attemptAudit: { ok: true, violations: [] },
    version: '1.3.21',
    sha: SHA_A,
    repository: REPOSITORY,
    runId: 900,
    runAttempt: 3,
    now: NOW,
  }), /被篡改/u);
});

test('验证汇总按来源 run/attempt 解析真实作业 ID，缺失、歧义、失败或冲突均拒绝', async t => {
  const root = mkdtempSync(join(tmpdir(), 'creaone-source-job-evidence-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const fingerprints = releaseFingerprints();
  const winJobName = 'platform (windows-2025, win32-x64, win32, x64, '
    + 'stability_win32, stability_targets_win32)';
  const macJobName = 'platform (macos-15, darwin-arm64, darwin, arm64, '
    + 'stability_mac, stability_targets_darwin)';
  const setSourceJob = (candidate, { jobId = null, jobKey, jobName }) => {
    candidate.manifest = { ...candidate.manifest, jobId, jobKey, jobName };
    writeFileSync(join(candidate.directory, 'evidence.json'),
      JSON.stringify(candidate.manifest, null, 2) + '\n');
    return candidate;
  };
  const candidates = {
    linuxFull: [setSourceJob(await fullEvidence({
      root, name: 'linux', gateId: 'linuxFull', platform: 'linux',
      fingerprint: fingerprints.full, runId: 700, id: 71,
    }), { jobKey: 'quick', jobName: 'quick' })],
    winFull: [setSourceJob(await fullEvidence({
      root, name: 'win', gateId: 'winFull', platform: 'win32',
      fingerprint: fingerprints.full, runId: 701, id: 72, runAttempt: 2,
    }), { jobKey: 'platform', jobName: 'platform' })],
    macFull: [setSourceJob(await fullEvidence({
      root, name: 'mac', gateId: 'macFull', platform: 'darwin',
      fingerprint: fingerprints.full, runId: 702, id: 73,
    }), { jobKey: 'platform', jobName: 'platform' })],
    winStability: [setSourceJob(await stabilityEvidence({
      root, name: 'win-stable', platform: 'win32', fingerprints, runId: 710, id: 80,
      targetIds: stabilityTargets('win32').map(target => target.id),
    }), { jobKey: 'platform', jobName: 'platform' })],
    macStability: [setSourceJob(await stabilityEvidence({
      root, name: 'mac-stable', platform: 'darwin', fingerprints, runId: 720,
      runAttempt: 3, id: 90,
      targetIds: stabilityTargets('darwin').map(target => target.id),
    }), { jobKey: 'platform', jobName: 'platform' })],
  };
  const plan = buildEvidencePlan({
    releaseSha: SHA_A,
    repository: REPOSITORY,
    nodeVersion: '24.14.0',
    fingerprints,
    candidatesByGate: candidates,
    now: NOW,
  });
  const reusedRoot = join(root, 'reused');
  for (const gateId of ['linuxFull', 'winFull', 'macFull']) {
    const selected = plan.gates[gateId].selection;
    const source = candidates[gateId].find(item =>
      Number(item.artifact.id) === Number(selected.artifact.id));
    const destination = join(reusedRoot, gateId);
    cpSync(source.directory, destination, { recursive: true });
    const manifestPath = join(destination, 'evidence.json');
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    writeFileSync(manifestPath, JSON.stringify({
      ...manifest,
      sourceArtifact: { id: Number(source.artifact.id), name: source.artifact.name },
    }, null, 2) + '\n');
  }
  for (const [gateId, platform] of [['winStability', 'win32'], ['macStability', 'darwin']]) {
    for (const target of stabilityTargets(platform)) {
      const selected = plan.gates[gateId].targets[target.id].selection;
      const source = candidates[gateId].find(item =>
        Number(item.artifact.id) === Number(selected.artifact.id));
      stageReusedTargetEvidence({
        destinationRoot: reusedRoot,
        gateId,
        targetId: target.id,
        candidate: source,
        artifact: source.artifact,
      });
    }
  }
  const jobsByAttempt = new Map([
    ['700/1', [{ id: 7001, name: 'quick', status: 'completed', conclusion: 'success' }]],
    ['701/2', [{ id: 7012, name: winJobName, status: 'completed', conclusion: 'success' }]],
    ['702/1', [{ id: 7021, name: macJobName, status: 'completed', conclusion: 'success' }]],
    ['710/1', [{ id: 7110, name: winJobName, status: 'completed', conclusion: 'success' }]],
    ['720/3', [{ id: 7220, name: macJobName, status: 'completed', conclusion: 'success' }]],
  ]);
  const jobsForRun = (runId, attempt) => jobsByAttempt.get(`${runId}/${attempt}`) || [];
  const baseInput = {
    plan,
    newRoot: join(root, 'empty-new'),
    reusedRoot,
    attemptAudit: { ok: true, violations: [] },
    version: '1.3.30',
    sha: SHA_A,
    repository: REPOSITORY,
    runId: 900,
    runAttempt: 3,
    now: NOW,
  };
  const manifest = await finalizeValidationEvidence({
    ...baseInput,
    output: join(root, 'validation'),
    jobsForRun,
  });
  const byName = new Map(manifest.requiredJobs.map(job => [job.name, job]));
  assert.equal(byName.get('linuxFull').id, 7001);
  assert.equal(byName.get('winFull').id, 7012);
  assert.equal(byName.get('macFull').id, 7021);
  for (const target of stabilityTargets('win32')) {
    assert.equal(byName.get(`winStability:${target.id}`).id, 7110);
  }
  for (const target of stabilityTargets('darwin')) {
    assert.equal(byName.get(`macStability:${target.id}`).id, 7220);
  }
  assert.ok(manifest.requiredJobs.every(job => /^[1-9]\d*$/u.test(String(job.id))));
  verifyValidationManifest({
    manifest,
    version: '1.3.30',
    sha: SHA_A,
    repository: REPOSITORY,
    runId: 900,
  });

  await assert.rejects(() => finalizeValidationEvidence({
    ...baseInput,
    output: join(root, 'validation-without-jobs'),
  }), /验证证据缺少真实作业 ID：linuxFull/u);
  await assert.rejects(() => finalizeValidationEvidence({
    ...baseInput,
    output: join(root, 'validation-missing-job'),
    jobsForRun: (runId, attempt) => runId === 701 ? [] : jobsForRun(runId, attempt),
  }), /缺少验证证据来源作业：winFull/u);
  await assert.rejects(() => finalizeValidationEvidence({
    ...baseInput,
    output: join(root, 'validation-failed-job'),
    jobsForRun: (runId, attempt) => runId === 701
      ? [{ id: 7012, name: winJobName, status: 'completed', conclusion: 'failure' }]
      : jobsForRun(runId, attempt),
  }), /验证证据来源作业未通过：winFull/u);
  await assert.rejects(() => finalizeValidationEvidence({
    ...baseInput,
    output: join(root, 'validation-ambiguous-job'),
    jobsForRun: (runId, attempt) => runId === 701
      ? [
        { id: 7012, name: winJobName, status: 'completed', conclusion: 'success' },
        { id: 7013, name: winJobName, status: 'completed', conclusion: 'success' },
      ]
      : jobsForRun(runId, attempt),
  }), /验证证据来源作业不唯一：winFull/u);
  assert.throws(() => selectEvidenceJobId({
    manifest: {
      runId: 701, runAttempt: 2, platform: 'win32', arch: 'x64',
      jobKey: 'platform', jobId: 12345,
    },
    label: 'winFull',
    jobs: [{ id: 7012, name: winJobName, status: 'completed', conclusion: 'success' }],
  }), /验证证据作业 ID 与来源不一致：winFull/u);
});
