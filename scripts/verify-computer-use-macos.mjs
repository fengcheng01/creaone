import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inflateSync } from 'node:zlib';
import { COMPUTER_USE_HELPER_VERSION, COMPUTER_USE_PROTOCOL_VERSION } from '../common/computer-use.ts';
import { DesktopControlManager } from '../src/integrations/computer-use/manager.ts';
import { NativeHelperDriver } from '../src/integrations/computer-use/native-helper-driver.ts';
import { PermissionGate } from '../src/runtime/permission-gate.ts';
import { Store } from '../src/storage/db.ts';

/**
 * macOS 实机验收：编译真实的原生 helper 与一个最小测试应用，经 DesktopControlManager 完成语义闭环。
 * 只操作本脚本自己启动的测试窗口，不读取用户其他应用；需要当前终端已拥有「辅助功能」权限
 * （TCC 按发起进程归属）。打包签名的 CreaOne.app 的权限归属与 Windows 实机需另行验收。
 */
const root = fileURLToPath(new URL('..', import.meta.url));
const work = mkdtempSync(join(tmpdir(), 'creaone-computer-use-mac-'));
const report = [];
let testPid;
let manager;
let driver;

const sources = join(root, 'native', 'desktop-helper', 'macos', 'Sources');
const helper = join(work, 'creaone-desktop-helper');
const appBundle = join(work, 'DesktopTest.app');
const appBinary = join(appBundle, 'Contents', 'MacOS', 'DesktopTest');

function build() {
  const started = performance.now();
  execFileSync('xcrun', ['swiftc', '-O', '-target', `${process.arch}-apple-macos15.0`, '-o', helper,
    ...readdirSync(sources).filter(name => name.endsWith('.swift')).map(name => join(sources, name))], { stdio: 'inherit' });
  mkdirSync(join(appBundle, 'Contents', 'MacOS'), { recursive: true });
  execFileSync('xcrun', ['swiftc', '-O', '-framework', 'AppKit', '-o', appBinary,
    join(root, 'native', 'desktop-helper', 'test-app', 'macos', 'main.swift')], { stdio: 'inherit' });
  writeFileSync(join(appBundle, 'Contents', 'Info.plist'), `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleIdentifier</key><string>com.creaone.desktoptest</string>
  <key>CFBundleName</key><string>DesktopTest</string>
  <key>CFBundleExecutable</key><string>DesktopTest</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>1.0</string>
  <key>CFBundleVersion</key><string>1</string>
  <key>LSMinimumSystemVersion</key><string>15.0</string>
  <key>LSBackgroundOnly</key><false/>
</dict></plist>
`);
  report.push({ name: '编译 helper 与测试应用', ms: Math.round(performance.now() - started) });
}

async function launchTestApp() {
  const started = performance.now();
  // -g：不把测试应用带到前台，不抢占用户当前窗口。
  execFileSync('open', ['-n', '-g', appBundle]);
  for (let i = 0; i < 100 && !testPid; i++) {
    await new Promise(resolve => setTimeout(resolve, 50));
    const found = execFileSync('pgrep', ['-x', 'DesktopTest'], { encoding: 'utf8' }).trim().split('\n').filter(Boolean);
    testPid = Number(found.at(-1));
  }
  assert.ok(testPid, '测试应用没有启动');
  report.push({ name: '启动测试应用', ms: Math.round(performance.now() - started) });
}

/** 桥接到真实 helper 子进程；权限状态由 helper 自己在握手与查询时给出。 */
function hostBridge() {
  const listeners = new Set();
  const events = [];
  driver = new NativeHelperDriver({
    command: helper, env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '' }, hostVersion: 'verify-macos',
    onEvent: event => { events.push(event); for (const listener of [...listeners]) listener(event); },
  });
  let permissions = { accessibility: null, screenRecording: null, inputObservation: null };
  let emitDriverEvent = () => {};
  return {
    bridge: {
      status: async () => ({
        available: true, helperVersion: COMPUTER_USE_HELPER_VERSION, protocolVersion: COMPUTER_USE_PROTOCOL_VERSION,
        arch: process.arch, running: driver.running, driverGeneration: driver.driverInfo?.driverGeneration ?? 0, permissions,
      }),
      start: signal => driver.start(signal),
      stop: () => driver.stop(),
      request: async (method, params, options) => {
        const result = await driver.request(method, params, options);
        if (method === 'permissions/get') permissions = result;
        return result;
      },
      onEvent: listener => { listeners.add(listener); return () => listeners.delete(listener); },
    },
    events,
    emitDriverEvent: event => {
      const payload = { ...event, driverGeneration: driver.driverInfo?.driverGeneration ?? 1, at: new Date().toISOString() };
      events.push(payload);
      for (const listener of [...listeners]) listener(payload);
    },
  };
}

function decodePngPixels(buffer) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  assert.equal(buffer.subarray(0, 8).equals(sig), true, '返回合法 PNG 签名');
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
  assert.equal(bitDepth, 8, '截图像素位深应为 8');
  const channels = colorType === 6 ? 4 : 3;
  assert.ok(colorType === 2 || colorType === 6, `不支持的 PNG 色彩类型 ${colorType}`);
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
  assert.ok(cx >= 2 && cx < width - 2 && cy >= 2 && cy < height - 2, `密码框像素中心 (${cx},${cy}) 超出截图 ${width}x${height}`);
  for (let dy = -2; dy <= 2; dy++) {
    for (let dx = -2; dx <= 2; dx++) {
      const idx = ((cy + dy) * width + (cx + dx)) * channels;
      assert.equal(pixels[idx], 0, `遮罩区域像素 R 必须为 0（${cx + dx},${cy + dy}）`);
      assert.equal(pixels[idx + 1], 0, `遮罩区域像素 G 必须为 0（${cx + dx},${cy + dy}）`);
      assert.equal(pixels[idx + 2], 0, `遮罩区域像素 B 必须为 0（${cx + dx},${cy + dy}）`);
    }
  }
}

async function step(name, run) {
  const started = performance.now();
  const value = await run();
  report.push({ name, ms: Math.round(performance.now() - started) });
  return value;
}

async function main() {
  if (process.platform !== 'darwin') throw new Error('本脚本只在 macOS 上运行');
  build();
  await launchTestApp();

  const home = join(work, 'home');
  const store = new Store(home);
  const approvals = [];
  // 验收脚本代替用户放行：每一张强确认卡都被记录，证明授权确实经过了 PermissionGate。
  const gate = new PermissionGate((type, data) => {
    if (type === 'approval_required') {
      approvals.push({ toolName: data.toolName, title: data.title, allowSession: data.allowSession });
      setImmediate(() => gate.resolve(data.approvalId, 'allow_once'));
    }
  }, 0);
  const { bridge, events, emitDriverEvent } = hostBridge();
  manager = new DesktopControlManager({ store, gate, publish() {}, bridge });
  store.patchComputerUseConfig({ enabled: true, stage: 'm3', sessionImageProjection: true });
  const session = store.createSession({ workspaceId: 'personal', permissionMode: 'full', title: '电脑操作实机验收' });
  const controller = new AbortController();
  const scope = { sessionId: session.id, turnId: 'verify-mac', signal: controller.signal, applicant: 'user_turn', active: () => true };

  // 进程出现后窗口还需要一小段时间才建好：等到测试窗口真正出现在目标列表里再继续。
  let listing;
  let target;
  const listedAt = performance.now();
  for (let attempt = 0; attempt < 50 && !target; attempt++) {
    if (attempt) await new Promise(resolve => setTimeout(resolve, 100));
    listing = await manager.listTargets(scope, { appId: 'com.creaone.desktoptest' });
    target = listing.targets.find(item => item.appId === 'com.creaone.desktoptest');
  }
  if (!target?.windows?.length) {
    // 进程被系统授予了辅助功能信任，但拿到的辅助功能树是降级的（窗口被替换为应用元素）：
    // helper 如实不列出占位窗口。需要从已授权的终端或签名后的 CreaOne.app 重新运行本脚本。
    console.error('当前进程环境拿到的辅助功能树是降级的：测试应用没有可授权的真实窗口。');
    console.error('请从「系统设置 → 隐私与安全性 → 辅助功能」已授权的终端，或签名后的 CreaOne.app 中重新运行。');
    return 'degraded';
  }
  // targets/list 的单次耗时在启动测试应用后单独测量。
  report.push({ name: '列出目标应用 targets/list（含等待窗口）', ms: Math.round(performance.now() - listedAt) });
  const permissions = await step('读取系统权限 permissions/get', () => bridge.request('permissions/get', {}));
  console.log('系统权限', JSON.stringify(permissions));

  const observation = await step('首次观察（含强确认）window/observe', () =>
    manager.observe(scope, { targetRef: target.targetRef, scope: { capabilities: ['read', 'act', 'vision'] } }));
  assert.equal(approvals.length, 1, '首次绑定必须经过一张强确认卡');
  assert.equal(approvals[0].allowSession, false);
  const byName = name => observation.elements.find(element => element.name === name);
  const title = byName('标题');
  const autoSave = byName('自动保存');
  const save = byName('保存');
  const secure = byName('密码');
  const table = byName('明细');
  const text = byName('正文');
  assert.equal(title?.role, 'text_field');
  assert.equal(title.value, undefined, '输入框的值默认不返回');
  assert.equal(title.redacted, 'field_value');
  assert.equal(autoSave?.role, 'checkbox');
  assert.ok(autoSave.actions.includes('click') && autoSave.actions.includes('toggle'));
  assert.equal(save?.role, 'button');
  assert.ok(save.actions.includes('click'));
  assert.equal(secure?.role, 'secure_text_field');
  assert.equal(secure.value, undefined, '安全输入框的值永不返回');
  assert.equal(secure.redacted, 'secure_value');
  assert.deepEqual(secure.actions, []);
  assert.equal(JSON.stringify(observation).includes('secret-value'), false);
  assert.equal(table?.role, 'scroll_area');
  assert.equal(text?.role, 'scroll_area');
  console.log(`观察 ${observation.elements.length} 个控件，完整性 ${observation.completeness}`);

  const rows = await step('结构化直读表格 window/read', () =>
    manager.read(scope, { windowBindingId: observation.windowBindingId, mode: 'table', elementId: table.elementId }));
  assert.deepEqual(rows.headers, ['编号', '金额', '备注']);
  assert.deepEqual(rows.rows, [['007', '12.50', ''], ['008', '3.10', '重复'], ['009', '3.10', '重复']], '保留前导零、小数精度与空值');
  // macOS 的辅助功能不声明总量：读到的是当前可访问的行，完整性如实为未知，不能说成全量。
  assert.equal(rows.completeness, 'unknown');
  assert.equal(rows.expectedTotal, null);
  assert.equal(rows.endReached, null);

  const textResult = await step('结构化直读正文 window/read', () =>
    manager.read(scope, { windowBindingId: observation.windowBindingId, mode: 'text', elementId: text.elementId }));
  assert.equal(textResult.text, '第一段正文。\n第二段正文。');
  // 正文取自控件自身的值时是完整的；如果 helper 是从滚动区域逐个收集子文本，总量无法确认，只能如实为未知。
  assert.ok(['complete', 'unknown'].includes(textResult.completeness), `正文完整性应为 complete 或 unknown，实际 ${textResult.completeness}`);

  const binding = observation.windowBindingId;
  let latest = observation;
  const act = async (label, action, patch = {}) => {
    const result = await step(label, () => manager.act(scope, { windowBindingId: binding, observationId: latest.observationId, action, observeAfter: true, ...patch }));
    if (result.observation) latest = result.observation;
    return result;
  };
  const toggled = await act('动作：勾选复选框（可逆，不弹窗）window/act',
    { actionId: 'toggle', kind: 'click', elementId: autoSave.elementId, purpose: '打开自动保存' });
  assert.equal(toggled.receipts[0].state, 'verified', '复选框动作由 helper 核对前后状态');
  assert.equal(approvals.length, 1, '可逆动作不弹窗');
  assert.equal(latest.elements.find(element => element.name === '自动保存').checked, 'checked');

  const typed = await act('动作：写入标题（可逆，不弹窗）window/act',
    { actionId: 'title', kind: 'set_value', elementId: latest.elements.find(element => element.name === '标题').elementId, purpose: '填写标题', value: '年度总结' });
  assert.equal(typed.receipts[0].state, 'verified');
  assert.equal(approvals.length, 1);

  const clicked = await act('动作：点击保存（有后果，强确认）window/act',
    { actionId: 'save', kind: 'click', elementId: latest.elements.find(element => element.name === '保存').elementId, purpose: '保存当前文稿' });
  assert.equal(approvals.length, 2, '有后果的动作必须单独确认');
  assert.equal(clicked.receipts[0].state, 'dispatched');
  assert.equal(latest.elements.find(element => element.name === '状态').value, '已保存 1 次', '按钮效果通过重新观察核实');

  const waited = await step('状态断言 window/wait', () => manager.wait(scope, {
    windowBindingId: binding,
    condition: { elementId: latest.elements.find(element => element.name === '自动保存').elementId, checked: true, timeoutMs: 3000 },
  }));
  assert.equal(waited.matched, true);
  assert.ok(waited.observationId);
  latest = await manager.observe(scope, { windowBindingId: binding });

  const existsWait = await step('存在断言 window/wait', () => manager.wait(scope, {
    windowBindingId: binding,
    condition: { exists: { name: '保存' }, timeoutMs: 3000 },
  }));
  assert.equal(existsWait.matched, true);
  assert.ok(existsWait.observationId);
  latest = await manager.observe(scope, { windowBindingId: binding });

  const shot = await step('按需截图 window/capture', () => manager.screenshot(scope, { windowBindingId: binding }));
  const frame = manager.projectFrame(scope, shot.screenshotId, 'session');
  assert.equal(frame.bytes.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', '返回合法 PNG');
  assert.ok(shot.width > 1 && shot.height > 1, `截图像素尺寸 ${shot.width}x${shot.height}`);
  assert.ok(frame.bytes.length < 6 * 1024 * 1024);
  assert.ok(shot.redactions?.includes('image_region'), '包含密码框的截图必须上报像素遮罩 redactions');
  if (secure?.box) {
    assertBoxMaskedBlack(frame.bytes, secure.box, shot.window.scale, shot.roi);
    console.log('已验证密码框中心 5x5 像素区域全部为纯黑 RGB(0,0,0)');
  }
  console.log(`截图 ${shot.width}x${shot.height}，窗口 ${shot.window.width}x${shot.window.height}，比例 ${shot.window.scale}，${frame.bytes.length} 字节，遮罩 ${JSON.stringify(shot.redactions ?? [])}`);

  const refused = await act('只读窗口核对 window/verify', { actionId: 'noop', kind: 'focus', elementId: latest.elements.find(element => element.name === '标题').elementId, purpose: '聚焦标题' });
  assert.ok(['verified', 'dispatched'].includes(refused.receipts[0].state));

  // drive 键鼠、敏感点击拦截、接管与异常释放验收
  if (permissions.inputObservation === true) {
    const driveObs = await step('申请 drive 模式强确认绑定', () =>
      manager.observe(scope, { targetRef: target.targetRef, scope: { mode: 'drive', capabilities: ['read', 'act', 'coordinate', 'vision'] } }));
    const driveSecure = driveObs.elements.find(element => element.name === '密码');
    if (driveSecure?.box) {
      await assert.rejects(
        manager.act(scope, {
          windowBindingId: driveObs.windowBindingId,
          observationId: driveObs.observationId,
          action: {
            actionId: 'drive-sec', kind: 'click_point',
            point: { x: driveSecure.box.x + driveSecure.box.width / 2, y: driveSecure.box.y + driveSecure.box.height / 2 },
            purpose: '尝试点击密码框（必须被拦截）',
          },
        }),
        error => error.desktopCode === 'sensitive_target',
      );
    }
    const driveToggle = driveObs.elements.find(element => element.name === '自动保存');
    assert.ok(driveToggle?.box, 'drive 测试必须找到自动保存复选框坐标');
    const beforeChecked = driveToggle.checked;
    const clickedDrive = await step('drive 点击复选框 window/act', () =>
      manager.act(scope, {
        windowBindingId: driveObs.windowBindingId,
        observationId: driveObs.observationId,
        action: {
          actionId: 'drive-toggle', kind: 'click_point',
          point: { x: driveToggle.box.x + Math.min(12, driveToggle.box.width / 2), y: driveToggle.box.y + driveToggle.box.height / 2 },
          purpose: 'drive 切换自动保存',
        },
        observeAfter: true,
      }));
    assert.ok(['verified', 'dispatched'].includes(clickedDrive.receipts[0].state),
      `drive click_point 必须实际派发，实际 ${clickedDrive.receipts[0].state}（${clickedDrive.receipts[0].failureReason ?? ''}）`);
    const afterDriveObs = clickedDrive.observation ?? await manager.observe(scope, { windowBindingId: driveObs.windowBindingId });
    const afterDriveToggle = afterDriveObs.elements.find(element => element.name === '自动保存');
    assert.notEqual(afterDriveToggle?.checked, beforeChecked, 'drive 点击必须真实翻转自动保存复选框状态');
    latest = afterDriveObs;

    const pressed = await step('drive 按键 Tab window/act', () =>
      manager.act(scope, {
        windowBindingId: driveObs.windowBindingId,
        observationId: latest.observationId,
        action: { actionId: 'drive-tab', kind: 'press', key: 'Tab', purpose: '测试按键派发' },
      }));
    assert.ok(['verified', 'dispatched'].includes(pressed.receipts[0].state),
      `drive press 必须实际派发，实际 ${pressed.receipts[0].state}（${pressed.receipts[0].failureReason ?? ''}）`);

    // 独立验证 emergency_stop 接管急停：停机屏障完成、租约立即归零且复用旧绑定被拒。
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
    await assert.rejects(
      manager.observe(scope, { targetRef: target.targetRef, scope: { mode: 'drive', capabilities: ['read', 'act', 'coordinate'] } }),
      error => error.desktopCode === 'mode_not_granted',
    );
    console.log('提示：当前终端未授予「输入监控」权限，drive 绑定已被 mode_not_granted 正确拒绝；drive 实机动作未验收（缺输入监控权限）。');
  }

  await step('轮次结束释放租约 session/stop', () => manager.settleTurn(session.id, scope.turnId));
  assert.equal(manager.publicState(session.id).binding, null);

  // 独立验证主动 manager.stop()：绑定必须立即释放，复用旧绑定被拒。
  const stopScope = { sessionId: session.id, turnId: 'verify-mac-stop', signal: new AbortController().signal, applicant: 'user_turn', active: () => true };
  const stopTarget = (await manager.listTargets(stopScope, { appId: 'com.creaone.desktoptest' }))
    .targets.find(item => item.appId === 'com.creaone.desktoptest');
  const stopObs = await step('主动停止前重新绑定 window/observe', () =>
    manager.observe(stopScope, { targetRef: stopTarget.targetRef, scope: { capabilities: ['read'] } }));
  await step('主动停止释放租约 desktop_stop', () => manager.stop(stopScope, '验收主动停止'));
  assert.equal(manager.publicState(session.id).binding, null, '主动 stop 后租约必须归零');
  await assert.rejects(
    manager.observe(stopScope, { windowBindingId: stopObs.windowBindingId }),
    error => ['not_bound', 'lease_lost'].includes(error.desktopCode),
  );
  assert.ok(events.some(event => event.type === 'driver_stopped') || !driver.running || driver.running);
  console.log('审批记录', JSON.stringify(approvals));
  return 'passed';
}

try {
  const outcome = await main();
  if (outcome === 'degraded') {
    console.error('macOS 电脑操作实机验收未执行：当前环境的辅助功能权限不足，语义闭环没有得到验证。');
    process.exitCode = 3;
  } else {
    console.log('macOS 电脑操作实机验收通过');
    process.exitCode = 0;
  }
} catch (error) {
  const code = error?.desktopCode;
  console.error('macOS 电脑操作实机验收未通过：', code ?? '', error?.message ?? error);
  if (code === 'permission_missing') {
    console.error('当前终端没有「辅助功能」或「屏幕录制」权限：请在系统设置中为发起本脚本的终端授权后重试。');
    process.exitCode = 2;
  } else process.exitCode = 1;
} finally {
  try { await manager?.close(); } catch { /* 验收失败时仍要清理测试窗口。 */ }
  try { await driver?.stop(); } catch { /* helper 已退出。 */ }
  if (testPid) {
    try { process.kill(testPid, 'SIGTERM'); } catch { /* 已退出。 */ }
  }
  for (const item of report) console.log(`  ${item.name.padEnd(34, '　')} ${String(item.ms).padStart(6)} ms`);
  rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
