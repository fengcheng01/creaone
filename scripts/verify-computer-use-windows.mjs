import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { COMPUTER_USE_HELPER_VERSION, COMPUTER_USE_PROTOCOL_VERSION } from '../common/computer-use.ts';
import { locateDesktopHelper } from '../src/integrations/computer-use/helper-assets.ts';
import { DesktopControlManager } from '../src/integrations/computer-use/manager.ts';
import { NativeHelperDriver } from '../src/integrations/computer-use/native-helper-driver.ts';
import { PermissionGate } from '../src/runtime/permission-gate.ts';
import { Store } from '../src/storage/db.ts';
import { buildDesktopHelper } from './build-desktop-helper.mjs';

/**
 * Windows x64 实机验收脚本：
 * 编译/核验真实的 Windows Rust helper，启动隔离的临时记事本测试文件（绝不触碰用户文件），
 * 经 DesktopControlManager 完成语义观察、正文直读、动作核对、状态断言、目标窗口截图与停机释放。
 */
const root = fileURLToPath(new URL('..', import.meta.url));
const report = [];
let notepad;
let manager;
let driver;
let work;

function hostBridge(command) {
  const listeners = new Set();
  const events = [];
  driver = new NativeHelperDriver({
    command,
    env: {
      PATH: process.env.PATH ?? '',
      SYSTEMROOT: process.env.SYSTEMROOT ?? 'C:\\Windows',
      USERPROFILE: process.env.USERPROFILE ?? '',
    },
    hostVersion: 'verify-windows',
    onEvent: event => {
      events.push(event);
      for (const listener of [...listeners]) listener(event);
    },
  });
  let permissions = { accessibility: null, screenRecording: null, inputObservation: null };
  return {
    events,
    bridge: {
      status: async () => ({
        available: true,
        helperVersion: COMPUTER_USE_HELPER_VERSION,
        protocolVersion: COMPUTER_USE_PROTOCOL_VERSION,
        arch: process.arch,
        running: driver.running,
        driverGeneration: driver.driverInfo?.driverGeneration ?? 0,
        permissions,
      }),
      start: signal => driver.start(signal),
      stop: () => driver.stop(),
      request: async (method, params, options) => {
        const result = await driver.request(method, params, options);
        if (method === 'permissions/get') permissions = result;
        return result;
      },
      onEvent: listener => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    },
  };
}

async function step(name, run) {
  const started = performance.now();
  const value = await run();
  report.push({ name, ms: Math.round(performance.now() - started) });
  return value;
}

async function main() {
  if (process.platform !== 'win32') {
    console.log('跳过 Windows 实机验收：当前平台不是 Windows x64（请在 Windows 机器上运行本脚本）。');
    return 'skipped';
  }
  work = mkdtempSync(join(tmpdir(), 'creaone-computer-use-win-'));
  const sampleFile = join(work, 'creaone-verify-note.txt');
  const sampleText = 'CreaOne Windows 实机验收正文\r\n编号 007，金额 12.50';
  writeFileSync(sampleFile, sampleText, 'utf8');

  const resourcesPath = join(root, 'electron', 'dist');
  let asset = locateDesktopHelper({ resourcesPath });
  if (asset.reason) {
    buildDesktopHelper({ platform: 'win32', arch: process.arch, strict: true });
    asset = locateDesktopHelper({ resourcesPath });
  }
  assert.equal(asset.reason, undefined, `Windows helper 资源不可用：${asset.reason ?? ''} ${asset.detail ?? ''}`);

  // 启动隔离测试记事本（只打开临时测试文件）
  notepad = spawn('notepad.exe', [sampleFile], { stdio: 'ignore', windowsHide: false });
  assert.ok(notepad.pid, '未能启动 notepad.exe');

  const home = join(work, 'home');
  const store = new Store(home);
  const approvals = [];
  const gate = new PermissionGate((type, data) => {
    if (type === 'approval_required') {
      approvals.push({ toolName: data.toolName, title: data.title, allowSession: data.allowSession });
      setImmediate(() => gate.resolve(data.approvalId, 'allow_once'));
    }
  }, 0);
  const { bridge } = hostBridge(asset.command);
  manager = new DesktopControlManager({ store, gate, publish() {}, bridge });
  store.patchComputerUseConfig({ enabled: true, stage: 'm3', sessionImageProjection: true });
  const session = store.createSession({ workspaceId: 'personal', permissionMode: 'full', title: 'Windows 电脑操作实机验收' });
  const controller = new AbortController();
  const scope = { sessionId: session.id, turnId: 'verify-win', signal: controller.signal, applicant: 'user_turn', active: () => true };

  let target;
  const listedAt = performance.now();
  for (let attempt = 0; attempt < 60 && !target; attempt++) {
    if (attempt) await new Promise(resolve => setTimeout(resolve, 150));
    const listing = await manager.listTargets(scope, { appId: 'notepad.exe' });
    target = listing.targets.find(item => item.appId.toLowerCase() === 'notepad.exe' &&
      (item.windows ?? []).some(win => win.title.includes('creaone-verify-note')));
  }
  assert.ok(target?.windows?.length, '未在目标列表中找到测试记事本窗口');
  report.push({ name: '列出目标应用 targets/list（含等待窗口）', ms: Math.round(performance.now() - listedAt) });

  const permissions = await step('读取系统权限 permissions/get', () => bridge.request('permissions/get', {}));
  console.log('Windows 系统权限', JSON.stringify(permissions));
  assert.equal(permissions.accessibility, true, 'UI Automation 必须可用');

  const winRef = target.windows.find(win => win.title.includes('creaone-verify-note')) ?? target.windows[0];
  const observation = await step('首次观察（含强确认）window/observe', () =>
    manager.observe(scope, { targetRef: winRef.targetRef, scope: { capabilities: ['read', 'act', 'vision'] } }));
  assert.equal(approvals.length, 1, '首次绑定必须弹出强确认卡');
  assert.equal(approvals[0].allowSession, false);
  const binding = observation.windowBindingId;

  const textResult = await step('结构化直读正文 window/read', () =>
    manager.read(scope, { windowBindingId: binding, mode: 'text' }));
  assert.ok((textResult.text ?? '').includes('CreaOne Windows 实机验收正文'), '应读到临时测试文件正文');

  const focusTarget = observation.elements.find(element => element.actions.includes('focus'));
  if (focusTarget) {
    const focused = await step('语义聚焦 window/act', () =>
      manager.act(scope, {
        windowBindingId: binding,
        observationId: observation.observationId,
        action: { actionId: 'focus-note', kind: 'focus', elementId: focusTarget.elementId, purpose: '聚焦测试记事本' },
        observeAfter: true,
      }));
    assert.ok(['verified', 'dispatched'].includes(focused.receipts[0].state));
  }

  const waited = await step('存在断言 window/wait', () =>
    manager.wait(scope, {
      windowBindingId: binding,
      condition: { exists: { role: 'scroll_area' }, timeoutMs: 3000 },
    }));
  assert.equal(typeof waited.matched, 'boolean');

  const shot = await step('按需窗口捕获 window/capture', () =>
    manager.screenshot(scope, { windowBindingId: binding }));
  const frame = manager.projectFrame(scope, shot.screenshotId, 'session');
  assert.equal(frame.bytes.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', 'Windows 捕获必须返回合法 PNG');
  assert.ok(shot.width > 1 && shot.height > 1, `截图像素尺寸 ${shot.width}x${shot.height}`);
  console.log(`Windows 截图 ${shot.width}x${shot.height}，窗口 ${shot.window.width}x${shot.window.height}，DPI 缩放 ${shot.window.scale}，${frame.bytes.length} 字节`);

  await step('轮次结束释放租约 session/stop', () => manager.settleTurn(session.id, scope.turnId));
  assert.equal(manager.publicState(session.id).binding, null);
  console.log('Six Clocks 脱敏摘要', JSON.stringify(manager.telemetrySummary()));
  console.log('审批记录', JSON.stringify(approvals));
  return 'passed';
}

try {
  const outcome = await main();
  if (outcome === 'skipped') {
    process.exitCode = 0;
  } else {
    console.log('Windows 实机验收通过');
    process.exitCode = 0;
  }
} catch (error) {
  console.error('Windows 实机验收失败：', error?.message ?? error);
  process.exitCode = 1;
} finally {
  try { await manager?.close(); } catch { /* 清理失败不影响退出 */ }
  try { await driver?.stop(); } catch { /* helper 已退出 */ }
  if (notepad?.pid) {
    try { notepad.kill(); } catch { /* 进程可能已退出 */ }
  }
  for (const item of report) console.log(`  ${item.name.padEnd(34, '　')} ${String(item.ms).padStart(6)} ms`);
  if (work) {
    try { rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* 忽略临时目录清理错误 */ }
  }
}
