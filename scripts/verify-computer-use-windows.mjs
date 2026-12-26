import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inflateSync } from 'node:zlib';
import { COMPUTER_USE_HELPER_VERSION, COMPUTER_USE_PROTOCOL_VERSION } from '../common/computer-use.ts';
import { locateDesktopHelper } from '../src/integrations/computer-use/helper-assets.ts';
import { DesktopControlManager } from '../src/integrations/computer-use/manager.ts';
import { NativeHelperDriver } from '../src/integrations/computer-use/native-helper-driver.ts';
import { PermissionGate } from '../src/runtime/permission-gate.ts';
import { Store } from '../src/storage/db.ts';
import { buildDesktopHelper } from './build-desktop-helper.mjs';

/**
 * Windows x64 实机验收脚本：
 * 编译/核验真实的 Windows Rust helper，启动隔离的 PowerShell WinForms 测试应用
 * （native/desktop-helper/test-app/windows/test-app.ps1，绝不触碰用户文件），
 * 覆盖：语义观察、密码框防护与逻辑坐标、读表（表头/前导零/小数/空值/重复行）、读正文、
 * 可逆动作、有后果强确认、wait 断言、真实像素遮罩验证、drive 键鼠/接管/异常释放。
 */
const root = fileURLToPath(new URL('..', import.meta.url));
const report = [];
let testApp;
let manager;
let driver;
let work;

function decodePngPixels(buffer) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  assert.equal(buffer.subarray(0, 8).equals(sig), true, 'Windows 捕获必须返回合法 PNG');
  let offset = 8;
  let width = 0, height = 0, bitDepth = 0, colorType = 0;
  const idat = [];
  while (offset + 12 <= buffer.length) {
    const length = buffer.readUInt32BE(offset);
    const type = buffer.toString('ascii', offset + 4, offset + 8);
    const start = offset + 8;
    const end = start + length;
    if (type === 'IHDR') {
      width = buffer.readUInt32BE(start);
      height = buffer.readUInt32BE(start + 4);
      bitDepth = buffer[start + 8];
      colorType = buffer[start + 9];
    } else if (type === 'IDAT') idat.push(buffer.subarray(start, end));
    else if (type === 'IEND') break;
    offset = end + 4;
  }
  assert.equal(bitDepth, 8, 'PNG 位深应为 8');
  const channels = colorType === 6 ? 4 : 3;
  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * channels;
  const pixels = Buffer.alloc(height * stride);
  const paeth = (a, b, c) => {
    const p = a + b - c;
    const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
    return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
  };
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const dst = y * stride;
    const prev = (y - 1) * stride;
    for (let i = 0; i < stride; i++) {
      const v = raw[src + i];
      const left = i >= channels ? pixels[dst + i - channels] : 0;
      const up = y > 0 ? pixels[prev + i] : 0;
      const ul = y > 0 && i >= channels ? pixels[prev + i - channels] : 0;
      pixels[dst + i] = filter === 0 ? v
        : filter === 1 ? (v + left) & 0xff
          : filter === 2 ? (v + up) & 0xff
            : filter === 3 ? (v + ((left + up) >> 1)) & 0xff
              : (v + paeth(left, up, ul)) & 0xff;
    }
  }
  return { width, height, channels, pixels };
}

function assertBoxMaskedBlack(pngBytes, box, scale, roi) {
  const { width, height, channels, pixels } = decodePngPixels(pngBytes);
  const cx = Math.round((box.x + box.width / 2 - (roi?.x ?? 0)) * scale);
  const cy = Math.round((box.y + box.height / 2 - (roi?.y ?? 0)) * scale);
  assert.ok(cx >= 2 && cx < width - 2 && cy >= 2 && cy < height - 2, `密码框中心 (${cx},${cy}) 超出截图 ${width}x${height}`);
  for (let dy = -2; dy <= 2; dy++) {
    for (let dx = -2; dx <= 2; dx++) {
      const idx = ((cy + dy) * width + (cx + dx)) * channels;
      assert.equal(pixels[idx], 0, '密码框像素 R 必须涂黑为 0');
      assert.equal(pixels[idx + 1], 0, '密码框像素 G 必须涂黑为 0');
      assert.equal(pixels[idx + 2], 0, '密码框像素 B 必须涂黑为 0');
    }
  }
}

function hostBridge(command) {
  const listeners = new Set();
  const events = [];
  const logs = [];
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
    onLog: line => {
      logs.push(line);
      if (logs.length > 50) logs.shift();
    },
  });
  let permissions = { accessibility: null, screenRecording: null, inputObservation: null };
  return {
    events,
    logs,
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
    emitDriverEvent: event => {
      const payload = { ...event, driverGeneration: driver.driverInfo?.driverGeneration ?? 1, at: new Date().toISOString() };
      events.push(payload);
      for (const listener of [...listeners]) listener(payload);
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
  const resourcesPath = join(root, 'electron', 'dist');
  let asset = locateDesktopHelper({ resourcesPath });
  if (asset.reason) {
    buildDesktopHelper({ platform: 'win32', arch: process.arch, strict: true });
    asset = locateDesktopHelper({ resourcesPath });
  }
  assert.equal(asset.reason, undefined, `Windows helper 资源不可用：${asset.reason ?? ''} ${asset.detail ?? ''}`);

  const scriptPath = join(root, 'native', 'desktop-helper', 'test-app', 'windows', 'test-app.ps1');
  testApp = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-STA', '-File', scriptPath], {
    stdio: 'ignore', windowsHide: false,
  });
  assert.ok(testApp.pid, '未能启动 Windows DesktopTest 测试应用');

  const home = join(work, 'home');
  const store = new Store(home);
  const approvals = [];
  const gate = new PermissionGate((type, data) => {
    if (type === 'approval_required') {
      approvals.push({ toolName: data.toolName, title: data.title, allowSession: data.allowSession });
      setImmediate(() => gate.resolve(data.approvalId, 'allow_once'));
    }
  }, 0);
  const { bridge, events, logs, emitDriverEvent } = hostBridge(asset.command);
  try {
    manager = new DesktopControlManager({ store, gate, publish() {}, bridge });
  store.patchComputerUseConfig({ enabled: true, stage: 'm3', sessionImageProjection: true });
  const session = store.createSession({ workspaceId: 'personal', permissionMode: 'full', title: 'Windows 电脑操作实机验收' });
  const controller = new AbortController();
  const scope = { sessionId: session.id, turnId: 'verify-win', signal: controller.signal, applicant: 'user_turn', active: () => true };

  let winRef;
  const listedAt = performance.now();
  for (let attempt = 0; attempt < 80 && !winRef; attempt++) {
    if (attempt) await new Promise(resolve => setTimeout(resolve, 150));
    const listing = await manager.listTargets(scope, {});
    for (const item of listing.targets) {
      if (item.appId.toLowerCase().includes('powershell')) {
        const winListing = await manager.listTargets(scope, { appId: item.appId });
        const matched = winListing.targets.flatMap(t => t.windows ?? []).find(w => w.title === 'DesktopTest');
        if (matched) { winRef = matched; break; }
      }
    }
  }
  assert.ok(winRef, '未在目标列表中找到 Windows DesktopTest 测试窗口');
  report.push({ name: '列出目标应用 targets/list（含等待窗口）', ms: Math.round(performance.now() - listedAt) });

  const permissions = await step('读取系统权限 permissions/get', () => bridge.request('permissions/get', {}));
  console.log('Windows 系统权限', JSON.stringify(permissions));
  assert.equal(permissions.accessibility, true, 'UI Automation 必须可用');

  const observation = await step('首次观察（含强确认）window/observe', () =>
    manager.observe(scope, { targetRef: winRef.targetRef, scope: { capabilities: ['read', 'act', 'vision'] } }));
  assert.equal(approvals.length, 1, '首次绑定必须弹出授权确认卡');
  assert.equal(approvals[0].allowSession, true);
  assert.equal(JSON.stringify(observation).includes('secret-value'), false, '密码框明文不得出现');
  const byRoleAndName = (elements, roles, name) => {
    const allowed = Array.isArray(roles) ? roles : [roles];
    return elements.find(element => element.name === name && allowed.includes(element.role));
  };
  const secure = byRoleAndName(observation.elements, 'secure_text_field', '密码');
  const table = byRoleAndName(observation.elements, ['table', 'data_grid', 'scroll_area'], '明细');
  const autoSave = byRoleAndName(observation.elements, ['checkbox', 'switch'], '自动保存');
  const save = byRoleAndName(observation.elements, 'button', '保存');
  const body = byRoleAndName(observation.elements, ['textarea', 'text_field', 'scroll_area'], '正文');
  assert.equal(secure?.role, 'secure_text_field');
  assert.equal(secure.redacted, 'secure_value');
  assert.deepEqual(secure.actions, []);
  const binding = observation.windowBindingId;

  const rows = await step('结构化直读表格 window/read', () =>
    manager.read(scope, { windowBindingId: binding, mode: 'table', elementId: table?.elementId }));
  assert.deepEqual(rows.headers, ['编号', '金额', '备注']);
  assert.deepEqual(rows.rows, [['007', '12.50', ''], ['008', '3.10', '重复'], ['009', '3.10', '重复']]);

  const textResult = await step('结构化直读正文 window/read', () =>
    manager.read(scope, { windowBindingId: binding, mode: 'text', elementId: body?.elementId }));
  assert.ok((textResult.text ?? '').includes('第一段正文'), '应读到正文第一段');

  let latest = observation;
  const act = async (label, action) => {
    const result = await step(label, () => manager.act(scope, {
      windowBindingId: binding, observationId: latest.observationId, action, observeAfter: true,
    }));
    if (result.observation) latest = result.observation;
    return result;
  };
  if (autoSave) {
    const toggled = await act('动作：勾选自动保存 window/act', { actionId: 'win-toggle', kind: 'click', elementId: autoSave.elementId, purpose: '勾选自动保存' });
    assert.ok(['verified', 'dispatched'].includes(toggled.receipts[0].state));
  }
  const title = byRoleAndName(latest.elements, ['text_field', 'textarea'], '标题');
  if (title) {
    const typed = await act('动作：写入标题 window/act', { actionId: 'win-title', kind: 'set_value', elementId: title.elementId, value: '年度总结', purpose: '填写标题' });
    assert.equal(typed.receipts[0].state, 'verified');
  }
  if (save) {
    const clicked = await act('动作：点击保存（强确认）window/act', { actionId: 'win-save', kind: 'click', elementId: save.elementId, purpose: '保存测试表单' });
    assert.equal(approvals.length, 2, '有后果操作必须单独确认');
    assert.equal(clicked.receipts[0].state, 'dispatched');
  }

  const waited = await step('存在断言 window/wait', () =>
    manager.wait(scope, { windowBindingId: binding, condition: { exists: { name: '保存' }, timeoutMs: 3000 } }));
  assert.equal(waited.matched, true);
  latest = await manager.observe(scope, { windowBindingId: binding });

  const shot = await step('按需窗口捕获 window/capture', () => manager.screenshot(scope, { windowBindingId: binding }));
  const frame = manager.projectFrame(scope, shot.screenshotId, 'session');
  assert.ok(shot.width > 1 && shot.height > 1, `截图像素尺寸 ${shot.width}x${shot.height}`);
  assert.ok(shot.redactions?.includes('image_region'), '包含密码框的截图必须上报 image_region');
  if (secure?.box) {
    // 校验逻辑坐标与截图逻辑窗口尺寸一致，并断言实际像素已被涂黑。
    assert.ok(secure.box.x >= 0 && secure.box.x < shot.window.width, '控件 X 应在逻辑窗口范围内');
    assert.ok(secure.box.y >= 0 && secure.box.y < shot.window.height, '控件 Y 应在逻辑窗口范围内');
    assertBoxMaskedBlack(frame.bytes, secure.box, shot.window.scale, shot.roi);
    console.log('已验证 Windows 密码框像素区域全部为纯黑 RGB(0,0,0)');
  }
  console.log(`Windows 截图 ${shot.width}x${shot.height}，逻辑窗口 ${shot.window.width}x${shot.window.height}，缩放 ${shot.window.scale}`);

  // drive 键鼠、敏感点击拦截与接管/释放验收
  if (permissions.inputObservation === true) {
    const driveObs = await step('申请 drive 模式强确认绑定', () =>
      manager.observe(scope, { targetRef: winRef.targetRef, scope: { mode: 'drive', capabilities: ['read', 'act', 'coordinate', 'vision'] } }));
    const driveSecure = byRoleAndName(driveObs.elements, 'secure_text_field', '密码');
    if (driveSecure?.box) {
      await assert.rejects(
        manager.act(scope, {
          windowBindingId: driveObs.windowBindingId,
          observationId: driveObs.observationId,
          action: {
            actionId: 'win-drive-sec', kind: 'click_point',
            point: { x: driveSecure.box.x + driveSecure.box.width / 2, y: driveSecure.box.y + driveSecure.box.height / 2 },
            purpose: '尝试点击密码框（必须被拦截）',
          },
        }),
        error => error.desktopCode === 'sensitive_target',
      );
    }
    const driveToggle = byRoleAndName(driveObs.elements, ['checkbox', 'switch'], '自动保存');
    assert.ok(driveToggle?.box, 'drive 测试必须找到自动保存复选框坐标');
    const beforeChecked = driveToggle.checked;
    const clickedDrive = await step('drive 点击复选框 window/act', () =>
      manager.act(scope, {
        windowBindingId: driveObs.windowBindingId,
        observationId: driveObs.observationId,
        action: {
          actionId: 'win-drive-toggle', kind: 'click_point',
          point: { x: driveToggle.box.x + Math.min(12, driveToggle.box.width / 2), y: driveToggle.box.y + driveToggle.box.height / 2 },
          purpose: 'drive 切换自动保存',
        },
        observeAfter: true,
      }));
    assert.ok(['verified', 'dispatched'].includes(clickedDrive.receipts[0].state),
      `Windows drive click_point 必须实际派发，实际 ${clickedDrive.receipts[0].state}`);
    const afterDriveObs = clickedDrive.observation ?? await manager.observe(scope, { windowBindingId: driveObs.windowBindingId });
    const afterDriveToggle = byRoleAndName(afterDriveObs.elements, ['checkbox', 'switch'], '自动保存');
    assert.notEqual(afterDriveToggle?.checked, beforeChecked, 'Windows drive 点击必须真实翻转复选框状态');

    const driveTab = await step('drive 按键 Tab window/act', () =>
      manager.act(scope, {
        windowBindingId: driveObs.windowBindingId,
        observationId: afterDriveObs.observationId,
        action: { actionId: 'win-drive-tab', kind: 'press', key: 'Tab', purpose: '测试按键派发' },
      }));
    assert.ok(['verified', 'dispatched'].includes(driveTab.receipts[0].state),
      `Windows drive press 必须实际派发，实际 ${driveTab.receipts[0].state}`);

    // 独立验证 emergency_stop 接管急停与旧绑定拒绝。
    emitDriverEvent({ type: 'emergency_stop' });
    for (let i = 0; i < 100 && manager.publicState(session.id).binding; i++) {
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.equal(manager.publicState(session.id).binding, null, 'emergency_stop 后租约必须归零');
    assert.equal(manager.publicState(session.id).blockingReason, 'user_took_over');
    await assert.rejects(
      manager.observe(scope, { windowBindingId: driveObs.windowBindingId }),
      error => ['not_bound', 'lease_lost'].includes(error.desktopCode),
    );
  } else {
    console.log('提示：Windows 输入守卫未就绪，drive 实机动作未验收。');
  }

  await step('轮次结束释放租约 session/stop', () => manager.settleTurn(session.id, scope.turnId));
  assert.equal(manager.publicState(session.id).binding, null);

  // 独立验证主动 manager.stop() 释放租约且旧绑定不可复用。
  const stopScope = { sessionId: session.id, turnId: 'verify-win-stop', signal: new AbortController().signal, applicant: 'user_turn', active: () => true };
  const stopObs = await step('主动停止前重新绑定 window/observe', () =>
    manager.observe(stopScope, { targetRef: winRef.targetRef, scope: { capabilities: ['read'] } }));
  await step('主动停止释放租约 desktop_stop', () => manager.stop(stopScope, '验收主动停止'));
  assert.equal(manager.publicState(session.id).binding, null);
  await assert.rejects(
    manager.observe(stopScope, { windowBindingId: stopObs.windowBindingId }),
    error => ['not_bound', 'lease_lost'].includes(error.desktopCode),
  );
  console.log('Six Clocks 脱敏摘要', JSON.stringify(manager.telemetrySummary()));
  console.log('审批记录', JSON.stringify(approvals));
  return 'passed';
  } catch (error) {
    if (events.length) {
      console.error('已收到的驱动事件：', events.map(e => `${e.type}${e.reason ? `(${e.reason})` : ''}`).join(', '));
    }
    if (logs.length) {
      console.error('最近 helper 脱敏日志：\n' + logs.slice(-10).join('\n'));
    }
    throw error;
  }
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
  if (testApp?.pid) {
    try { testApp.kill(); } catch { /* 进程可能已退出 */ }
  }
  for (const item of report) console.log(`  ${item.name.padEnd(34, '　')} ${String(item.ms).padStart(6)} ms`);
  if (work) {
    try { rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* 忽略临时目录清理错误 */ }
  }
}
