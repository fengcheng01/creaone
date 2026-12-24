import { appendFileSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const docsPattern = /^(?:docs\/.*\.(?:md|markdown)$|README(?:\.[^/]+)?$|CHANGELOG(?:\.[^/]+)?$|LICENSE(?:\.[^/]+)?$|SECURITY\.md$|CONTRIBUTING\.md$)/iu;
const platformSuite = [
  'test/pi-adapter.test.mjs',
  'test/acp-adapter.test.mjs',
  'test/database-writer.test.mjs',
  'test/package-cancel-cleanup.test.mjs',
  'test/window-appearance.test.mjs',
  'test/windows-stability.test.mjs',
  'test/packaging-update.test.mjs',
  'test/autonomous-collaboration-runtime.test.mjs',
  'test/autonomous-orchestrator.test.mjs',
  'test/task-reminders.test.mjs',
  'test/session-router.test.mjs',
  'test/release-governance.test.mjs',
  'test/release-rehearsal.test.mjs',
  'test/acceptance-timeout.test.mjs',
  'test/macos-compatibility.test.mjs',
  'test/fastsh-acceleration.test.mjs',
  'test/ui-design-skill.test.mjs',
];
const rules = [
  {
    pattern: /^test\/(?:acp-adapter|pi-adapter|package-cancel-cleanup|window-appearance|windows-stability|database-writer|write-recovery|packaging-update|autonomous-collaboration-runtime|autonomous-orchestrator|task-reminders|session-router|release-governance|release-rehearsal|acceptance-timeout|macos-compatibility|fastsh-acceleration|ui-design-skill)\.test\.mjs$/u,
    tests: path => [path],
    platform: true,
  },
  {
    pattern: /^test\/[^/]+\.test\.mjs$/u,
    tests: path => [path],
  },
  {
    pattern: /^src\/runtime\/harnesses\/(?:pi-adapter|omp-acp)\./u,
    tests: () => ['test/pi-adapter.test.mjs', 'test/acp-adapter.test.mjs'],
    platform: true,
  },
  {
    pattern: /^src\/runtime\/harnesses\/(?:acp-adapter|jsonrpc-stdio)\./u,
    tests: () => ['test/acp-adapter.test.mjs', 'test/jsonrpc-stdio.test.mjs', 'test/pi-adapter.test.mjs'],
    platform: true,
  },
  {
    pattern: /^src\/platform\/process\./u,
    tests: () => ['test/agent-cli-environment.test.mjs', 'test/acp-adapter.test.mjs', 'test/pi-adapter.test.mjs',
      'test/package-cancel-cleanup.test.mjs'],
    platform: true,
  },
  {
    pattern: /^src\/storage\/(?:database-writer|database-write-worker|database-connection)\./u,
    tests: () => ['test/database-writer.test.mjs', 'test/write-recovery.test.mjs'],
    platform: true,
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
    ],
    platform: true,
  },
  {
    pattern: /^src\/runtime\/harnesses\/session-router\./u,
    tests: () => [
      'test/session-router.test.mjs',
      'test/autonomous-collaboration-runtime.test.mjs',
    ],
    platform: true,
  },
  {
    pattern: /^electron\/window-restore\./u,
    tests: () => ['test/tray-low-memory.test.mjs', 'test/window-appearance.test.mjs'],
    platform: true,
  },
  {
    pattern: /^renderer\/src\/utils\/orchestration\./u,
    tests: () => ['renderer/test/orchestration-ui.test.mjs'],
  },
];

const alwaysFull = /^(?:package(?:-lock)?\.json|renderer\/package(?:-lock)?\.json|electron-builder\.yml|tsconfig[^/]*\.json|eslint\.config\.[^/]+|\.github\/|scripts\/|build\/|renderer\/vite\.config\.|renderer\/package\.json)/u;

/**
 * 只对边界明确的模块做裁剪；任何无法证明影响面的变化都回退全量。
 * 依赖、构建配置、共享契约和脚本始终跑全量，避免“影响分析比测试更不可靠”。
 */
export function planCi(paths) {
  const changed = [...new Set(paths.map(path => path.trim().replaceAll('\\', '/')).filter(Boolean))].sort();
  if (!changed.length) {
    return {
      docsOnly: false, full: true, platform: true, tests: [], platformTests: platformSuite,
      reason: '没有可识别的变更文件',
    };
  }
  if (changed.every(path => docsPattern.test(path))) {
    return {
      docsOnly: true, full: false, platform: false, tests: [], platformTests: [], changed,
      reason: '仅文档变更',
    };
  }
  if (changed.some(path => alwaysFull.test(path))) {
    return {
      docsOnly: false, full: true, platform: true, tests: [], platformTests: platformSuite,
      reason: '依赖、构建配置、工作流或共享基础设施变化',
    };
  }
  const selected = new Set();
  const selectedPlatform = new Set();
  let platform = false;
  for (const path of changed) {
    if (docsPattern.test(path)) continue;
    const matched = rules.filter(rule => rule.pattern.test(path));
    if (!matched.length) {
      return {
        docsOnly: false, full: true, platform: true, tests: [], platformTests: platformSuite,
        reason: `无法可靠判断影响范围：${path}`,
      };
    }
    for (const rule of matched) {
      for (const file of rule.tests(path)) {
        selected.add(file);
        if (rule.platform) selectedPlatform.add(file);
      }
      platform ||= rule.platform === true;
    }
  }
  return {
    docsOnly: false,
    full: false,
    platform,
    tests: [...selected].sort(),
    platformTests: [...selectedPlatform].sort(),
    reason: '仅运行明确映射的受影响模块测试',
  };
}

function main() {
  const source = process.argv[2];
  if (!source) throw new Error('需要变更文件清单路径');
  const paths = source === '-' ? process.stdin.read() : readFileSync(source, 'utf8');
  const plan = planCi(String(paths).split(/\r?\n/u));
  const nodeTests = plan.tests.filter(path => !path.startsWith('renderer/'));
  const rendererTests = plan.tests.filter(path => path.startsWith('renderer/'));
  const values = {
    docs_only: String(plan.docsOnly),
    full: String(plan.full),
    platform: String(plan.platform),
    tests: JSON.stringify(plan.tests),
    platform_tests: JSON.stringify(plan.platformTests),
    node_tests: JSON.stringify(nodeTests),
    renderer_tests: JSON.stringify(rendererTests),
    changed_files: JSON.stringify(plan.docsOnly ? plan.changed : []),
    reason: plan.reason,
  };
  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(process.env.GITHUB_OUTPUT, Object.entries(values).map(([key, value]) => `${key}=${value}\n`).join(''));
  }
  console.log(JSON.stringify(plan));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
