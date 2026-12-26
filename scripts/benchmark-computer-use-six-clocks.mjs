import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DesktopControlManager } from '../src/integrations/computer-use/manager.ts';
import { createSimulatedDesktop, sampleDesktop } from '../src/integrations/computer-use/simulated-driver.ts';
import { PermissionGate } from '../src/runtime/permission-gate.ts';
import { Store } from '../src/storage/db.ts';

/**
 * Six Clocks A/B 基准对照脚本：
 * 在同一任务（绑定 -> 观察/读取 -> 填写标题 -> 切换复选框 -> 状态核对）上对比
 * 「语义优先路径」与「按需截图路径」的端到端耗时、分段时钟、截图次数、图片字节与 STALE_REF。
 * 数据完全脱敏，不含任何业务原文、凭据或截图字节。
 *
 * 用法：node scripts/benchmark-computer-use-six-clocks.mjs [--mode simulated|macos] [--runs 5]
 */
function parseArgs(argv) {
  let mode = 'simulated';
  let runs = 5;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--mode' && argv[i + 1]) mode = argv[++i];
    if (argv[i] === '--runs' && argv[i + 1]) runs = Math.max(1, Math.min(50, Number(argv[++i]) || 5));
  }
  return { mode, runs };
}

function quantile(values, ratio) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return Math.round(sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * ratio))] * 100) / 100;
}

async function runSimulatedSuite(pathKind, runs) {
  const work = mkdtempSync(join(tmpdir(), 'creaone-bench-six-clocks-'));
  const store = new Store(work);
  const gate = new PermissionGate((type, data) => {
    if (type === 'approval_required') setImmediate(() => gate.resolve(data.approvalId, 'allow_once'));
  }, 0);
  const bridge = createSimulatedDesktop({ apps: sampleDesktop() });
  const manager = new DesktopControlManager({ store, gate, publish() {}, bridge });
  store.patchComputerUseConfig({ enabled: true, stage: 'm3', sessionImageProjection: true });

  const wallSamples = [];
  let imageBytes = 0;
  let staleRefs = 0;
  let failures = 0;

  try {
    for (let i = 0; i < runs; i++) {
      const session = store.createSession({ workspaceId: 'personal', permissionMode: 'full', title: `基准 ${pathKind} ${i}` });
      const controller = new AbortController();
      const scope = { sessionId: session.id, turnId: `bench-${pathKind}-${i}`, signal: controller.signal, applicant: 'user_turn', active: () => true };
      const started = performance.now();
      try {
        const listing = await manager.listTargets(scope, {});
        const target = listing.targets.find(item => item.appId === 'com.example.notes');
        let obs = await manager.observe(scope, { targetRef: target.targetRef, scope: { capabilities: ['read', 'act', 'vision'] } });
        const binding = obs.windowBindingId;

        if (pathKind === 'visual') {
          const shot = await manager.screenshot(scope, { windowBindingId: binding });
          const frame = manager.projectFrame(scope, shot.screenshotId, 'session');
          imageBytes += frame.bytes.length;
        }

        const title = obs.elements.find(element => element.name === '标题');
        const setRes = await manager.act(scope, {
          windowBindingId: binding,
          observationId: obs.observationId,
          action: { actionId: `set-${i}`, kind: 'set_value', elementId: title.elementId, value: `标题-${i}`, purpose: '填写测试标题' },
          observeAfter: true,
        });
        obs = setRes.observation ?? obs;

        if (pathKind === 'visual') {
          const shot = await manager.screenshot(scope, { windowBindingId: binding });
          const frame = manager.projectFrame(scope, shot.screenshotId, 'session');
          imageBytes += frame.bytes.length;
        }

        const toggle = obs.elements.find(element => element.name === '自动保存');
        await manager.act(scope, {
          windowBindingId: binding,
          observationId: obs.observationId,
          action: { actionId: `tog-${i}`, kind: 'click', elementId: toggle.elementId, purpose: '切换自动保存' },
          observeAfter: true,
        });

        await manager.read(scope, { windowBindingId: binding, mode: 'table' });
        await manager.settleTurn(session.id, scope.turnId);
        wallSamples.push(performance.now() - started);
      } catch (error) {
        failures += 1;
        if (error?.desktopCode === 'stale_observation') staleRefs += 1;
      }
    }
    return {
      path: pathKind,
      runs,
      failures,
      staleRefs,
      captures: bridge.simulate.captures.count,
      imageBytes,
      wallMs: { p50: quantile(wallSamples, 0.5), p95: quantile(wallSamples, 0.95) },
      telemetry: manager.telemetrySummary(),
    };
  } finally {
    await manager.close().catch(() => {});
    rmSync(work, { recursive: true, force: true });
  }
}

function renderMarkdown(results, mode) {
  const lines = [
    `## Six Clocks A/B 基准对照（模式：${mode}）`,
    '',
    '| 路径 | 轮次 | 失败 | STALE_REF | 截图次数 | 图片字节 | Wall p50 (ms) | Wall p95 (ms) |',
    '|---|---:|---:|---:|---:|---:|---:|---:|',
  ];
  for (const item of results) {
    lines.push(`| ${item.path === 'semantic' ? '语义优先' : '按需截图'} | ${item.runs} | ${item.failures} | ${item.staleRefs} | ${item.captures} | ${item.imageBytes} | ${item.wallMs.p50} | ${item.wallMs.p95} |`);
  }
  return lines.join('\n');
}

const { mode, runs } = parseArgs(process.argv.slice(2));
if (mode === 'macos') {
  console.log('提示：macOS 真机对照需要当前终端拥有辅助功能与屏幕录制权限，请先执行 node scripts/verify-computer-use-macos.mjs 确认权限。');
  process.exit(0);
}
if (mode !== 'simulated') {
  console.error(`不支持的基准模式：${mode}（可选：simulated、macos）`);
  process.exit(1);
}

const semantic = await runSimulatedSuite('semantic', runs);
const visual = await runSimulatedSuite('visual', runs);
const summary = { mode, generatedAt: new Date().toISOString(), results: [semantic, visual] };
console.log(renderMarkdown([semantic, visual], mode));
console.log('\n' + JSON.stringify(summary, null, 2));
