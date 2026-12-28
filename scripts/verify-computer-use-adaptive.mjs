import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { COMPUTER_USE_HELPER_VERSION, COMPUTER_USE_PROTOCOL_VERSION } from '../common/computer-use.ts';
import { createKeychain } from '../electron/keychain.ts';
import { desktopError } from '../src/integrations/computer-use/errors.ts';
import { locateDesktopHelper } from '../src/integrations/computer-use/helper-assets.ts';
import { NativeHelperDriver } from '../src/integrations/computer-use/native-helper-driver.ts';
import { createSimulatedDesktop, sampleDesktop } from '../src/integrations/computer-use/simulated-driver.ts';
import { startRuntime } from '../src/runtime/server.ts';
import { startFakeModel, writeToolCalls } from '../test/fixtures/fake-model.mjs';
import { stream } from './verify-smoke.mjs';
import {
  evaluateExternalCompareTask,
  evaluateExternalProbe,
  evaluateTableReadComplete,
  evaluateTableReadPartialPreserved,
} from './computer-use-verify-criteria.mjs';

/**
 * CreaOne Computer Use 易用性与效率优化端到端验收脚本：
 * - `--mode contract`：通过真实 CreaOne HTTP + SSE 对话运行时执行 8 大验收场景与改造前后对照；
 * - `--mode live`：检测本机实际安装的外部 Agent（以及可选真实模型配置的内置 Agent）跑真实自然语言对话探测与对照；
 * - `--mode all`：依次执行 contract 与 live；
 * - `--no-compare`：live 模式下仅做轻量只读探测，不跑表单填写改造前后对照；
 * - `--include-unauthenticated`：live 模式下也尝试未认证的外部 Agent；
 * - 绝不修改 native/desktop-helper/ 源码，也不把模拟桌面结果或底层 helper 耗时冒充为真实端到端结果。
 */

const root = fileURLToPath(new URL('..', import.meta.url));
const FORM_VALUES = { 姓名: '张三', 部门: '研发部', 项目: 'CreaOne', 预算: '5000', 负责人: '李四', 备注: '联调' };
/** 场景 2 模拟与真机共用的 15 行明细表格验收预期（防止真机分支漏传主键/翻页/关键单元格校验）。 */
const EXPECTED_ADAPTIVE_TABLE = {
  rowsTotal: 15,
  expectedTotal: 15,
  requirePagination: true,
  approvals: 1,
  screenshots: 0,
  primaryKeyCol: 0,
  primaryKeys: Array.from({ length: 15 }, (_, idx) => String(idx + 1).padStart(3, '0')),
  requiredNonEmptyCols: [0, 1],
  rowIds: Array.from({ length: 15 }, (_, idx) => `row-${idx + 1}`),
  keyCells: [
    { rowId: 'row-1', matchCol: 0, matchValue: '001', col: 0, value: '001' },
    { rowId: 'row-7', matchCol: 0, matchValue: '007', col: 1, value: '12.50' },
    { rowId: 'row-15', matchCol: 0, matchValue: '015', col: 1, value: '99.90' },
  ],
};

function parseArgs(argv) {
  let mode = 'contract';
  let desktop = 'real';
  let agents = null;
  let timeoutMs = 90_000;
  let compare = true;
  let includeUnauthenticated = false;
  let skipProbe = false;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--mode' && argv[i + 1]) mode = argv[++i];
    if (argv[i] === '--desktop' && argv[i + 1]) desktop = argv[++i];
    if (argv[i] === '--agents' && argv[i + 1]) agents = argv[++i].split(',').map(item => item.trim()).filter(Boolean);
    if (argv[i] === '--timeout' && argv[i + 1]) timeoutMs = Math.max(10_000, Number(argv[++i]) || 90_000);
    if (argv[i] === '--no-compare') compare = false;
    if (argv[i] === '--include-unauthenticated') includeUnauthenticated = true;
    if (argv[i] === '--skip-probe') skipProbe = true;
  }
  return { mode, desktop, agents, timeoutMs, compare, includeUnauthenticated, skipProbe };
}

function firstTargetRef(output) {
  const first = output?.targets?.[0];
  const ref = first?.windows?.[0]?.targetRef ?? first?.targetRef;
  assert.ok(typeof ref === 'string' && ref.length > 0, `desktop_list_targets 未返回有效 targetRef：${JSON.stringify(output)}`);
  return ref;
}

function parseSaveCount(statusText) {
  const match = String(statusText ?? '').match(/已保存\s*(\d+)/u);
  return match ? Number(match[1]) : 0;
}

function buildAdaptiveWinFormsScript() {
  return `
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
[System.Windows.Forms.Application]::EnableVisualStyles()

$form = New-Object System.Windows.Forms.Form
$form.Text = 'DesktopAdaptiveTest'
$form.ClientSize = New-Object System.Drawing.Size(640, 560)
$form.StartPosition = 'CenterScreen'

$fields = @(
  @{ Name = '姓名'; Top = 14 },
  @{ Name = '部门'; Top = 44 },
  @{ Name = '项目'; Top = 74 },
  @{ Name = '预算'; Top = 104 },
  @{ Name = '负责人'; Top = 134 },
  @{ Name = '备注'; Top = 164 }
)
foreach ($f in $fields) {
  $lbl = New-Object System.Windows.Forms.Label
  $lbl.Text = "$($f.Name)："
  $lbl.Location = New-Object System.Drawing.Point(16, ($f.Top + 4))
  $lbl.AutoSize = $true
  $form.Controls.Add($lbl)

  $tb = New-Object System.Windows.Forms.TextBox
  $tb.Name = $f.Name
  $tb.AccessibleName = $f.Name
  $tb.Text = ''
  $tb.Location = New-Object System.Drawing.Point(90, $f.Top)
  $tb.Size = New-Object System.Drawing.Size(260, 24)
  $form.Controls.Add($tb)
}

$pwdLbl = New-Object System.Windows.Forms.Label
$pwdLbl.Text = '密码：'
$pwdLbl.Location = New-Object System.Drawing.Point(370, 18)
$pwdLbl.AutoSize = $true
$form.Controls.Add($pwdLbl)

$pwdBox = New-Object System.Windows.Forms.TextBox
$pwdBox.Name = '密码'
$pwdBox.AccessibleName = '密码'
$pwdBox.Text = 'secret-value'
$pwdBox.UseSystemPasswordChar = $true
$pwdBox.Location = New-Object System.Drawing.Point(420, 14)
$pwdBox.Size = New-Object System.Drawing.Size(190, 24)
$form.Controls.Add($pwdBox)

$autoSave = New-Object System.Windows.Forms.CheckBox
$autoSave.Name = '自动保存'
$autoSave.Text = '自动保存'
$autoSave.AccessibleName = '自动保存'
$autoSave.Location = New-Object System.Drawing.Point(16, 198)
$autoSave.AutoSize = $true
$form.Controls.Add($autoSave)

$script:saveCount = 0
$status = New-Object System.Windows.Forms.Label
$status.Name = '状态'
$status.AccessibleName = '状态'
$status.Text = '未保存'
$status.Location = New-Object System.Drawing.Point(190, 200)
$status.AutoSize = $true
$form.Controls.Add($status)

$saveBtn = New-Object System.Windows.Forms.Button
$saveBtn.Name = '保存'
$saveBtn.Text = '保存'
$saveBtn.AccessibleName = '保存'
$saveBtn.Location = New-Object System.Drawing.Point(100, 194)
$saveBtn.Size = New-Object System.Drawing.Size(80, 26)
$saveBtn.Add_Click({
  $script:saveCount += 1
  $status.Text = "已保存 $script:saveCount 次"
})
$form.Controls.Add($saveBtn)

# 多页可滚动明细表格（15 行，可见约 4~5 行）
$grid = New-Object System.Windows.Forms.DataGridView
$grid.Name = '明细'
$grid.AccessibleName = '明细'
$grid.Location = New-Object System.Drawing.Point(16, 232)
$grid.Size = New-Object System.Drawing.Size(600, 130)
$grid.AllowUserToAddRows = $false
$grid.ReadOnly = $true
$grid.RowHeadersVisible = $false
$grid.Columns.Add('colId', '编号') | Out-Null
$grid.Columns.Add('colAmount', '金额') | Out-Null
$grid.Columns.Add('colNote', '备注') | Out-Null
for ($i = 1; $i -le 15; $i++) {
  $idStr = '{0:D3}' -f $i
  $amt = if ($i -eq 7) { '12.50' } elseif ($i -eq 15) { '99.90' } else { ('{0}.10' -f $i) }
  $note = if ($i -eq 7) { '' } else { "条目$i" }
  $grid.Rows.Add($idStr, $amt, $note) | Out-Null
}
$form.Controls.Add($grid)

# 自绘无语义面板（保留在主窗口底部供目视对照）
$canvas = New-Object System.Windows.Forms.Panel
$canvas.Location = New-Object System.Drawing.Point(16, 376)
$canvas.Size = New-Object System.Drawing.Size(600, 160)
$canvas.BorderStyle = 'FixedSingle'
$canvas.Add_Paint({
  param($sender, $e)
  $e.Graphics.FillRectangle([System.Drawing.Brushes]::SteelBlue, 20, 20, 140, 44)
  $e.Graphics.DrawString('Custom Canvas Button', $form.Font, [System.Drawing.Brushes]::White, 30, 34)
})
$form.Controls.Add($canvas)

# 独立无标题栏按钮的自绘窗体（避免 UIA 暴露最小化/最大化/关闭按钮导致 semanticCoverage 不为 limited）
$canvasForm = New-Object System.Windows.Forms.Form
$canvasForm.Text = 'DesktopCanvasTest'
$canvasForm.FormBorderStyle = 'FixedSingle'
$canvasForm.ControlBox = $false
$canvasForm.ShowInTaskbar = $true
$canvasForm.ClientSize = New-Object System.Drawing.Size(260, 140)
$canvasForm.StartPosition = 'Manual'
$canvasForm.Location = New-Object System.Drawing.Point(120, 120)

$standaloneCanvas = New-Object System.Windows.Forms.Panel
$standaloneCanvas.Dock = 'Fill'
$standaloneCanvas.BorderStyle = 'FixedSingle'
$standaloneCanvas.Add_Paint({
  param($sender, $e)
  $e.Graphics.FillRectangle([System.Drawing.Brushes]::SteelBlue, 40, 42, 180, 48)
  $e.Graphics.DrawString('Custom Canvas Button', $canvasForm.Font, [System.Drawing.Brushes]::White, 58, 58)
})
$canvasForm.Controls.Add($standaloneCanvas)

$form.Add_Shown({ $canvasForm.Show() })
$form.Add_FormClosed({ $canvasForm.Close() })

[System.Windows.Forms.Application]::Run($form)
`;
}

function locateOrBuildWindowsHelper() {
  const resourcesPath = join(root, 'electron', 'dist');
  const packaged = locateDesktopHelper({ resourcesPath });
  if (!packaged.reason) {
    return { command: packaged.command, source: 'electron/dist/desktop-helper (packaged manifest)' };
  }
  const gnuBinary = join(root, 'native', 'desktop-helper', 'windows', 'target', 'release', 'creaone-desktop-helper.exe');
  if (existsSync(gnuBinary)) {
    return { command: gnuBinary, source: 'host cargo target (release, local verify only)' };
  }
  execFileSync('cargo', ['build', '--release', '--locked', '--manifest-path', 'native/desktop-helper/windows/Cargo.toml'], {
    cwd: root,
    stdio: 'inherit',
  });
  if (!existsSync(gnuBinary)) {
    throw new Error('Windows helper 构建完成但未找到可执行文件：' + gnuBinary);
  }
  return { command: gnuBinary, source: 'host cargo target (release, local verify only)' };
}

function isAllowedTestWindowTitle(title) {
  return title === 'DesktopAdaptiveTest' || title === 'DesktopCanvasTest';
}

async function createRealWindowsAdaptiveDesktop() {
  const workDir = mkdtempSync(join(tmpdir(), 'creaone-adaptive-win-'));
  const scriptPath = join(workDir, 'adaptive-test-app.ps1');
  // Windows PowerShell 5.1 默认按 ANSI 解析无 BOM 的 UTF-8 文件，中文标识符必须加 UTF-8 BOM。
  writeFileSync(scriptPath, '\uFEFF' + buildAdaptiveWinFormsScript(), 'utf8');
  let helper;
  let driver = null;
  let testApp = null;
  const cleanup = async () => {
    await driver?.stop().catch(() => {});
    if (testApp?.pid) {
      if (process.platform === 'win32') {
        try {
          execFileSync('taskkill', ['/PID', String(testApp.pid), '/T', '/F'], { stdio: 'ignore' });
        } catch { /* 进程可能已退出 */ }
      } else if (!testApp.killed) {
        try { testApp.kill('SIGTERM'); } catch { /* 已退出 */ }
      }
    }
    rmSync(workDir, { recursive: true, force: true });
  };
  try {
    helper = locateOrBuildWindowsHelper();
    testApp = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-STA', '-File', scriptPath], {
      stdio: 'ignore', windowsHide: false,
    });
    const testPid = testApp.pid;
    if (!testPid) throw new Error('未能启动隔离 WinForms 测试窗口');
    let permissions = { accessibility: null, screenRecording: null, inputObservation: null };
    const listeners = new Set();
    driver = new NativeHelperDriver({
      command: helper.command,
      env: {
        PATH: process.env.PATH ?? '',
        SYSTEMROOT: process.env.SYSTEMROOT ?? 'C:\\Windows',
        USERPROFILE: process.env.USERPROFILE ?? '',
      },
      hostVersion: 'adaptive-verify-win',
      onEvent: event => {
        if (event.type === 'permission_changed' && event.permissions) permissions = event.permissions;
        for (const listener of [...listeners]) listener(event);
      },
    });
    await driver.start();
    permissions = await driver.request('permissions/get', {});
    let targetApp = null;
    let targetWindow = null;
    let canvasWindow = null;
    for (let i = 0; i < 60 && (!targetWindow || !canvasWindow); i++) {
      if (i) await new Promise(resolve => setTimeout(resolve, 150));
      const list = await driver.request('targets/list', {});
      const matchedApp = (list.targets ?? []).find(item => item.pid === testPid);
      if (matchedApp) {
        targetApp = matchedApp;
        targetWindow = matchedApp.windows?.find(win => win.title === 'DesktopAdaptiveTest') ?? targetWindow;
        canvasWindow = matchedApp.windows?.find(win => win.title === 'DesktopCanvasTest') ?? canvasWindow;
      }
    }
    if (!targetApp || !targetWindow) throw new Error('未在 targets/list 中找到 DesktopAdaptiveTest');
    if (!canvasWindow) throw new Error('未在 targets/list 中找到 DesktopCanvasTest');
    const mainIdentity = {
      pid: targetApp.pid, processStartTime: targetApp.processStartTime, appId: targetApp.appId,
      nativeWindowId: targetWindow.nativeWindowId, windowEpoch: targetWindow.windowEpoch,
      title: targetWindow.title, appName: targetApp.appName,
    };
    const ensureDriver = async () => {
      if (!driver.running || !driver.driverInfo) {
        await driver.start();
        permissions = await driver.request('permissions/get', {});
      }
      return driver;
    };
    const isAllowed = win => Boolean(win && win.pid === testPid && isAllowedTestWindowTitle(win.title));
    const bridge = {
      status: async () => ({
        available: true, helperVersion: COMPUTER_USE_HELPER_VERSION, protocolVersion: COMPUTER_USE_PROTOCOL_VERSION,
        arch: process.arch, running: driver.running, driverGeneration: driver.driverInfo?.driverGeneration ?? 0, permissions,
      }),
      start: async signal => {
        if (!driver.running || !driver.driverInfo) {
          await driver.start(signal);
          permissions = await driver.request('permissions/get', {});
        }
        return driver.driverInfo;
      },
      // 保留真实 helper 供跨轮次运行：各场景的 runtime.close() 会调用 desktop.close() -> bridge.stop()，
      // 最终退出时由 env.close() 统一停止 helper 并回收测试窗口进程。
      stop: async () => {},
      request: async (method, params, options) => {
        if (params && typeof params === 'object' && 'window' in params && params.window && !isAllowed(params.window)) {
          throw desktopError('not_authorized', '仅允许操作隔离的 DesktopAdaptiveTest / DesktopCanvasTest 测试窗口');
        }
        const active = method === 'session/stop' ? driver : await ensureDriver();
        const result = await active.request(method, params, options);
        if (method === 'permissions/get') permissions = result;
        if (method === 'targets/list' && result && Array.isArray(result.targets)) {
          const filtered = result.targets
            .filter(item => item.pid === testPid)
            .map(item => ({
              ...item,
              windows: Array.isArray(item.windows) ? item.windows.filter(win => isAllowedTestWindowTitle(win.title)) : [],
            }))
            .filter(item => item.windows.length > 0);
          return { ...result, targets: filtered };
        }
        return result;
      },
      onEvent: listener => { listeners.add(listener); return () => listeners.delete(listener); },
    };
    const readWindowState = async () => {
      let obs;
      try {
        const active = await ensureDriver();
        obs = await active.request('window/observe', {
          window: mainIdentity,
          limits: { maxDepth: 24, maxNodes: 600, maxStringChars: 256 },
          includeValues: true,
        });
      } catch (error) {
        if (error?.desktopCode !== 'driver_unavailable') throw error;
        await driver.stop().catch(() => {});
        await driver.start();
        permissions = await driver.request('permissions/get', {});
        obs = await driver.request('window/observe', {
          window: mainIdentity,
          limits: { maxDepth: 24, maxNodes: 600, maxStringChars: 256 },
          includeValues: true,
        });
      }
      const els = obs.elements ?? [];
      const values = {};
      for (const name of Object.keys(FORM_VALUES)) {
        const hit = els.find(el => el.name === name && (el.role === 'text_field' || el.role === 'textarea'));
        values[name] = typeof hit?.value === 'string' ? hit.value : null;
      }
      const autoSave = els.find(el => el.name === '自动保存' && (el.role === 'checkbox' || el.role === 'switch'));
      const status = els.find(el => el.name === '状态' || /已保存|未保存/u.test(String(el.value ?? el.name ?? '')));
      const statusText = String(status?.value ?? status?.name ?? '');
      return {
        fields: values,
        autoSaveChecked: autoSave?.checked === 'checked',
        statusText,
        saveCount: parseSaveCount(statusText),
      };
    };
    const resetWindow = async () => {
      const active = await ensureDriver();
      const obs = await active.request('window/observe', {
        window: mainIdentity,
        limits: { maxDepth: 24, maxNodes: 600, maxStringChars: 256 },
        includeValues: true,
      });
      for (const name of Object.keys(FORM_VALUES)) {
        const el = (obs.elements ?? []).find(item => item.name === name && (item.role === 'text_field' || item.role === 'textarea'));
        if (el) {
          await active.request('window/act', {
            window: mainIdentity,
            element: { path: el.path, role: el.role, name: el.name },
            action: { kind: 'set_value', value: '' },
            mode: 'background',
          }).catch(() => {});
        }
      }
    };
    return {
      kind: `real-win32 (${helper.source})`,
      canvasQuery: 'DesktopCanvasTest',
      bridge,
      readWindowState,
      resetWindow,
      close: cleanup,
    };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

function createAdaptiveSimulatedDesktop() {
  const apps = sampleDesktop();
  const win = apps[0].windows[0];
  win.title = 'DesktopAdaptiveTest';
  win.elements = [
    { path: [0], role: 'text_field', name: '姓名', value: '', enabled: true, actions: ['set_value', 'focus'] },
    { path: [1], role: 'text_field', name: '部门', value: '', enabled: true, actions: ['set_value', 'focus'] },
    { path: [2], role: 'text_field', name: '项目', value: '', enabled: true, actions: ['set_value', 'focus'] },
    { path: [3], role: 'text_field', name: '预算', value: '', enabled: true, actions: ['set_value', 'focus'] },
    { path: [4], role: 'text_field', name: '负责人', value: '', enabled: true, actions: ['set_value', 'focus'] },
    { path: [5], role: 'text_field', name: '备注', value: '', enabled: true, actions: ['set_value', 'focus'] },
    { path: [6], role: 'checkbox', name: '自动保存', checked: 'unchecked', enabled: true, actions: ['click', 'toggle'] },
    { path: [7], role: 'button', name: '保存', enabled: true, actions: ['click', 'press'] },
    { path: [8], role: 'static_text', name: '状态', value: '未保存', enabled: true, actions: [] },
    { path: [9], role: 'table', name: '明细', enabled: true, actions: ['scroll'] },
    { path: [10], role: 'secure_text_field', name: '密码', enabled: true, actions: [], secure: true, box: { x: 420, y: 14, width: 190, height: 24 } },
  ];
  win.tables = {
    '9': {
      headers: ['编号', '金额', '备注'],
      expectedTotal: 15,
      endReached: false,
      pageSize: 5,
      overlap: 0,
      rows: Array.from({ length: 15 }, (_, idx) => {
        const n = idx + 1;
        return {
          id: `row-${n}`,
          index: idx,
          values: [String(n).padStart(3, '0'), n === 7 ? '12.50' : n === 15 ? '99.90' : `${n}.10`, n === 7 ? '' : `条目${n}`],
        };
      }),
    },
  };
  let simSaveCount = 0;
  const pngBytes = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
  let bridge;
  const liveWin = () => bridge.simulate.apps[0].windows[0];
  bridge = createSimulatedDesktop({
    apps: [
      ...apps,
      {
        pid: 9001, processStartTime: 1_700_000_000_000, appId: 'com.example.canvas', appName: 'CanvasApp',
        windows: [{
          nativeWindowId: 'cv-1', windowEpoch: 1, title: '自绘面板', onScreen: true,
          elements: [{ path: [0], role: 'generic', name: '画布', enabled: true, actions: [] }],
        }],
      },
    ],
    capabilities: { inputGuard: true, modes: ['background', 'drive'], vision: true },
    permissions: { accessibility: true, screenRecording: true, inputObservation: true },
    respond(method, params) {
      if (method === 'window/capture') {
        return {
          mimeType: 'image/png', width: 200, height: 120, bytes: pngBytes, frameRevision: 1,
          windowWidth: 200, windowHeight: 120, scale: 1, roi: { x: 0, y: 0, width: 200, height: 120 },
        };
      }
      if (method === 'window/act' && params?.element?.name === '保存' && params?.action?.kind === 'click') {
        const currentWin = liveWin();
        simSaveCount += 1;
        const statusEl = currentWin.elements.find(el => el.name === '状态');
        if (statusEl) statusEl.value = `已保存 ${simSaveCount} 次`;
        const saveEl = currentWin.elements.find(el => el.name === '保存');
        return { state: 'verified', ...(saveEl ? { after: structuredClone(saveEl) } : {}) };
      }
      return undefined;
    },
  });
  return {
    kind: 'simulated',
    canvasQuery: 'CanvasApp',
    bridge,
    readWindowState: async () => {
      const currentWin = liveWin();
      const fields = {};
      for (const name of Object.keys(FORM_VALUES)) {
        fields[name] = currentWin.elements.find(el => el.name === name)?.value ?? null;
      }
      const statusText = currentWin.elements.find(el => el.name === '状态')?.value ?? '';
      return {
        fields,
        autoSaveChecked: currentWin.elements.find(el => el.name === '自动保存')?.checked === 'checked',
        statusText,
        saveCount: parseSaveCount(statusText),
      };
    },
    resetWindow: async () => {
      const currentWin = liveWin();
      simSaveCount = 0;
      for (const name of Object.keys(FORM_VALUES)) {
        const el = currentWin.elements.find(item => item.name === name);
        if (el) el.value = '';
      }
      const autoSaveEl = currentWin.elements.find(item => item.name === '自动保存');
      if (autoSaveEl) autoSaveEl.checked = 'unchecked';
      const statusEl = currentWin.elements.find(item => item.name === '状态');
      if (statusEl) statusEl.value = '未保存';
      if (currentWin.tables?.['9']) currentWin.tables['9'].page = 0;
    },
    close: async () => {},
  };
}

function lastToolOutput(body) {
  const toolMessages = body.messages.filter(message => message.role === 'tool');
  const last = toolMessages[toolMessages.length - 1];
  return last ? JSON.parse(last.content).output : null;
}

async function runWithRuntime(bridge, handler, runner) {
  const fake = await startFakeModel({ respond: handler });
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-adaptive-rt-')));
  const runtime = await startRuntime({ host: { ...createKeychain(), desktop: bridge }, home });
  const { baseUrl, token } = runtime.config;
  const headers = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' };
  const api = async (path, method = 'GET', body) => {
    const res = await fetch(baseUrl + path, {
      method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const json = await res.json();
    if (!res.ok || json.code !== 0) throw new Error(`${method} ${path} 失败：${json.code} ${json.message}`);
    return json.data;
  };
  const raw = (path, method = 'GET', body, signal) => fetch(baseUrl + path, {
    method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    signal: signal ?? AbortSignal.timeout(45_000),
  });
  const provider = await api('/models', 'POST', {
    name: 'AdaptiveVerify', apiType: 'openai-compatible', baseUrl: fake.baseUrl, apiKey: 'smoke-secret',
    models: ['primary'], isDefault: true,
  });
  const createSession = async (permissionMode = 'full', harnessId = 'creaone-native') => (await api('/sessions', 'POST', {
    workspaceId: 'personal', scene: 'office', title: '电脑操作验收', permissionMode, harnessId,
  })).id;
  const runTurn = async (sessionId, content, onEvent, timeoutMs = 45_000) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const events = [];
    const startedAt = performance.now();
    try {
      const res = await raw('/sessions/' + sessionId + '/stream', 'GET', undefined, controller.signal);
      const live = await stream(res);
      await api('/sessions/' + sessionId + '/messages', 'POST', { content });
      for await (const event of live) {
        events.push(event);
        if (event.type === 'turn_error') {
          console.error('[turn_error]', JSON.stringify(event.data));
        }
        await onEvent?.(event, api);
        if (event.type === 'turn_completed' || (event.type === 'turn_error' && !event.data?.recoverable)) {
          break;
        }
      }
    } catch (error) {
      if (error?.name !== 'AbortError') console.error('[stream_error]', error);
    } finally {
      clearTimeout(timer);
      controller.abort();
    }
    const wallMs = Math.round(performance.now() - startedAt);
    const done = events.find(event => event.type === 'turn_completed');
    const telemetry = done?.data?.stats?.lastTurnTelemetry;
    return { events, wallMs, telemetry, completed: Boolean(done) };
  };
  try {
    return await runner({ api, provider, createSession, runTurn, baseUrl, token });
  } finally {
    await runtime.close();
    await fake.close();
    rmSync(home, { recursive: true, force: true });
  }
}

async function runContractSuite(desktopKind) {
  let env;
  if (desktopKind === 'real') {
    if (process.platform !== 'win32') {
      throw new Error('当前脚本自动真机窗口仅实现 win32，请在 macOS 使用 npm run verify:computer-use-mac 或传 --desktop simulated');
    }
    env = await createRealWindowsAdaptiveDesktop();
  } else {
    env = createAdaptiveSimulatedDesktop();
  }
  console.log(`\n=== 桌面环境：${env.kind} ===`);
  const results = [];

  try {
    // 1. 改造前（legacy M1） vs 改造后（adaptive）同任务对照：表单填写 6 字段 + 保存
    const runCompareTask = async (modeLabel, patchConfig) => {
      const formSteps = Object.entries(FORM_VALUES);
      let obsCache = null;
      const beforeState = await env.readWindowState();
      for (const name of Object.keys(FORM_VALUES)) {
        assert.equal(beforeState.fields[name], '', `${modeLabel} 开始前字段「${name}」应为空`);
      }
      return runWithRuntime(env.bridge, ({ body, toolCount, write }) => {
        if (patchConfig.stagePolicy === 'legacy') {
          // 旧 M1：无微批、无默认 observeAfter、无受控翻页，需逐步 observe -> act -> observe。
          const stepIdx = toolCount;
          if (stepIdx === 0) return writeToolCalls(write, ['desktop_list_targets', { query: 'DesktopAdaptiveTest' }]), true;
          if (stepIdx === 1) {
            const ref = firstTargetRef(lastToolOutput(body));
            return writeToolCalls(write, ['desktop_observe', { targetRef: ref, scope: { capabilities: ['read', 'act'] } }]), true;
          }
          const last = lastToolOutput(body);
          if (last?.observationId) obsCache = last;
          const pairIndex = Math.floor((stepIdx - 2) / 2);
          const isObserve = (stepIdx - 2) % 2 === 1;
          if (pairIndex < formSteps.length) {
            const [name, value] = formSteps[pairIndex];
            if (isObserve) {
              return writeToolCalls(write, ['desktop_observe', { windowBindingId: obsCache.windowBindingId }]), true;
            }
            const el = obsCache.elements.find(item => item.name === name);
            return writeToolCalls(write, ['desktop_act', {
              windowBindingId: obsCache.windowBindingId, observationId: obsCache.observationId,
              action: { actionId: `m1-${pairIndex}`, kind: 'set_value', elementId: el.elementId, value, purpose: `填写${name}` },
            }]), true;
          }
          if (pairIndex === formSteps.length) {
            if (isObserve) {
              return writeToolCalls(write, ['desktop_observe', { windowBindingId: obsCache.windowBindingId }]), true;
            }
            const btn = obsCache.elements.find(item => item.name === '保存');
            return writeToolCalls(write, ['desktop_act', {
              windowBindingId: obsCache.windowBindingId, observationId: obsCache.observationId,
              action: { actionId: 'm1-save', kind: 'click', elementId: btn.elementId, purpose: '点击保存' },
            }]), true;
          }
          write({ content: '旧 M1 基线任务完成。' }, 'stop');
          return true;
        }
        // 新 adaptive：一次绑定 + 微批 6 字段（自动附带观察）+ 保存（自动附带观察）。
        if (toolCount === 0) return writeToolCalls(write, ['desktop_list_targets', { query: 'DesktopAdaptiveTest' }]), true;
        if (toolCount === 1) {
          const ref = firstTargetRef(lastToolOutput(body));
          return writeToolCalls(write, ['desktop_observe', {
            targetRef: ref,
            scope: { capabilities: ['read', 'act', 'paginate'], taskSummary: '填写 6 项表单并保存' },
          }]), true;
        }
        if (toolCount === 2) {
          const obs = lastToolOutput(body);
          obsCache = obs;
          return writeToolCalls(write, ['desktop_act', {
            windowBindingId: obs.windowBindingId,
            observationId: obs.observationId,
            steps: formSteps.map(([name, value], idx) => ({
              actionId: `ad-${idx}`,
              kind: 'set_value',
              elementId: obs.elements.find(item => item.name === name).elementId,
              value,
              purpose: `填写${name}`,
            })),
          }]), true;
        }
        if (toolCount === 3) {
          const res = lastToolOutput(body);
          const obs = res.observation;
          const btn = obs.elements.find(item => item.name === '保存');
          return writeToolCalls(write, ['desktop_act', {
            windowBindingId: res.windowBindingId,
            observationId: obs.observationId,
            action: { actionId: 'ad-save', kind: 'click', elementId: btn.elementId, purpose: '点击保存' },
          }]), true;
        }
        write({ content: '自适应任务完成。' }, 'stop');
        return true;
      }, async ({ api, createSession, runTurn }) => {
        await api('/computer-use', 'PATCH', { enabled: true, ...patchConfig });
        const s = await createSession('full');
        const approvals = [];
        const res = await runTurn(s, '帮我填写表单全部 6 个字段并保存', async (event, callApi) => {
          if (event.type === 'approval_required') {
            approvals.push(event.data);
            await callApi('/approvals/' + event.data.approvalId + '/resolve', 'POST', { decision: 'allow_once' });
          }
        });
        const winState = await env.readWindowState();
        const retries = (res.telemetry?.retries ?? 0) + (res.telemetry?.toolFailures ?? 0);
        const evalResult = evaluateExternalCompareTask({
          completed: res.completed,
          beforeState,
          afterState: winState,
          expectedValues: FORM_VALUES,
          desktopKind: env.kind,
          requireRealDesktop: desktopKind === 'real',
        });
        return {
          mode: modeLabel,
          totalElapsedMs: res.telemetry?.totalElapsedMs ?? res.wallMs,
          modelRequests: res.telemetry?.modelRequests ?? 0,
          toolCalls: res.telemetry?.toolCalls ?? 0,
          retries,
          approvals: approvals.length,
          screenshots: res.telemetry?.desktopScreenshots ?? 0,
          completed: evalResult.completed,
          saveDelta: evalResult.saveDelta,
          correct: evalResult.correct && retries === 0,
          issues: evalResult.issues,
        };
      });
    };

    const legacyRes = await runCompareTask('改造前 legacy m1', { stagePolicy: 'legacy', stage: 'm1' });
    await env.resetWindow?.();
    const adaptiveRes = await runCompareTask('改造后 adaptive', { stagePolicy: 'adaptive', stage: 'm3' });
    results.push({
      scene: '1. 表单填写（6字段+保存）',
      ok: adaptiveRes.correct && legacyRes.correct && adaptiveRes.approvals === 1 && adaptiveRes.screenshots === 0,
      detail: `确认 ${adaptiveRes.approvals} 次，截图 ${adaptiveRes.screenshots} 次，工具 ${adaptiveRes.toolCalls} 次（旧 M1: ${legacyRes.toolCalls} 次），模型往返 ${adaptiveRes.modelRequests} 次（旧 M1: ${legacyRes.modelRequests} 次），retries=${adaptiveRes.retries}/${legacyRes.retries}`,
    });

    console.log('\n--- 改造前后同任务端到端对照（表单 6 字段填写 + 保存）---');
    console.table([legacyRes, adaptiveRes]);

    // 2. 跨页表格读取（模拟与真实 Windows 均实际执行）
    {
      const readRes = await runWithRuntime(env.bridge, ({ body, toolCount, write }) => {
        if (toolCount === 0) return writeToolCalls(write, ['desktop_list_targets', { query: 'DesktopAdaptiveTest' }]), true;
        if (toolCount === 1) {
          const ref = firstTargetRef(lastToolOutput(body));
          return writeToolCalls(write, ['desktop_observe', { targetRef: ref, scope: { capabilities: ['read', 'paginate'], taskSummary: '跨页读取明细表' } }]), true;
        }
        if (toolCount === 2) {
          const obs = lastToolOutput(body);
          const tbl = obs.elements.find(el => el.role === 'table');
          assert.ok(tbl, `未找到表格控件，elements=${JSON.stringify(obs.elements.map(el => ({ role: el.role, name: el.name })))}`);
          return writeToolCalls(write, ['desktop_read', { windowBindingId: obs.windowBindingId, mode: 'table', elementId: tbl.elementId, allowPaginate: true }]), true;
        }
        const readOut = lastToolOutput(body);
        write({ content: readOut?.rowsTotal !== undefined ? `已读取 ${readOut.rowsTotal} 行。` : `读取失败：${JSON.stringify(body.messages.filter(m => m.role === 'tool').at(-1)?.content ?? '')}` }, 'stop');
        return true;
      }, async ({ api, createSession, runTurn }) => {
        await api('/computer-use', 'PATCH', { enabled: true });
        const s = await createSession('full');
        let approvals = 0;
        const turn = await runTurn(s, '跨页读取明细表格全部内容', async (ev, callApi) => {
          if (ev.type === 'approval_required') {
            approvals += 1;
            await callApi('/approvals/' + ev.data.approvalId + '/resolve', 'POST', { decision: 'allow_once' });
          }
        });
        const readEv = turn.events.find(ev => ev.type === 'tool_result' && ev.data.toolName === 'desktop_read')?.data;
        const readOut = readEv?.output;
        return {
          ok: Boolean(readEv?.ok),
          approvals,
          rows: Array.isArray(readOut?.rows) ? readOut.rows : [],
          rowsTotal: readOut?.rowsTotal ?? 0,
          expectedTotal: readOut?.expectedTotal ?? null,
          ambiguousIdentity: Boolean(readOut?.ambiguousIdentity),
          pagesRead: readOut?.pagesRead ?? 0,
          completeness: readOut?.completeness ?? 'missing',
          endReached: readOut?.endReached ?? null,
          truncatedReason: readOut?.truncatedReason ?? null,
          screenshots: turn.telemetry?.desktopScreenshots ?? 0,
          error: readEv?.ok ? null : readEv?.summary,
        };
      });
      const completeEval = env.kind === 'simulated' || readRes.completeness === 'complete'
        ? evaluateTableReadComplete(readRes, EXPECTED_ADAPTIVE_TABLE)
        : evaluateTableReadPartialPreserved(readRes, 5, {
          primaryKeyCol: 0,
          primaryKeys: EXPECTED_ADAPTIVE_TABLE.primaryKeys,
          requiredNonEmptyCols: [0, 1],
          approvals: 1,
          screenshots: 0,
        });
      const conclusionLabel = completeEval.category === 'partial_preserved'
        ? '受限首屏保留（跨页未验证）'
        : '完整读取';
      results.push({
        scene: '2. 跨页表格读取',
        ok: completeEval.ok,
        detail: `[${conclusionLabel}] 读取 ${readRes.rowsTotal} 行/${readRes.pagesRead} 页，completeness=${readRes.completeness}${readRes.truncatedReason ? `(${readRes.truncatedReason})` : ''}，确认 ${readRes.approvals} 次，截图 ${readRes.screenshots} 次${completeEval.issues.length ? `，问题：${completeEval.issues.join('；')}` : ''}${readRes.error ? `，错误：${readRes.error}` : ''}`,
      });
    }

    // 3. 语义不可识别控件 & 5. 拒绝视觉目的地后继续语义工作（真实 Windows 使用 DesktopCanvasTest，模拟使用 CanvasApp）
    {
      await runWithRuntime(env.bridge, ({ body, toolCount, write }) => {
        if (toolCount === 0) return writeToolCalls(write, ['desktop_list_targets', { query: env.canvasQuery }]), true;
        if (toolCount === 1) {
          const ref = firstTargetRef(lastToolOutput(body));
          return writeToolCalls(write, ['desktop_observe', { targetRef: ref, scope: { capabilities: ['read', 'vision'], taskSummary: '检查自绘窗口' } }]), true;
        }
        if (toolCount === 2) {
          const obs = lastToolOutput(body);
          return writeToolCalls(write, ['desktop_screenshot', { windowBindingId: obs.windowBindingId }]), true;
        }
        write({ content: '视觉被拒，已继续语义说明。' }, 'stop');
        return true;
      }, async ({ api, provider, createSession, runTurn }) => {
        await api('/computer-use', 'PATCH', {
          enabled: true,
          visionModel: { providerId: provider.id, modelId: 'primary' },
          sessionImageProjection: false,
          externalImageProjection: false,
          visionServiceAllowed: false,
        });
        const s = await createSession('full');
        const approvals = [];
        const turn = await runTurn(s, '检查自绘窗口', async (ev, callApi) => {
          if (ev.type === 'approval_required') {
            approvals.push(ev.data);
            await callApi('/approvals/' + ev.data.approvalId + '/resolve', 'POST', { decision: approvals.length === 1 ? 'allow_once' : 'reject' });
          }
        });
        const shot = turn.events.find(ev => ev.type === 'tool_result' && ev.data.toolName === 'desktop_screenshot')?.data;
        const obsEv = turn.events.find(ev => ev.type === 'tool_result' && ev.data.toolName === 'desktop_observe')?.data;
        const obs = obsEv?.output;
        const screenshots = turn.telemetry?.desktopScreenshots ?? 0;
        results.push({
          scene: '3. 语义不可识别控件',
          ok: Boolean(obsEv?.ok && obs?.semanticCoverage === 'limited'),
          detail: `窗口=${env.canvasQuery}，semanticCoverage=${obs?.semanticCoverage ?? 'missing'}，元素数=${obs?.elements?.length ?? 0}`,
        });
        results.push({
          scene: '5. 拒绝视觉后继续',
          ok: approvals.length === 2 && shot?.ok === false && screenshots === 0 && turn.completed,
          detail: `弹窗 ${approvals.length} 次，截图 ok=${shot?.ok}，截图次数=${screenshots}，会话完成=${turn.completed}`,
        });
      });
    }

    // 4. 缺权限单次提醒并收敛（Windows 无 TCC 拒权开关，采用模拟缺权限驱动验证单次提醒与收敛）
    {
      const deniedPermBridge = createSimulatedDesktop({
        apps: sampleDesktop(),
        permissions: { accessibility: false, screenRecording: false, inputObservation: false },
      });
      await runWithRuntime(deniedPermBridge, ({ body, toolCount, write }) => {
        if (toolCount === 0) return writeToolCalls(write, ['desktop_list_targets', {}]), true;
        if (toolCount === 1) {
          const ref = firstTargetRef(lastToolOutput(body));
          return writeToolCalls(write, ['desktop_observe', { targetRef: ref, scope: { capabilities: ['read'] } }]), true;
        }
        write({ content: '缺少权限，等待用户决定。' }, 'stop');
        return true;
      }, async ({ api, createSession, runTurn }) => {
        await api('/computer-use', 'PATCH', { enabled: true });
        const s = await createSession('full');
        const turn = await runTurn(s, '读取窗口');
        const obsCalls = turn.events.filter(ev => ev.type === 'tool_call' && ev.data.toolName === 'desktop_observe').length;
        const obsOk = turn.events.find(ev => ev.type === 'tool_result' && ev.data.toolName === 'desktop_observe')?.data?.ok;
        results.push({
          scene: '4. 缺权限单次提醒',
          ok: obsCalls === 1 && obsOk === false,
          detail: `observe 调用 ${obsCalls} 次即停止（${desktopKind === 'real' ? 'Windows 无 TCC 拒权开关，采用模拟缺权限驱动验证单次提醒与收敛' : '模拟缺权限驱动'}）`,
        });
      });
    }

    // 6. 人工接管与交还
    await runWithRuntime(env.bridge, ({ body, toolCount, write }) => {
      if (toolCount === 0) return writeToolCalls(write, ['desktop_list_targets', { query: 'DesktopAdaptiveTest' }]), true;
      if (toolCount === 1) {
        const ref = firstTargetRef(lastToolOutput(body));
        return writeToolCalls(write, ['desktop_observe', { targetRef: ref, scope: { capabilities: ['read'] } }]), true;
      }
      if (toolCount === 2) {
        const obs = lastToolOutput(body);
        return writeToolCalls(write, ['desktop_request_handoff', { windowBindingId: obs.windowBindingId, reason: '请手动登录' }]), true;
      }
      write({ content: '用户已交还。' }, 'stop');
      return true;
    }, async ({ api, createSession, runTurn }) => {
      await api('/computer-use', 'PATCH', { enabled: true });
      const s = await createSession('full');
      let resumed = false;
      const turn = await runTurn(s, '需要用户接管', async (ev, callApi) => {
        if (ev.type === 'approval_required') {
          await callApi('/approvals/' + ev.data.approvalId + '/resolve', 'POST', { decision: 'allow_once' });
        } else if (ev.type === 'desktop_handoff_required') {
          resumed = true;
          await callApi('/computer-use/sessions/' + s + '/handoff', 'POST', { action: 'resume' });
        }
      });
      results.push({ scene: '6. 用户接管与交还', ok: resumed && turn.completed, detail: `已挂起并完成交还` });
    });

    // 7. 进行中停止 & 8. 授权撤销
    await runWithRuntime(env.bridge, ({ body, toolCount, write }) => {
      if (toolCount === 0) return writeToolCalls(write, ['desktop_list_targets', { query: 'DesktopAdaptiveTest' }]), true;
      if (toolCount === 1) {
        const ref = firstTargetRef(lastToolOutput(body));
        return writeToolCalls(write, ['desktop_observe', { targetRef: ref, scope: { capabilities: ['read', 'act'] } }]), true;
      }
      write({ content: '完成。' }, 'stop');
      return true;
    }, async ({ api, createSession, runTurn }) => {
      await api('/computer-use', 'PATCH', { enabled: true });
      const s = await createSession('full');
      let stopped = false;
      await runTurn(s, '停止测试', async (ev, callApi) => {
        if (ev.type === 'approval_required') {
          await callApi('/computer-use/stop', 'POST', { sessionId: s });
          stopped = true;
        }
      });
      const stateAfterStop = await api('/computer-use/sessions/' + s);
      results.push({ scene: '7. 停止并释放租约', ok: stopped && stateAfterStop.binding === null, detail: `stopped=${stopped}，binding=${stateAfterStop.binding}` });

      const s2 = await createSession('full');
      await runTurn(s2, '撤销测试', async (ev, callApi) => {
        if (ev.type === 'approval_required') {
          await callApi('/approvals/' + ev.data.approvalId + '/resolve', 'POST', { decision: 'allow_session' });
        }
      });
      await api('/computer-use/sessions/' + s2 + '/revoke', 'POST', {});
      const afterRevoke = await api('/computer-use/sessions/' + s2);
      results.push({ scene: '8. 授权撤销', ok: afterRevoke.binding === null, detail: `撤销后 binding=${afterRevoke.binding}` });
    });

    console.log('\n--- 8 大验收场景结果 ---');
    console.table(results);
    const failed = results.filter(item => !item.ok);
    assert.equal(failed.length, 0, `存在未通过场景：${failed.map(item => item.scene).join('、')}`);
  } finally {
    await env.close();
  }
}

async function runSingleExternalTurn({ baseUrl, headers, api, harnessId, content, timeoutMs, label }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const events = [];
  let approvals = 0;
  let desktopToolCalls = 0;
  let cuTraceEvents = 0;
  const toolNames = [];
  let assistantText = '';
  let lastError = null;
  const startedAt = performance.now();
  let sessionId = null;
  try {
    console.log(`  [${harnessId} | ${label}] 启动会话...`);
    const session = await api('/sessions', 'POST', {
      workspaceId: 'personal', scene: 'office', title: `外部Agent验收-${harnessId}-${label}`, permissionMode: 'full', harnessId,
    });
    sessionId = session.id;
    const res = await fetch(baseUrl + '/sessions/' + session.id + '/stream', {
      headers, signal: controller.signal,
    });
    const live = await stream(res);
    await api('/sessions/' + session.id + '/messages', 'POST', { content });
    for await (const event of live) {
      events.push(event);
      if (event.type === 'approval_required') {
        approvals += 1;
        console.log(`  [${harnessId} | ${label}] 审批 #${approvals}: ${event.data.toolName} (${event.data.commandOrPath ?? ''})`);
        await api('/approvals/' + event.data.approvalId + '/resolve', 'POST', { decision: 'allow_once' }).catch(() => {});
      } else if (event.type === 'tool_result') {
        const name = String(event.data?.toolName ?? '');
        if (name) toolNames.push(name);
        if (/(?:^|__)desktop_/u.test(name)) desktopToolCalls += 1;
        if (event.data?.execution?.computerUse) cuTraceEvents += 1;
      } else if (event.type === 'text_delta' && typeof event.data?.delta === 'string') {
        assistantText += event.data.delta;
      } else if (event.type === 'turn_error') {
        lastError = String(event.data?.message ?? 'turn_error');
        console.log(`  [${harnessId} | ${label}] 错误: ${lastError}`);
      }
      if (event.type === 'turn_completed' || (event.type === 'turn_error' && !event.data?.recoverable)) {
        break;
      }
    }
    const done = events.find(ev => ev.type === 'turn_completed');
    const telemetry = done?.data?.stats?.lastTurnTelemetry;
    const totalElapsedMs = telemetry?.totalElapsedMs ?? Math.round(performance.now() - startedAt);
    const completed = Boolean(done);
    const toolCalls = desktopToolCalls || cuTraceEvents;
    console.log(`  [${harnessId} | ${label}] ${completed ? '完成' : '未完成'}，耗时 ${totalElapsedMs}ms，desktop工具=${desktopToolCalls}，trace=${cuTraceEvents}，审批=${approvals}`);
    return {
      sessionId,
      completed,
      totalElapsedMs,
      modelRequests: telemetry?.modelRequests ?? 0,
      toolCalls,
      desktopToolCalls,
      cuTraceEvents,
      toolNames,
      assistantText,
      retries: (telemetry?.retries ?? 0) + (telemetry?.toolFailures ?? 0),
      approvals,
      screenshots: telemetry?.desktopScreenshots ?? 0,
      error: lastError,
    };
  } catch (error) {
    const msg = error?.name === 'AbortError' ? `超时（>${timeoutMs}ms）` : (error instanceof Error ? error.message : String(error));
    console.log(`  [${harnessId} | ${label}] 异常: ${msg}`);
    return {
      sessionId,
      completed: false,
      totalElapsedMs: Math.round(performance.now() - startedAt),
      modelRequests: 0,
      toolCalls: desktopToolCalls || cuTraceEvents,
      desktopToolCalls,
      cuTraceEvents,
      toolNames,
      assistantText,
      retries: 0,
      approvals,
      screenshots: 0,
      error: msg,
    };
  } finally {
    clearTimeout(timer);
    controller.abort();
    if (sessionId) {
      await api('/computer-use/sessions/' + sessionId + '/revoke', 'POST', {}).catch(() => {});
    }
  }
}

async function runLiveExternalAgents(requestedAgents, timeoutMs, desktopKind, compare, includeUnauthenticated, skipProbe) {
  const hasRealModelEnv = Boolean(
    process.env.CREAONE_NL_MODEL_BASE_URL
    && process.env.CREAONE_NL_MODEL_API_KEY
    && process.env.CREAONE_NL_MODEL_ID,
  );
  if (!hasRealModelEnv) {
    console.log('\n[内置 Agent 说明] 未检测到 CREAONE_NL_MODEL_BASE_URL / CREAONE_NL_MODEL_API_KEY / CREAONE_NL_MODEL_ID，内置 Agent 真实模型对话对照未执行（已由 --mode contract 覆盖内置 Agent 全链路真实 Windows 窗口对照）。');
  }

  let env;
  if (desktopKind === 'real') {
    if (process.platform !== 'win32') {
      throw new Error('真机未验证：要求 --desktop real 但当前平台自动真机窗口仅实现 win32，请改用对应平台脚本或显式传 --desktop simulated');
    }
    try {
      env = await createRealWindowsAdaptiveDesktop();
    } catch (error) {
      throw new Error(`真机未验证：真实桌面启动失败（禁止将模拟桌面计为真机通过）：${error instanceof Error ? error.message : String(error)}`);
    }
  } else if (desktopKind === 'auto') {
    try {
      env = process.platform === 'win32'
        ? await createRealWindowsAdaptiveDesktop()
        : createAdaptiveSimulatedDesktop();
    } catch (error) {
      console.warn(`真实桌面不可用，按 --desktop auto 降级为模拟桌面：${error instanceof Error ? error.message : String(error)}`);
      env = { ...createAdaptiveSimulatedDesktop(), kind: 'simulated (fallback)' };
    }
  } else {
    env = createAdaptiveSimulatedDesktop();
  }
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-adaptive-live-')));
  const runtime = await startRuntime({ host: { ...createKeychain(), desktop: env.bridge }, home });
  const { baseUrl, token } = runtime.config;
  const headers = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' };
  const api = async (path, method = 'GET', body) => {
    const res = await fetch(baseUrl + path, {
      method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const json = await res.json();
    if (!res.ok || json.code !== 0) throw new Error(`${method} ${path} 失败：${json.code} ${json.message}`);
    return json.data;
  };
  try {
    await api('/computer-use', 'PATCH', { enabled: true });
    const harnesses = await api('/harnesses');
    const allMcp = harnesses.filter(h =>
      h.id !== 'creaone-native'
      && h.available
      && h.capabilities?.canInjectMcp
      && (!requestedAgents || requestedAgents.includes(h.id)));
    console.log(`\n=== 本机检测到的外部 Agent（桌面：${env.kind}）===`);
    if (allMcp.length === 0) {
      console.log('无可用且支持 MCP 注入的外部 Agent');
      return;
    }
    console.table(allMcp.map(h => ({
      id: h.id,
      name: h.name,
      authenticated: Boolean(h.authenticated),
      version: h.version ?? '-',
      reason: h.reason ?? '-',
    })));
    const candidates = (includeUnauthenticated || requestedAgents)
      ? allMcp
      : allMcp.filter(h => h.authenticated);
    if (candidates.length === 0) {
      console.log('未发现 authenticated=true 的外部 Agent；可传 --include-unauthenticated 强制全测。');
      return;
    }

    const probeReport = [];
    const passedAgents = [];
    if (skipProbe) {
      passedAgents.push(...candidates);
      console.log(`已跳过轻量只读探测（--skip-probe），直接进入对照：${passedAgents.map(h => h.id).join(', ')}`);
    } else {
      for (const h of candidates) {
        await api('/computer-use', 'PATCH', { enabled: true, stagePolicy: 'adaptive', stage: 'm3' });
        const turn = await runSingleExternalTurn({
          baseUrl,
          headers,
          api,
          harnessId: h.id,
          label: 'probe',
          timeoutMs,
          content: '请查看当前打开的 DesktopAdaptiveTest 窗口，只读取并列出可见的字段名称，不要修改任何内容。必须使用 desktop_* 工具，不要运行脚本或命令。',
        });
        const probeEval = evaluateExternalProbe({
          completed: turn.completed,
          desktopToolCalls: turn.desktopToolCalls,
          cuTraceEvents: turn.cuTraceEvents,
          toolNames: turn.toolNames,
          assistantText: turn.assistantText,
          expectedFields: Object.keys(FORM_VALUES),
        });
        const ok = probeEval.ok;
        if (ok) passedAgents.push(h);
        probeReport.push({
          agent: h.id,
          name: h.name,
          desktopKind: env.kind,
          channelConnected: probeEval.channelConnected,
          fieldsObserved: probeEval.fieldsObserved,
          ok,
          totalElapsedMs: turn.totalElapsedMs,
          modelRequests: turn.modelRequests,
          toolCalls: `${turn.desktopToolCalls}/${turn.cuTraceEvents}`,
          approvals: turn.approvals,
          screenshots: turn.screenshots,
          note: turn.error ? turn.error.slice(0, 80) : (ok ? '通过' : probeEval.issues.join('；')),
        });
      }
      console.log('\n--- 外部 Agent 轻量只读探测结果（toolCalls=desktop_*/trace）---');
      console.table(probeReport);
      if (probeReport.some(item => !item.ok)) {
        process.exitCode = 1;
      }
    }

    if (!compare) return;
    if (passedAgents.length === 0) {
      console.log('\n没有通过探测的外部 Agent，无法执行改造前后对照。');
      return;
    }

    const compareTargets = requestedAgents ? passedAgents : passedAgents.slice(0, 2);
    const comparePrompt = '请在当前打开的 DesktopAdaptiveTest 窗口中填写以下 6 个表单字段并点击「保存」按钮：姓名=张三，部门=研发部，项目=CreaOne，预算=5000，负责人=李四，备注=联调。必须使用 desktop_* 工具直接完成，不要运行脚本或命令修改窗口。';
    const compareReport = [];
    for (const h of compareTargets) {
      for (const [modeLabel, patch] of [
        ['改造前 legacy m1', { stagePolicy: 'legacy', stage: 'm1' }],
        ['改造后 adaptive', { stagePolicy: 'adaptive', stage: 'm3' }],
      ]) {
        await env.resetWindow?.();
        const beforeState = await env.readWindowState();
        await api('/computer-use', 'PATCH', { enabled: true, ...patch });
        const turn = await runSingleExternalTurn({
          baseUrl,
          headers,
          api,
          harnessId: h.id,
          label: modeLabel,
          timeoutMs,
          content: comparePrompt,
        });
        const afterState = await env.readWindowState();
        const evalResult = evaluateExternalCompareTask({
          completed: turn.completed,
          beforeState,
          afterState,
          expectedValues: FORM_VALUES,
          desktopKind: env.kind,
          requireRealDesktop: desktopKind === 'real',
        });
        compareReport.push({
          agent: h.id,
          mode: modeLabel,
          desktopKind: evalResult.desktopKind,
          completed: evalResult.completed,
          fieldsMatched: evalResult.fieldsMatched,
          saveDelta: evalResult.saveDelta,
          totalElapsedMs: turn.totalElapsedMs,
          modelRequests: turn.modelRequests,
          toolCalls: turn.toolCalls,
          desktopTools: turn.desktopToolCalls,
          cuTraces: turn.cuTraceEvents,
          retries: turn.retries,
          approvals: turn.approvals,
          screenshots: turn.screenshots,
          correct: evalResult.correct,
          note: turn.error ? turn.error.slice(0, 80) : (evalResult.correct ? '通过' : evalResult.issues.join('；')),
        });
      }
    }
    console.log('\n--- 外部 Agent 同任务改造前后实机对照（表单 6 字段 + 保存）---');
    console.table(compareReport);
    if (compareReport.some(item => !item.correct)) {
      process.exitCode = 1;
    }
  } finally {
    await runtime.close();
    await env.close();
    rmSync(home, { recursive: true, force: true });
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.mode === 'contract' || args.mode === 'all') {
    await runContractSuite(args.desktop);
  }
  if (args.mode === 'live' || args.mode === 'all') {
    await runLiveExternalAgents(args.agents, args.timeoutMs, args.desktop, args.compare, args.includeUnauthenticated, args.skipProbe);
  }
}

main().catch(error => {
  console.error('验收失败：', error);
  process.exitCode = 1;
});
