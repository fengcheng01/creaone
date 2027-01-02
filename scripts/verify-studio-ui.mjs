import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { app, BrowserWindow, ipcMain } from 'electron';
import { createKeychain } from '../electron/dist/electron/keychain.js';
import { saveTaskHistoryCsv } from '../electron/dist/electron/task-history-export.js';
import { Store } from '../electron/dist/src/storage/db.js';
import { startRuntime } from '../electron/dist/src/runtime/server.js';

const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-studio-')));
const output = join(home, 'history.csv');
app.setPath('userData', home);
app.setPath('sessionData', home);
app.on('window-all-closed', () => {});

function seed() {
  const db = new Store(home);
  try {
    const workspaceId = db.workspaces()[0].id;
    const { id } = db.createSession({ workspaceId, title: '导出与编排回归' });
    const turnId = 'ui-test';
    db.append(id, 'user', 'user_message', { turnId, content: '导出与编排回归' });
    db.append(id, 'system', 'turn_started', { turnId, scene: 'coding', harnessId: 'creaone-native', modelId: 'test' });
    db.append(id, 'assistant', 'assistant_message', { turnId, content: '完成' });
    db.append(id, 'system', 'turn_completed', { turnId, finishReason: 'stop' });
    db.patchUpdateConfig({ autoCheckOnStartup: false });
  } finally {
    db.close();
  }
}

async function checkUI(width) {
  const $ = selector => document.querySelector(selector);
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  const wait = async (check, message) => {
    for (let i = 0; i < 100; i++) {
      if (check()) return;
      await sleep(50);
    }
    throw new Error(message + ' ' + document.body.innerText.slice(0, 500));
  };
  const check = (value, message) => { if (!value) throw new Error(message); };
  await wait(() => innerWidth === width && $('.titlebar-view-tab'), '未进入工作台');
  if (width === 634) {
    const sidebar = $('.sidebar-toggle') || $('[aria-label="切换侧栏"]');
    // 634px 窄窗口下，右下角不应残留“已切换会话引擎为”成功 Toast 遮挡发送按钮。
    const sendBtn = $('.send-btn');
    if (sendBtn) {
      const rect = sendBtn.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
        check(Boolean(hit && sendBtn.contains(hit)), '634px 窄窗口下发送按钮被遮挡: ' + (hit?.className || 'null'));
      }
    }
    if (sidebar.getAttribute('aria-expanded') === 'false') {
      sidebar.click();
      await sleep(350);
    }
    await sleep(300);
    const el = $('.sidebar');
    const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
    const start = getComputedStyle(el).opacity;
    sidebar.click();
    await sleep(30);
    const style = getComputedStyle(el);
    const animations = el.getAnimations().map(a => a.transitionProperty);
    check(reduced || animations.includes('opacity'), '侧栏未渐隐 ' + [start, style.opacity, style.transition, $('.workspace-layout').className, animations]);
    await sleep(300);
    sidebar.click();
    await sleep(350);
    // 验证 v3 命令中枢、搜索空态快捷建议芯片与设置生效模式徽标
    const cmdkTrigger = $('.titlebar-cmdk');
    check(Boolean(cmdkTrigger), '缺少顶栏命令中枢纯图标入口');
    cmdkTrigger.click();
    await wait(() => $('.cmdk-dialog[open]'), '命令中枢未打开');
    const cmdkInput = $('.cmdk-search-input');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(cmdkInput, '不存在的设置项xyz');
    cmdkInput.dispatchEvent(new Event('input', { bubbles: true }));
    await wait(() => $('.cmdk-empty-suggestions .search-suggest-chip'), '命令中枢缺少可点击建议芯片');
    $('.cmdk-empty-suggestions .search-suggest-chip').click();
    await wait(() => $('.cmdk-item'), '点击建议芯片后未筛出命令结果');
    $('.cmdk-item').click();
    await wait(() => $('.settings-dialog[open] .settings-save-mode-badge'), '命令中枢直达设置后未显示生效模式徽标');
    $('.settings-dialog [aria-label="关闭设置"]').click();
    await wait(() => !$('.settings-dialog[open]'), '设置弹窗未关闭');

    $('button[aria-label="任务中心"]').click();
    await wait(() => $('.task-main-view'), '任务中心未打开');
    await wait(() => {
      const tabs = $('.task-view-tabs.crea-sliding-tabs');
      return tabs && tabs.getAttribute('data-indicator-visible') === 'true' && parseFloat(getComputedStyle(tabs).getPropertyValue('--indicator-w')) > 0;
    }, '任务中心滑动指示器未正确测量');
    const height = $('.task-main-view').offsetHeight;
    $('.task-view-tabs button:last-child').click();
    await wait(() => $('.task-history-export:enabled'), '导出未就绪');
    check(height === $('.task-main-view').offsetHeight, '切换时高度发生变化');
    check($('.task-trend-detail').textContent.includes('GMT'), '趋势缺少时区');
    $('.task-history-export').click();
    await wait(() => $('.task-history-export:disabled'), '未进入导出中');
    await wait(() => $('.task-history-export:enabled'), '取消导出未结束');
    check(!$('.task-export-result'), '取消后仍显示导出成功');
    $('.task-history-export').click();
    await wait(() => $('.task-export-result[role="alert"]'), '写入失败时没有原因');
    $('.task-history-export').click();
    await wait(() => $('.task-export-result')?.textContent.includes('history.csv'), '未显示导出路径');
    $('[aria-label="关闭任务中心"]').click();
    $('[data-view="orchestrator"]').click();
    await wait(() => $('.studio-node-card'), '未进入画布');
    await wait(() => {
      const modeNav = $('.studio-mode-switcher.crea-sliding-tabs');
      return modeNav && modeNav.getAttribute('data-indicator-visible') === 'true' && parseFloat(getComputedStyle(modeNav).getPropertyValue('--indicator-w')) > 0;
    }, '编排模式滑动指示器未正确测量');
    $('.studio-mode-tab:first-child').click();
    await wait(() => $('.studio-preset-name'), '编排模板未加载');
    const names = Array.from(document.querySelectorAll('.studio-preset-name'), el => el.textContent);
    check(names.length === 2 && names[0].includes('统一实现') && names[1].includes('全明星多引擎'), names.join(','));
    const toolbar = text => Array.from(document.querySelectorAll('.studio-topbar-actions button'))
      .find(button => button.textContent.trim() === text);
    toolbar('创建副本').click();
    await wait(() => $('.studio-root .dialog-card button[type="submit"]'), '无法创建副本');
    $('.studio-root .dialog-card button[type="submit"]').click();
    await wait(() => toolbar('删除副本'), '副本未激活');
    toolbar('删除副本').click();
    await wait(() => $('.confirm-dialog[open]'), '没有删除确认');
    check($('.confirm-dialog').textContent.includes('统一实现'), '未显示回退模板');
    $('.confirm-dialog-actions .btn-subtle').click();
    await wait(() => !$('.confirm-dialog') && toolbar('删除副本'), '取消后副本丢失');
    toolbar('删除副本').click();
    await wait(() => $('.confirm-dialog[open]'), '没有删除确认');
    $('.confirm-dialog-actions .btn-danger').click();
    await wait(() => $('.studio-deleted-copy') && document.querySelectorAll('.studio-preset-name').length === 2, '未删除副本');
    $('.studio-deleted-copy button').click();
    await wait(() => !$('.studio-deleted-copy') && document.querySelectorAll('.studio-preset-name').length === 3, '未恢复副本');
    check(!toolbar('删除副本'), '恢复时不应切换激活模板');
    $('.studio-mode-tab:last-child').click();
    await wait(() => toolbar('启动任务'), '缺少启动入口');
    toolbar('启动任务').click();
    await wait(() => $('.studio-root .dialog-card textarea'), '缺少启动表单');
    const input = $('.studio-root .dialog-card textarea');
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(input, '离线预检');
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await wait(() => $('.studio-root .dialog-card button[type="submit"]:enabled'), '启动按钮未启用');
    $('.studio-root .dialog-card button[type="submit"]').click();
    await wait(() => document.querySelectorAll('.studio-start-errors > div').length >= 2, '未列出不可用角色');
    check($('.studio-start-errors button'), '缺少配置入口');
    $('.studio-root .dialog-card .icon-btn').click();
  }
  const results = [];
  for (const open of [true, false]) {
    const toggle = $('.studio-topbar-actions button[aria-expanded]');
    if ((toggle.getAttribute('aria-expanded') === 'true') !== open) toggle.click();
    await sleep(380);
    const strip = $('.studio-monitor-strip');
    const paging = $('.studio-monitor-paging');
    const overflow = strip.scrollWidth > strip.clientWidth + 1;
    check(Boolean(paging) === overflow, '横滚提示未跟随可用宽度更新');
    if (width <= 660 && open) {
      check(overflow, '窄窗未覆盖节点溢出场景');
      const [left, right] = paging.querySelectorAll('button');
      check(left.disabled && !right.disabled, '起点方向状态错误');
      const bounds = strip.getBoundingClientRect();
      check(right.getBoundingClientRect().right <= bounds.right, '右箭头被详情遮挡');
      const scrollToEnd = async button => {
        for (let i = 0; !button.disabled && i < 10; i++) {
          button.click();
          await sleep(420);
        }
        check(button.disabled, '滚动到边界后未禁用对应箭头');
      };
      await scrollToEnd(right);
      const last = $('.studio-monitor-chip:last-child').getBoundingClientRect();
      check(last.left >= bounds.left && last.right <= bounds.right, '末节点仍被截断');
      await scrollToEnd(left);
      const first = $('.studio-monitor-chip:first-child').getBoundingClientRect();
      check(first.left >= bounds.left && first.right <= bounds.right, '首节点仍被截断');
      $('.studio-monitor-toggle').click();
      await wait(() => !$('.studio-monitor-paging') && !$('.studio-monitor-strip'), '收起后仍有横滚提示');
      $('.studio-monitor-toggle').click();
      await wait(() => $('.studio-monitor-paging'), '重新展开后缺少横滚提示');
    }
    if (width === 1280 && !open) check(!paging, '宽屏仍显示多余的箭头');
    const fit = Array.from(document.querySelectorAll('.studio-canvas-controls button')).find(el => el.textContent.includes('适应视图'));
    fit.click();
    await sleep(200);
    const viewport = $('.studio-canvas-viewport').getBoundingClientRect();
    const controls = $('.studio-canvas-controls').getBoundingClientRect();
    const nodes = document.querySelectorAll('.studio-node-card, .studio-worktree-pod, .studio-edge-layer g path');
    check(nodes.length >= 6, '缺少画布节点');
    check(controls.bottom <= innerHeight && controls.top > viewport.top, '缩放控件超出窗口 ' + JSON.stringify(controls));
    for (const node of nodes) {
      const rect = node.getBoundingClientRect();
      check(rect.left >= viewport.left && rect.right <= viewport.right && rect.top >= viewport.top && rect.bottom <= controls.top,
        '节点超出可用画布 ' + JSON.stringify({ rect, viewport, controls }));
    }
    results.push([width, open, viewport.width, viewport.height, $('.studio-zoom-readout').textContent]);
  }
  return results;
}

async function verifyDagDraft(win) {
  const web = win.webContents;
  const evaluate = async code => {
    try {
      return await web.executeJavaScript('(() => { const $ = s => document.querySelector(s); return ' + code + '; })()');
    } catch (error) {
      throw new Error('自由编排检查失败 ' + code, { cause: error });
    }
  };
  const wait = async condition => {
    for (let i = 0; i < 100; i++) {
      if (await evaluate('Boolean(' + condition + ')')) return;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.fail(condition + ' ' + await evaluate('$(".dag-notice")?.textContent || $(".dag-validation-pill")?.textContent || ""'));
  };
  const click = async selector => {
    const target = '$(' + JSON.stringify(selector) + ')';
    await wait(target + ' && !' + target + '.disabled');
    await evaluate(target + '.click()');
  };
  const loadTemplate = async name => {
    const template = 'Array.from(document.querySelectorAll(".dag-resource-row")).find(el => el.querySelector("strong").textContent === ' + JSON.stringify(name) + ')';
    await wait(template);
    await evaluate(template + '.click()');
  };
  const edit = async (selector, value) => {
    await evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value').set.call(el, ${JSON.stringify(value)});
      el.dispatchEvent(new Event(el.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }));
    })()`);
  };
  const choose = async (selector, index) => {
    await click(selector);
    await wait(`$(".crea-select-menu")?.querySelectorAll(".crea-select-option")[${index}]`);
    const label = await evaluate(`$(".crea-select-menu").querySelectorAll(".crea-select-option")[${index}].textContent`);
    await evaluate(`$(".crea-select-menu").querySelectorAll(".crea-select-option")[${index}].click()`);
    await wait(`!$(".crea-select-menu")`);
    await wait(`$(${JSON.stringify(selector)}).querySelector(".crea-select-value").textContent === ${JSON.stringify(label)}`);
  };
  const back = async () => {
    const rect = await evaluate('$(".dag-back-button").getBoundingClientRect().toJSON()');
    const point = { x: Math.round(rect.x + rect.width / 2), y: Math.round(rect.y + rect.height / 2) };
    for (const type of ['mouseDown', 'mouseUp']) web.sendInputEvent({ type, ...point, button: 'left', clickCount: 1 });
  };
  await wait('$(\'[data-view="orchestrator"]\').getAttribute("aria-selected") === "true" && $(\'[data-view="dag"]\').getAttribute("aria-selected") === "false"');
  await click('[data-view="dag"]');
  await wait('$(".dag-resource-row") && $(\'[data-view="dag"]\').getAttribute("aria-selected") === "true" && $(\'[data-view="orchestrator"]\').getAttribute("aria-selected") === "false"');
  // 干净状态下从「自由流程」点顶栏「编排」应直接切回，不弹未保存确认
  await click('[data-view="orchestrator"]');
  await wait('!$(".dag-studio") && !$(".confirm-dialog") && $(\'[data-view="orchestrator"]\').getAttribute("aria-selected") === "true" && $(\'[data-view="dag"]\').getAttribute("aria-selected") === "false"');
  await click('[data-view="dag"]');
  await wait('$(".dag-resource-row") && $(\'[data-view="dag"]\').getAttribute("aria-selected") === "true"');
  await click('.dag-toolbar-group button');
  await wait('$(".dag-dirty") && $(".dag-validation-pill.is-invalid")');
  const gap = await evaluate('$(".dag-node:last-of-type").offsetLeft - $(".dag-node:first-of-type").offsetLeft - $(".dag-node:first-of-type").offsetWidth');
  assert.ok(gap >= 48, '新增节点没有预留连线空间');
  await click('.dag-resource-row');
  await wait('$(".confirm-dialog[open] .btn-accent")?.disabled');
  await click('.confirm-dialog .btn-subtle');
  await wait('!$(".confirm-dialog") && document.querySelectorAll(".dag-node").length === 2');
  await edit('.dag-inspector .dag-form-section input', '草稿节点');
  await edit('.dag-inspector .dag-prompt-area', '读取上游输出并总结');
  await choose('[aria-label="连接起点"]', 1);
  await choose('[aria-label="连接终点"]', 2);
  await click('.is-connector > button:last-child');
  await new Promise(resolve => setTimeout(resolve, 120));
  const firstEdge = await evaluate(`({
    from: $('[aria-label="连接起点"]').textContent,
    to: $('[aria-label="连接终点"]').textContent,
    notice: $(".dag-notice")?.textContent || "",
    validation: $(".dag-validation-pill")?.textContent || "",
    edges: document.querySelectorAll(".dag-edge").length
  })`);
  if (!firstEdge.edges || !firstEdge.notice.includes('草稿节点')) {
    throw new Error('连线未生成 ' + JSON.stringify(firstEdge));
  }
  await choose('[aria-label="连接起点"]', 2);
  await choose('[aria-label="连接终点"]', 1);
  await click('.is-connector > button:last-child');
  await wait('$(".dag-edge.is-conflict") && $(".dag-notice")?.textContent.includes("形成环路")');
  assert.equal(await evaluate('document.querySelectorAll(".dag-edge").length'), 1, '成环连线不应写入草稿');
  await evaluate('$(".dag-edge-hit").dispatchEvent(new MouseEvent("click", { bubbles: true }))');
  await wait('$(".dag-edge.is-selected") && $(".dag-edge-selection button")');
  await click('.dag-edge-selection button');
  await wait('!$(".dag-edge") && $(".dag-notice")?.textContent.includes("已断开连线")');
  await choose('[aria-label="连接起点"]', 1);
  await choose('[aria-label="连接终点"]', 2);
  await click('.is-connector > button:last-child');
  await wait('$(".dag-edge") && $(".dag-notice")?.textContent.includes("已连接")');
  await back();
  await wait('$(".confirm-dialog[open]")');
  await click('.confirm-dialog .btn-subtle');
  web.session.webRequest.onBeforeRequest({ urls: ['http://*/*'] }, (details, callback) => {
    callback({ cancel: details.method === 'POST' && new URL(details.url).pathname.endsWith('/orchestration/dags') });
  });
  try {
    await click('.dag-resource-row');
    await click('.confirm-dialog .btn-accent');
    await wait('$(".dag-notice")?.textContent.includes("保存失败") && !$(".confirm-dialog")');
    assert.ok(await evaluate('Boolean($(".dag-dirty") && $(".dag-edge") && $(".dag-node:last-of-type strong").textContent === "草稿节点")'));
  } finally {
    web.session.webRequest.onBeforeRequest(null);
  }
  await click('.dag-resource-row');
  await click('.confirm-dialog .btn-accent');
  await wait('!$(".dag-dirty") && $(".dag-resource-row.is-selected")');
  await loadTemplate('未命名自由流程');
  await wait('$(".dag-node:last-of-type strong")?.textContent === "草稿节点" && $(".dag-edge")');
  await edit('.dag-task-dock textarea', '草稿不可启动');
  await wait('$(".dag-dock-primary button:enabled")');
  await evaluate('Array.from(document.querySelectorAll(".dag-dock-secondary button")).find(button => button.textContent.includes("试运行预检")).click()');
  await wait('$(".dag-preflight-card.is-blocked")', '试运行预检未显示阻断结果');
  const preflightText = await evaluate('$(".dag-preflight-card").innerText');
  assert.match(preflightText, /执行节点[\s\S]*前往模型服务/u,
    `试运行预检未定位到模型服务：${preflightText}`);
  assert.equal(await evaluate('$(".dag-dock-primary button").disabled'), true, '模型预检失败后仍允许启动');
  await edit('.dag-inspector .dag-form-section input', '未保存的修改');
  await wait('$(".dag-dirty") && !$(".dag-dock-primary button:enabled")');
  await click('.dag-primary-row');
  await click('.confirm-dialog .btn-subtle');
  await wait('$(".dag-node:first-of-type strong")?.textContent === "未保存的修改"');
  // 有未保存修改时从「自由流程」点顶栏「编排」应弹出确认：取消保留草稿，放弃后切回编排
  await click('[data-view="orchestrator"]');
  await wait('$(".confirm-dialog[open]") && Boolean($(".dag-studio")) && $(\'[data-view="dag"]\').getAttribute("aria-selected") === "true"');
  await click('.confirm-dialog .btn-subtle');
  await wait('!$(".confirm-dialog") && Boolean($(".dag-dirty")) && $(".dag-node:first-of-type strong")?.textContent === "未保存的修改" && $(\'[data-view="dag"]\').getAttribute("aria-selected") === "true"');
  await click('[data-view="orchestrator"]');
  await wait('$(".confirm-dialog[open]")');
  await click('.confirm-dialog .btn-danger');
  await wait('!$(".dag-studio") && $(\'[data-view="orchestrator"]\').getAttribute("aria-selected") === "true" && $(\'[data-view="dag"]\').getAttribute("aria-selected") === "false"');
  await click('[data-view="dag"]');
  await loadTemplate('未命名自由流程');
  await wait('$(".dag-node:first-of-type strong")?.textContent === "执行节点" && $(".dag-edge")');
  await edit('.dag-inspector .dag-form-section input', '保存后退出');
  await wait('$(".dag-dirty")');
  for (const type of ['keyDown', 'keyUp']) web.sendInputEvent({ type, keyCode: 'Escape' });
  await wait('$(".confirm-dialog[open]")');
  await click('.confirm-dialog .btn-accent');
  await wait('!$(".dag-studio")');
  await click('[data-view="dag"]');
  await loadTemplate('未命名自由流程');
  await wait('$(".dag-node:first-of-type strong")?.textContent === "保存后退出"');

  // 保存响应落后于草稿编辑：保留新提示词、节点位置和未保存状态；待保存后离开请求不能丢弃新编辑。
  const originalVersion = await evaluate('$(".dag-version-pill").textContent');
  await edit('.dag-inspector .dag-form-section input', '本次已提交的节点');
  await evaluate(`(() => {
    const realFetch = window.fetch;
    window.__dagSaveRestore = () => { window.fetch = realFetch; };
    window.fetch = async (...args) => {
      const response = await realFetch(...args);
      if (args[1]?.method === 'PUT' && new URL(String(args[0])).pathname.includes('/orchestration/dags/')) {
        await new Promise(resolve => { window.__dagReleaseSaveResponse = resolve; });
      }
      return response;
    };
  })()`);
  try {
    await click('.dag-topbar-actions .dag-button');
    await wait('window.__dagReleaseSaveResponse && $(".dag-topbar-actions .dag-button").disabled');
    await edit('.dag-inspector .dag-form-section input', '保存期间的新节点');
    await edit('.dag-inspector .dag-prompt-area', '保存期间的新提示词');
    const beforeDrag = await evaluate('$(".dag-node.is-selected").style.left');
    await evaluate(`(() => {
      const node = $(".dag-node.is-selected");
      const viewport = $(".dag-canvas-viewport");
      const rect = node.getBoundingClientRect();
      const point = { clientX: rect.x + 20, clientY: rect.y + 20, pointerId: 1, button: 0, bubbles: true };
      node.dispatchEvent(new PointerEvent('pointerdown', point));
      const next = { ...point, clientX: point.clientX + 80, clientY: point.clientY + 45 };
      viewport.dispatchEvent(new PointerEvent('pointermove', next));
      viewport.dispatchEvent(new PointerEvent('pointerup', next));
    })()`);
    await wait(`$(".dag-node.is-selected").style.left !== ${JSON.stringify(beforeDrag)}`);
    const editedPosition = await evaluate('$(".dag-node.is-selected").style.left');
    await click('[data-view="orchestrator"]');
    await evaluate('window.__dagReleaseSaveResponse()');
    await wait('$(".dag-notice")?.textContent.includes("保存期间的修改已保留") && !$(".dag-topbar-actions .dag-button").disabled');
    assert.ok(await evaluate(`Boolean($(".dag-dirty") && $(".dag-studio") && $(".dag-version-pill").textContent !== ${JSON.stringify(originalVersion)} && $(".dag-node.is-selected strong").textContent === "保存期间的新节点" && $(".dag-prompt-area").value === "保存期间的新提示词" && $(".dag-node.is-selected").style.left === ${JSON.stringify(editedPosition)})`));
  } finally {
    await evaluate('(() => { window.__dagSaveRestore?.(); window.__dagReleaseSaveResponse?.(); delete window.__dagSaveRestore; delete window.__dagReleaseSaveResponse; })()');
  }
  // 基线必须推进到刚保存的版本：再次保存不得发生版本冲突，重开后才是新草稿内容。
  await click('.dag-topbar-actions .dag-button');
  await wait('!$(".dag-dirty") && $(".dag-notice")?.textContent.includes("已保存")');
  await back();
  await wait('!$(".dag-studio")');
  await click('[data-view="dag"]');
  await loadTemplate('未命名自由流程');
  await wait('$(".dag-node:first-of-type strong")?.textContent === "保存期间的新节点" && $(".dag-prompt-area").value === "保存期间的新提示词"');
  await loadTemplate('产品研发团队');
  await wait('document.querySelectorAll(".dag-node").length > 2');
  win.setContentSize(666, 454);
  await wait('innerWidth === 666 && $(".dag-studio.is-inspector-collapsed")');
  await click('.dag-node:last-of-type .dag-node-main');
  await new Promise(resolve => setTimeout(resolve, 400));
  await wait('$(".dag-focus-node").matches(":enabled")');
  assert.ok(await evaluate('(() => { const r = $(".dag-focus-node").getBoundingClientRect(); return !!document.elementFromPoint(r.x + 6, r.y + 8)?.closest(".dag-focus-node"); })()'));
  await click('.dag-focus-node');
  await wait('$(".dag-zoom-controls span").textContent === "100%"');
  await wait('(() => { const r = $(".dag-node.is-selected").getBoundingClientRect(), v = $(".dag-canvas-viewport").getBoundingClientRect(); return r.left >= v.left && r.right <= v.right && r.top >= v.top && r.bottom <= v.bottom; })()');
  await click('[aria-label="适应画布"]');
  await wait('parseInt($(".dag-zoom-controls span").textContent) < 100');
  const temporaryTemplate = 'Array.from(document.querySelectorAll(".dag-template-row")).find(row => row.querySelector("strong")?.textContent === "未命名自由流程")';
  await evaluate(temporaryTemplate + '.querySelector(".dag-row-delete").click()');
  await wait('$(".confirm-dialog[open]") && $(".confirm-dialog").textContent.includes("未命名自由流程")');
  await click('.confirm-dialog .btn-danger');
  await wait('!Array.from(document.querySelectorAll(".dag-template-row")).some(row => row.querySelector("strong")?.textContent === "未命名自由流程")');
  await back();
  await wait('!$(".dag-studio")');
  console.log('自由编排草稿、连线、返回和窄窗聚焦检查通过');
}

let runtime, win;
void app.whenReady().then(async () => {
  seed();
  runtime = await startRuntime({ host: createKeychain(), home, externalHarnesses: [], islandBridgePath: null });
  ipcMain.handle('creaone:runtime', () => runtime.config);
  ipcMain.handle('creaone:window-theme', () => undefined);
  ipcMain.handle('creaone:update-state', () => null);
  ipcMain.handle('creaone:platform', () => ({ platform: process.platform, version: app.getVersion() }));
  ipcMain.handle('creaone:update-workbench-ready', () => false);
  for (const key of ['approval-notifications', 'task-notifications', 'notification-status']) {
    ipcMain.handle('creaone:' + key, () => ({ enabled: false }));
  }
  let attempts = 0;
  ipcMain.handle('creaone:save-task-history', async (_, name, csv) => saveTaskHistoryCsv(name, csv, async () => {
    attempts++;
    await new Promise(resolve => setTimeout(resolve, 160));
    assert.equal(await win.webContents.executeJavaScript('Boolean(document.querySelector(".task-export-result"))'), false);
    if (attempts === 1) return { canceled: true };
    return { canceled: false, filePath: attempts === 2 ? join(home, 'missing', 'history.csv') : output };
  }));
  win = new BrowserWindow({ show: false, width: 634, height: 445, useContentSize: true, webPreferences: {
    preload: resolve('electron/dist/electron/preload.cjs'), backgroundThrottling: false, contextIsolation: true, sandbox: true,
  } });
  await win.loadFile(resolve('renderer/dist/index.html'));
  for (const [width, height] of [[634, 445], [639, 454], [660, 454], [1280, 800]]) {
    win.setContentSize(width, height);
    console.log(await win.webContents.executeJavaScript('(' + checkUI.toString() + ')(' + width + ')'));
  }
  win.webContents.debugger.attach();
  await win.webContents.debugger.sendCommand('Emulation.setEmulatedMedia', {
    features: [{ name: 'prefers-reduced-motion', value: 'reduce' }],
  });
  const reducedDuration = await win.webContents.executeJavaScript(
    'getComputedStyle(document.querySelector(".studio-right-drawer")).transitionDuration');
  assert.ok(Number.parseFloat(reducedDuration) <= 0.001,
    `减弱动态效果后抽屉过渡应几乎立即完成，实际 ${reducedDuration}`);
  win.webContents.debugger.detach();
  await verifyDagDraft(win);
  assert.equal(attempts, 3);
  assert.match(readFileSync(output, 'utf8'), /导出与编排回归/u);
}).catch(error => {
  console.error(error);
  process.exitCode = 1;
}).finally(async () => {
  win?.destroy();
  await runtime?.close();
  rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  app.exit(process.exitCode ?? 0);
});
