import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { app, BrowserWindow, ipcMain, safeStorage } from 'electron';
import { createKeychain } from '../electron/dist/electron/keychain.js';
import { Store } from '../electron/dist/src/storage/db.js';
import { startRuntime } from '../electron/dist/src/runtime/server.js';

const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-agent-engine-ui-')));
const host = createKeychain(safeStorage);
app.setPath('userData', home);
app.setPath('sessionData', home);
app.on('window-all-closed', () => {});

function seed() {
  const db = new Store(home);
  try {
    const workspaceId = db.workspaces()[0].id;
    db.createSession({ workspaceId, title: 'Agent 引擎界面回归' });
    const provider = db.saveProvider({
      name: '长列表供应商',
      apiType: 'openai-compatible',
      baseUrl: 'https://example.invalid/v1',
      apiKey: 'ui-verification-key',
      models: Array.from({ length: 15 }, (_, index) => `model-${String(index).padStart(2, '0')}`),
      isDefault: true,
    }, host);
    db.saveAgentModelConnection({
      providerId: provider.id,
      name: '长列表兼容连接',
      protocol: 'openai-chat-completions',
      baseUrl: 'https://example.invalid/v1',
      authMode: 'bearer',
    });
    db.patchUpdateConfig({ autoCheckOnStartup: false });
  } finally {
    db.close();
  }
}

const checks = () => {
  const $ = selector => document.querySelector(selector);
  const $$ = selector => Array.from(document.querySelectorAll(selector));
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  const wait = async (condition, message) => {
    for (let index = 0; index < 160; index++) {
      if (condition()) return;
      await sleep(50);
    }
    throw new Error(message + ' ' + document.body.innerText.slice(0, 500));
  };
  const setNativeValue = (element, value) => {
    const prototype = element instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLElement.prototype;
    Object.getOwnPropertyDescriptor(prototype, 'value').set.call(element, value);
    element.dispatchEvent(new Event('input', { bubbles: true }));
  };
  const assertMenuInViewport = () => {
    const menu = $('.crea-select-menu');
    if (!menu) throw new Error('下拉菜单未打开');
    const rect = menu.getBoundingClientRect();
    if (rect.left < 0 || rect.top < 0 || rect.right > innerWidth + 0.5 || rect.bottom > innerHeight + 0.5) {
      throw new Error('下拉菜单超出视口 ' + JSON.stringify({
        rect, width: innerWidth, height: innerHeight, style: menu.getAttribute('style'),
        computedMaxHeight: getComputedStyle(menu).maxHeight,
      }));
    }
  };
  return { $, $$, sleep, wait, setNativeValue, assertMenuInViewport };
};

const assertionHelpers = () => ({
  ok(value, message) {
    if (!value) throw new Error(message || '断言失败');
  },
  equal(left, right, message) {
    if (left !== right) throw new Error(message || `期望 ${right}，实际 ${left}`);
  },
  notEqual(left, right, message) {
    if (left === right) throw new Error(message || `值不应等于 ${right}`);
  },
  deepEqual(left, right, message) {
    if (JSON.stringify(left) !== JSON.stringify(right)) {
      throw new Error(message || `期望 ${JSON.stringify(right)}，实际 ${JSON.stringify(left)}`);
    }
  },
  match(value, pattern, message) {
    if (!pattern.test(value)) throw new Error(message || `"${value}" 不匹配 ${pattern}`);
  },
});

async function run() {
  const { $, $$, sleep, wait, setNativeValue, assertMenuInViewport } = checks();
  await wait(() => $('.sidebar-settings-link'), '工作台未加载');
  $('.sidebar-settings-link').click();
  await wait(() => $('.settings-dialog[open]'), '设置中心未打开');
  const harnessTab = $$('button').find(button => button.textContent?.trim() === 'Agent 引擎');
  assert.ok(harnessTab, '缺少 Agent 引擎设置页签');
  harnessTab.click();
  await wait(() => $('.harness-workspace') && $$('.harness-list-item').length > 1, 'Agent 引擎管理页未加载');

  const toolbar = $$('.harness-toolbar-actions button').map(button => button.textContent.trim());
  assert.deepEqual(toolbar, ['检测全部', '检查更新', '添加 ACP', '管理模型连接']);

  const currentBefore = $('.harness-list-item .source-tag.local')?.closest('.harness-list-item')?.textContent ?? '';
  const firstName = $('.harness-list-item strong')?.textContent ?? '';
  const secondItem = $$('.harness-list-item').find(item => !item.querySelector('.source-tag.local'));
  assert.ok(secondItem, '缺少可切换查看的第二个引擎');
  secondItem.click();
  await sleep(250);
  const selectedFresh = $('.harness-list-item[aria-selected="true"] strong')?.textContent ?? '';
  assert.notEqual(selectedFresh, firstName, '列表选择状态未更新');
  await wait(() => $('.harness-detail-title h3')?.textContent !== firstName, '选择列表项没有更新右侧详情');
  const currentAfter = $('.harness-list-item .source-tag.local')?.closest('.harness-list-item')?.textContent ?? '';
  assert.equal(currentAfter, currentBefore, '选择列表项错误地切换了当前会话 Agent');

  const statusTrigger = $('[aria-label="按状态筛选 Agent 引擎"]');
  statusTrigger.click();
  await wait(() => $('.crea-select-menu [role="option"]'), '状态筛选下拉未打开');
  assertMenuInViewport();
  await wait(() => $('.crea-select-menu').contains(document.activeElement), '下拉打开后焦点未进入菜单');
  assert.equal($$('.crea-select-menu [role="option"]').length, 5);
  assert.equal($('.crea-select-menu [role="option"][aria-selected="true"]')?.textContent.includes('✓'), true);
  document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
  await wait(() => $('.crea-select-option.is-active')?.textContent.includes('已就绪'), '方向键没有移动活动选项');
  document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  await wait(() => !$('.crea-select-menu') && document.activeElement === statusTrigger, '键盘选择后未关闭并恢复焦点');
  assert.match(statusTrigger.textContent, /已就绪/u);

  statusTrigger.click();
  await wait(() => $('.crea-select-menu'), '状态筛选无法再次打开');
  await wait(() => $('.crea-select-menu').contains(document.activeElement), '下拉重新打开后焦点未进入菜单');
  document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  await wait(() => !$('.crea-select-menu') && document.activeElement === statusTrigger, 'Esc 未关闭并恢复焦点');

  statusTrigger.click();
  await wait(() => $('.crea-select-menu')?.contains(document.activeElement), 'Tab 检查时下拉未获得焦点');
  document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }));
  await wait(() => !$('.crea-select-menu') && document.activeElement === statusTrigger, 'Tab 未关闭并恢复焦点');

  statusTrigger.click();
  await wait(() => $('.crea-select-menu')?.contains(document.activeElement), '点击外部检查时下拉未获得焦点');
  $('.modal-head').dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
  await wait(() => !$('.crea-select-menu'), '点击外部未关闭下拉');

  const lightBackground = getComputedStyle(document.documentElement).getPropertyValue('--bg-elevated').trim();
  document.documentElement.dataset.theme = 'dark';
  await sleep(80);
  const darkBackground = getComputedStyle(document.documentElement).getPropertyValue('--bg-elevated').trim();
  assert.notEqual(darkBackground, lightBackground, '深色主题变量未生效');
  statusTrigger.click();
  await wait(() => $('.crea-select-menu'), '深色主题下拉未打开');
  await wait(() => $('.crea-select-menu').contains(document.activeElement), '深色主题下拉未获得焦点');
  assertMenuInViewport();
  document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));

  document.documentElement.dataset.theme = 'light';

  const manage = $$('.harness-toolbar-actions button').find(button => button.textContent.trim() === '管理模型连接');
  manage.click();
  await wait(() => $('.harness-model-dialog'), '模型连接管理未打开');
  const advanced = $('.agent-model-advanced');
  assert.ok(advanced, '缺少独立的高级兼容连接');
  if (!advanced.open) advanced.querySelector('summary').click();
  await wait(() => $('.agent-model-connection'), '高级兼容连接未展开');
  const longTrigger = $('[aria-label="长列表兼容连接 待测试模型"]');
  assert.ok(longTrigger, '缺少长列表模型选择器');
  longTrigger.click();
  await wait(() => $('.crea-select-menu .crea-select-search input'), '长列表没有启用搜索');
  assert.equal($$('.crea-select-menu [role="option"]').length, 15);
  const search = $('.crea-select-menu .crea-select-search input');
  await wait(() => document.activeElement === search, '长列表搜索框未获得焦点');
  assert.equal(document.activeElement, search, '长列表打开后搜索框未获得焦点');
  setNativeValue(search, 'model-12');
  await wait(() => $$('.crea-select-menu [role="option"]').length === 1, '长列表搜索结果不正确');
  await wait(() => $('.crea-select-option.is-active')?.textContent.includes('model-12'), '搜索结果未设为活动选项');
  document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  await wait(() => !$('.crea-select-menu') && longTrigger.textContent.includes('model-12'), '长列表键盘选择失败');
  $('.harness-model-dialog > header button').click();
  await wait(() => !$('.harness-model-dialog'), '模型连接管理未关闭');

  const detail = $('.harness-detail-pane');
  assert.ok(detail, '缺少单引擎详情');
  const workspace = $('.harness-workspace');
  assert.ok(workspace.scrollWidth <= workspace.clientWidth + 1, '窄窗口下引擎管理区横向溢出');
}

async function zoomCheck() {
  const { $, $$, wait, setNativeValue, assertMenuInViewport } = checks();
  const manage = $$('.harness-toolbar-actions button').find(button => button.textContent.trim() === '管理模型连接');
  manage.click();
  await wait(() => $('.harness-model-dialog'), '缩放检查时模型连接管理未打开');
  const advanced = $('.agent-model-advanced');
  if (!advanced.open) advanced.querySelector('summary').click();
  await wait(() => $('[aria-label="长列表兼容连接 待测试模型"]'), '缩放检查时缺少长列表选择器');
  const trigger = $('[aria-label="长列表兼容连接 待测试模型"]');
  trigger.click();
  await wait(() => $('.crea-select-menu .crea-select-search input'), '缩放检查时长列表没有打开');
  assertMenuInViewport();
  assert.equal($$('.crea-select-menu [role="option"]').length, 15);
  const search = $('.crea-select-menu .crea-select-search input');
  await wait(() => document.activeElement === search, '缩放检查时搜索框未获得焦点');
  setNativeValue(search, 'model-1');
  await wait(() => $$('.crea-select-menu [role="option"]').length === 5, '缩放检查时搜索结果未更新');
  document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  await wait(() => !$('.crea-select-menu'), '缩放检查时下拉未关闭');
  $('.harness-model-dialog > header button').click();
  await wait(() => !$('.harness-model-dialog'), '缩放检查时模型连接管理未关闭');
}

let runtime;
let win;
void app.whenReady().then(async () => {
  seed();
  const simulatedCodex = {
    id: 'codex',
    name: 'Codex（界面验证）',
    kind: 'builtin',
    capabilities: {
      canBeMaster: true, canInjectMcp: true, supportsResume: true, supportsApprovals: true,
      supportsStreaming: true, supportsOfficeAndBrowser: false, supportsSteering: true,
    },
    probe: async () => ({
      id: 'codex', name: 'Codex（界面验证）', kind: 'builtin', available: true, authenticated: true,
      version: '1.2.3', executablePath: '/tmp/creaone-ui-codex', configuredPath: '', defaultModel: 'gpt-ui',
      models: [{ id: 'gpt-ui', label: 'GPT UI' }], capabilities: {
        canBeMaster: true, canInjectMcp: true, supportsResume: true, supportsApprovals: true,
        supportsStreaming: true, supportsOfficeAndBrowser: false, supportsSteering: true,
      },
      reason: null, checkedAt: new Date().toISOString(),
    }),
    run: async () => { throw new Error('测试引擎不可执行'); },
  };
  runtime = await startRuntime({
    host, home, externalHarnesses: [simulatedCodex], islandBridgePath: null,
  });
  ipcMain.handle('creaone:runtime', () => runtime.config);
  ipcMain.handle('creaone:window-theme', () => undefined);
  ipcMain.handle('creaone:update-state', () => null);
  ipcMain.handle('creaone:platform', () => ({ platform: process.platform, version: app.getVersion() }));
  ipcMain.handle('creaone:update-workbench-ready', () => false);
  for (const key of ['approval-notifications', 'task-notifications', 'notification-status']) {
    ipcMain.handle('creaone:' + key, () => ({ enabled: false }));
  }
  win = new BrowserWindow({ show: false, width: 720, height: 650, useContentSize: true, webPreferences: {
    preload: resolve('electron/dist/electron/preload.cjs'), backgroundThrottling: false, contextIsolation: true, sandbox: true,
  } });
  await win.loadFile(resolve('renderer/dist/index.html'));
  const rendererCall = async fn => {
    const result = await win.webContents.executeJavaScript(
      '(() => { const checks = ' + checks.toString() + '; const assert = (' + assertionHelpers.toString() + ')();' +
      ' return (async () => { try { await (' + fn.toString() + ')(); return null; }' +
      ' catch (error) { return { error: error?.message || String(error), stack: error?.stack || "" }; } })(); })()'
    );
    if (result?.error) throw new Error(result.error + '\n' + result.stack);
  };
  await rendererCall(run);
  for (const factor of [1, 1.25, 1.5]) {
    win.webContents.setZoomFactor(factor);
    await rendererCall(zoomCheck);
  }
  win.webContents.setZoomFactor(1);
  console.log('Agent 引擎管理、浅深主题、长列表下拉、125%/150% 缩放与窄窗口检查通过');
}).catch(error => {
  console.error(error);
  process.exitCode = 1;
}).finally(async () => {
  win?.destroy();
  await runtime?.close();
  rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  app.exit(process.exitCode ?? 0);
});
