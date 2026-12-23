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
  const listItems = $$('.harness-list-item');
  const firstName = listItems.find(item => item.getAttribute('aria-selected') === 'true')
    ?.querySelector('strong')?.textContent ?? '';
  const secondItem = listItems.find(item => item.getAttribute('aria-selected') !== 'true');
  assert.ok(secondItem, '缺少可切换查看的第二个引擎');
  secondItem.click();
  await wait(
    () => ($('.harness-list-item[aria-selected="true"] strong')?.textContent ?? '') !== firstName,
    '列表选择状态未更新'
  );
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

  statusTrigger.click();
  await wait(() => $('.crea-select-menu'), '模型草稿检查前无法重置状态筛选');
  const allStatusOption = $$('.crea-select-option').find(option => option.textContent?.includes('全部状态'));
  assert.ok(allStatusOption, '缺少全部状态筛选项');
  allStatusOption.click();
  await wait(() => !$('.crea-select-menu'), '状态筛选未重置');
  await wait(
    () => $$('.harness-list-item').some(item => item.textContent?.includes('OpenCode')),
    '缺少 OpenCode 引擎'
  );
  const openCodeItem = $$('.harness-list-item').find(item => item.textContent?.includes('OpenCode'));
  openCodeItem.click();
  await wait(() => $('.harness-detail-title h3')?.textContent === 'OpenCode', 'OpenCode 详情未打开');
  const detailTab = label => $$('.harness-detail-tabs [role="tab"]')
    .find(tab => tab.textContent?.trim() === label);
  detailTab('模型配置').click();
  const connectionTrigger = () => $('[aria-label="OpenCode 默认模型连接"]');
  await wait(connectionTrigger, '缺少共享模型来源选择器');
  connectionTrigger().click();
  await wait(() => $('.crea-select-menu'), '共享模型来源下拉未打开');
  const connectionOption = $$('.crea-select-option')
    .find(option => option.textContent?.includes('长列表兼容连接'));
  assert.ok(connectionOption, '缺少 OpenCode 兼容连接选项');
  connectionOption.click();
  await wait(() => !$('.crea-select-menu') && $('[aria-label="OpenCode 默认共享模型"]'), '共享模型未展开默认模型');
  const modelTrigger = () => $('[aria-label="OpenCode 默认共享模型"]');
  modelTrigger().click();
  await wait(() => $('.crea-select-menu'), '共享模型下拉未打开');
  const modelOption = $$('.crea-select-option').find(option => option.textContent?.trim() === 'model-00');
  assert.ok(modelOption, '缺少共享模型选项');
  modelOption.click();
  await wait(() => !$('.crea-select-menu') && modelTrigger().textContent?.includes('model-00'), '共享模型草稿未选中');
  const sourceDraft = connectionTrigger().textContent;
  detailTab('启动配置').click();
  await wait(() => !connectionTrigger(), '切换启动配置后模型表单仍被挂载');
  detailTab('模型配置').click();
  await wait(connectionTrigger, '返回模型配置后表单未恢复');
  assert.ok(connectionTrigger().textContent?.includes('长列表兼容连接'), '切换页签后共享连接草稿丢失');
  assert.ok(modelTrigger().textContent?.includes('model-00'), '切换页签后共享模型草稿丢失');
  assert.equal(connectionTrigger().textContent, sourceDraft, '返回页签后连接草稿发生变化');
  const codexItem = $$('.harness-list-item').find(item => item.textContent?.includes('Codex（界面验证）'));
  assert.ok(codexItem, '缺少 Codex 引擎');
  codexItem.click();
  await wait(() => $('.harness-detail-title h3')?.textContent === 'Codex（界面验证）', 'Codex 详情未打开');
  if (!detailTab('模型配置').getAttribute('aria-selected')?.includes('true')) detailTab('模型配置').click();
  const codexConnectionTrigger = () => $('[aria-label="Codex（界面验证） 默认模型连接"]');
  await wait(codexConnectionTrigger, 'Codex 模型配置未打开');
  assert.ok(codexConnectionTrigger().textContent?.includes('Agent 自己的配置'), 'OpenCode 草稿污染了 Codex 配置');
  assert.equal($('[aria-label="Codex（界面验证） 默认共享模型"]'), null, 'Codex 意外出现了共享模型草稿');
  openCodeItem.click();
  await wait(() => $('.harness-detail-title h3')?.textContent === 'OpenCode', '无法返回 OpenCode 详情');
  await wait(connectionTrigger, '返回 OpenCode 后模型配置未恢复');
  assert.ok(connectionTrigger().textContent?.includes('长列表兼容连接'), '切换引擎后 OpenCode 共享连接草稿丢失');
  assert.ok(modelTrigger().textContent?.includes('model-00'), '切换引擎后 OpenCode 共享模型草稿丢失');

  const detail = $('.harness-detail-pane');
  assert.ok(detail, '缺少单引擎详情');
  const workspace = $('.harness-workspace');
  assert.ok(workspace.scrollWidth <= workspace.clientWidth + 1, '窄窗口下引擎管理区横向溢出');
}

async function desktopScrollCheck() {
  const { $, $$, sleep, wait } = checks();
  await wait(() => innerWidth >= 1200, '桌面滚动检查窗口未调整到目标宽度');
  const shell = $('.modal-shell');
  assert.ok(shell, '桌面端缺少设置窗口');
  const initialRect = shell.getBoundingClientRect();
  assert.ok(Math.abs(initialRect.width - 1040) < 0.5, `设置窗口宽度不是 1040：${initialRect.width}`);
  assert.ok(Math.abs(initialRect.height - 700) < 0.5, `设置窗口高度不是 700：${initialRect.height}`);

  const modelsTab = $$('.modal-tab').find(button => button.textContent?.trim() === '模型服务');
  assert.ok(modelsTab, '缺少模型服务设置页');
  modelsTab.click();
  await wait(() => !$('.harness-workspace'), '未切换到模型服务页');
  assert.equal(getComputedStyle($('.modal-body')).overflowY, 'auto', '其他设置页未保留内容区滚动');
  const modelsRect = shell.getBoundingClientRect();
  assert.ok(
    Math.abs(modelsRect.left - initialRect.left) < 0.5 && Math.abs(modelsRect.top - initialRect.top) < 0.5 &&
      Math.abs(modelsRect.width - initialRect.width) < 0.5 && Math.abs(modelsRect.height - initialRect.height) < 0.5,
    '切换设置页后窗口位置或大小发生变化'
  );
  const harnessTab = $$('.modal-tab').find(button => button.textContent?.trim() === 'Agent 引擎');
  assert.ok(harnessTab, '缺少 Agent 引擎设置页');
  harnessTab.click();
  await wait(
    () => $('.harness-workspace') && $$('.harness-list-item').length >= 20,
    '切回 Agent 引擎页失败'
  );
  const restoredRect = shell.getBoundingClientRect();
  assert.ok(
    Math.abs(restoredRect.left - initialRect.left) < 0.5 && Math.abs(restoredRect.top - initialRect.top) < 0.5 &&
      Math.abs(restoredRect.width - initialRect.width) < 0.5 && Math.abs(restoredRect.height - initialRect.height) < 0.5,
    '切回 Agent 引擎页后窗口位置或大小发生变化'
  );

  const body = $('.modal-body');
  const list = $('.harness-list');
  const detail = $('.harness-detail-pane');
  assert.ok(body && list && detail, '缺少 Agent 滚动容器');
  const filters = $('.harness-sidebar-filters');
  const search = $('.harness-search');
  const statusFilter = $('.harness-status-filter');
  assert.ok(filters && search && statusFilter, '缺少搜索或状态筛选控件');
  const searchRect = search.getBoundingClientRect();
  const statusRect = statusFilter.getBoundingClientRect();
  assert.ok(Math.abs(searchRect.top - statusRect.top) < 1, '搜索和状态筛选未对齐到同一行');
  assert.ok(searchRect.right <= statusRect.left + 0.5, '搜索和状态筛选未并排放置');
  const firstItemRect = $('.harness-list-item').getBoundingClientRect();
  assert.ok(firstItemRect.height <= 46, `引擎行不够紧凑：${firstItemRect.height}`);
  assert.equal(getComputedStyle(body).overflowY, 'hidden', '桌面端外层 modal-body 不应滚动');
  assert.ok($$('.harness-list-item').length >= 20, '长列表夹具不足');
  assert.ok(list.scrollHeight > list.clientHeight + 1, '长引擎列表没有在自身容器内滚动');

  list.scrollTop = list.scrollHeight;
  await sleep(50);
  const lastItem = list.querySelector('.harness-list-item:last-child');
  const listRect = list.getBoundingClientRect();
  const itemRect = lastItem.getBoundingClientRect();
  assert.ok(list.scrollTop > 0, '长引擎列表无法滚动');
  assert.ok(itemRect.top >= listRect.top - 1 && itemRect.bottom <= listRect.bottom + 1,
    '滚动到底后最后一项未完整显示');
  assert.equal(body.scrollTop, 0, '滚动引擎列表时外层产生了滚动距离');

  assert.equal(getComputedStyle(detail).overflowY, 'auto', '右侧详情未配置为独立滚动');
  if (detail.scrollHeight > detail.clientHeight + 1) {
    detail.scrollTop = detail.scrollHeight;
    await sleep(50);
    assert.ok(detail.scrollTop > 0, '右侧长详情无法独立滚动');
    assert.equal(body.scrollTop, 0, '滚动右侧详情时外层产生了滚动距离');
  }
}

async function desktopDetailScrollCheck() {
  const { $, $$, sleep, wait } = checks();
  await wait(() => innerWidth >= 1200 && innerHeight <= 600, '详情滚动检查窗口未调整到目标尺寸');
  const openCodeItem = $$('.harness-list-item').find(item => item.textContent?.includes('OpenCode'));
  assert.ok(openCodeItem, '详情滚动检查缺少 OpenCode 引擎');
  openCodeItem.click();
  await wait(() => $('.harness-detail-title h3')?.textContent === 'OpenCode', '详情滚动检查无法选中 OpenCode');
  const detailTab = label => $$('.harness-detail-tabs [role="tab"]')
    .find(tab => tab.textContent?.trim() === label);
  detailTab('模型配置').click();
  await wait(() => $('[aria-label="OpenCode 默认模型连接"]'), '详情滚动检查缺少 OpenCode 模型配置');
  const body = $('.modal-body');
  const detail = $('.harness-detail-pane');
  const toolbar = $('.harness-manager-head');
  assert.ok(body && detail && toolbar, '缺少详情滚动检查节点');
  assert.equal(getComputedStyle(body).overflowY, 'hidden', '矮桌面视口下外层不应滚动');
  assert.ok(detail.scrollHeight > detail.clientHeight + 1, '矮桌面视口下详情没有形成内部溢出');
  const toolbarTop = toolbar.getBoundingClientRect().top;
  detail.scrollTop = detail.scrollHeight;
  await sleep(50);
  assert.ok(detail.scrollTop > 0, '右侧详情无法独立滚动');
  assert.equal(body.scrollTop, 0, '滚动右侧详情时外层产生了滚动距离');
  assert.ok(Math.abs(toolbar.getBoundingClientRect().top - toolbarTop) < 0.5, '滚动详情时顶部工具栏未固定');
}

async function narrowScrollCheck() {
  const { $, sleep, wait } = checks();
  await wait(() => innerWidth <= 720, '窄窗口滚动检查未调整到目标宽度');
  const shell = $('.modal-shell');
  assert.ok(shell, '窄窗口缺少设置窗口');
  const shellRect = shell.getBoundingClientRect();
  assert.ok(Math.abs(shellRect.width - (innerWidth - 24)) < 1, '窄窗口宽度未随主窗口限幅');
  assert.ok(Math.abs(shellRect.height - Math.min(700, innerHeight - 24)) < 1, '窄窗口高度未随主窗口限幅');
  const body = $('.modal-body');
  const list = $('.harness-list');
  const detail = $('.harness-detail-pane');
  assert.ok(body && list && detail, '缺少窄窗口 Agent 滚动容器');
  assert.equal(getComputedStyle(body).overflowY, 'auto', '窄窗口未退化为外层滚动');
  assert.equal(getComputedStyle(list).overflowY, 'visible', '窄窗口列表仍保留内部滚动');
  assert.equal(getComputedStyle(detail).overflowY, 'visible', '窄窗口详情仍保留内部滚动');
  assert.ok(list.scrollHeight <= list.clientHeight + 1, '窄窗口列表仍被裁切为独立滚动区');
  body.scrollTop = body.scrollHeight;
  await sleep(50);
  assert.ok(body.scrollTop > 0, '窄窗口外层无法滚动到页面底部');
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
  const simulatedOpenCode = {
    id: 'opencode',
    name: 'OpenCode',
    kind: 'acp',
    capabilities: {
      canBeMaster: true, canInjectMcp: true, supportsResume: true, supportsApprovals: true,
      supportsStreaming: true, supportsOfficeAndBrowser: false, supportsSteering: true,
    },
    probe: async () => ({
      id: 'opencode', name: 'OpenCode', kind: 'acp', available: true, authenticated: true,
      version: '1.0.0', executablePath: '/tmp/creaone-ui-opencode', configuredPath: '', defaultModel: 'model-00',
      models: [{ id: 'model-00', label: 'UI Model' }], capabilities: {
        canBeMaster: true, canInjectMcp: true, supportsResume: true, supportsApprovals: true,
        supportsStreaming: true, supportsOfficeAndBrowser: false, supportsSteering: true,
      },
      reason: null, checkedAt: new Date().toISOString(),
    }),
    run: async () => { throw new Error('测试引擎不可执行'); },
  };
  const simulatedLongList = Array.from({ length: 24 }, (_, index) => {
    const suffix = String(index + 1).padStart(2, '0');
    const id = `acp-long-${suffix}`;
    const name = `长列表引擎 ${suffix}`;
    const capabilities = {
      canBeMaster: true, canInjectMcp: true, supportsResume: true, supportsApprovals: true,
      supportsStreaming: true, supportsOfficeAndBrowser: false, supportsSteering: true,
    };
    return {
      id,
      name,
      kind: 'acp',
      capabilities,
      probe: async () => ({
        id, name, kind: 'acp', available: true, authenticated: true, version: `1.0.${index + 1}`,
        executablePath: `/tmp/creaone-ui-${id}`, configuredPath: '', defaultModel: '', models: [],
        capabilities, reason: null, checkedAt: new Date().toISOString(),
      }),
      run: async () => { throw new Error('测试引擎不可执行'); },
    };
  });
  runtime = await startRuntime({
    host,
    home,
    externalHarnesses: [simulatedCodex, simulatedOpenCode, ...simulatedLongList],
    islandBridgePath: null,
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
  win.setContentSize(1280, 900);
  await rendererCall(desktopScrollCheck);
  win.setContentSize(1280, 560);
  await rendererCall(desktopDetailScrollCheck);
  win.setContentSize(720, 650);
  await rendererCall(narrowScrollCheck);
  for (const factor of [1, 1.25, 1.5]) {
    win.webContents.setZoomFactor(factor);
    await rendererCall(zoomCheck);
  }
  win.webContents.setZoomFactor(1);
  console.log('Agent 引擎管理、统一设置窗口、双滚动修复、浅深主题、长列表下拉、125%/150% 缩放与窄窗口检查通过');
}).catch(error => {
  console.error(error);
  process.exitCode = 1;
}).finally(async () => {
  win?.destroy();
  await runtime?.close();
  rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  app.exit(process.exitCode ?? 0);
});
