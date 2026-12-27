import { appendFileSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import {
  stabilityTargetIds,
  stabilityTargets as stabilityTargetDefinitions,
} from './stability-evidence.mjs';
import { computeStabilityTargetFingerprints } from './stability-fingerprint.mjs';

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
  'test/bot-v2-productivity.test.mjs',
  'test/bot-roundtable.test.mjs',
  'test/session-router.test.mjs',
  'test/release-governance.test.mjs',
  'test/release-rehearsal.test.mjs',
  'test/acceptance-timeout.test.mjs',
  'test/macos-compatibility.test.mjs',
  'test/fastsh-acceleration.test.mjs',
  'test/ui-design-skill.test.mjs',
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
const rules = [
  {
    pattern: /^(?:common\/appearance\.|electron\/(?:window-appearance|system-fonts)\.|native\/system-fonts\/)/u,
    tests: () => ['test/window-appearance.test.mjs', 'test/system-fonts.test.mjs', 'test/foundation.test.mjs', 'renderer/test/appearance.test.mjs'],
    platform: true,
  },
  {
    pattern: /^test\/(?:acp-adapter|pi-adapter|package-cancel-cleanup|window-appearance|system-fonts|windows-stability|database-writer|write-recovery|workflow-queue|browser-host-lifecycle|message-queue|packaging-update|autonomous-collaboration-runtime|autonomous-orchestrator|task-reminders|project-control|bot-roundtable|session-router|release-governance|release-rehearsal|acceptance-timeout|macos-compatibility|fastsh-acceleration|ui-design-skill|mcp|mcp-sharing|personal-access-mcp|orchestrator-mcp|idea-integration|idea-routes|idea-builtin-migration|harness-install|harness-updates|background-update-scheduler|computer-use-(?:observations|read|driver|manager|assets|runtime|packaging|vision))\.test\.mjs$/u,
    tests: path => [path],
    platform: true,
  },
  {
    pattern: /^test\/(?:acp-adapter|pi-adapter|database-writer|write-recovery|package-cancel-cleanup|packaging-update|windows-stability|workflow-queue|browser-host-lifecycle|message-queue|autonomous-collaboration-runtime|autonomous-orchestrator|project-control|bot-roundtable)\.test\.mjs$/u,
    tests: path => [path],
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
      'test/autonomous-collaboration-runtime.test.mjs',
      'test/project-control.test.mjs',
      'test/bot-v2-productivity.test.mjs',
    ],
    platform: true,
  },
  {
    pattern: /^(?:src\/runtime\/project-control\.|src\/runtime\/routes\/project-control-routes\.|src\/storage\/project-control-repository\.|src\/shared\/project-control\.)/u,
    tests: () => [
      'test/project-control.test.mjs',
      'test/bot-v2-productivity.test.mjs',
      'test/task-navigation.test.mjs',
      'test/task-reminders.test.mjs',
    ],
    platform: true,
    stabilityFallback: true,
  },
  {
    pattern: /^(?:src\/runtime\/bot-roundtable\.|src\/runtime\/routes\/bot-roundtable-routes\.|src\/storage\/bot-roundtable-repository\.|src\/shared\/bot-roundtable\.)/u,
    tests: () => [
      'test/bot-roundtable.test.mjs',
      'test/project-control.test.mjs',
      'test/bot-v2-productivity.test.mjs',
      'test/database-writer.test.mjs',
    ],
    platform: true,
    stabilityFallback: true,
  },
  {
    pattern: /^(?:common\/memory-budget\.|src\/runtime\/(?:bot-productivity-tools|bot-usage|memory-context)\.|src\/shared\/schedule-natural-language\.)/u,
    tests: () => ['test/bot-v2-productivity.test.mjs', 'test/bot-roundtable.test.mjs', 'test/project-control.test.mjs'],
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
    pattern: /^src\/runtime\/(?:orchestrator-mcp|skill-prompt)\.|^assets\/builtin\/plugins\/(?:ui-design-craft|office-craft)\//u,
    tests: () => [
      'test/ui-design-skill.test.mjs',
      'test/skill-matching-regression.test.mjs',
      'test/windows-stability.test.mjs',
    ],
    platform: true,
  },
  {
    pattern: /^src\/runtime\/(?:execution-policy|progress-guard)\./u,
    tests: () => [
      'test/agent-efficiency.test.mjs',
      'test/agent-loop-errors.test.mjs',
      'test/agent-loop-telemetry.test.mjs',
      'test/scenes-agent.test.mjs',
    ],
    platform: false,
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
    pattern: /^(?:src\/runtime\/harnesses\/(?:claude-code-adapter|codex-adapter|native-adapter|types)\.|src\/runtime\/external-sessions\.)/u,
    tests: () => [
      'test/claude-code-adapter.test.mjs',
      'test/codex-adapter.test.mjs',
      'test/external-sessions.test.mjs',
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
    pattern: /^(?:scripts\/(?:package-windows|packaging-instrumentation|release-policy|release-package-layout)\.|src\/update\/|electron\/update)/u,
    tests: () => [
      'test/packaging-update.test.mjs',
      'test/harness-install.test.mjs',
      'test/harness-updates.test.mjs',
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

export function planCi(paths, options = {}) {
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
  let platform = false;
  let staticStability = false;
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
        if (rule.platform) selectedPlatform.add(file);
      }
      platform ||= rule.platform === true;
      staticStability ||= rule.stabilityFallback === true;
      if (hasFingerprintDiff && rule.stabilityFallback && !path.startsWith('test/')
        && !allTargets.some(target =>
          targetChangedForPath(options.baseFingerprints, options.headFingerprints, target, path))) {
        conservativeFallback = true;
      }
    }
  }
  const targetedStability = hasFingerprintDiff
    ? (conservativeFallback ? allTargets : stabilityTargets)
    : (staticStability ? allTargets : []);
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

function main() {
  const [source, ...rest] = process.argv.slice(2);
  if (!source) throw new Error('需要变更文件清单路径');
  const values = options(rest);
  const paths = source === '-' ? process.stdin.read() : readFileSync(source, 'utf8');
  let baseFingerprints = null;
  let headFingerprints = null;
  if (values.base && values.head && !values.base.startsWith('0000000')) {
    baseFingerprints = readFingerprints(values.base);
    headFingerprints = readFingerprints(values.head);
  }
  const plan = planCi(String(paths).split(/\r?\n/u), { baseFingerprints, headFingerprints });
  const nodeTests = plan.tests.filter(path => !path.startsWith('renderer/'));
  const rendererTests = plan.tests.filter(path => path.startsWith('renderer/'));
  const stabilityByPlatform = formatStabilityTargets(plan.stabilityTargets);
  const valuesOut = {
    docs_only: String(plan.docsOnly),
    full: String(plan.full),
    platform: String(plan.platform),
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
    reason: plan.reason,
  };
  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(process.env.GITHUB_OUTPUT, Object.entries(valuesOut).map(([key, value]) => `${key}=${value}\n`).join(''));
  }
  console.log(JSON.stringify(plan));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
