import { execFileSync } from 'node:child_process';
import {
  appendFileSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  evidenceArtifactName,
  selectReusableEvidence,
  selectReusableStabilityTargets,
  stabilityEvidenceArtifactName,
  verifyEvidenceManifest,
  verifyStabilityEvidenceManifest,
} from './evidence-ledger.mjs';
import {
  stabilityTargetIds,
  stabilityTargets as stabilityTargetDefinitions,
} from './stability-evidence.mjs';
import {
  computeReleaseFingerprints,
  computeStabilityTargetFingerprints,
} from './stability-fingerprint.mjs';

const docsPattern = /^(?:docs\/.*\.(?:md|markdown)$|README(?:\.[^/]+)?$|CHANGELOG(?:\.[^/]+)?$|LICENSE(?:\.[^/]+)?$|SECURITY\.md$|CONTRIBUTING\.md$)/iu;
const computerUseTests = [
  'test/computer-use-observations.test.mjs',
  'test/computer-use-read.test.mjs',
  'test/computer-use-driver.test.mjs',
  'test/computer-use-manager.test.mjs',
  'test/computer-use-assets.test.mjs',
  'test/computer-use-runtime.test.mjs',
  'test/computer-use-packaging.test.mjs',
  'test/computer-use-vision.test.mjs',
];
const platformSuite = [
  'test/pi-adapter.test.mjs',
  'test/acp-adapter.test.mjs',
  'test/database-writer.test.mjs',
  'test/package-cancel-cleanup.test.mjs',
  'test/window-appearance.test.mjs',
  'test/system-fonts.test.mjs',
  'test/windows-stability.test.mjs',
  'test/packaging-update.test.mjs',
  'test/autonomous-collaboration-runtime.test.mjs',
  'test/autonomous-orchestrator.test.mjs',
  'test/task-reminders.test.mjs',
  'test/project-control.test.mjs',
  'test/personal-assistant.test.mjs',
  'test/personal-assistant-recovery.test.mjs',
  'test/session-router.test.mjs',
  'test/release-governance.test.mjs',
  'test/release-rehearsal.test.mjs',
  'test/acceptance-timeout.test.mjs',
  'test/macos-compatibility.test.mjs',
  'test/fastsh-acceleration.test.mjs',
  'test/ui-design-skill.test.mjs',
  'test/motion-animation-skill.test.mjs',
  'test/mcp.test.mjs',
  'test/mcp-sharing.test.mjs',
  'test/personal-access-mcp.test.mjs',
  'test/orchestrator-mcp.test.mjs',
  'test/idea-integration.test.mjs',
  'test/idea-routes.test.mjs',
  'test/idea-builtin-migration.test.mjs',
  'test/harness-install.test.mjs',
  'test/harness-updates.test.mjs',
  'test/background-update-scheduler.test.mjs',
  ...computerUseTests,
];
const bothPlatforms = ['win32', 'darwin'];
const allPlatforms = () => [...bothPlatforms];
const platformMatrixRows = {
  win32: {
    os: 'windows-2025',
    key: 'win32-x64',
    platform: 'win32',
    arch: 'x64',
    full_output: 'platform_full_win32',
    stability_output: 'stability_win32',
    stability_targets_output: 'stability_targets_win32',
  },
  darwin: {
    os: 'macos-15',
    key: 'darwin-arm64',
    platform: 'darwin',
    arch: 'arm64',
    full_output: 'platform_full_darwin',
    stability_output: 'stability_mac',
    stability_targets_output: 'stability_targets_darwin',
  },
};

function rulePlatforms(rule) {
  if (Array.isArray(rule.platforms)) return rule.platforms;
  return rule.platform ? bothPlatforms : [];
}

const rules = [
  {
    pattern: /^(?:common\/appearance\.|electron\/(?:window-appearance|system-fonts)\.|native\/system-fonts\/)/u,
    tests: () => ['test/window-appearance.test.mjs', 'test/system-fonts.test.mjs', 'test/foundation.test.mjs', 'renderer/test/appearance.test.mjs'],
    platform: true,
  },
  {
    pattern: /^test\/windows-stability\.test\.mjs$/u,
    tests: path => [path],
    platforms: ['win32'],
    stabilityFallback: true,
  },
  {
    pattern: /^test\/macos-compatibility\.test\.mjs$/u,
    tests: path => [path],
    platforms: ['darwin'],
  },
  {
    pattern: /^test\/(?:acp-adapter|pi-adapter|package-cancel-cleanup|window-appearance|system-fonts|database-writer|write-recovery|workflow-queue|browser-host-lifecycle|message-queue|packaging-update|autonomous-collaboration-runtime|autonomous-orchestrator|task-reminders|project-control|personal-assistant(?:-recovery)?|session-router|context-delivery-efficiency|workflow-pipeline-recovery|release-governance|release-rehearsal|acceptance-timeout|fastsh-acceleration|ui-design-skill|motion-animation-skill|mcp|mcp-sharing|personal-access-mcp|orchestrator-mcp|idea-integration|idea-routes|idea-builtin-migration|harness-install|harness-updates|omp-status-and-updates|omp-magpie-integration|background-update-scheduler|computer-use-(?:observations|read|driver|manager|assets|runtime|packaging|vision))\.test\.mjs$/u,
    tests: path => [path],
    platform: true,
  },
  {
    pattern: /^test\/(?:acp-adapter|pi-adapter|database-writer|write-recovery|package-cancel-cleanup|packaging-update|workflow-queue|browser-host-lifecycle|message-queue|autonomous-collaboration-runtime|autonomous-orchestrator|project-control|personal-assistant(?:-recovery)?|context-delivery-efficiency|workflow-pipeline-recovery)\.test\.mjs$/u,
    tests: path => [path],
    platform: true,
    stabilityFallback: true,
  },
  {
    // 取消恢复与返工恢复的依赖（投递确认、会话路由）：无指纹的静态选路也进入稳定性，
    // 有指纹时由依赖闭包精确到 context-delivery-recovery、workflow-rework-recovery 等目标；测试仍由各自原规则选择。
    pattern: /^src\/runtime\/(?:context-delivery|task-state-recovery|harnesses\/session-router)\.ts$/u,
    tests: () => [],
    platform: true,
    stabilityFallback: true,
  },
  {
    pattern: /^test\/[^/]+\.test\.mjs$/u,
    tests: path => [path],
  },
  {
    pattern: /^test\/fixtures\/(?!release-history\/)/u,
    tests: () => [],
    platform: true,
    stabilityFallback: true,
  },
  {
    pattern: /^test\/fixtures\/release-history\//u,
    tests: () => ['test/release-resumable.test.mjs'],
    platform: false,
  },
  {
    pattern: /^src\/runtime\/routes\/activity-workspace-routes\./u,
    tests: () => [
      'test/task-usage.test.mjs',
      'test/task-history.test.mjs',
      'test/session-deletion.test.mjs',
      'test/workspace-order.test.mjs',
      'test/workspace-write-lock.test.mjs',
    ],
    platform: true,
  },
  {
    pattern: /^src\/runtime\/harnesses\/(?:pi-adapter|omp-acp)\./u,
    tests: () => ['test/pi-adapter.test.mjs', 'test/acp-adapter.test.mjs'],
    platform: true,
    stabilityFallback: true,
  },
  {
    pattern: /^src\/runtime\/harnesses\/(?:acp-adapter|jsonrpc-stdio)\./u,
    tests: () => ['test/acp-adapter.test.mjs', 'test/jsonrpc-stdio.test.mjs', 'test/pi-adapter.test.mjs'],
    platform: true,
    stabilityFallback: true,
  },
  {
    pattern: /^src\/platform\/process\./u,
    tests: () => ['test/agent-cli-environment.test.mjs', 'test/acp-adapter.test.mjs', 'test/pi-adapter.test.mjs',
      'test/package-cancel-cleanup.test.mjs'],
    platform: true,
    stabilityFallback: true,
  },
  {
    pattern: /^src\/storage\/(?:database-writer|database-write-worker|database-connection)\./u,
    tests: () => ['test/database-writer.test.mjs', 'test/write-recovery.test.mjs', 'test/project-control.test.mjs'],
    platform: true,
    stabilityFallback: true,
  },
  {
    pattern: /^src\/runtime\/(?:orchestrator|orchestrator-mcp|activity-results|message-queue)\./u,
    tests: () => [
      'test/orchestrator.test.mjs',
      'test/message-queue.test.mjs',
      'test/workflow-queue.test.mjs',
      'test/autonomous-orchestrator.test.mjs',
      'test/autonomous-collaboration-runtime.test.mjs',
      'test/task-reminders.test.mjs',
      'test/project-control.test.mjs',
    ],
    platform: true,
    stabilityFallback: true,
  },
  {
    pattern: /^src\/runtime\/harnesses\/session-router\./u,
    tests: () => [
      'test/session-router.test.mjs',
      'test/context-delivery-efficiency.test.mjs',
      'test/turn-reliability.test.mjs',
      'test/autonomous-collaboration-runtime.test.mjs',
      'test/project-control.test.mjs',
      'test/personal-assistant.test.mjs',
      'test/personal-assistant-recovery.test.mjs',
    ],
    platform: true,
  },
  {
    pattern: /^(?:src\/runtime\/project-control\.|src\/runtime\/routes\/project-control-routes\.|src\/storage\/project-control-repository\.|src\/shared\/project-control\.)/u,
    tests: () => [
      'test/project-control.test.mjs',
      'test/personal-assistant.test.mjs',
      'test/personal-assistant-recovery.test.mjs',
      'test/task-navigation.test.mjs',
      'test/task-reminders.test.mjs',
    ],
    platform: true,
    stabilityFallback: true,
  },
  {
    pattern: /^(?:src\/runtime\/(?:personal-assistant-service|assistant-tools)\.|src\/runtime\/routes\/personal-assistant-routes\.|src\/storage\/personal-assistant-repository\.|src\/shared\/personal-assistant\.)/u,
    tests: () => [
      'test/personal-assistant.test.mjs',
      'test/personal-assistant-recovery.test.mjs',
      'test/project-control.test.mjs',
      'test/database-writer.test.mjs',
    ],
    platform: true,
    stabilityFallback: true,
  },
  {
    pattern: /^(?:common\/memory-budget\.|src\/runtime\/memory-context\.|src\/shared\/schedule-natural-language\.)/u,
    tests: () => [
      'test/personal-assistant.test.mjs',
      'test/personal-assistant-recovery.test.mjs',
      'test/project-control.test.mjs',
    ],
    platform: true,
  },
  {
    pattern: /^electron\/window-restore\./u,
    tests: () => ['test/tray-low-memory.test.mjs', 'test/window-appearance.test.mjs'],
    platform: true,
    stabilityFallback: true,
  },
  {
    pattern: /^(?:src\/runtime\/fastsh\.|src\/tools\/fastsh-protocol\.|src\/runtime\/mcp-risk\.|src\/tools\/mcp-manager\.|src\/tools\/shell-tool\.)/u,
    tests: () => [
      'test/fastsh-acceleration.test.mjs',
      'test/mcp.test.mjs',
      'test/mcp-sharing.test.mjs',
      'test/personal-access-mcp.test.mjs',
      'test/orchestrator-mcp.test.mjs',
    ],
    platform: true,
  },
  {
    pattern: /^src\/runtime\/(?:orchestrator-mcp|skill-prompt|skill-tools)\.|^assets\/builtin\/plugins\/(?:ui-design-craft|office-craft|motion-animation-craft)\//u,
    tests: () => [
      'test/ui-design-skill.test.mjs',
      'test/motion-animation-skill.test.mjs',
      'test/skill-matching-regression.test.mjs',
      'test/turn-capabilities-accuracy.test.mjs',
      'test/windows-stability.test.mjs',
    ],
    platform: true,
  },
  {
    pattern: /^(?:common\/(?:model-specs|model-pricing|models-dev-match|reasoning-capabilities)\.|src\/runtime\/(?:models|models-dev-catalog|exchange-rate-service|routes\/models-routes)\.)/u,
    tests: () => [
      'test/model-spec-v2-discovery.test.mjs',
      'test/models-dev-catalog.test.mjs',
      'test/model-sync-and-protection.test.mjs',
      'test/unified-pricing-and-cost-ledger.test.mjs',
      'test/model-capabilities.test.mjs',
      'test/model-vision-detection.test.mjs',
    ],
    platform: true,
  },
  {
    pattern: /^src\/runtime\/(?:execution-policy|progress-guard|task-budget|prompt-cache-diagnostics|task-context|task-state-recovery|context-delivery|compaction-policy)\./u,
    tests: () => [
      'test/agent-efficiency.test.mjs',
      'test/agent-loop-errors.test.mjs',
      'test/agent-loop-telemetry.test.mjs',
      'test/scenes-agent.test.mjs',
      'test/task-budget-control.test.mjs',
      'test/cache-prefix-stability.test.mjs',
      'test/cache-continuity-optimization.test.mjs',
      'test/context-delivery-efficiency.test.mjs',
      'test/runtime-cost-control-e2e.test.mjs',
      'test/large-workspace-review-recovery.test.mjs',
      'test/context-efficiency-benchmark.test.mjs',
      'test/usage-diagnostics-export.test.mjs',
    ],
    platform: true,
  },
  {
    pattern: /^(?:src\/tools\/(?:office-tools|ooxml-utils|docx-editor|pptx-tools|xlsx-editor)\.|src\/shared\/office-format\.)/u,
    tests: () => [
      'test/office-plugins.test.mjs',
      'test/docx-fidelity.test.mjs',
      'test/pptx-xlsx-tools.test.mjs',
      'test/session-host-tools.test.mjs',
    ],
    platform: true,
  },
  {
    pattern: /^src\/integrations\/idea\//u,
    tests: () => [
      'test/idea-integration.test.mjs',
      'test/idea-routes.test.mjs',
      'test/idea-builtin-migration.test.mjs',
    ],
    platform: true,
  },
  {
    pattern: /^(?:src\/runtime\/harnesses\/(?:claude-code-adapter|claude-stream-merger|turn-outcome|codex-adapter|native-adapter|types)\.|src\/runtime\/external-sessions\.|src\/runtime\/runtime-diagnostics\.)/u,
    tests: () => [
      'test/claude-stream-merger.test.mjs',
      'test/claude-code-adapter.test.mjs',
      'test/turn-reliability.test.mjs',
      'test/codex-adapter.test.mjs',
      'test/external-sessions.test.mjs',
    ],
    platform: true,
  },
  {
    pattern: /^src\/runtime\/harnesses\/(?:install|install-channel|updates|cli-launch)\./u,
    tests: () => [
      'test/harness-install.test.mjs',
      'test/harness-updates.test.mjs',
      'test/omp-status-and-updates.test.mjs',
      'test/omp-magpie-integration.test.mjs',
      'test/cli-launch.test.mjs',
    ],
    platform: true,
  },
  {
    pattern: /^(?:src\/runtime\/browser-host|src\/platform\/browser-|electron\/browser-)/u,
    tests: () => ['test/browser-host-lifecycle.test.mjs'],
    platform: true,
    stabilityFallback: true,
  },
  {
    // 电脑操作：契约、Manager、原生驱动与宿主桥是平台敏感模块；helper 是子进程生命周期组件，
    // 源码变更时按保守口径触发现有全部稳定性目标。
    pattern: /^(?:common\/computer-use\.|src\/integrations\/computer-use\/|src\/tools\/desktop-tools\.|src\/runtime\/routes\/computer-use-routes\.|electron\/desktop-host\.|native\/desktop-helper\/)/u,
    tests: () => [...computerUseTests],
    platform: true,
    stabilityFallback: true,
  },
  {
    pattern: /^scripts\/package-windows\./u,
    tests: () => [
      'test/packaging-update.test.mjs',
      'test/harness-install.test.mjs',
      'test/harness-updates.test.mjs',
      'test/omp-status-and-updates.test.mjs',
      'test/omp-magpie-integration.test.mjs',
      'test/background-update-scheduler.test.mjs',
    ],
    platforms: ['win32'],
  },
  {
    pattern: /^(?:scripts\/(?:packaging-instrumentation|release-policy|release-package-layout)\.|src\/update\/|electron\/update)/u,
    tests: () => [
      'test/packaging-update.test.mjs',
      'test/harness-install.test.mjs',
      'test/harness-updates.test.mjs',
      'test/omp-status-and-updates.test.mjs',
      'test/omp-magpie-integration.test.mjs',
      'test/background-update-scheduler.test.mjs',
      'test/macos-compatibility.test.mjs',
    ],
    platform: true,
  },
  {
    pattern: /^renderer\/src\/utils\/orchestration\./u,
    tests: () => ['renderer/test/orchestration-ui.test.mjs'],
  },
];

const governanceScripts = /^(?:scripts\/(?:build-candidate-report|evidence-ledger|finalize-validation-evidence|release-auto|release-draft|release-error|release-gate|release-notes|release-policy|release-timing|resolve-release-evidence|verify-online-release|verify-release-manifest|verify-release-validation|verify-run-attempts|verify-validation-bundle)\.mjs|test\/release-resumable\.test\.mjs)$/u;

const alwaysFull = /^(?:package(?:-lock)?\.json|renderer\/package(?:-lock)?\.json|electron-builder\.yml|tsconfig[^/]*\.json|eslint\.config\.[^/]+|\.github\/|scripts\/|build\/|renderer\/vite\.config\.|renderer\/package\.json)/u;

export function allStabilityTargets() {
  return ['win32', 'darwin'].flatMap(platform =>
    stabilityTargetIds(platform).map(id => ({ platform, id })));
}

function stabilityFingerprintMap(fingerprints) {
  return fingerprints?.stability?.win32 && fingerprints?.stability?.darwin
    ? fingerprints.stability
    : fingerprints;
}

export function affectedStabilityTargets({ base, head }) {
  const baseMap = stabilityFingerprintMap(base);
  const headMap = stabilityFingerprintMap(head);
  const affected = [];
  for (const platform of ['win32', 'darwin']) {
    for (const id of stabilityTargetIds(platform)) {
      if (baseMap?.[platform]?.[id]?.value !== headMap?.[platform]?.[id]?.value) {
        affected.push({ platform, id });
      }
    }
  }
  return affected;
}

function fingerprintFileDigest(fingerprint, path) {
  return fingerprint?.files?.find(file => file.path === path)?.digest;
}

function targetChangedForPath(base, head, target, path) {
  const before = stabilityFingerprintMap(base)?.[target.platform]?.[target.id];
  const after = stabilityFingerprintMap(head)?.[target.platform]?.[target.id];
  if (!before || !after || before.value === after.value) return false;
  return fingerprintFileDigest(before, path) !== fingerprintFileDigest(after, path);
}

function formatStabilityTargets(targets) {
  const byPlatform = { win32: [], darwin: [] };
  for (const target of targets) byPlatform[target.platform].push(target.id);
  return byPlatform;
}

function platformDetails(paths, plan) {
  const byPlatform = { win32: new Set(), darwin: new Set() };
  const platforms = new Set();
  if (!plan.platform) {
    return { platforms: [], platformTestsByPlatform: { win32: [], darwin: [] } };
  }
  if (plan.full) {
    for (const platform of bothPlatforms) {
      platforms.add(platform);
      for (const file of plan.platformTests) byPlatform[platform].add(file);
    }
  } else {
    for (const path of paths) {
      if (docsPattern.test(path)) continue;
      for (const rule of rules.filter(item => item.pattern.test(path))) {
        for (const platform of rulePlatforms(rule)) {
          platforms.add(platform);
          for (const file of rule.tests(path)) byPlatform[platform].add(file);
        }
      }
    }
  }
  if (!platforms.size) {
    for (const platform of bothPlatforms) platforms.add(platform);
  }
  for (const platform of platforms) {
    if (!byPlatform[platform].size) {
      for (const file of plan.platformTests) byPlatform[platform].add(file);
    }
  }
  return {
    platforms: bothPlatforms.filter(platform => platforms.has(platform)),
    platformTestsByPlatform: {
      win32: [...byPlatform.win32].sort(),
      darwin: [...byPlatform.darwin].sort(),
    },
  };
}

function planRisk(paths, options = {}) {
  const changed = [...new Set(paths.map(path => path.trim().replaceAll('\\', '/')).filter(Boolean))].sort();
  const hasFingerprintDiff = Boolean(options.baseFingerprints && options.headFingerprints);
  const stabilityTargets = hasFingerprintDiff
    ? affectedStabilityTargets({ base: options.baseFingerprints, head: options.headFingerprints })
    : [];
  const allTargets = allStabilityTargets();
  const conservativelyDetectedTargets = () => (hasFingerprintDiff ? stabilityTargets : allTargets);
  const withStability = (plan, targets) => {
    const derivedPlatformTests = !plan.full && plan.platform && !plan.platformTests?.length
      ? [...new Set(targets.map(target =>
        stabilityTargetDefinitions(target.platform).find(item => item.id === target.id)?.file)
        .filter(Boolean))]
      : plan.platformTests;
    return {
      ...plan,
      platformTests: derivedPlatformTests,
      stability: targets.length > 0,
      stabilityTargets: targets,
    };
  };
  if (!changed.length) {
    return withStability({
      docsOnly: false, full: true, platform: true, tests: [], platformTests: platformSuite,
      changed,
      reason: '没有可识别的变更文件',
    }, conservativelyDetectedTargets());
  }
  if (changed.every(path => docsPattern.test(path))) {
    return withStability({
      docsOnly: true, full: false, platform: false, tests: [], platformTests: [], changed,
      reason: '仅文档变更',
    }, []);
  }
  if (changed.every(path => docsPattern.test(path) || governanceScripts.test(path))) {
    return withStability({
      docsOnly: false, full: true, platform: true, tests: [], platformTests: platformSuite,
      changed,
      reason: '仅治理/证据校验脚本变化：执行常规三层回归，稳定性按指纹闭包精确判定',
    }, stabilityTargets);
  }
  if (changed.some(path => alwaysFull.test(path))) {
    return withStability({
      docsOnly: false, full: true, platform: true, tests: [], platformTests: platformSuite,
      changed,
      reason: '依赖、构建配置、工作流或共享基础设施变化（稳定性按指纹闭包精确判定）',
    }, conservativelyDetectedTargets());
  }
  if (changed.every(path => docsPattern.test(path) || /^renderer\//u.test(path))
    && !changed.some(path => /^renderer\/src\/utils\/orchestration\./u.test(path))) {
    return withStability({
      docsOnly: false,
      full: true,
      platform: false,
      tests: [],
      platformTests: [],
      changed,
      reason: '仅 renderer UI 变化：Linux 回退全量，但不重复稳定性或可选平台全量',
    }, stabilityTargets);
  }
  const selected = new Set();
  const selectedPlatform = new Set();
  const selectedPlatforms = new Set();
  const staticStabilityPlatforms = new Set();
  let platform = false;
  let conservativeFallback = false;
  for (const path of changed) {
    if (docsPattern.test(path)) continue;
    const matched = rules.filter(rule => rule.pattern.test(path));
    if (!matched.length) {
      return withStability({
        docsOnly: false, full: true, platform: true, tests: [], platformTests: platformSuite,
        changed,
        reason: `无法可靠判断影响范围：${path}`,
      }, allTargets);
    }
    for (const rule of matched) {
      for (const file of rule.tests(path)) {
        selected.add(file);
        if (rulePlatforms(rule).length) selectedPlatform.add(file);
      }
      for (const selectedPlatformName of rulePlatforms(rule)) {
        selectedPlatforms.add(selectedPlatformName);
        if (rule.stabilityFallback) staticStabilityPlatforms.add(selectedPlatformName);
      }
      platform ||= rulePlatforms(rule).length > 0;
      if (hasFingerprintDiff && rule.stabilityFallback && !path.startsWith('test/')
        && !allTargets.some(target =>
          targetChangedForPath(options.baseFingerprints, options.headFingerprints, target, path))) {
        conservativeFallback = true;
      }
    }
  }
  const targetedStability = hasFingerprintDiff
    ? (conservativeFallback ? allTargets : stabilityTargets)
    : allTargets.filter(target => staticStabilityPlatforms.has(target.platform));
  return withStability({
    docsOnly: false,
    full: false,
    platform,
    tests: [...selected].sort(),
    platformTests: [...selectedPlatform].sort(),
    changed,
    reason: '仅运行明确映射的受影响模块测试',
  }, conservativeFallback ? allTargets : targetedStability);
}

function stabilityTargetReused(evidencePlan, platform, id) {
  const gate = platform === 'win32' ? 'winStability' : 'macStability';
  return evidencePlan?.gates?.[gate]?.targets?.[id]?.action === 'reuse';
}

function buildExecutionPlan(risk, paths, options) {
  const mode = options.mode || 'risk';
  if (mode === 'risk' || mode === 'release') return risk;
  const details = platformDetails(paths, risk);
  const requiredPlatforms = [...details.platforms];
  const requiredStabilityTargets = [...risk.stabilityTargets];
  let runPlatforms = [...requiredPlatforms];
  let coveredPlatforms = [...requiredPlatforms];
  let runStabilityTargets = [...requiredStabilityTargets];
  let coveredStabilityTargets = [...requiredStabilityTargets];
  let platformTestsByPlatform = {
    win32: [...details.platformTestsByPlatform.win32],
    darwin: [...details.platformTestsByPlatform.darwin],
  };
  let platformFullByPlatform = Object.fromEntries(bothPlatforms.map(platform => [
    platform, risk.platform && risk.full && requiredPlatforms.includes(platform),
  ]));
  let linuxFull = risk.full;
  let tests = risk.tests;
  let runLinux = true;
  let coveredLinux = true;
  let docsOnly = risk.docsOnly;
  let reason = risk.reason;

  if (mode === 'deferred') {
    runPlatforms = [];
    coveredPlatforms = [];
    runStabilityTargets = [];
    coveredStabilityTargets = [];
    platformTestsByPlatform = { win32: [], darwin: [] };
    platformFullByPlatform = { win32: false, darwin: false };
    linuxFull = false;
    tests = [];
    runLinux = false;
    coveredLinux = false;
    reason = `${risk.reason}；检测到开放 PR，由 PR synchronize 运行正式合入验证`;
  } else if (mode === 'development') {
    runPlatforms = [];
    coveredPlatforms = [];
    runStabilityTargets = [];
    coveredStabilityTargets = [];
    platformTestsByPlatform = { win32: [], darwin: [] };
    platformFullByPlatform = { win32: false, darwin: false };
    reason = `${risk.reason}；开发分支快速路径仅执行 Linux 检查`;
  } else if (mode === 'windows' || mode === 'macos' || mode === 'both') {
    const selected = mode === 'both' ? allPlatforms() : [mode === 'windows' ? 'win32' : 'darwin'];
    runPlatforms = selected;
    coveredPlatforms = [...selected];
    runStabilityTargets = risk.stabilityTargets.filter(target => selected.includes(target.platform));
    coveredStabilityTargets = [...runStabilityTargets];
    platformFullByPlatform = Object.fromEntries(bothPlatforms.map(platform => [platform, false]));
    platformTestsByPlatform = { win32: [], darwin: [] };
    for (const platform of selected) {
      const mapped = details.platformTestsByPlatform[platform] || [];
      if (risk.full || !mapped.length) {
        platformFullByPlatform[platform] = true;
      } else {
        platformTestsByPlatform[platform] = [...mapped];
      }
    }
    platformFullByPlatform = {
      win32: selected.includes('win32') && platformFullByPlatform.win32,
      darwin: selected.includes('darwin') && platformFullByPlatform.darwin,
    };
    docsOnly = false;
    reason = `${risk.reason}；手动专项范围：${selected.join(' + ')}`;
  } else if (mode === 'full' || mode === 'nightly') {
    runPlatforms = allPlatforms();
    coveredPlatforms = allPlatforms();
    runStabilityTargets = allStabilityTargets();
    coveredStabilityTargets = runStabilityTargets;
    platformTestsByPlatform = {
      win32: [...platformSuite],
      darwin: [...platformSuite],
    };
    platformFullByPlatform = { win32: true, darwin: true };
    linuxFull = true;
    docsOnly = false;
    reason = mode === 'nightly'
      ? '夜间验证：Linux、Windows、macOS 全量测试与双平台稳定性'
      : '手动全量验证：Linux、Windows、macOS 全量测试与双平台稳定性';
  } else if (mode !== 'merge') {
    throw new Error(`未知 CI 执行阶段：${mode}`);
  }

  if (options.linuxValidated === true && mode !== 'deferred') {
    linuxFull = false;
    tests = [];
    runLinux = false;
    coveredLinux = true;
    reason = `${reason}；复用同 SHA 已成功的 Linux 验证`;
  }

  if (mode === 'merge' && options.evidencePlan?.gates) {
    const evidencePlan = options.evidencePlan;
    const reusedPlatforms = new Set();
    const reusedTargets = [];
    const fullGateByPlatform = { win32: 'winFull', darwin: 'macFull' };
    if (evidencePlan.gates.linuxFull?.action === 'reuse') {
      linuxFull = false;
      tests = [];
      runLinux = false;
    }
    platformFullByPlatform = { win32: false, darwin: false };
    runPlatforms = [];
    platformTestsByPlatform = { win32: [], darwin: [] };
    runStabilityTargets = [];
    coveredPlatforms = [];
    coveredStabilityTargets = [];
    for (const platform of requiredPlatforms) {
      const fullReused = evidencePlan.gates[fullGateByPlatform[platform]]?.action === 'reuse';
      const platformRiskTargets = requiredStabilityTargets.filter(target => target.platform === platform);
      const targetRuns = platformRiskTargets.filter(target =>
        !stabilityTargetReused(evidencePlan, target.platform, target.id));
      for (const target of platformRiskTargets) {
        if (stabilityTargetReused(evidencePlan, target.platform, target.id)) reusedTargets.push(target);
      }
      runStabilityTargets.push(...targetRuns);
      coveredStabilityTargets.push(...platformRiskTargets);
      const mapped = details.platformTestsByPlatform[platform] || [];
      const needsFull = risk.full && !fullReused;
      const needsMapped = !risk.full && !fullReused && mapped.length > 0;
      const needsStability = targetRuns.length > 0;
      const scheduled = needsFull || needsMapped || needsStability;
      if (fullReused) {
        reusedPlatforms.add(platform);
        coveredPlatforms.push(platform);
      }
      if (!scheduled) continue;
      runPlatforms.push(platform);
      coveredPlatforms.push(platform);
      if (needsFull) platformFullByPlatform[platform] = true;
      if (!needsFull) {
        const derived = needsStability
          ? targetRuns.map(target =>
            stabilityTargetDefinitions(target.platform).find(item => item.id === target.id)?.file)
          : [];
        platformTestsByPlatform[platform] = [...new Set([
          ...(needsMapped ? mapped : []),
          ...derived.filter(Boolean),
        ])].sort();
      }
    }
    if (reusedPlatforms.size || reusedTargets.length) {
      reason = `${risk.reason}；复用现有可信主分支证据`;
    }
  }

  const platformTests = [...new Set(
    runPlatforms.flatMap(platform => platformTestsByPlatform[platform] || []),
  )].sort();
  const full = linuxFull || Object.values(platformFullByPlatform).some(Boolean);
  const coveredPlatformSet = new Set(coveredPlatforms);
  const coveredTargetSet = new Set(
    coveredStabilityTargets.map(target => `${target.platform}/${target.id}`),
  );
  const coverageComplete = mode !== 'deferred'
    && requiredPlatforms.every(platform => coveredPlatformSet.has(platform))
    && requiredStabilityTargets.every(target => coveredTargetSet.has(`${target.platform}/${target.id}`));
  return {
    ...risk,
    docsOnly,
    full,
    platform: runPlatforms.length > 0,
    platformTests,
    stability: runStabilityTargets.length > 0,
    stabilityTargets: runStabilityTargets,
    tests,
    changed: risk.changed,
    reason,
    mode,
    runLinux,
    coveredLinux,
    linuxFull,
    platforms: runPlatforms,
    platformFullByPlatform,
    platformTestsByPlatform,
    requiredPlatforms,
    coveredPlatforms: bothPlatforms.filter(platform => coveredPlatforms.includes(platform)),
    requiredStabilityTargets,
    coveredStabilityTargets,
    coverageComplete,
  };
}

export function planCi(paths, options = {}) {
  const normalized = [...new Set(paths.map(path => path.trim().replaceAll('\\', '/')).filter(Boolean))].sort();
  const risk = planRisk(normalized, options);
  return buildExecutionPlan(risk, normalized, options);
}

function options(argv) {
  return Object.fromEntries(argv.reduce((pairs, value, index, all) => {
    if (value.startsWith('--')) pairs.push([value.slice(2), all[index + 1]]);
    return pairs;
  }, []));
}

function readFingerprints(revision) {
  try {
    return computeStabilityTargetFingerprints({ revision });
  } catch {
    return null;
  }
}

function ghJson(args) {
  return JSON.parse(execFileSync('gh', args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 32 * 1024 * 1024,
  }).trim() || '{}');
}

function emptyEvidencePlan() {
  const targets = Object.fromEntries(allStabilityTargets().map(target => [
    `${target.platform}/${target.id}`, { action: 'run' },
  ]));
  return {
    gates: {
      linuxFull: { action: 'run' },
      winFull: { action: 'run' },
      macFull: { action: 'run' },
      winStability: {
        action: 'run',
        targets: Object.fromEntries(stabilityTargetIds('win32').map(id => [
          id, targets[`win32/${id}`],
        ])),
      },
      macStability: {
        action: 'run',
        targets: Object.fromEntries(stabilityTargetIds('darwin').map(id => [
          id, targets[`darwin/${id}`],
        ])),
      },
    },
  };
}

export async function resolveSameShaCiEvidence({
  repository,
  sha,
  nodeVersion,
  downloadDir,
  now = new Date(),
}) {
  const plan = emptyEvidencePlan();
  if (!repository || !sha || !nodeVersion || !downloadDir) {
    throw new Error('解析同 SHA CI 证据需要 repository、sha、node-version 与 download-dir');
  }
  const runs = ghJson([
    'api',
    `repos/${repository}/actions/runs?head_sha=${sha}&per_page=100`,
  ]).workflow_runs || [];
  const relevant = runs
    .filter(run =>
      run.status === 'completed'
      && run.head_branch === 'main'
      && run.head_sha === sha
      && run.path === '.github/workflows/ci.yml')
    .sort((left, right) =>
      (Date.parse(right.created_at) || 0) - (Date.parse(left.created_at) || 0)
      || Number(right.id) - Number(left.id))[0];
  if (!relevant || relevant.conclusion !== 'success') return plan;

  const artifacts = ghJson([
    'api',
    `repos/${repository}/actions/runs/${relevant.id}/artifacts?per_page=100`,
  ]).artifacts || [];
  const fingerprints = computeReleaseFingerprints({ revision: sha });
  const artifactRoot = join(downloadDir, 'artifacts');
  rmSync(artifactRoot, { recursive: true, force: true });
  mkdirSync(artifactRoot, { recursive: true });
  const download = artifact => {
    const directory = join(artifactRoot, String(artifact.id));
    execFileSync('gh', [
      'run', 'download', String(relevant.id),
      '--repo', repository,
      '--name', artifact.name,
      '--dir', directory,
    ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    return {
      directory,
      manifest: JSON.parse(readFileSync(join(directory, 'evidence.json'), 'utf8')),
    };
  };
  const sameAttempt = manifest =>
    manifest?.sourceSha === sha
    && Number(manifest.runId) === Number(relevant.id)
    && Number(manifest.runAttempt) === Number(relevant.run_attempt);

  const fullGates = [
    {
      gate: 'linuxFull', platform: 'linux', arch: 'x64', runnerImage: 'ubuntu-24.04',
      artifact: evidenceArtifactName('linux', 'x64', 'full', fingerprints.full),
    },
    {
      gate: 'winFull', platform: 'win32', arch: 'x64', runnerImage: 'windows-2025',
      artifact: evidenceArtifactName('win32', 'x64', 'full', fingerprints.full),
    },
    {
      gate: 'macFull', platform: 'darwin', arch: 'arm64', runnerImage: 'macos-15',
      artifact: evidenceArtifactName('darwin', 'arm64', 'full', fingerprints.full),
    },
  ];
  for (const gate of fullGates) {
    const artifact = artifacts.find(item => item.name === gate.artifact && !item.expired);
    if (!artifact) continue;
    try {
      const { directory, manifest } = download(artifact);
      if (!sameAttempt(manifest)) continue;
      const environment = {
        platform: gate.platform,
        arch: gate.arch,
        nodeVersion,
        runnerImage: gate.runnerImage,
      };
      verifyEvidenceManifest({
        manifest,
        suite: 'full',
        platform: gate.platform,
        arch: gate.arch,
        environment,
        fingerprint: fingerprints.full,
        repository,
        directory,
        now,
      });
      const selected = selectReusableEvidence({
        releaseSha: sha,
        suite: 'full',
        platform: gate.platform,
        arch: gate.arch,
        environment,
        fingerprint: fingerprints.full,
        candidates: [{ manifest, artifact }],
        repository,
        now,
      });
      if (selected.selected) plan.gates[gate.gate].action = 'reuse';
    } catch {
      plan.gates[gate.gate].action = 'run';
    }
  }

  for (const platform of bothPlatforms) {
    const gateId = platform === 'win32' ? 'winStability' : 'macStability';
    const arch = platform === 'win32' ? 'x64' : 'arm64';
    const runnerImage = platform === 'win32' ? 'windows-2025' : 'macos-15';
    const environment = { platform, arch, nodeVersion, runnerImage };
    const prefix = `ci-evidence-${platform === 'win32' ? 'win32-x64' : 'darwin-arm64'}-stability-`;
    const candidates = [];
    for (const artifact of artifacts.filter(item => item.name.startsWith(prefix) && !item.expired)) {
      try {
        const { directory, manifest } = download(artifact);
        if (!sameAttempt(manifest)) continue;
        if (artifact.name !== stabilityEvidenceArtifactName(
          platform, arch, manifest.runId, manifest.runAttempt,
        )) continue;
        verifyStabilityEvidenceManifest({
          manifest,
          platform,
          arch,
          environment,
          repository,
          directory,
          now,
        });
        candidates.push({ manifest, artifact });
      } catch {
        continue;
      }
    }
    const expected = Object.fromEntries(stabilityTargetDefinitions(platform).map(target => [
      target.id,
      {
        file: target.file,
        pattern: target.pattern,
        fingerprint: fingerprints.stability[platform][target.id],
      },
    ]));
    const selections = selectReusableStabilityTargets({
      releaseSha: sha,
      platform,
      arch,
      environment,
      targets: expected,
      candidates,
      repository,
      now,
    });
    let reused = 0;
    for (const [id, selection] of Object.entries(selections)) {
      if (selection.action === 'reuse') {
        plan.gates[gateId].targets[id].action = 'reuse';
        reused += 1;
      }
    }
    plan.gates[gateId].action = reused === stabilityTargetIds(platform).length ? 'reuse' : 'run';
  }
  rmSync(artifactRoot, { recursive: true, force: true });
  return plan;
}

function linuxValidationManifest({
  repository,
  sha,
  nodeVersion,
  runId,
  runAttempt,
  plan,
}) {
  return {
    schemaVersion: 1,
    kind: 'creaone-ci-linux-validation',
    sourceSha: sha,
    repository,
    workflow: '.github/workflows/ci.yml',
    runId: Number(runId),
    runAttempt: Number(runAttempt),
    platform: 'linux',
    arch: 'x64',
    runnerImage: 'ubuntu-24.04',
    nodeVersion,
    docsOnly: Boolean(plan.docsOnly),
    linuxFull: Boolean(plan.linuxFull ?? plan.full),
    tests: [...new Set(plan.tests || [])].sort(),
  };
}

function sameLinuxValidationScope(manifest, expected) {
  return manifest?.docsOnly === expected.docsOnly
    && manifest?.linuxFull === expected.linuxFull
    && Array.isArray(manifest?.tests)
    && JSON.stringify(manifest.tests) === JSON.stringify(expected.tests);
}

export async function resolveSameShaLinuxValidation({
  repository,
  sha,
  nodeVersion,
  downloadDir,
  expectedPlan,
  now = new Date(),
}) {
  if (!repository || !sha || !nodeVersion || !downloadDir || !expectedPlan) {
    throw new Error('解析同 SHA Linux 验证需要 repository、sha、node-version、download-dir 与 expected-plan');
  }
  const expected = linuxValidationManifest({
    repository,
    sha,
    nodeVersion,
    runId: 0,
    runAttempt: 0,
    plan: expectedPlan,
  });
  const runs = ghJson([
    'api',
    `repos/${repository}/actions/runs?head_sha=${sha}&per_page=100`,
  ]).workflow_runs || [];
  const relevant = runs
    .filter(run =>
      run.status === 'completed'
      && run.head_sha === sha
      && run.path === '.github/workflows/ci.yml'
      && ['push', 'pull_request'].includes(run.event))
    .sort((left, right) =>
      (Date.parse(right.created_at) || 0) - (Date.parse(left.created_at) || 0)
      || Number(right.id) - Number(left.id));
  const artifactRoot = join(downloadDir, 'linux-validation');
  rmSync(artifactRoot, { recursive: true, force: true });
  mkdirSync(artifactRoot, { recursive: true });
  try {
    for (const run of relevant) {
      if (run.conclusion !== 'success') return false;
      const jobs = ghJson([
        'api',
        `repos/${repository}/actions/runs/${run.id}/jobs?filter=latest&per_page=100`,
      ]).jobs || [];
      if (!jobs.some(job => job.name === 'quick' && job.conclusion === 'success')) continue;
      const artifacts = ghJson([
        'api',
        `repos/${repository}/actions/runs/${run.id}/artifacts?per_page=100`,
      ]).artifacts || [];
      const artifactName = `ci-linux-validation-${run.id}-${run.run_attempt}`;
      const artifact = artifacts.find(item =>
        item.name === artifactName
        && item.expired === false
        && /^[1-9]\d*$/u.test(String(item.id))
        && Date.parse(item.expires_at) > now.getTime());
      if (!artifact) continue;
      try {
        const directory = join(artifactRoot, String(run.id));
        execFileSync('gh', [
          'run', 'download', String(run.id),
          '--repo', repository,
          '--name', artifactName,
          '--dir', directory,
        ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
        const manifest = JSON.parse(readFileSync(
          join(directory, 'ci-linux-validation.json'),
          'utf8',
        ));
        const identityMatches = manifest.schemaVersion === 1
          && manifest.kind === expected.kind
          && manifest.sourceSha === sha
          && manifest.repository === repository
          && manifest.workflow === expected.workflow
          && Number(manifest.runId) === Number(run.id)
          && Number(manifest.runAttempt) === Number(run.run_attempt)
          && manifest.platform === expected.platform
          && manifest.arch === expected.arch
          && manifest.runnerImage === expected.runnerImage
          && manifest.nodeVersion === expected.nodeVersion;
        if (identityMatches && sameLinuxValidationScope(manifest, expected)) return true;
      } catch {
        continue;
      }
    }
    return false;
  } finally {
    rmSync(artifactRoot, { recursive: true, force: true });
  }
}

async function main() {
  const [source, ...rest] = process.argv.slice(2);
  const values = options(rest);
  if (source === '--resolve-same-sha') {
    let evidencePlan;
    try {
      evidencePlan = await resolveSameShaCiEvidence({
        repository: values.repository || process.env.GITHUB_REPOSITORY,
        sha: values.sha,
        nodeVersion: values['node-version'],
        downloadDir: values['download-dir'],
      });
    } catch (error) {
      console.error(`同 SHA CI 证据不可复用，回退执行缺失门禁：${error.message}`);
      evidencePlan = emptyEvidencePlan();
    }
    mkdirSync(dirname(resolve(values.output)), { recursive: true });
    writeFileSync(resolve(values.output), JSON.stringify(evidencePlan, null, 2) + '\n');
    return;
  }
  if (!source) throw new Error('需要变更文件清单路径');
  const paths = source === '-' ? process.stdin.read() : readFileSync(source, 'utf8');
  let evidencePlan = null;
  if (values['evidence-plan']) {
    try {
      evidencePlan = JSON.parse(readFileSync(values['evidence-plan'], 'utf8'));
    } catch {
      evidencePlan = null;
    }
  }
  let baseFingerprints = null;
  let headFingerprints = null;
  if (values.base && values.head && !values.base.startsWith('0000000')) {
    baseFingerprints = readFingerprints(values.base);
    headFingerprints = readFingerprints(values.head);
  }
  const planOptions = {
    baseFingerprints,
    headFingerprints,
    mode: values.mode,
    evidencePlan,
  };
  const planPaths = String(paths).split(/\r?\n/u);
  let plan = planCi(planPaths, planOptions);
  if (values['reuse-same-sha-linux'] === 'true') {
    let linuxValidated = false;
    try {
      if (plan.runLinux !== false) {
        linuxValidated = await resolveSameShaLinuxValidation({
          repository: values.repository || process.env.GITHUB_REPOSITORY,
          sha: values.sha,
          nodeVersion: values['node-version'] || process.env.NODE_VERSION,
          downloadDir: values['download-dir'],
          expectedPlan: plan,
        });
      }
    } catch (error) {
      console.error(`同 SHA Linux 验证不可复用，回退执行：${error.message}`);
      linuxValidated = false;
    }
    if (linuxValidated) plan = planCi(planPaths, { ...planOptions, linuxValidated: true });
  }
  if (values['linux-manifest'] && plan.runLinux !== false) {
    const manifest = linuxValidationManifest({
      repository: process.env.GITHUB_REPOSITORY,
      sha: process.env.CI_TESTED_SHA,
      nodeVersion: process.env.NODE_VERSION,
      runId: process.env.GITHUB_RUN_ID,
      runAttempt: process.env.GITHUB_RUN_ATTEMPT,
      plan,
    });
    mkdirSync(dirname(resolve(values['linux-manifest'])), { recursive: true });
    writeFileSync(
      resolve(values['linux-manifest']),
      JSON.stringify(manifest, null, 2) + '\n',
    );
  }
  const nodeTests = plan.tests.filter(path => !path.startsWith('renderer/'));
  const rendererTests = plan.tests.filter(path => path.startsWith('renderer/'));
  const stabilityByPlatform = formatStabilityTargets(plan.stabilityTargets);
  const platforms = plan.platforms ?? (plan.platform ? bothPlatforms : []);
  const platformFullByPlatform = plan.platformFullByPlatform
    ?? Object.fromEntries(bothPlatforms.map(platform => [
      platform, plan.full && platforms.includes(platform),
    ]));
  const platformTestsByPlatform = plan.platformTestsByPlatform
    ?? Object.fromEntries(bothPlatforms.map(platform => [
      platform, platforms.includes(platform) ? plan.platformTests : [],
    ]));
  const requiredPlatforms = plan.requiredPlatforms ?? platforms;
  const coveredPlatforms = plan.coveredPlatforms ?? platforms;
  const requiredStabilityTargets = plan.requiredStabilityTargets ?? plan.stabilityTargets;
  const coveredStabilityTargets = plan.coveredStabilityTargets ?? plan.stabilityTargets;
  const platformExcludes = bothPlatforms
    .filter(platform => !platforms.includes(platform))
    .map(platform => platformMatrixRows[platform]);
  const valuesOut = {
    mode: plan.mode ?? 'risk',
    docs_only: String(plan.docsOnly),
    full: String(plan.full),
    linux_full: String(plan.linuxFull ?? plan.full),
    run_linux: String(plan.runLinux ?? true),
    covered_linux: String(plan.coveredLinux ?? true),
    platform: String(plan.platform),
    platforms: JSON.stringify(platforms),
    platform_excludes: JSON.stringify(platformExcludes),
    platform_full_win32: String(platformFullByPlatform.win32),
    platform_full_darwin: String(platformFullByPlatform.darwin),
    platform_tests_win32: JSON.stringify(platformTestsByPlatform.win32 || []),
    platform_tests_darwin: JSON.stringify(platformTestsByPlatform.darwin || []),
    platform_tests_by_platform: JSON.stringify(platformTestsByPlatform),
    stability: String(plan.stability),
    tests: JSON.stringify(plan.tests),
    platform_tests: JSON.stringify(plan.platformTests),
    node_tests: JSON.stringify(nodeTests),
    renderer_tests: JSON.stringify(rendererTests),
    changed_files: JSON.stringify(plan.docsOnly ? plan.changed : []),
    stability_targets_win32: JSON.stringify(stabilityByPlatform.win32),
    stability_targets_darwin: JSON.stringify(stabilityByPlatform.darwin),
    stability_win32: String(stabilityByPlatform.win32.length > 0),
    stability_mac: String(stabilityByPlatform.darwin.length > 0),
    required_platforms: JSON.stringify(requiredPlatforms),
    covered_platforms: JSON.stringify(coveredPlatforms),
    required_stability_targets: JSON.stringify(requiredStabilityTargets),
    covered_stability_targets: JSON.stringify(coveredStabilityTargets),
    coverage_complete: String(plan.coverageComplete ?? true),
    reason: plan.reason,
  };
  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(process.env.GITHUB_OUTPUT, Object.entries(valuesOut).map(([key, value]) => `${key}=${value}\n`).join(''));
  }
  console.log(JSON.stringify(plan));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
