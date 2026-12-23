import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { app, BrowserWindow, ipcMain } from 'electron';
import { Store } from '../electron/dist/src/storage/db.js';
import { startRuntime } from '../electron/dist/src/runtime/server.js';
import { startFakeModel, writeToolCalls } from '../test/fixtures/fake-model.mjs';

// 普通聊天「自主协同」界面回归：输入框三态开关、设置页引擎池卡片、三层子 Agent 分组卡片与后台运行提示栏的「停止全部」。
const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-autonomous-')));
app.setPath('userData', home);
app.setPath('sessionData', home);
app.on('window-all-closed', () => {});

function seed() {
  const db = new Store(home);
  try {
    const workspaceId = db.workspaces()[0].id;
    const { id } = db.createSession({ workspaceId, title: '自主协同界面回归' });
    const turnId = 'autonomous-ui';
    db.append(id, 'user', 'user_message', { turnId, content: '并行调研两个模块' });
    db.append(id, 'system', 'turn_started', { turnId, scene: 'coding', harnessId: 'creaone-native', modelId: 'test' });
    db.append(id, 'assistant', 'assistant_message', { turnId, content: '已派出两个子 Agent。' });
    // 主 Agent 提前退出：事件里记着 2 个未完成子 Agent，但任务记录已全部落定，界面以任务记录为准。
    db.append(id, 'system', 'turn_completed', { turnId, finishReason: 'stop', unfinishedTaskCount: 2, awaitingWorkers: true });
    const common = { sessionId: id, parentTurnId: turnId, masterHarness: 'creaone-native', modelId: 'test' };
    const startedAt = '2026-12-22T10:00:00.000Z';
    db.createAgentTask({ ...common, id: 'task-oos', workerHarness: 'codex', role: '后端路由', taskPrompt: '只改 src/b.ts',
      mode: 'workspace_write', fileScope: ['src/b.ts'] });
    db.updateAgentTask('task-oos', {
      status: 'completed', startedAt, finishedAt: '2026-12-22T10:02:00.000Z', summary: '已修改路由',
      worktreeBranch: 'creaone/wt/oos',
      files: [{ filePath: 'src/a.ts', isNew: false, isDeleted: false, additions: 4, deletions: 1, diffText: '+x', reverted: false }],
      outOfScopeFiles: ['src/a.ts'], usage: { inputTokens: 1200, outputTokens: 300, calls: 4 }, approvalCount: 1
    });
    db.createAgentTask({ ...common, id: 'task-clean', workerHarness: 'creaone-native', role: '只读调研', taskPrompt: '调研调用链', mode: 'read_only' });
    db.updateAgentTask('task-clean', {
      status: 'completed', startedAt, finishedAt: '2026-12-22T10:01:00.000Z', summary: '调研完成'
    });
    db.patchUpdateConfig({ autoCheckOnStartup: false });
    return id;
  } finally {
    db.close();
  }
}

/** 页面内共用的查询、等待与点击工具；点击后留出一次渲染，和真实操作节奏一致。 */
function helpers() {
  const $ = selector => document.querySelector(selector);
  const $$ = selector => Array.from(document.querySelectorAll(selector));
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  const wait = async (check, message) => {
    for (let i = 0; i < 600; i++) {
      if (check()) return;
      await sleep(50);
    }
    throw new Error((typeof message === 'function' ? message() : message) + ' ' + document.body.innerText.slice(0, 600));
  };
  const check = (value, message) => { if (!value) throw new Error(message); };
  const text = selector => $(selector)?.textContent ?? '';
  const byText = (selector, value) => $$(selector).find(el => el.textContent.includes(value));
  // 同一宏任务内连点会让提交处理器读到上一次渲染的草稿，这里每次点击后都等一拍。
  const tap = async (element, label) => {
    if (!element) throw new Error('未找到可点击元素：' + label);
    element.click();
    await sleep(80);
  };
  const ready = () => $('.composer-collab-trigger') && $('[data-testid="agent-tasks-group"]');
  return { $, $$, wait, check, text, byText, tap, ready };
}

async function checkComposerAndSettings(h) {
  const { $, $$, wait, check, text, byText, tap, ready } = h;
  const modes = '[aria-label="自主协同模式"]';
  const group = '[data-testid="agent-tasks-group"]';
  const poolSummary = '[data-testid="autonomous-pool-summary"]';
  await wait(ready, () => '未进入工作台或未显示分组卡片（trigger=' + Boolean($('.composer-collab-trigger')) +
    ' group=' + Boolean($(group)) + ' testids=' + $$('[data-testid]').map(el => el.dataset.testid).join(',') + ')');

  // 分组卡片：全部落定后默认收起，主 Agent 提前退出时提供汇总入口，计数取自任务记录而不是事件里的旧数字。
  check(text('.composer-collab-trigger').includes('自动'), '默认模式应为自动：' + text('.composer-collab-trigger'));
  const headline = text('[data-testid="agent-tasks-headline"]');
  check(/^2 个子 Agent · 2 完成 ｜ /u.test(headline), '分组头文案不符：' + headline);
  check($('[data-testid="agent-tasks-summarize"]'), '主 Agent 提前退出且全部落定后应提供汇总入口');
  check(text(group).includes('待汇总'), '应显示待汇总标记');
  check(!$('[data-testid="background-workers"]'), '子 Agent 已全部落定，不应显示后台运行中横幅');
  check(!$('.agent-tasks-list'), '全部落定后分组应默认收起');

  // 三态开关：三种模式、单 Agent 的边界说明、默认标记。
  await tap($('.composer-collab-trigger'), '协同开关');
  await wait(() => $(modes), '模式列表未打开');
  check($$(modes + ' [role="option"]').length === 3, '应有三种模式');
  check($(modes).textContent.includes('第三方引擎内部自带能力受引擎本身限制'), '单 Agent 应标注第三方引擎原生子代理的边界');
  check(byText(modes + ' [role="option"]', '自动').textContent.includes('默认'), '自动应标为默认');
  await tap(byText(modes + ' [role="option"]', '单 Agent'), '单 Agent 选项');
  await wait(() => !$(modes), '选择后列表未关闭');
  check(text('.composer-collab-trigger').includes('单 Agent') && $('.composer-collab-trigger').classList.contains('tone-single'),
    '未切换为单 Agent：' + $('.composer-collab-trigger').className);
  check(Object.values(JSON.parse(localStorage.getItem('creaone.collaborationMode.v1') || '{}')).includes('single'), '选择未按会话记忆');

  // 设置卡片：引擎池策略、允许全部取消勾选、并发上限与默认模式可保存。
  await tap($('.composer-collab-trigger'), '协同开关');
  await wait(() => $(modes), '模式列表未再次打开');
  await tap(byText('.model-manage-link', '配置可用引擎与并发上限'), '设置入口');
  await wait(() => $('.settings-dialog[open] .orch-autonomous-card'), '未打开「多 Agent 编排」里的自主协同卡片');
  check($('.modal-tab.active').textContent.includes('多 Agent 编排'), '应定位到多 Agent 编排 Tab');
  check(/自动使用全部已就绪引擎，当前 \d+ 个可用/u.test(text(poolSummary)), '引擎池说明缺失：' + text(poolSummary));
  check(!$('.orch-autonomous-pool'), '自动策略下不应显示手动列表');
  await tap(byText('.orch-autonomous-policy button', '手动选择引擎'), '手动选择引擎');
  await wait(() => $('.orch-autonomous-pool'), '手动策略下未显示引擎列表');
  check(text('.orch-autonomous-pool').includes('未选择任何引擎，自主协同将自动降级为单 Agent'), '空选时应明确提示降级');
  const box = $('.orch-autonomous-harness input');
  check(Boolean(box) && !box.disabled, '空列表时引擎应可勾选');
  await tap(box, '引擎复选框');
  await wait(() => !$('.orch-autonomous-empty'), '勾选后空选提示应消失');
  // 就绪与否取决于本机引擎状态，这里只断言说明随勾选更新并如实报告就绪数量。
  check(/(手动选择|已选) 1 个引擎/u.test(text(poolSummary)), '勾选后说明应更新：' + text(poolSummary));
  await tap($('.orch-autonomous-harness.checked input'), '引擎复选框');
  await wait(() => $('.orch-autonomous-empty'), '全部取消后应回到空选提示');
  await tap(byText('.orch-autonomous-policy button', '自动使用全部已就绪引擎'), '自动使用全部已就绪引擎');
  await wait(() => !$('.orch-autonomous-pool'), '切回自动策略后应隐藏手动列表');
  await tap(byText('[aria-label="最大并发数"] button', '2'), '并发 2');
  await tap($('[data-testid="autonomous-mode-parallel"]'), '优先并行');
  await tap(byText('.orch-save-bar button', '保存编排规则'), '保存');
  await wait(() => text('.orch-save-bar').includes('已与本地配置库同步'), '保存未完成');
  await tap($('[aria-label="关闭设置"]'), '关闭设置');
  await wait(() => !$('.settings-dialog'), '设置未关闭');
  // 会话记住的选择优先于刚修改的默认值。
  check(text('.composer-collab-trigger').includes('单 Agent'), '会话记忆应优先于设置默认');
  return '输入框三态开关与设置卡片检查通过';
}

async function checkRememberedMode(h) {
  const { $, wait } = h;
  await wait(() => $('.composer-collab-trigger') && $('[data-testid="agent-tasks-group"]'), '重新加载后未进入工作台');
  // 重新加载后按会话记忆恢复上次选择，而不是落到新的默认值。
  if (!$('.composer-collab-trigger').textContent.includes('单 Agent')) {
    throw new Error('重新加载后应恢复会话记住的模式：' + $('.composer-collab-trigger').textContent);
  }
  localStorage.removeItem('creaone.collaborationMode.v1');
  return '会话记忆在重新加载后恢复检查通过';
}

async function checkGroupCard(h) {
  const { $, $$, wait, check, byText, tap, ready } = h;
  await wait(ready, '重新加载后未进入工作台');
  check($('.composer-collab-trigger').textContent.includes('并行') && $('.composer-collab-trigger').classList.contains('tone-parallel'),
    '没有会话记忆时应使用新的默认模式：' + $('.composer-collab-trigger').textContent);
  check($('[data-testid="agent-tasks-summarize"]'), '重新加载后汇总入口应仍在（来自持久化的 turn_completed）');

  // 第二层：展开分组后的紧凑单行；已结束的任务没有快捷停止。
  await tap($('.agent-tasks-header'), '分组头');
  await wait(() => $$('.agent-task-row').length === 2, '分组未展开');
  const row = $$('.agent-task-row').find(el => el.textContent.includes('后端路由'));
  check(Boolean(row) && !row.querySelector('.agent-task-stop'), '已结束的任务不应显示快捷停止');
  check(row.textContent.includes('已阻断采纳合并'), '行内应提示越界改动');

  // 第三层：单行详情的四个子标签。
  await tap(row.querySelector('.agent-task-toggle'), '任务行');
  await wait(() => row.querySelector('.agent-task-tabs'), '单行详情未展开');
  check($$('.agent-task-tab').length === 4, '应有日志 / Token 与工作区 / 审批记录 / 文件差异四个子标签');
  await tap(byText('.agent-task-tab', 'Token 与工作区'), 'Token 与工作区');
  await wait(() => row.querySelector('[data-testid="agent-task-out-of-scope"]'), 'Token 与工作区未列出越界文件');
  check(row.querySelector('[data-testid="agent-task-out-of-scope"]').textContent.includes('src/a.ts'), '越界文件清单不符');
  check(/输入 1,?200 · 输出 300 · 4 次调用/u.test(row.querySelector('[data-testid="agent-task-usage"]').textContent), '用量摘要不符');
  check(row.textContent.includes('creaone/wt/oos') && row.textContent.includes('src/b.ts'), '应展示 Worktree 分支与声明范围');
  await tap(byText('.agent-task-tab', '文件差异'), '文件差异');
  await wait(() => row.querySelector('.agent-task-diff.is-out-of-scope'), '越界文件未标记');
  check(row.textContent.includes('已禁用直接采纳'), '文件差异应说明已禁用直接采纳');
  await tap(byText('.agent-task-tab', '审批记录'), '审批记录');
  await wait(() => row.textContent.includes('暂无审批记录'), '审批记录子标签未切换');

  await tap($('.agent-tasks-header'), '分组头');
  await wait(() => !$('.agent-tasks-list'), '分组未折叠');
  check($('[data-testid="agent-tasks-summarize"]'), '折叠后汇总入口仍应可用');
  return '三层分组卡片检查通过';
}

/**
 * 后台 Worker 运行时的「停止全部」：真实运行时里主 Agent 派单后提前退出，页面显示提示栏与按钮；
 * 点击后经整轮停止接口取消 Worker、提示栏消失，排队消息保留且队列暂停。
 */
async function checkStopAll(h) {
  const { $, wait, check, text, tap } = h;
  const banner = '[data-testid="background-workers"]';
  const stop = '[data-testid="background-workers-stop"]';
  await wait(() => $(banner) && $(stop), () => '后台 Worker 运行中未显示提示栏与「停止全部」');
  check(text(banner).includes('1 个子 Agent 仍在后台运行'), '后台运行提示文案不符：' + text(banner));
  check(text(stop).includes('停止全部'), '按钮文案不符：' + text(stop));
  // 单独停止入口保留：需要关注的分组默认展开，任务行上仍有快捷停止。
  check(Boolean($('.agent-task-stop')), '任务卡片上的单独停止入口应保留');
  await tap($(stop), '停止全部');
  await wait(() => document.body.innerText.includes('正在停止全部后台子 Agent'), () => '点击后未提示正在停止：' + document.body.innerText.slice(-400));
  await wait(() => !$(banner), () => '后台 Worker 全部取消后提示栏应消失');
  check(!$('.agent-task-stop'), '全部取消后不再有快捷停止入口');
  return '后台运行提示栏的「停止全部」检查通过';
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

/**
 * 烟测里的运行时不接系统钥匙串：只为假模型保存占位密钥，沿用测试用的显式前缀可逆封装，
 * 既满足桌面宿主必须提供钥匙串的约束，也不会弹出系统钥匙串授权。
 */
function smokeKeychain() {
  return {
    encrypt: value => 'test:v1:' + Buffer.from(value).toString('base64'),
    decrypt: ciphertext => {
      if (!ciphertext.startsWith('test:v1:')) throw new Error('不支持的密钥存储格式');
      return Buffer.from(ciphertext.slice('test:v1:'.length), 'base64').toString('utf8');
    },
  };
}

let runtime, win, fakeModel;
void app.whenReady().then(async () => {
  const sessionId = seed();
  runtime = await startRuntime({ host: smokeKeychain(), home, externalHarnesses: [], islandBridgePath: null });
  ipcMain.handle('creaone:runtime', () => runtime.config);
  ipcMain.handle('creaone:window-theme', () => undefined);
  ipcMain.handle('creaone:update-state', () => null);
  ipcMain.handle('creaone:platform', () => ({ platform: process.platform, version: app.getVersion() }));
  ipcMain.handle('creaone:update-workbench-ready', () => false);
  for (const key of ['approval-notifications', 'task-notifications', 'notification-status']) {
    ipcMain.handle('creaone:' + key, () => ({ enabled: false }));
  }
  win = new BrowserWindow({ show: false, width: 1280, height: 800, webPreferences: {
    preload: resolve('electron/dist/electron/preload.cjs'), backgroundThrottling: false, contextIsolation: true, sandbox: true,
  } });
  // 页面内没有模块作用域：把工具函数一并注入，再执行各项检查。
  const run = async fn => {
    const outcome = await win.webContents.executeJavaScript(
      '(async () => { try { return { ok: true, value: await (' + fn.toString() + ')((' + helpers.toString() + ')()) }; } ' +
      'catch (error) { return { ok: false, error: String(error && error.stack || error) }; } })()');
    if (!outcome.ok) throw new Error(outcome.error);
    return outcome.value;
  };
  await win.loadFile(resolve('renderer/dist/index.html'));
  console.log(await run(checkComposerAndSettings));
  // 保存后的配置以数据库为准：默认模式、并发上限与引擎策略都已落库。
  const db = new Store(home, true);
  try {
    assert.deepEqual(db.orchestrationProfile().autonomous, {
      defaultMode: 'parallel', harnessPolicy: 'auto_all', enabledHarnesses: [], maxConcurrency: 2, preferWorktreeForWrites: true
    });
  } finally {
    db.close();
  }
  await win.loadFile(resolve('renderer/dist/index.html'));
  console.log(await run(checkRememberedMode));
  await win.loadFile(resolve('renderer/dist/index.html'));
  console.log(await run(checkGroupCard));

  // 真实运行时：主 Agent 派出一个内置 Worker 后提前退出，Worker 由假模型扣住不结束。
  fakeModel = await startFakeModel({
    respond: async ({ body, write }) => {
      if (body.messages[0]?.role === 'system' && body.messages[0].content.includes('你是独立 Worker')) return 'hold';
      if (body.messages.some(message => message.role === 'tool')) write({ content: '已派出后台调研。' }, 'stop');
      else writeToolCalls(write, ['orchestrator_dispatch_task', {
        workerHarness: 'creaone-native', role: '后台调研', taskPrompt: '总结项目现状',
      }]);
      return true;
    },
  });
  const { baseUrl, token } = runtime.config;
  const api = async (path, method = 'GET', body) => {
    const response = await fetch(baseUrl + path, {
      method, headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify(body), signal: AbortSignal.timeout(15_000),
    });
    const result = await response.json();
    assert.equal(result.code, 0, JSON.stringify(result));
    return result.data;
  };
  const route = '/sessions/' + sessionId;
  await api('/models', 'POST', {
    apiType: 'openai-compatible', baseUrl: fakeModel.baseUrl, apiKey: 'smoke-secret',
    name: '界面冒烟模型', models: ['primary'], isDefault: true,
  });
  await api(route + '/messages', 'POST', { content: '后台调研后汇报' });
  let background;
  for (let i = 0; i < 400 && background?.status !== 'running'; i++) {
    background = (await api(route + '/tasks')).find(task => task.role === '后台调研');
    if (background?.status !== 'running') await sleep(25);
  }
  assert.ok(background, '后台 Worker 任务未派发');
  assert.equal(background.status, 'running', '后台 Worker 应在主 Agent 退出后继续运行');
  // 主 Agent 已提前退出：此时排队的消息要等后台 Worker 全部落定才会发送。
  for (let i = 0; i < 400; i++) {
    const ended = (await api(route + '/events')).some(event => event.type === 'turn_completed'
      && event.payload.turnId === background.parentTurnId);
    if (ended) break;
    await sleep(25);
  }
  await api(route + '/queue', 'POST', { content: '排队等后台 Worker 结束' });
  await win.loadFile(resolve('renderer/dist/index.html'));
  console.log(await run(checkStopAll));
  // 以服务端记录为准：Worker 落定为已取消，排队消息保留且队列暂停。
  const cancelled = (await api(route + '/tasks')).find(task => task.id === background.id);
  assert.equal(cancelled.status, 'cancelled');
  const queue = await api(route + '/queue');
  assert.equal(queue.items.length, 1, '排队消息应保留');
  assert.equal(queue.paused, '后台子 Agent 已停止，请手动继续');
}).catch(error => {
  console.error(error);
  process.exitCode = 1;
}).finally(async () => {
  win?.destroy();
  await runtime?.close();
  await fakeModel?.close();
  rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  app.exit(process.exitCode ?? 0);
});
