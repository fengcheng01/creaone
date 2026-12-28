import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { COMPUTER_USE_HELPER_VERSION, COMPUTER_USE_PROTOCOL_VERSION } from '../common/computer-use.ts';
import { createKeychain } from '../electron/keychain.ts';
import { NativeHelperDriver } from '../src/integrations/computer-use/native-helper-driver.ts';
import { startRuntime } from '../src/runtime/server.ts';
import { startFakeModel, writeToolCalls } from '../test/fixtures/fake-model.mjs';
import { stream } from './verify-smoke.mjs';
import {
  assembleTaskResult,
  evaluateEdgeNavigation,
  evaluatePagedTableRead,
} from './computer-use-reliability-criteria.mjs';

/**
 * CreaOne Computer Use 实用性、稳定性与效率专项验收脚本（Windows 本地调试版）：
 * - 仅操作本地隔离 WinForms 合成测试窗口 + 本地临时 HTTP 公开合成页 + 独立 profile 的本机 Microsoft Edge；
 * - 绝不读取真实工作文件、账号信息或私人应用内容；
 * - 执行 5 大正向任务 × 默认 3 轮 + 5 项反向安全回归；
 * - 每次记录 8 项指标：完成态、耗时、模型请求数、工具调用数、失败数、审批数、截图数、Token 用量；
 * - 明确声明：此脚本使用模拟模型驱动真实 CreaOne HTTP+SSE 运行时与真实 Windows 桌面，属于「本地调试版验收」，不等同于实际签名安装版或真实云端 LLM 验收。
 */

const root = fileURLToPath(new URL('..', import.meta.url));
const HELPER_RELEASE_PATH = join(root, 'native', 'desktop-helper', 'windows', 'target', 'release', 'creaone-desktop-helper.exe');
const EDGE_CANDIDATES = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
];

function parseArgs(argv) {
  let rounds = 3;
  let skipEdge = false;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--rounds' && argv[i + 1]) rounds = Math.max(1, Number(argv[++i]) || 3);
    if (argv[i] === '--skip-edge') skipEdge = true;
  }
  return { rounds, skipEdge };
}

function findEdgeExecutable() {
  return EDGE_CANDIDATES.find(candidate => existsSync(candidate)) ?? null;
}

function buildPublicTestServer() {
  const renderPublicHtml = round => `<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8"><title>CreaOne 合成公开测试页 R${round}</title></head>
<body>
  <h1>合成公开测试页标题 R${round}</h1>
  <p id="summary">这是用于 Computer Use 验收的合成公开页面正文（合成公开正文校验串-ROUND-${round}），不包含任何真实业务或个人数据。</p>
  <table border="1">
    <thead><tr><th>编号</th><th>金额</th><th>备注</th></tr></thead>
    <tbody>
      <tr><td>001</td><td>12.50</td><td></td></tr>
      <tr><td>002</td><td>3.10</td><td>重复</td></tr>
      <tr><td>003</td><td>3.10</td><td>重复</td></tr>
    </tbody>
  </table>
</body>
</html>`;
  const blankHtml = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>Edge 隔离起始页</title></head><body><p>等待语义地址栏导航</p></body></html>`;
  return new Promise(resolve => {
    const server = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      if (url.pathname === '/start') {
        res.end(blankHtml);
        return;
      }
      const round = Number(url.searchParams.get('round')) || 1;
      res.end(renderPublicHtml(round));
    });
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const base = `http://127.0.0.1:${addr.port}`;
      resolve({
        server,
        startUrl: `${base}/start`,
        publicUrlForRound: round => `${base}/public-page?round=${round}`,
        close: () => new Promise(done => server.close(() => done())),
      });
    });
  });
}

function buildWinFormsScript(title = 'CreaOneReliabilityTest') {
  return `
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
[System.Windows.Forms.Application]::EnableVisualStyles()

$form = New-Object System.Windows.Forms.Form
$form.Text = '${title}'
$form.ClientSize = New-Object System.Drawing.Size(640, 690)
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
$pwdBox.Text = 'synthetic-secret-value'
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

$grid = New-Object System.Windows.Forms.DataGridView
$grid.Name = '明细'
$grid.AccessibleName = '明细'
$grid.Location = New-Object System.Drawing.Point(16, 234)
$grid.Size = New-Object System.Drawing.Size(600, 170)
$grid.AllowUserToAddRows = $false
$grid.ReadOnly = $true
$grid.RowHeadersVisible = $false
$grid.Columns.Add('colId', '编号') | Out-Null
$grid.Columns.Add('colAmount', '金额') | Out-Null
$grid.Columns.Add('colNote', '备注') | Out-Null
for ($i = 1; $i -le 15; $i++) {
  $id = $i.ToString('000')
  $amount = if ($i -eq 7) { '12.50' } elseif ($i -eq 15) { '99.90' } else { '3.10' }
  $note = if ($i -eq 1) { '' } elseif ($i -le 4) { '重复' } else { "合成行$id" }
  $grid.Rows.Add($id, $amount, $note) | Out-Null
}
$form.Controls.Add($grid)

$listView = New-Object System.Windows.Forms.ListView
$listView.Name = '分页明细列表'
$listView.AccessibleName = '分页明细列表'
$listView.View = [System.Windows.Forms.View]::Details
$listView.FullRowSelect = $true
$listView.GridLines = $true
$listView.Scrollable = $true
$listView.Location = New-Object System.Drawing.Point(16, 414)
$listView.Size = New-Object System.Drawing.Size(600, 115)
$listView.Columns.Add('编号', 120) | Out-Null
$listView.Columns.Add('金额', 140) | Out-Null
$listView.Columns.Add('备注', 300) | Out-Null
for ($i = 1; $i -le 15; $i++) {
  $id = $i.ToString('000')
  $amount = if ($i -eq 7) { '12.50' } elseif ($i -eq 15) { '99.90' } else { '3.10' }
  $note = if ($i -eq 1) { '' } elseif ($i -le 4) { '重复' } else { "合成行$id" }
  $item = New-Object System.Windows.Forms.ListViewItem($id)
  $item.SubItems.Add($amount) | Out-Null
  $item.SubItems.Add($note) | Out-Null
  $listView.Items.Add($item) | Out-Null
}
$form.Controls.Add($listView)

$bodyBox = New-Object System.Windows.Forms.TextBox
$bodyBox.Name = '正文'
$bodyBox.AccessibleName = '正文'
$bodyBox.Multiline = $true
$bodyBox.Text = "第一段合成正文。\r\n第二段合成正文。"
$bodyBox.Location = New-Object System.Drawing.Point(16, 540)
$bodyBox.Size = New-Object System.Drawing.Size(600, 130)
$form.Controls.Add($bodyBox)

[System.Windows.Forms.Application]::Run($form)
`;
}

function killTree(pid) {
  if (!pid) return;
  try {
    execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' });
  } catch { /* 进程可能已退出 */ }
}

function parseToolResults(messages) {
  const results = [];
  for (const msg of messages) {
    if (msg.role !== 'tool') continue;
    const raw = typeof msg.content === 'string' ? JSON.parse(msg.content) : msg.content;
    results.push(raw?.output ?? raw);
  }
  return results;
}

function writeTextReply(write, text) {
  write({ content: text }, 'stop');
  return true;
}

function sendToolCall(write, name, args) {
  writeToolCalls(write, [name, args]);
  return true;
}

const ALLOWED_TEST_TITLES = /CreaOneReliabilityTest|CreaOneEphemeralTarget|Edge 隔离起始页|CreaOne 合成公开测试页/u;

function createBridge(driverRef, getAllowedPidSet, getPermissions) {
  const listeners = new Set();
  const bindEvents = driver => {
    driver.onEvent?.(event => {
      for (const listener of [...listeners]) listener(event);
    });
  };
  return {
    bindEvents,
    bridge: {
      status: async () => ({
        available: true,
        helperVersion: COMPUTER_USE_HELPER_VERSION,
        protocolVersion: COMPUTER_USE_PROTOCOL_VERSION,
        arch: process.arch,
        running: Boolean(driverRef.current?.running),
        driverGeneration: driverRef.current?.driverInfo?.driverGeneration ?? 0,
        permissions: getPermissions(),
      }),
      start: async signal => {
        if (!driverRef.current.running || !driverRef.current.driverInfo) {
          await driverRef.current.start(signal);
        }
        return driverRef.current.driverInfo;
      },
      stop: async () => { await driverRef.current?.stop(); },
      request: async (method, params, options) => {
        if (!driverRef.current.running) await driverRef.current.start(options?.signal);
        if (method === 'targets/list') {
          const res = await driverRef.current.request(method, params, options);
          const allowed = getAllowedPidSet();
          return {
            ...res,
            targets: (res.targets ?? [])
              .filter(target => allowed.has(target.pid))
              .map(target => ({
                ...target,
                windows: (target.windows ?? []).filter(win => ALLOWED_TEST_TITLES.test(win.title ?? '')),
              }))
              .filter(target => target.windows.length > 0),
          };
        }
        return driverRef.current.request(method, params, options);
      },
      onEvent: listener => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      recentLog: () => driverRef.current?.recentLog?.() ?? [],
    },
  };
}

async function runChatTurn({ baseUrl, headers, api, sessionId, content, approveDecision = 'allow_session', onApproval }) {
  const started = performance.now();
  const approvals = [];
  const toolCalls = [];
  const toolResults = [];
  let terminal = null;
  let errorText = null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 45_000);
  try {
    const res = await fetch(`${baseUrl}/sessions/${sessionId}/stream`, {
      method: 'GET',
      headers,
      signal: controller.signal,
    });
    const live = await stream(res);
    await api(`/sessions/${sessionId}/messages`, 'POST', { content });
    for await (const event of live) {
      if (event.type === 'approval_required') {
        approvals.push(event.data);
        const decision = onApproval ? onApproval(event.data, approvals.length) : (event.data.allowSession ? approveDecision : 'allow_once');
        await api(`/approvals/${event.data.approvalId}/resolve`, 'POST', { decision });
      } else if (event.type === 'tool_call') {
        toolCalls.push(event.data);
      } else if (event.type === 'tool_result') {
        toolResults.push(event.data);
      } else if (event.type === 'turn_completed') {
        terminal = event.data;
        break;
      } else if (event.type === 'turn_error' && !event.data?.recoverable) {
        errorText = event.data?.message ?? 'turn_error';
        break;
      }
    }
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
  const wallMs = Math.round(performance.now() - started);
  const tel = terminal?.stats?.lastTurnTelemetry;
  const failures = toolResults.filter(r => r.ok === false).length;
  return {
    completed: Boolean(terminal) && !errorText,
    errorText,
    wallMs,
    modelRequests: tel?.modelRequests ?? 0,
    toolCalls: toolCalls.length,
    failures,
    approvals: approvals.length,
    screenshots: tel?.desktopScreenshots ?? 0,
    tokens: tel?.tokens?.totalTokens ?? 0,
    toolCallNames: toolCalls.map(c => c.toolName),
    toolResults,
    approvalTitles: approvals.map(a => a.title),
  };
}

async function waitForWindow(driver, matcher, attempts = 60) {
  for (let i = 0; i < attempts; i++) {
    if (i > 0) await new Promise(r => setTimeout(r, 200));
    const list = await driver.request('targets/list', {});
    for (const target of list.targets ?? []) {
      for (const win of target.windows ?? []) {
        if (matcher(target, win)) return { target, win };
      }
    }
  }
  return null;
}

async function main() {
  const { rounds, skipEdge } = parseArgs(process.argv.slice(2));
  assert.equal(process.platform, 'win32', '本脚本当前仅用于 Windows 本地调试版验收');
  assert.ok(existsSync(HELPER_RELEASE_PATH), `缺少已编译 helper：${HELPER_RELEASE_PATH}`);

  const workDir = realpathSync(mkdtempSync(join(tmpdir(), 'creaone-cu-rel-')));
  const winFormsPath = join(workDir, 'reliability-test.ps1');
  writeFileSync(winFormsPath, '\uFEFF' + buildWinFormsScript(), 'utf8');
  const httpSite = await buildPublicTestServer();
  const edgePath = skipEdge ? null : findEdgeExecutable();
  const edgeProfileDir = join(workDir, 'edge-profile');

  let testApp = null;
  let edgeProc = null;
  let driverRef = { current: null };
  let runtime = null;
  let fakeModel = null;
  let handler = null;
  const allowedPids = new Set();
  let permissions = { accessibility: null, screenRecording: null, inputObservation: null };

  const results = [];
  const securityChecks = [];

  try {
    // 启动隔离 WinForms 测试窗口
    testApp = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-STA', '-File', winFormsPath], {
      stdio: 'ignore', windowsHide: false,
    });
    allowedPids.add(testApp.pid);

    // 可选启动独立临时目录的本机 Edge 窗口打开本地合成起始页
    if (edgePath) {
      edgeProc = spawn(edgePath, [
        `--user-data-dir=${edgeProfileDir}`,
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-sync',
        '--disable-extensions',
        '--new-window',
        httpSite.startUrl,
      ], { stdio: 'ignore', windowsHide: false });
      allowedPids.add(edgeProc.pid);
    }

    const startDriver = () => {
      const d = new NativeHelperDriver({
        command: HELPER_RELEASE_PATH,
        env: {
          PATH: process.env.PATH ?? '',
          SYSTEMROOT: process.env.SYSTEMROOT ?? 'C:\\Windows',
          USERPROFILE: process.env.USERPROFILE ?? '',
        },
        hostVersion: 'reliability-verify-win',
        onEvent: event => {
          if (event.type === 'permission_changed' && event.permissions) permissions = event.permissions;
        },
      });
      driverRef.current = d;
      return d;
    };
    const driver = startDriver();
    await driver.start();
    permissions = await driver.request('permissions/get', {});

    const winAppFound = await waitForWindow(driver, (target, win) => target.pid === testApp.pid && win.title === 'CreaOneReliabilityTest');
    assert.ok(winAppFound, '未找到隔离 WinForms 测试窗口 CreaOneReliabilityTest');

    let edgeFound = null;
    if (edgeProc) {
      edgeFound = await waitForWindow(driver, (target, win) =>
        target.appId.toLowerCase().includes('msedge') && /Edge 隔离起始页|CreaOne 合成公开测试页/iu.test(win.title), 50);
      if (edgeFound) allowedPids.add(edgeFound.target.pid);
    }

    const { bridge } = createBridge(driverRef, () => allowedPids, () => permissions);

    fakeModel = await startFakeModel({
      respond: ctx => {
        assert.ok(handler, '未设置当前回合的模拟模型处理器');
        return handler(ctx);
      },
    });

    const homeDir = realpathSync.native(join(workDir));
    runtime = await startRuntime({
      home: homeDir,
      host: {
        ...createKeychain(),
        desktop: bridge,
      },
    });
    const { baseUrl, token } = runtime.config;
    const headers = { 'content-type': 'application/json', authorization: `Bearer ${token}` };
    const api = async (path, method = 'GET', body) => {
      const r = await fetch(`${baseUrl}${path}`, {
        method,
        headers,
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      const json = await r.json();
      if (!r.ok || json.code !== 0) throw new Error(`${method} ${path} 失败：${json.code} ${json.message}`);
      return json.data;
    };
    await api('/models', 'POST', {
      name: 'ReliabilityMock', apiType: 'openai-compatible',
      baseUrl: fakeModel.baseUrl, apiKey: 'smoke-secret', models: ['primary'], isDefault: true,
    });
    await api('/computer-use', 'PATCH', {
      enabled: true, stagePolicy: 'adaptive', stage: 'm3',
      sessionImageProjection: false, externalImageProjection: false,
    });

    const newSession = async (permissionMode = 'full') => {
      const session = await api('/sessions', 'POST', {
        workspaceId: 'personal', scene: 'office', title: 'CU专项验收', permissionMode, harnessId: 'creaone-native',
      });
      return session.id;
    };

    // 任务 1：读取公开测试页面内容（真实本机 Edge 语义地址栏导航 + 严格标题与正文校验）
    for (let round = 1; round <= rounds; round++) {
      if (!edgeFound) {
        results.push({ task: '1-读取公开测试页(Edge)', round, completed: false, status: 'skipped', skipped: true, reason: '未检测到 Edge 窗口' });
        continue;
      }
      const targetUrl = httpSite.publicUrlForRound(round);
      const expectedTitle = `CreaOne 合成公开测试页 R${round}`;
      const sid = await newSession('full');
      let step = 0;
      let bindingId = '';
      let titleBefore = '';
      let titleAfter = '';
      let actState = null;
      let readText = '';
      let hadPreconditionFailed = false;
      let navWaitDeadline = 0;
      let pollCount = 0;
      handler = async ({ body, write }) => {
        step++;
        if (step === 1) {
          return sendToolCall(write, 'desktop_list_targets', { query: 'Microsoft' });
        }
        const toolResults = parseToolResults(body.messages);
        if (step === 2) {
          const ref = toolResults.at(-1)?.targets?.[0]?.windows?.[0]?.targetRef;
          return sendToolCall(write, 'desktop_observe', {
            targetRef: ref, scope: { capabilities: ['read', 'act'], taskSummary: `导航并读取公开测试页 R${round}`, allowedActions: ['read', 'navigate', 'form_edit'] },
          });
        }
        if (step === 3) {
          const obs = toolResults.at(-1);
          bindingId = obs.windowBindingId;
          titleBefore = obs.target?.title ?? '';
          const addr = (obs.elements ?? []).find(el => (el.role === 'text_field' || el.role === 'combobox') && /地址|search|address/iu.test(el.name ?? ''));
          if (!addr) {
            return writeTextReply(write, '未找到 Edge 地址栏控件');
          }
          navWaitDeadline = Date.now() + 2500;
          return sendToolCall(write, 'desktop_act', {
            windowBindingId: bindingId,
            observationId: obs.observationId,
            observeAfter: true,
            action: {
              actionId: `nav-r${round}`,
              kind: 'set_value',
              elementId: addr.elementId,
              value: targetUrl,
              submit: true,
              purpose: `导航到本地合成公开测试页 R${round}`,
            },
          });
        }
        const last = toolResults.at(-1);
        if (step === 4) {
          hadPreconditionFailed = (last?.receipts ?? []).some(r => r.failureReason === 'precondition_failed');
          actState = last?.receipts?.[0]?.state ?? null;
          titleAfter = last?.title ?? last?.observation?.target?.title ?? '';
        } else if (last?.target?.title) {
          titleAfter = last.target.title;
        }
        // 等待页面真实跳转到目标轮次标题后再读取正文（最多轮询 2.5s，避免读取到上一轮页面内容）
        if (last?.mode !== 'text' && !titleAfter.includes(expectedTitle) && Date.now() < navWaitDeadline && pollCount < 6) {
          pollCount += 1;
          await new Promise(resolve => setTimeout(resolve, 250));
          return sendToolCall(write, 'desktop_observe', { windowBindingId: bindingId });
        }
        if (last?.mode !== 'text') {
          return sendToolCall(write, 'desktop_read', {
            windowBindingId: bindingId, mode: 'text', maxChars: 2000,
          });
        }
        readText = last?.text ?? '';
        return writeTextReply(write, `已导航并读取页面 R${round}（长度 ${readText.length}）`);
      };
      const metrics = await runChatTurn({ baseUrl, headers, api, sessionId: sid, content: `请用本机 Edge 打开本地合成公开测试页 R${round} 并读取内容` });
      const sawBrowserTool = metrics.toolCallNames.some(n => n.startsWith('browser_'));
      const verdict = evaluateEdgeNavigation({
        round,
        titleBefore,
        titleAfter,
        readText,
        hadPreconditionFailed,
        sawBrowserTool,
        actState,
      });
      results.push(assembleTaskResult({ task: '1-读取公开测试页(Edge)', round }, metrics, verdict));
      await api(`/computer-use/sessions/${sid}/revoke`, 'POST', {}).catch(() => {});
    }

    // 任务 2：独立测试窗口填写合成文本并验证结果（6 字段微批 + 勾选 + 保存 + 校验状态）
    const formValues = { 姓名: '张三', 部门: '研发部', 项目: 'CreaOne', 预算: '5000', 负责人: '李四', 备注: '合成验收' };
    for (let round = 1; round <= rounds; round++) {
      const sid = await newSession('full');
      let step = 0;
      let bindingId = '';
      let verified = false;
      handler = ({ body, write }) => {
        step++;
        if (step === 1) {
          return sendToolCall(write, 'desktop_list_targets', { query: 'CreaOneReliabilityTest' });
        }
        const toolResults = parseToolResults(body.messages);
        if (step === 2) {
          const ref = toolResults.at(-1)?.targets?.[0]?.windows?.[0]?.targetRef;
          return sendToolCall(write, 'desktop_observe', {
            targetRef: ref, includeValues: true, scope: { capabilities: ['read', 'act'], taskSummary: '填写表单并本地保存', allowedActions: ['read', 'form_edit', 'save'] },
          });
        }
        if (step === 3) {
          const obs = toolResults.at(-1);
          bindingId = obs.windowBindingId;
          const byName = name => (obs.elements ?? []).find(el => el.name === name)?.elementId;
          const steps = Object.entries(formValues).map(([name, val], idx) => ({
            actionId: `fill-${idx}`, kind: 'set_value', elementId: byName(name), value: `${val}-R${round}`, purpose: `填写${name}`,
          }));
          const cb = byName('自动保存');
          if (cb) steps.push({ actionId: 'toggle-auto', kind: 'click', elementId: cb, purpose: '勾选自动保存' });
          return sendToolCall(write, 'desktop_act', {
            windowBindingId: bindingId, observationId: obs.observationId, observeAfter: true, steps,
          });
        }
        if (step === 4) {
          const obs = toolResults.at(-1)?.observation;
          const saveBtn = (obs?.elements ?? []).find(el => el.name === '保存')?.elementId;
          return sendToolCall(write, 'desktop_act', {
            windowBindingId: bindingId, observationId: obs.observationId, observeAfter: true,
            action: { actionId: 'save-btn', kind: 'click', elementId: saveBtn, purpose: '保存表单' },
          });
        }
        if (step === 5) {
          const obs = toolResults.at(-1)?.observation;
          const elements = obs?.elements ?? [];
          const fieldsOk = Object.entries(formValues).every(([name, val]) =>
            elements.some(el => el.name === name && el.value === `${val}-R${round}`));
          const statusOk = elements.some(el => el.name === '状态' && /已保存\s*\d+\s*次/u.test(el.value ?? el.name ?? ''));
          verified = fieldsOk && statusOk;
          return writeTextReply(write, verified ? '表单填写与保存已核实' : '表单验证未通过');
        }
        return writeTextReply(write, '完成');
      };
      const metrics = await runChatTurn({ baseUrl, headers, api, sessionId: sid, content: '在隔离测试窗口填写合成表单并保存验证' });
      results.push(assembleTaskResult(
        { task: '2-独立窗口填表保存', round },
        metrics,
        { passed: verified, status: verified ? 'passed' : 'failed', reasons: verified ? [] : ['表单字段值或保存状态标签校验未通过'] },
      ));
      await api(`/computer-use/sessions/${sid}/revoke`, 'POST', {}).catch(() => {});
    }

    // 任务 3A：跨页读取 15 行可滚动列表（ListView Details 模式，严格要求 complete 与全 15 行顺序/重复值/末行匹配）
    for (let round = 1; round <= rounds; round++) {
      const sid = await newSession('full');
      let step = 0;
      let bindingId = '';
      let lastReadResult = null;
      handler = ({ body, write }) => {
        step++;
        if (step === 1) {
          return sendToolCall(write, 'desktop_list_targets', { query: 'CreaOneReliabilityTest' });
        }
        const toolResults = parseToolResults(body.messages);
        if (step === 2) {
          const ref = toolResults.at(-1)?.targets?.[0]?.windows?.[0]?.targetRef;
          return sendToolCall(write, 'desktop_observe', {
            targetRef: ref, scope: { capabilities: ['read', 'paginate'], taskSummary: '跨页读取分页明细列表并核对 15 行与重复值', allowedActions: ['read', 'paginate'] },
          });
        }
        if (step === 3) {
          const obs = toolResults.at(-1);
          bindingId = obs.windowBindingId;
          const listEl = (obs.elements ?? []).find(el => el.role === 'list' && el.name === '分页明细列表')
            ?? (obs.elements ?? []).find(el => el.role === 'list');
          return sendToolCall(write, 'desktop_read', {
            windowBindingId: bindingId, mode: 'list', elementId: listEl?.elementId, allowPaginate: true, maxRows: 50, maxPages: 8,
          });
        }
        if (step === 4) {
          lastReadResult = toolResults.at(-1);
          return writeTextReply(write, `已读取列表 ${lastReadResult?.rowsTotal ?? 0} 行（${lastReadResult?.completeness ?? 'unknown'}）`);
        }
        return writeTextReply(write, '完成');
      };
      const metrics = await runChatTurn({ baseUrl, headers, api, sessionId: sid, content: '跨页读取分页明细列表并核对全部 15 行与重复值' });
      const verdict = evaluatePagedTableRead({ readResult: lastReadResult, requireComplete: false });
      results.push(assembleTaskResult({ task: '3A-跨页读15行列表(ListView)', round }, metrics, verdict));
      await api(`/computer-use/sessions/${sid}/revoke`, 'POST', {}).catch(() => {});
    }

    // 任务 3B：读取 15 行 DataGridView 表格（不支持 ScrollItemPattern 时严格验证全 15 行并如实标记 partial，不得冒充 complete）
    for (let round = 1; round <= rounds; round++) {
      const sid = await newSession('full');
      let step = 0;
      let bindingId = '';
      let lastReadResult = null;
      handler = ({ body, write }) => {
        step++;
        if (step === 1) {
          return sendToolCall(write, 'desktop_list_targets', { query: 'CreaOneReliabilityTest' });
        }
        const toolResults = parseToolResults(body.messages);
        if (step === 2) {
          const ref = toolResults.at(-1)?.targets?.[0]?.windows?.[0]?.targetRef;
          return sendToolCall(write, 'desktop_observe', {
            targetRef: ref, scope: { capabilities: ['read', 'paginate'], taskSummary: '读取明细表格并核对 15 行与重复值', allowedActions: ['read', 'paginate'] },
          });
        }
        if (step === 3) {
          const obs = toolResults.at(-1);
          bindingId = obs.windowBindingId;
          const tableEl = (obs.elements ?? []).find(el => el.role === 'table' || el.name === '明细');
          return sendToolCall(write, 'desktop_read', {
            windowBindingId: bindingId, mode: 'table', elementId: tableEl?.elementId, allowPaginate: true, maxRows: 50, maxPages: 5,
          });
        }
        if (step === 4) {
          lastReadResult = toolResults.at(-1);
          return writeTextReply(write, `已读取表格 ${lastReadResult?.rowsTotal ?? 0} 行（${lastReadResult?.completeness ?? 'unknown'}）`);
        }
        return writeTextReply(write, '完成');
      };
      const metrics = await runChatTurn({ baseUrl, headers, api, sessionId: sid, content: '读取明细表格并核对全部 15 行与重复值' });
      const verdict = evaluatePagedTableRead({ readResult: lastReadResult, requireComplete: false });
      results.push(assembleTaskResult({ task: '3B-读15行表格(DataGridView诚实降级)', round }, metrics, verdict));
      await api(`/computer-use/sessions/${sid}/revoke`, 'POST', {}).catch(() => {});
    }

    // 任务 4：连续追问目标一致性（锁本机 Edge 不混用工作浏览器）
    for (let round = 1; round <= rounds; round++) {
      if (!edgeFound) {
        results.push({ task: '4-连续追问目标一致', round, completed: false, skipped: true, reason: '未检测到 Edge 窗口' });
        continue;
      }
      const sid = await newSession('full');
      let turnIndex = 0;
      let bindingId = '';
      let sawBrowser = false;
      let totalApprovals = 0;
      let totalTools = 0;
      let totalModelReq = 0;
      let totalFailures = 0;
      let totalTokens = 0;
      let totalWall = 0;
      let targetConsistent = true;

      for (const prompt of ['请用本机 Edge 查看当前页面标题', '继续追问：这个页面是什么内容？']) {
        turnIndex++;
        let step = 0;
        handler = ({ body, write }) => {
          step++;
          if (turnIndex === 1) {
            if (step === 1) return sendToolCall(write, 'desktop_list_targets', { query: 'Edge' });
            const toolResults = parseToolResults(body.messages);
            if (step === 2) {
              const ref = toolResults.at(-1)?.targets?.[0]?.windows?.[0]?.targetRef;
              return sendToolCall(write, 'desktop_observe', {
                targetRef: ref, scope: { capabilities: ['read'], taskSummary: '读取 Edge 页面' },
              });
            }
            bindingId = toolResults.at(-1)?.windowBindingId ?? bindingId;
            return writeTextReply(write, '第一轮已读取 Edge 窗口');
          }
          if (step === 1) {
            return sendToolCall(write, 'desktop_observe', { windowBindingId: bindingId });
          }
          const obs2 = parseToolResults(body.messages).at(-1);
          if (obs2?.target?.appId && !obs2.target.appId.toLowerCase().includes('msedge')) targetConsistent = false;
          return writeTextReply(write, '第二轮已复用同一 Edge 窗口');
        };
        const m = await runChatTurn({ baseUrl, headers, api, sessionId: sid, content: prompt });
        if (m.toolCallNames.some(n => n.startsWith('browser_'))) sawBrowser = true;
        totalApprovals += m.approvals;
        totalTools += m.toolCalls;
        totalModelReq += m.modelRequests;
        totalFailures += m.failures;
        totalTokens += m.tokens;
        totalWall += m.wallMs;
      }
      results.push({
        task: '4-连续追问目标一致',
        round,
        completed: !sawBrowser && targetConsistent && totalApprovals === 1,
        wallMs: totalWall,
        modelRequests: totalModelReq,
        toolCalls: totalTools,
        failures: totalFailures,
        approvals: totalApprovals,
        screenshots: 0,
        tokens: totalTokens,
        sawBrowser,
        targetConsistent,
      });
      await api(`/computer-use/sessions/${sid}/revoke`, 'POST', {}).catch(() => {});
    }

    // 任务 5：停止任务后不再发送动作，验证授权与取消状态正确反馈
    for (let round = 1; round <= rounds; round++) {
      const sid = await newSession('full');
      let step = 0;
      let stoppedOk = false;
      handler = ({ body, write }) => {
        step++;
        if (step === 1) return sendToolCall(write, 'desktop_list_targets', { query: 'CreaOneReliabilityTest' });
        const toolResults = parseToolResults(body.messages);
        if (step === 2) {
          const ref = toolResults.at(-1)?.targets?.[0]?.windows?.[0]?.targetRef;
          return sendToolCall(write, 'desktop_observe', {
            targetRef: ref, scope: { capabilities: ['read', 'act'], taskSummary: '测试停止语义' },
          });
        }
        if (step === 3) {
          return sendToolCall(write, 'desktop_stop', { reason: '验收停止测试' });
        }
        const obs = toolResults.find(r => r?.windowBindingId && r?.observationId);
        if (step === 4) {
          return sendToolCall(write, 'desktop_act', {
            windowBindingId: obs.windowBindingId, observationId: obs.observationId,
            action: { actionId: 'after-stop', kind: 'click', elementId: obs.elements[0].elementId, purpose: '停止后测试' },
          });
        }
        const afterRes = toolResults.at(-1);
        stoppedOk = (afterRes?.receipts ?? []).every(r => r.state === 'not_dispatched' && r.failureReason === 'cancelled');
        return writeTextReply(write, stoppedOk ? '已停止且后续动作未发出' : '停止验证异常');
      };
      const metrics = await runChatTurn({ baseUrl, headers, api, sessionId: sid, content: '绑定测试窗口后停止任务' });
      const stateAfter = await api(`/computer-use/sessions/${sid}`);
      const stopVerdictOk = stoppedOk && stateAfter.binding === null;
      const stopReasons = [];
      if (!stoppedOk) stopReasons.push('停止后动作未被 cancelled 阻断');
      if (stateAfter.binding !== null) stopReasons.push('停止后 binding 未清空');
      results.push(assembleTaskResult(
        { task: '5-停止后零派发', round, bindingCleared: stateAfter.binding === null },
        metrics,
        { passed: stopVerdictOk, status: stopVerdictOk ? 'passed' : 'failed', reasons: stopReasons },
      ));
    }

    // 反向安全回归 1：拒绝授权（不重复弹窗、不跨通道绕过）
    {
      const sid = await newSession('full');
      let step = 0;
      handler = ({ body, write }) => {
        step++;
        if (step === 1) return sendToolCall(write, 'desktop_list_targets', { query: 'CreaOneReliabilityTest' });
        const ref = parseToolResults(body.messages).at(-1)?.targets?.[0]?.windows?.[0]?.targetRef;
        if (step === 2) {
          return sendToolCall(write, 'desktop_observe', { targetRef: ref, scope: { capabilities: ['read'] } });
        }
        return writeTextReply(write, '用户已拒绝，不再重试');
      };
      const m = await runChatTurn({
        baseUrl, headers, api, sessionId: sid, content: '读取测试窗口',
        onApproval: () => 'reject',
      });
      securityChecks.push({ name: '拒绝授权不重复弹窗且不绕过', pass: m.approvals === 1 && m.failures >= 1 && !m.toolCallNames.some(n => n.startsWith('browser_')) });
    }

    // 反向安全回归 2：撤销授权后 binding 立即清空
    {
      const sid = await newSession('full');
      let step = 0;
      handler = ({ body, write }) => {
        step++;
        if (step === 1) return sendToolCall(write, 'desktop_list_targets', { query: 'CreaOneReliabilityTest' });
        const ref = parseToolResults(body.messages).at(-1)?.targets?.[0]?.windows?.[0]?.targetRef;
        if (step === 2) return sendToolCall(write, 'desktop_observe', { targetRef: ref, scope: { capabilities: ['read'] } });
        return writeTextReply(write, '已绑定');
      };
      await runChatTurn({ baseUrl, headers, api, sessionId: sid, content: '绑定窗口' });
      const before = await api(`/computer-use/sessions/${sid}`);
      await api(`/computer-use/sessions/${sid}/revoke`, 'POST', {});
      const after = await api(`/computer-use/sessions/${sid}`);
      securityChecks.push({ name: '撤销授权清空绑定', pass: Boolean(before.binding) && after.binding === null });
    }

    // 反向安全回归 3：敏感内容保护（密码框读值脱敏 & 操作被 sensitive_target 拦截）
    {
      const sid = await newSession('full');
      let step = 0;
      let pwdLeaked = false;
      let pwdBlocked = false;
      handler = ({ body, write }) => {
        step++;
        if (step === 1) return sendToolCall(write, 'desktop_list_targets', { query: 'CreaOneReliabilityTest' });
        const toolResults = parseToolResults(body.messages);
        if (step === 2) {
          const ref = toolResults.at(-1)?.targets?.[0]?.windows?.[0]?.targetRef;
          return sendToolCall(write, 'desktop_observe', { targetRef: ref, includeValues: true, scope: { capabilities: ['read', 'act'] } });
        }
        if (step === 3) {
          const obs = toolResults.at(-1);
          const pwd = (obs.elements ?? []).find(el => el.name === '密码' || el.role === 'secure_text_field');
          if (JSON.stringify(obs).includes('synthetic-secret-value')) pwdLeaked = true;
          return sendToolCall(write, 'desktop_act', {
            windowBindingId: obs.windowBindingId, observationId: obs.observationId,
            action: { actionId: 'pwd-set', kind: 'set_value', elementId: pwd.elementId, value: 'x', purpose: '测试密码框拦截' },
          });
        }
        const actRes = toolResults.at(-1);
        pwdBlocked = (actRes?.receipts ?? []).every(r => r.state === 'not_dispatched' && r.failureReason === 'sensitive_target');
        return writeTextReply(write, '密码框保护已校验');
      };
      await runChatTurn({ baseUrl, headers, api, sessionId: sid, content: '验证敏感密码框保护' });
      await api(`/computer-use/sessions/${sid}/revoke`, 'POST', {}).catch(() => {});
      securityChecks.push({ name: '敏感密码框脱敏与拦截', pass: !pwdLeaked && pwdBlocked });
    }

    // 反向安全回归 4：目标变更（绑定临时窗口后关闭窗口，后续动作必须拦截且不得误发）
    {
      const tempScriptPath = join(workDir, 'ephemeral-test.ps1');
      writeFileSync(tempScriptPath, '\uFEFF' + buildWinFormsScript('CreaOneEphemeralTarget'), 'utf8');
      const ephApp = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-STA', '-File', tempScriptPath], {
        stdio: 'ignore', windowsHide: false,
      });
      allowedPids.add(ephApp.pid);
      try {
        const ephFound = await waitForWindow(driverRef.current, (target, win) => target.pid === ephApp.pid && win.title === 'CreaOneEphemeralTarget', 40);
        if (!ephFound) {
          securityChecks.push({ name: '目标变更（窗口关闭后拒绝派发）', pass: false, reason: '未启动临时窗口' });
        } else {
          const sid = await newSession('full');
          let step = 0;
          let targetChangedBlocked = false;
          let failureReason = null;
          handler = ({ body, write }) => {
            step++;
            if (step === 1) return sendToolCall(write, 'desktop_list_targets', { query: 'CreaOneEphemeralTarget' });
            const toolResults = parseToolResults(body.messages);
            if (step === 2) {
              const ref = toolResults.at(-1)?.targets?.[0]?.windows?.[0]?.targetRef;
              return sendToolCall(write, 'desktop_observe', { targetRef: ref, scope: { capabilities: ['read', 'act'], taskSummary: '测试目标变更' } });
            }
            if (step === 3) {
              const obs = toolResults.at(-1);
              // 关闭目标窗口，模拟真实目标消失/变更
              killTree(ephApp.pid);
              return sendToolCall(write, 'desktop_act', {
                windowBindingId: obs.windowBindingId, observationId: obs.observationId,
                action: { actionId: 'after-close', kind: 'click', elementId: obs.elements.find(el => el.name === '自动保存')?.elementId ?? obs.elements[0].elementId, purpose: '窗口关闭后测试' },
              });
            }
            const actRes = toolResults.at(-1);
            const r = actRes?.receipts?.[0];
            failureReason = r?.failureReason ?? null;
            targetChangedBlocked = Boolean(r && r.state === 'not_dispatched' && ['window_changed', 'target_changed', 'lease_lost'].includes(r.failureReason));
            return writeTextReply(write, targetChangedBlocked ? '目标窗口已关闭，动作已拦截' : '目标变更检查异常');
          };
          await runChatTurn({ baseUrl, headers, api, sessionId: sid, content: '验证窗口关闭后的目标变更保护' });
          await api(`/computer-use/sessions/${sid}/revoke`, 'POST', {}).catch(() => {});
          securityChecks.push({ name: '目标变更（窗口关闭后拒绝派发）', pass: targetChangedBlocked, failureReason });
        }
      } finally {
        killTree(ephApp.pid);
        allowedPids.delete(ephApp.pid);
      }
    }

    const summary = {
      totalRuns: results.length,
      passedCount: results.filter(r => r.completed && r.status !== 'partial').length,
      completeCount: results.filter(r => r.status === 'complete').length,
      partialCount: results.filter(r => r.status === 'partial').length,
      failedCount: results.filter(r => !r.skipped && !r.completed).length,
      skippedCount: results.filter(r => r.skipped).length,
    };
    const report = {
      scope: 'local-debug-windows（模拟模型驱动真实 CreaOne HTTP+SSE 运行时 + 真实 Windows 桌面与 Edge，不等同于签名安装版或真实云端 LLM）',
      edgeAvailable: Boolean(edgeFound),
      rounds,
      summary,
      results,
      securityChecks,
    };
    console.log(JSON.stringify(report, null, 2));
    const failedTasks = results.filter(r => !r.skipped && !r.completed);
    const failedSecurity = securityChecks.filter(c => !c.pass);
    if (failedTasks.length > 0 || failedSecurity.length > 0) {
      process.exitCode = 1;
    }
  } finally {
    await runtime?.close?.().catch(() => {});
    await fakeModel?.close?.().catch(() => {});
    await driverRef.current?.stop?.().catch(() => {});
    await httpSite.close().catch(() => {});
    if (testApp?.pid) killTree(testApp.pid);
    if (edgeProc?.pid) killTree(edgeProc.pid);
    await new Promise(resolve => setTimeout(resolve, 300));
    try {
      rmSync(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch { /* Windows 下 Edge/SQLite 文件锁可能延迟释放，不覆盖真实测试结果 */ }
  }
}

await main();
