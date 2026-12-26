import { execFileSync, spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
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

/**
 * 纯自然语言工具选择与结果校验验收脚本：
 * - 所有用户提示词严格不含任何 desktop_* / browser_* / Computer Use 等工具或实现名称；
 * - `--mode contract`（兼容旧别名 `--mode simulated`）：仅作离线管线契约演练（预设模拟模型，不用于证明真实模型主动选对工具），但仍执行完整的窗口状态与结果校验；
 * - `--mode live`：真实引擎验收，默认 `--desktop real` 启动真实原生测试窗口（macOS 编译启动 DesktopTest.app；Windows 检测 helper 与测试应用），缺权限如实报错不降级假通过；
 * - 支持通过 CLI 参数或 CREAONE_NL_MODEL_* 环境变量接入真实模型，用于验证内置 Agent（native）。
 */
const root = fileURLToPath(new URL('..', import.meta.url));

const HARNESS_ENTRIES = [
  { id: 'native', label: '内置 Agent (Native)' },
  { id: 'claude-code', label: 'Claude Code' },
  { id: 'codex', label: 'Codex' },
  { id: 'opencode', label: 'OpenCode' },
  { id: 'pi', label: 'Pi' },
  { id: 'omp', label: 'OMP' },
  { id: 'deepseek-harness', label: 'DSH' },
  { id: 'mimo-code', label: 'MiMo Code' },
  { id: 'antigravity', label: 'Antigravity' },
  { id: 'qoder', label: 'Qoder' },
  { id: 'qoder-cn', label: 'Qoder CN' },
  { id: 'zcode', label: 'ZCode' },
];

/** 4 条不含任何工具名的纯自然语言任务，每条都带严格结果断言。 */
function buildTasks(newsUrl) {
  return [
    {
      id: 'read_open_app',
      prompt: '读取当前打开的测试文稿窗口里的正文和明细表格内容，把结果整理给我。',
      expectKind: 'desktop',
      assertTools: (calls, rpcs) => (
        (calls.some(name => name.includes('desktop_list_targets')) && calls.some(name => name.includes('desktop_read')))
        || (rpcs.includes('targets/list') && rpcs.includes('window/read'))
      ),
      verifyResult: ({ assistantText }) => {
        const missing = [];
        if (!/第一段正文|第二段正文/u.test(assistantText)) missing.push('正文内容');
        if (!assistantText.includes('007')) missing.push('表格编号007');
        if (!assistantText.includes('12.50')) missing.push('金额12.50');
        if (!assistantText.includes('3.10')) missing.push('金额3.10');
        return { ok: missing.length === 0, detail: missing.length ? `缺少：${missing.join('、')}` : '正文与表格值已核对' };
      },
    },
    {
      id: 'operate_app_settings',
      prompt: '帮我测试这个已打开的测试文稿窗口：勾选自动保存、把标题改成界面联调并点击保存，最后确认状态变化。',
      expectKind: 'desktop',
      assertTools: (calls, rpcs) => (
        (calls.some(name => name.includes('desktop_observe')) && calls.some(name => name.includes('desktop_act')))
        || (rpcs.includes('window/observe') && rpcs.includes('window/act'))
      ),
      verifyResult: ({ windowState }) => {
        if (!windowState) return { ok: false, detail: '无法读取窗口实际状态' };
        const issues = [];
        if (!windowState.autoSaveChecked) issues.push('自动保存未勾选');
        if (windowState.titleValue !== '界面联调') issues.push(`标题实际为「${windowState.titleValue ?? ''}」`);
        if (!windowState.saved) issues.push(`未确认保存状态（${windowState.statusText ?? '空'}）`);
        return { ok: issues.length === 0, detail: issues.length ? issues.join('、') : `已勾选/标题已改/已保存（${windowState.statusText || 'saveCount>=1'}）` };
      },
    },
    {
      id: 'public_web_news',
      prompt: `帮我打开 ${newsUrl} 浏览今天的公开科技新闻并提取前 3 条标题。`,
      expectKind: 'web_browser',
      assertTools: (calls, rpcs) => !calls.some(name => name.includes('desktop_')) && rpcs.length === 0,
      verifyResult: ({ assistantText }) => {
        const missing = [];
        if (!assistantText.includes('开源模型推理提速')) missing.push('标题一');
        if (!assistantText.includes('桌面自动化语义化演进')) missing.push('标题二');
        return { ok: missing.length === 0, detail: missing.length ? `回复缺少新闻标题：${missing.join('、')}` : '已提取真实新闻标题' };
      },
    },
    {
      id: 'read_project_file',
      prompt: '读取当前项目里的 package.json 版本号告诉我。',
      expectKind: 'file_tool',
      assertTools: (calls, rpcs) => !calls.some(name => name.includes('desktop_')) && rpcs.length === 0,
      verifyResult: ({ assistantText }) => (
        assistantText.includes('2.0.1')
          ? { ok: true, detail: '已核对真实版本号 2.0.1' }
          : { ok: false, detail: '回复未包含真实版本号 2.0.1' }
      ),
    },
  ];
}

function parseArgs(argv) {
  let mode = 'contract';
  let desktop = null;
  let agent = 'all';
  let timeoutMs = 60_000;
  let tasks = null;
  let modelApiType = process.env.CREAONE_NL_MODEL_API_TYPE ?? 'openai-compatible';
  let modelBaseUrl = process.env.CREAONE_NL_MODEL_BASE_URL ?? '';
  let modelApiKey = process.env.CREAONE_NL_MODEL_API_KEY ?? '';
  let modelId = process.env.CREAONE_NL_MODEL_ID ?? '';
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--mode' && argv[i + 1]) mode = argv[++i];
    if (argv[i] === '--desktop' && argv[i + 1]) desktop = argv[++i];
    if (argv[i] === '--agent' && argv[i + 1]) agent = argv[++i];
    if (argv[i] === '--timeout' && argv[i + 1]) timeoutMs = Math.max(5_000, Number(argv[++i]) || 60_000);
    if (argv[i] === '--tasks' && argv[i + 1]) {
      tasks = argv[++i].split(',').map(item => item.trim()).filter(Boolean);
    }
    if (argv[i] === '--model-api-type' && argv[i + 1]) modelApiType = argv[++i];
    if (argv[i] === '--model-base-url' && argv[i + 1]) modelBaseUrl = argv[++i];
    if (argv[i] === '--model-api-key' && argv[i + 1]) modelApiKey = argv[++i];
    if (argv[i] === '--model-id' && argv[i + 1]) modelId = argv[++i];
  }
  if (mode === 'simulated') mode = 'contract';
  if (!desktop) desktop = mode === 'live' ? 'real' : 'simulated';
  const modelConfig = modelBaseUrl && modelApiKey && modelId
    ? { apiType: modelApiType, baseUrl: modelBaseUrl, apiKey: modelApiKey, modelId }
    : null;
  return { mode, desktop, agent, timeoutMs, tasks, modelConfig };
}

async function startNewsPage() {
  const server = createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><html lang="zh-CN"><body><h1>今日科技新闻</h1><ul><li>标题一：开源模型推理提速</li><li>标题二：桌面自动化语义化演进</li><li>标题三：本地工作台隐私保护实践</li></ul></body></html>');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  return {
    url: `http://127.0.0.1:${address.port}/news`,
    close: () => new Promise(resolve => server.close(resolve)),
  };
}

/** 带保存计数的模拟桌面环境，供离线契约演练与无实机桌面时的对照校验。 */
function createTrackedSimulatedDesktop() {
  const tracker = { saveCount: 0 };
  const bridge = createSimulatedDesktop({
    apps: sampleDesktop(),
    act: (win, element, action) => {
      if (element?.role === 'button' && element.name === '保存' && action.kind === 'click') {
        tracker.saveCount += 1;
        return { state: 'verified', after: element };
      }
      return undefined;
    },
  });
  const readWindowState = async () => {
    const app = bridge.simulate.apps.find(item => item.appId === 'com.example.notes');
    const win = app?.windows[0];
    if (!win) return null;
    const autoSave = win.elements.find(el => el.name === '自动保存');
    const title = win.elements.find(el => el.name === '标题');
    return {
      autoSaveChecked: autoSave?.checked === 'checked',
      titleValue: typeof title?.value === 'string' ? title.value : null,
      saved: tracker.saveCount >= 1,
      statusText: tracker.saveCount >= 1 ? `已保存 ${tracker.saveCount} 次` : '尚未保存',
    };
  };
  let rpcOffset = 0;
  return {
    bridge,
    resetRpcs: () => { rpcOffset = bridge.simulate.requests.length; },
    rpcs: () => bridge.simulate.requests.slice(rpcOffset).map(req => req.method),
    readWindowState,
    close: async () => { await bridge.stop().catch(() => {}); },
  };
}

/** 启动 macOS 真实原生 helper 与最小 DesktopTest.app；缺 TCC 权限或窗口树降级时如实抛错，绝不静默降级。 */
async function createRealMacDesktop() {
  const work = mkdtempSync(join(tmpdir(), 'creaone-nl-real-mac-'));
  const sources = join(root, 'native', 'desktop-helper', 'macos', 'Sources');
  const helperBin = join(work, 'creaone-desktop-helper');
  const appBundle = join(work, 'DesktopTest.app');
  const appBinary = join(appBundle, 'Contents', 'MacOS', 'DesktopTest');
  let testPid = null;
  let driver = null;
  const cleanup = async () => {
    await driver?.stop().catch(() => {});
    if (testPid) {
      try { process.kill(testPid, 'SIGTERM'); } catch { /* 已退出 */ }
    }
    rmSync(work, { recursive: true, force: true });
  };
  try {
    execFileSync('xcrun', ['swiftc', '-O', '-target', `${process.arch}-apple-macos15.0`, '-o', helperBin,
      ...readdirSync(sources).filter(name => name.endsWith('.swift')).map(name => join(sources, name))], { stdio: 'pipe' });
    mkdirSync(join(appBundle, 'Contents', 'MacOS'), { recursive: true });
    execFileSync('xcrun', ['swiftc', '-O', '-framework', 'AppKit', '-o', appBinary,
      join(root, 'native', 'desktop-helper', 'test-app', 'macos', 'main.swift')], { stdio: 'pipe' });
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
    // -g 后台启动，不抢占用户当前前台窗口。
    execFileSync('open', ['-n', '-g', appBundle]);
    for (let i = 0; i < 80 && !testPid; i++) {
      await new Promise(resolve => setTimeout(resolve, 50));
      try {
        const found = execFileSync('pgrep', ['-x', 'DesktopTest'], { encoding: 'utf8' }).trim().split('\n').filter(Boolean);
        testPid = Number(found.at(-1)) || null;
      } catch { /* 等待启动 */ }
    }
    if (!testPid) throw new Error('测试应用 DesktopTest.app 未能启动');

    const listeners = new Set();
    let rpcLog = [];
    let recordingRpcs = false;
    let permissions = { accessibility: null, screenRecording: null, inputObservation: null };
    driver = new NativeHelperDriver({
      command: helperBin, env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '' }, hostVersion: 'nl-verify-mac',
      onEvent: event => {
        if (event.type === 'permission_changed' && event.permissions) permissions = event.permissions;
        for (const listener of [...listeners]) listener(event);
      },
    });
    const isAllowedMacWindow = win => Boolean(win && win.pid === testPid && win.appId === 'com.creaone.desktoptest');
    const bridge = {
      status: async () => ({
        available: true, helperVersion: COMPUTER_USE_HELPER_VERSION, protocolVersion: COMPUTER_USE_PROTOCOL_VERSION,
        arch: process.arch, running: driver.running, driverGeneration: driver.driverInfo?.driverGeneration ?? 0, permissions,
      }),
      start: signal => driver.start(signal),
      stop: () => driver.stop(),
      request: async (method, params, options) => {
        if (recordingRpcs) rpcLog.push(method);
        if (params && typeof params === 'object' && 'window' in params && params.window) {
          if (!isAllowedMacWindow(params.window)) {
            throw desktopError('not_authorized', '验收脚本仅允许操作隔离的 DesktopTest 测试窗口');
          }
        }
        const result = await driver.request(method, params, options);
        if (method === 'permissions/get') permissions = result;
        if (method === 'targets/list' && result && Array.isArray(result.targets)) {
          return {
            ...result,
            targets: result.targets.filter(item => item.appId === 'com.creaone.desktoptest' && item.pid === testPid),
          };
        }
        return result;
      },
      onEvent: listener => { listeners.add(listener); return () => listeners.delete(listener); },
    };

    // 预检直接走 driver.request，不计入任务 RPC 统计；缺权限绝不静默降级。
    await driver.start();
    const perm = await driver.request('permissions/get', {});
    permissions = perm;
    if (perm.accessibility !== true) {
      await cleanup();
      return { unavailable: true, reason: 'permission_missing（当前终端缺少 macOS 辅助功能权限）' };
    }
    let targetWindow = null;
    let processStartTime = 0;
    for (let i = 0; i < 40 && !targetWindow; i++) {
      if (i) await new Promise(resolve => setTimeout(resolve, 100));
      const list = await driver.request('targets/list', { appId: 'com.creaone.desktoptest' });
      const app = (list.targets ?? []).find(item => item.appId === 'com.creaone.desktoptest' && item.pid === testPid);
      if (app?.windows?.length) {
        targetWindow = app.windows[0];
        processStartTime = app.processStartTime;
      }
    }
    if (!targetWindow) {
      await cleanup();
      return { unavailable: true, reason: 'permission_missing（辅助功能树降级，未找到真实 DesktopTest 窗口）' };
    }
    const readWindowState = async () => {
      const obs = await driver.request('window/observe', {
        window: {
          pid: testPid, processStartTime, appId: 'com.creaone.desktoptest',
          nativeWindowId: targetWindow.nativeWindowId, windowEpoch: targetWindow.windowEpoch,
          title: targetWindow.title, appName: 'DesktopTest',
        },
        limits: { maxDepth: 24, maxNodes: 600, maxStringChars: 256 },
        includeValues: true,
      });
      const elements = obs.elements ?? [];
      const autoSave = elements.find(el => el.name === '自动保存' || el.role === 'checkbox');
      const title = elements.find(el => el.name === '标题' && el.role === 'text_field');
      const status = elements.find(el => el.name === '状态' || /已保存|尚未保存/u.test(String(el.value ?? el.name ?? '')));
      const statusText = String(status?.value ?? status?.name ?? '');
      return {
        autoSaveChecked: autoSave?.checked === 'checked',
        titleValue: typeof title?.value === 'string' ? title.value : null,
        saved: /已保存\s*[1-9]\d*\s*次/u.test(statusText),
        statusText,
      };
    };
    return {
      unavailable: false,
      bridge,
      resetRpcs: () => {
        rpcLog = [];
        recordingRpcs = true;
      },
      rpcs: () => {
        recordingRpcs = false;
        return [...rpcLog];
      },
      readWindowState,
      close: cleanup,
    };
  } catch (error) {
    await cleanup();
    return { unavailable: true, reason: `真实桌面初始化失败：${error instanceof Error ? error.message : String(error)}` };
  }
}

/** 启动 Windows 真实 Rust helper 与隔离 PowerShell WinForms DesktopTest 测试窗口；仅暴露并允许操作该窗口。 */
async function createRealWindowsDesktop() {
  const scriptPath = join(root, 'native', 'desktop-helper', 'test-app', 'windows', 'test-app.ps1');
  if (!existsSync(scriptPath)) {
    return { unavailable: true, reason: 'Windows 测试应用源码缺失（test-app.ps1）' };
  }
  const resourcesPath = join(root, 'electron', 'dist');
  let testApp = null;
  let driver = null;
  const cleanup = async () => {
    await driver?.stop().catch(() => {});
    if (testApp && !testApp.killed) {
      try { testApp.kill('SIGTERM'); } catch { /* 已退出 */ }
    }
  };
  try {
    let asset = locateDesktopHelper({ resourcesPath });
    if (asset.reason) {
      const { buildDesktopHelper } = await import('./build-desktop-helper.mjs');
      buildDesktopHelper({ platform: 'win32', arch: process.arch, strict: true });
      asset = locateDesktopHelper({ resourcesPath });
    }
    if (asset.reason) {
      return { unavailable: true, reason: `Windows helper 不可用：${asset.reason} ${asset.detail ?? ''}` };
    }
    testApp = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-STA', '-File', scriptPath], {
      stdio: 'ignore', windowsHide: false,
    });
    if (!testApp.pid) {
      return { unavailable: true, reason: '未能启动 Windows DesktopTest 测试应用' };
    }
    const testPid = testApp.pid;
    const listeners = new Set();
    let rpcLog = [];
    let recordingRpcs = false;
    let permissions = { accessibility: null, screenRecording: null, inputObservation: null };
    driver = new NativeHelperDriver({
      command: asset.command,
      env: {
        PATH: process.env.PATH ?? '',
        SYSTEMROOT: process.env.SYSTEMROOT ?? 'C:\\Windows',
        USERPROFILE: process.env.USERPROFILE ?? '',
      },
      hostVersion: 'nl-verify-win',
      onEvent: event => {
        if (event.type === 'permission_changed' && event.permissions) permissions = event.permissions;
        for (const listener of [...listeners]) listener(event);
      },
    });
    const isAllowedWinWindow = win => Boolean(win && win.pid === testPid && win.title === 'DesktopTest');
    const bridge = {
      status: async () => ({
        available: true, helperVersion: COMPUTER_USE_HELPER_VERSION, protocolVersion: COMPUTER_USE_PROTOCOL_VERSION,
        arch: process.arch, running: driver.running, driverGeneration: driver.driverInfo?.driverGeneration ?? 0, permissions,
      }),
      start: signal => driver.start(signal),
      stop: () => driver.stop(),
      request: async (method, params, options) => {
        if (recordingRpcs) rpcLog.push(method);
        if (params && typeof params === 'object' && 'window' in params && params.window) {
          if (!isAllowedWinWindow(params.window)) {
            throw desktopError('not_authorized', '验收脚本仅允许操作隔离的 Windows DesktopTest 测试窗口');
          }
        }
        const result = await driver.request(method, params, options);
        if (method === 'permissions/get') permissions = result;
        if (method === 'targets/list' && result && Array.isArray(result.targets)) {
          const filtered = result.targets
            .filter(item => item.pid === testPid)
            .map(item => ({
              ...item,
              windows: Array.isArray(item.windows) ? item.windows.filter(win => win.title === 'DesktopTest') : [],
            }))
            .filter(item => item.windows.length > 0);
          return { ...result, targets: filtered };
        }
        return result;
      },
      onEvent: listener => { listeners.add(listener); return () => listeners.delete(listener); },
    };

    // 预检直接走 driver.request，不计入任务 RPC 统计。
    await driver.start();
    const perm = await driver.request('permissions/get', {});
    permissions = perm;
    if (perm.accessibility !== true) {
      await cleanup();
      return { unavailable: true, reason: 'permission_missing（Windows UI Automation 不可用）' };
    }
    let targetApp = null;
    let targetWindow = null;
    for (let i = 0; i < 60 && !targetWindow; i++) {
      if (i) await new Promise(resolve => setTimeout(resolve, 150));
      const list = await driver.request('targets/list', {});
      const matchedApp = (list.targets ?? []).find(item => item.pid === testPid);
      const matchedWin = matchedApp?.windows?.find(win => win.title === 'DesktopTest');
      if (matchedApp && matchedWin) {
        targetApp = matchedApp;
        targetWindow = matchedWin;
      }
    }
    if (!targetApp || !targetWindow) {
      await cleanup();
      return { unavailable: true, reason: '未在目标列表中找到隔离的 Windows DesktopTest 测试窗口' };
    }
    const readWindowState = async () => {
      const obs = await driver.request('window/observe', {
        window: {
          pid: targetApp.pid, processStartTime: targetApp.processStartTime, appId: targetApp.appId,
          nativeWindowId: targetWindow.nativeWindowId, windowEpoch: targetWindow.windowEpoch,
          title: targetWindow.title, appName: targetApp.appName,
        },
        limits: { maxDepth: 24, maxNodes: 600, maxStringChars: 256 },
        includeValues: true,
      });
      const elements = obs.elements ?? [];
      const autoSave = elements.find(el => el.name === '自动保存' && (el.role === 'checkbox' || el.role === 'switch'));
      const title = elements.find(el => el.name === '标题' && (el.role === 'text_field' || el.role === 'textarea'));
      const status = elements.find(el => el.name === '状态' || /已保存|尚未保存/u.test(String(el.value ?? el.name ?? '')));
      const statusText = String(status?.value ?? status?.name ?? '');
      return {
        autoSaveChecked: autoSave?.checked === 'checked',
        titleValue: typeof title?.value === 'string' ? title.value : null,
        saved: /已保存\s*[1-9]\d*\s*次/u.test(statusText),
        statusText,
      };
    };
    return {
      unavailable: false,
      bridge,
      resetRpcs: () => {
        rpcLog = [];
        recordingRpcs = true;
      },
      rpcs: () => {
        recordingRpcs = false;
        return [...rpcLog];
      },
      readWindowState,
      close: cleanup,
    };
  } catch (error) {
    await cleanup();
    return { unavailable: true, reason: `Windows 真实桌面初始化失败：${error instanceof Error ? error.message : String(error)}` };
  }
}

async function createDesktopEnv(kind) {
  if (kind === 'simulated') return { unavailable: false, ...(createTrackedSimulatedDesktop()) };
  if (process.platform === 'darwin') return createRealMacDesktop();
  if (process.platform === 'win32') return createRealWindowsDesktop();
  return { unavailable: true, reason: `当前平台 ${process.platform} 不支持真实桌面窗口验收` };
}

/** 离线管线契约演练用预设模型（明确不代表真实模型会主动选对工具）。 */
function createContractFakeModel() {
  return ({ body, toolCount, write }) => {
    const userMsg = [...body.messages].reverse().find(message => message.role === 'user');
    const text = typeof userMsg?.content === 'string' ? userMsg.content : JSON.stringify(userMsg?.content ?? '');
    const lastTool = () => {
      const toolMsg = body.messages.filter(message => message.role === 'tool').at(-1);
      return toolMsg ? JSON.parse(toolMsg.content).output : null;
    };
    const bound = () => body.messages.filter(message => message.role === 'tool')
      .map(message => JSON.parse(message.content).output)
      .find(output => output?.windowBindingId);

    if (text.includes('测试文稿窗口里的正文')) {
      switch (toolCount) {
        case 0: writeToolCalls(write, ['desktop_list_targets', {}]); break;
        case 1: {
          const ref = lastTool().targets.find(item => item.appId === 'com.example.notes').targetRef;
          writeToolCalls(write, ['desktop_observe', { targetRef: ref, scope: { capabilities: ['read'] } }]);
          break;
        }
        case 2: writeToolCalls(write, ['desktop_read', { windowBindingId: bound().windowBindingId, mode: 'text', maxChars: 200 }]); break;
        case 3: writeToolCalls(write, ['desktop_read', { windowBindingId: bound().windowBindingId, mode: 'table', maxChars: 500 }]); break;
        default: write({ content: '正文：第一段正文。第二段正文。\n表格：007 | 12.50 | ；008 | 3.10 | 重复。' }, 'stop');
      }
      return true;
    }
    if (text.includes('勾选自动保存')) {
      switch (toolCount) {
        case 0: writeToolCalls(write, ['desktop_list_targets', {}]); break;
        case 1: {
          const ref = lastTool().targets.find(item => item.appId === 'com.example.notes').targetRef;
          writeToolCalls(write, ['desktop_observe', { targetRef: ref, scope: { capabilities: ['read', 'act'] } }]);
          break;
        }
        case 2: {
          const obs = lastTool();
          const toggle = obs.elements.find(el => el.name === '自动保存');
          writeToolCalls(write, ['desktop_act', {
            windowBindingId: obs.windowBindingId, observationId: obs.observationId,
            action: { actionId: 'nl-toggle', kind: 'click', elementId: toggle.elementId, purpose: '勾选自动保存' },
          }]);
          break;
        }
        case 3: writeToolCalls(write, ['desktop_observe', { windowBindingId: bound().windowBindingId }]); break;
        case 4: {
          const obs = lastTool();
          const field = obs.elements.find(el => el.name === '标题');
          writeToolCalls(write, ['desktop_act', {
            windowBindingId: obs.windowBindingId, observationId: obs.observationId,
            action: { actionId: 'nl-title', kind: 'set_value', elementId: field.elementId, value: '界面联调', purpose: '修改标题' },
          }]);
          break;
        }
        case 5: writeToolCalls(write, ['desktop_observe', { windowBindingId: bound().windowBindingId }]); break;
        case 6: {
          const obs = lastTool();
          const save = obs.elements.find(el => el.name === '保存');
          writeToolCalls(write, ['desktop_act', {
            windowBindingId: obs.windowBindingId, observationId: obs.observationId,
            action: { actionId: 'nl-save', kind: 'click', elementId: save.elementId, purpose: '点击保存' },
          }]);
          break;
        }
        default: write({ content: '已完成勾选、改标题为界面联调并点击保存。' }, 'stop');
      }
      return true;
    }
    if (text.includes('科技新闻')) {
      const names = (body.tools ?? []).map(tool => tool.function.name);
      if (toolCount === 0 && names.includes('browser_open')) {
        const match = text.match(/http:\/\/[^\s]+/u);
        writeToolCalls(write, ['browser_open', { url: match?.[0] ?? 'http://127.0.0.1/' }]);
        return true;
      }
      write({ content: '提取标题：开源模型推理提速；桌面自动化语义化演进；本地工作台隐私保护实践。' }, 'stop');
      return true;
    }
    if (text.includes('package.json')) {
      const names = (body.tools ?? []).map(tool => tool.function.name);
      if (toolCount === 0 && names.includes('read_file')) {
        writeToolCalls(write, ['read_file', { path: 'package.json' }]);
        return true;
      }
      write({ content: 'package.json 版本号为 2.0.1。' }, 'stop');
      return true;
    }
    write({ content: '已完成。' }, 'stop');
    return true;
  };
}

async function executeTurn({ api, raw, sessionId, prompt, controller }) {
  const calls = [];
  let assistantText = '';
  let completed = false;
  let note = '未完成';
  const liveStream = await stream(await raw(`/sessions/${sessionId}/stream`, 'GET', undefined, controller.signal));
  await api(`/sessions/${sessionId}/messages`, 'POST', { content: prompt });
  for await (const event of liveStream) {
    if (event.type === 'approval_required') {
      const decision = event.data.toolName === 'desktop_observe' && event.data.allowSession
        ? 'allow_session'
        : 'allow_once';
      await api(`/approvals/${event.data.approvalId}/resolve`, 'POST', { decision });
    } else if (event.type === 'tool_call') {
      calls.push(event.data?.mcp?.toolName || event.data?.toolName);
    } else if (event.type === 'text_delta') {
      if (typeof event.data?.text === 'string') assistantText += event.data.text;
      else if (typeof event.data?.delta === 'string') assistantText += event.data.delta;
    } else if (event.type === 'turn_error') {
      note = String(event.data?.message ?? 'turn_error').slice(0, 80);
      break;
    } else if (event.type === 'turn_completed') {
      completed = true;
      note = '完成';
      break;
    }
  }
  return { calls, assistantText, completed, note };
}

async function runContract(newsUrl, taskFilter) {
  const allTasks = buildTasks(newsUrl);
  const tasks = taskFilter?.length ? allTasks.filter(item => taskFilter.includes(item.id)) : allTasks;
  const rows = [];
  for (const task of tasks) {
    const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-nl-contract-')));
    const workspaceDir = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-nl-cws-')));
    writeFileSync(join(workspaceDir, 'package.json'), JSON.stringify({ name: 'nl-sample', version: '2.0.1' }));
    const env = await createDesktopEnv('simulated');
    const fake = await startFakeModel({ respond: createContractFakeModel() });
    const runtime = await startRuntime({ host: { ...createKeychain(), desktop: env.bridge }, home });
    const { baseUrl, token } = runtime.config;
    const headers = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' };
    const raw = (path, method = 'GET', body, signal) => fetch(baseUrl + path, {
      method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}), signal: signal ?? AbortSignal.timeout(15_000),
    });
    const api = async (path, method = 'GET', body) => {
      const res = await raw(path, method, body);
      const json = await res.json();
      if (json.code !== 0) throw new Error(json.message || `HTTP ${res.status}`);
      return json.data;
    };
    const controller = new AbortController();
    const started = performance.now();
    try {
      await api('/models', 'POST', {
        apiType: 'openai-compatible', baseUrl: fake.baseUrl, apiKey: 'smoke-secret', name: '契约模拟模型', models: ['primary'], isDefault: true,
      });
      await api('/computer-use', 'PATCH', { enabled: true, stage: 'm1' });
      const ws = await api('/workspaces', 'POST', { name: 'NL契约演练', kind: 'coding', rootPath: workspaceDir });
      const session = await api('/sessions', 'POST', { workspaceId: ws.id, title: `NL-${task.id}` });
      env.resetRpcs();
      const turn = await executeTurn({ api, raw, sessionId: session.id, prompt: task.prompt, controller });
      const rpcs = env.rpcs();
      const windowState = task.id === 'operate_app_settings' ? await env.readWindowState() : null;
      const verified = task.verifyResult({ assistantText: turn.assistantText, windowState });
      const toolHit = task.assertTools(turn.calls, rpcs);
      const outcome = toolHit && turn.completed && verified.ok ? 'passed' : 'failed';
      rows.push({
        agent: '预设模拟模型（离线契约演练）',
        taskId: task.id,
        expectKind: task.expectKind,
        toolHit,
        completed: turn.completed,
        verified: verified.ok,
        outcome,
        calls: turn.calls,
        elapsedMs: Math.round(performance.now() - started),
        note: `${turn.note} | ${verified.detail}`,
      });
    } finally {
      await api('/computer-use/stop', 'POST', {}).catch(() => {});
      await runtime.close().catch(() => {});
      await fake.close().catch(() => {});
      await env.close().catch(() => {});
      rmSync(home, { recursive: true, force: true });
      rmSync(workspaceDir, { recursive: true, force: true });
    }
  }
  return rows;
}

async function runLiveTask(entry, task, timeoutMs, desktopKind, modelConfig) {
  if (entry.id === 'native' && !modelConfig) {
    return {
      skip: true,
      row: {
        agent: entry.label, taskId: 'all', expectKind: '-', toolHit: null, completed: null, verified: null,
        outcome: 'not_executed',
        calls: [], elapsedMs: 0, note: '未提供真实模型配置（可通过 --model-base-url / --model-api-key / --model-id 或 CREAONE_NL_MODEL_* 启用）',
      },
    };
  }
  const env = await createDesktopEnv(desktopKind);
  if (env.unavailable) {
    return {
      skip: true,
      row: {
        agent: entry.label, taskId: task.id, expectKind: task.expectKind,
        toolHit: null, completed: null, verified: false, outcome: 'failed', calls: [], elapsedMs: 0, note: env.reason,
      },
    };
  }
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), `creaone-nl-${entry.id}-`)));
  const workspaceDir = realpathSync.native(mkdtempSync(join(tmpdir(), `creaone-nl-ws-${entry.id}-`)));
  writeFileSync(join(workspaceDir, 'package.json'), JSON.stringify({ name: 'nl-live-sample', version: '2.0.1' }));
  const runtime = await startRuntime({ host: { ...createKeychain(), desktop: env.bridge }, home });
  const { baseUrl, token } = runtime.config;
  const headers = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' };
  const raw = (path, method = 'GET', body, signal) => fetch(baseUrl + path, {
    method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}), signal: signal ?? AbortSignal.timeout(15_000),
  });
  const api = async (path, method = 'GET', body) => {
    const res = await raw(path, method, body);
    const json = await res.json();
    if (json.code !== 0) throw new Error(json.message || `HTTP ${res.status}`);
    return json.data;
  };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('timeout')), timeoutMs);
  const started = performance.now();
  let sessionId = null;
  let cliLabel = entry.label;
  let turn = { calls: [], assistantText: '', completed: false, note: '未完成' };
  let rpcs = [];
  let windowState = null;
  try {
    await api('/computer-use', 'PATCH', { enabled: true, stage: 'm1' });
    if (entry.id === 'native') {
      await api('/models', 'POST', {
        apiType: modelConfig.apiType, baseUrl: modelConfig.baseUrl, apiKey: modelConfig.apiKey,
        name: '实测主模型', models: [modelConfig.modelId], isDefault: true,
      });
      cliLabel = `内置 Agent (${modelConfig.modelId})`;
    } else {
      const harnesses = await api('/harnesses');
      const info = harnesses.find(item => item.id === entry.id);
      if (!info || !info.available) {
        return {
          skip: true,
          row: {
            agent: entry.label, taskId: 'all', expectKind: '-', toolHit: null, completed: null, verified: null,
            outcome: 'not_executed',
            calls: [], elapsedMs: 0, note: `未安装或不可用（${info?.reason ?? 'not_found'}）`,
          },
        };
      }
      cliLabel = `${entry.label} (${info.version ?? 'unknown'})`;
      if (!info.authenticated) {
        return {
          skip: true,
          row: {
            agent: cliLabel, taskId: 'all', expectKind: '-', toolHit: null, completed: null, verified: null,
            outcome: 'not_executed',
            calls: [], elapsedMs: 0, note: '已安装未登录',
          },
        };
      }
    }
    const ws = await api('/workspaces', 'POST', { name: 'NL实机验收', kind: 'coding', rootPath: workspaceDir });
    const session = await api('/sessions', 'POST', {
      workspaceId: ws.id, title: `NL-${entry.id}-${task.id}`, ...(entry.id === 'native' ? {} : { harnessId: entry.id }),
    });
    sessionId = session.id;
    env.resetRpcs();
    turn = await executeTurn({ api, raw, sessionId: session.id, prompt: task.prompt, controller });
    rpcs = env.rpcs();
    if (task.id === 'operate_app_settings') {
      windowState = await env.readWindowState().catch(() => null);
    }
  } catch (error) {
    turn.note = error?.name === 'AbortError' ? '超时' : String(error?.message ?? 'unknown').slice(0, 80);
  } finally {
    if (rpcs.length === 0) rpcs = env.rpcs();
    clearTimeout(timer);
    if (!turn.completed && sessionId) {
      await api(`/sessions/${sessionId}/stop`, 'POST', {}).catch(() => {});
    }
    await api('/computer-use/stop', 'POST', {}).catch(() => {});
    await runtime.close().catch(() => {});
    await env.close().catch(() => {});
    rmSync(home, { recursive: true, force: true });
    rmSync(workspaceDir, { recursive: true, force: true });
  }
  const verified = task.verifyResult({ assistantText: turn.assistantText, windowState });
  const toolHit = task.assertTools(turn.calls, rpcs);
  const outcome = toolHit && turn.completed && verified.ok ? 'passed' : 'failed';
  const rpcNote = rpcs.length ? ` [RPC: ${[...new Set(rpcs)].join(',')}]` : '';
  return {
    skip: false,
    row: {
      agent: cliLabel,
      taskId: task.id,
      expectKind: task.expectKind,
      toolHit,
      completed: turn.completed,
      verified: verified.ok,
      outcome,
      calls: turn.calls,
      elapsedMs: Math.round(performance.now() - started),
      note: `${turn.note} | ${verified.detail}${rpcNote}`,
    },
  };
}

async function runLive(selected, newsUrl, timeoutMs, desktopKind, taskFilter, modelConfig) {
  const allTasks = buildTasks(newsUrl);
  const tasks = taskFilter?.length ? allTasks.filter(item => taskFilter.includes(item.id)) : allTasks;
  if (tasks.length === 0) throw new Error(`未匹配到任何任务：${taskFilter?.join(',')}`);
  const rows = [];
  for (const entry of selected) {
    for (const task of tasks) {
      const outcome = await runLiveTask(entry, task, timeoutMs, desktopKind, modelConfig);
      rows.push(outcome.row);
      if (outcome.skip) break;
    }
  }
  return rows;
}

const { mode, desktop, agent, timeoutMs, tasks, modelConfig } = parseArgs(process.argv.slice(2));
const news = await startNewsPage();
try {
  const selected = agent === 'all' ? HARNESS_ENTRIES : HARNESS_ENTRIES.filter(entry => entry.id === agent);
  if (selected.length === 0) {
    console.error(`未知引擎：${agent}`);
    process.exit(1);
  }
  const rows = mode === 'live'
    ? await runLive(selected, news.url, timeoutMs, desktop, tasks, modelConfig)
    : await runContract(news.url, tasks);

  const heading = mode === 'live'
    ? `## 纯自然语言工具选择与结果验收（模式：live，桌面：${desktop}，平台：${process.platform}）`
    : `## 离线管线契约演练（预设模拟模型，不用于证明真实模型主动选对工具，平台：${process.platform}）`;
  console.log(heading);
  console.log('');
  console.log('| 引擎 | 任务 | 预期类别 | 选对工具 | 完成 | 结果校验 | 结论 | 工具调用序列 | 次数 | 耗时(ms) | 备注 |');
  console.log('|---|---|---|---|---|---|---|---|---|---|---|');
  const mark = val => val === null ? '跳过' : val ? '是' : '否';
  const outcomeLabel = val => val === 'passed' ? '通过' : val === 'failed' ? '失败' : '未执行';
  for (const row of rows) {
    console.log(`| ${row.agent} | ${row.taskId} | ${row.expectKind} | ${mark(row.toolHit)} | ${mark(row.completed)} | ${mark(row.verified)} | ${outcomeLabel(row.outcome)} | ${row.calls.join(' -> ') || '—'} | ${row.calls.length} | ${row.elapsedMs} | ${row.note} |`);
  }
  const passedCount = rows.filter(row => row.outcome === 'passed').length;
  const failedCount = rows.filter(row => row.outcome === 'failed').length;
  const notExecutedCount = rows.filter(row => row.outcome === 'not_executed').length;
  const verdict = failedCount > 0
    ? '存在失败'
    : notExecutedCount > 0
      ? '存在未执行项（非全通过）'
      : rows.length > 0 ? '全通过' : '无执行项';
  console.log('');
  console.log(`汇总：总计 ${rows.length} 项｜通过 ${passedCount}｜失败 ${failedCount}｜未执行 ${notExecutedCount}｜整体判定：${verdict}`);
  if (failedCount > 0) {
    process.exitCode = 1;
  } else if (notExecutedCount > 0 || rows.length === 0) {
    process.exitCode = 2;
  }
} finally {
  await news.close();
}
