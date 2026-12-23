import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { app, BrowserWindow, ipcMain } from 'electron';
import { createKeychain } from '../electron/dist/electron/keychain.js';
import { Store } from '../electron/dist/src/storage/db.js';
import { startRuntime } from '../electron/dist/src/runtime/server.js';
import { describeDeliverable, inspectDeliverable, serializeDeliverableError } from '../electron/dist/src/runtime/deliverables.js';

const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-file-refs-home-')));
const workspaceRoot = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-file-refs-work-')));
app.setPath('userData', home);
app.setPath('sessionData', home);
app.on('window-all-closed', () => {});

const copiedPaths = [];
const openedDirectories = [];
const revealedPaths = [];
const openWithPaths = [];

function seed() {
  mkdirSync(join(workspaceRoot, 'build', 'metalio', 'firmware'), { recursive: true });
  mkdirSync(join(workspaceRoot, 'docs'), { recursive: true });
  mkdirSync(join(workspaceRoot, 'one'), { recursive: true });
  mkdirSync(join(workspaceRoot, 'two'), { recursive: true });
  mkdirSync(join(workspaceRoot, 'build', 'ignored'), { recursive: true });
  writeFileSync(join(workspaceRoot, 'build', 'metalio', 'firmware', 'metalio_s31.bin'), Buffer.alloc(48 * 1024, 0x5a));
  writeFileSync(join(workspaceRoot, 'build', 'metalio', 'firmware', 'boot.elf'), 'ELF');
  writeFileSync(join(workspaceRoot, 'docs', 'report.txt'), '报告正文');
  writeFileSync(join(workspaceRoot, 'docs', 'guide.md'), '# 使用说明');
  writeFileSync(join(workspaceRoot, 'one', 'shared.txt'), 'one');
  writeFileSync(join(workspaceRoot, 'two', 'shared.txt'), 'two');
  writeFileSync(join(workspaceRoot, 'build', 'ignored', 'secret.bin'), 'secret');
  const db = new Store(home);
  try {
    const workspace = db.createWorkspace({ name: '文件引用回归', kind: 'coding', rootPath: workspaceRoot });
    const session = db.createSession({ workspaceId: workspace.id, title: '文件引用回归' });
    const turnId = 'file-refs-ui';
    db.append(session.id, 'user', 'user_message', { turnId, content: '查看产物' });
    db.append(session.id, 'system', 'turn_started', { turnId, scene: 'coding', harnessId: 'creaone-native', modelId: 'test' });
    db.append(session.id, 'assistant', 'assistant_message', {
      turnId,
      content: [
        '产物目录 build/metalio/firmware/，固件文件 `metalio_s31.bin` 与 boot.elf 已生成。',
        '',
        '| 文件 | 说明 |',
        '| --- | --- |',
        '| docs/report.txt | 报告 |',
        '| build/metalio/firmware/boot.elf | ELF |',
        '',
        '链接：[指南](docs/guide.md)，目录：[固件](build/metalio/firmware/)。',
        '冲突：one/shared.txt 与 two/shared.txt，短名 shared.txt。',
        '缺失：missing/ghost.bin。版本 v1.2.3，方法 Array.map，外链 https://example.com/a.zip。',
        '',
        '```text',
        'build/ignored/secret.bin',
        '```',
      ].join('\n'),
    });
    db.append(session.id, 'system', 'turn_completed', { turnId, finishReason: 'stop' });
    db.patchUpdateConfig({ autoCheckOnStartup: false });
  } finally {
    db.close();
  }
}

const checks = () => {
  const $ = selector => document.querySelector(selector);
  const $$ = selector => Array.from(document.querySelectorAll(selector));
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  const wait = async (check, message) => {
    for (let index = 0; index < 160; index++) {
      if (check()) return;
      await sleep(50);
    }
    throw new Error(message + '\n' + document.body.innerText.slice(0, 600));
  };
  const link = text => $$('.answer-prose .file-link').find(element => element.textContent.trim() === text);
  const openMenu = async element => {
    const rect = element.getBoundingClientRect();
    element.dispatchEvent(new MouseEvent('contextmenu', {
      bubbles: true, cancelable: true, button: 2, clientX: rect.left + 8, clientY: rect.top + 8,
    }));
    await wait(() => $('.file-menu'), '未打开文件菜单');
  };
  const menuLabels = () => $$('.file-menu button').map(button => button.textContent.trim());
  const menuAction = label => $$('.file-menu button').find(button => button.textContent.trim() === label);
  return { $, $$, sleep, wait, link, openMenu, menuLabels, menuAction };
};

const rendererChecks = async () => {
  const { $, $$, sleep, wait, link, openMenu, menuLabels, menuAction } = checks();
  const assert = {
    ok(value, message) { if (!value) throw new Error(message || '断言失败'); },
    includes(value, part, message) { if (!String(value).includes(part)) throw new Error(message || `缺少 ${part}: ${value}`); },
  };

  await wait(() => $('.session-item'), '会话列表未加载');
  const session = $$('.session-item').find(element => element.textContent.includes('文件引用回归'));
  assert.ok(session, '未找到回归会话');
  session.click();
  await wait(() => $('.answer-prose') && link('metalio_s31.bin'), '文件引用未渲染为可操作链接');

  assert.ok(link('build/metalio/firmware/'), '目录引用未渲染为链接');
  assert.ok(link('build/metalio/firmware/').classList.contains('is-directory'), '目录引用缺少文件夹样式');
  assert.ok(link('docs/report.txt'), '表格纯文本文件未渲染为链接');
  const markdownLink = $$('.answer-prose .file-link').find(element => element.textContent.trim() === '指南');
  assert.ok(markdownLink && markdownLink.title.startsWith('docs/guide.md'), 'Markdown 链接文件未渲染为链接');
  assert.ok(!link('secret.bin'), '围栏代码块不应生成文件链接');
  assert.ok(!link('v1.2.3') && !link('Array.map'), '版本号或代码符号被误识别');
  const answerText = $('.answer-prose').textContent;
  assert.includes(answerText, 'https://example.com/a.zip', '外链文本被移除');

  // 目录左键直接交给系统文件管理器，不打开右侧预览面板。
  link('build/metalio/firmware/').click();
  await wait(() => !$('.file-panel'), '目录左键不应打开右侧面板');

  // 目录右键菜单只提供打开目录与复制路径。
  await openMenu(link('build/metalio/firmware/'));
  const directoryMenu = menuLabels();
  assert.ok(directoryMenu.includes('打开目录') && directoryMenu.includes('复制完整路径'), '目录菜单项缺失: ' + directoryMenu);
  assert.ok(!directoryMenu.includes('使用其他应用打开…'), '目录不应提供其他应用打开');
  menuAction('打开目录').click();
  await sleep(120);

  // 文件左键打开右侧面板：二进制只展示元数据与操作按钮，不读取正文。
  link('metalio_s31.bin').click();
  await wait(() => $('.file-panel') && $('.file-heading')?.textContent.includes('metalio_s31.bin') && $('.file-meta'),
    '右侧未打开固件信息');
  assert.includes($('.file-meta').textContent, 'BIN 二进制文件', '右侧缺少文件类型');
  assert.includes($('.file-location').textContent, 'metalio_s31.bin', '右侧缺少完整路径');
  assert.ok(!$('.file-panel pre'), '二进制文件不应渲染文本预览');
  assert.ok(!$('.file-panel img') && !$('.file-panel video'), '二进制文件不应读取媒体内容');
  assert.includes($('.file-panel').textContent, '此类型不支持应用内预览', '二进制文件缺少说明');

  // 文件右键菜单包含四项操作，复制完整路径由宿主解析后写入。
  await openMenu(link('metalio_s31.bin'));
  const fileMenu = menuLabels();
  for (const label of ['在右侧打开', '使用其他应用打开…', '打开文件所在位置', '复制完整路径']) {
    assert.ok(fileMenu.includes(label), '文件菜单缺少: ' + label + ' / ' + fileMenu);
  }
  menuAction('复制完整路径').click();
  await sleep(120);

  // 裸文件名按同轮目录上下文解析，ELF 也被识别但只展示元数据。
  link('boot.elf').click();
  await wait(() => $('.file-heading')?.textContent.includes('boot.elf') && $('.file-location')?.textContent.includes('boot.elf'),
    '裸文件名未绑定到同轮目录');
  assert.includes($('.file-meta').textContent, 'ELF 固件', 'ELF 类型未展示');
  assert.includes($('.file-location').textContent, 'build/metalio/firmware/boot.elf', '裸文件名解析路径不一致');

  // 同一回复出现多个同名完整路径时展示候选，不猜测。
  link('shared.txt').click();
  await wait(() => $('.file-candidates')?.querySelectorAll('button').length === 2, '同名冲突未展示候选');
  const candidates = $$('.file-candidates button').map(button => button.textContent.trim());
  assert.ok(candidates.some(item => item.endsWith('one/shared.txt')) && candidates.some(item => item.endsWith('two/shared.txt')),
    '候选列表不正确: ' + candidates);

  // 明确缺失的路径提示不存在。
  link('missing/ghost.bin').click();
  await wait(() => $('.file-panel')?.textContent.includes('已确认的目标不存在或已移动'), '缺失路径未提示不存在');
};

const waitMain = async (check, message) => {
  for (let index = 0; index < 160; index++) {
    if (check()) return;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw new Error(message);
};

let runtime;
let win;
void app.whenReady().then(async () => {
  seed();
  runtime = await startRuntime({ host: createKeychain(), home, externalHarnesses: [], islandBridgePath: null });
  ipcMain.handle('creaone:runtime', () => runtime.config);
  ipcMain.handle('creaone:window-theme', () => undefined);
  for (const key of ['workbench-window-state', 'update-check-result', 'update-rollback']) {
    ipcMain.handle('creaone:' + key, () => null);
  }
  ipcMain.handle('creaone:update-state', () => null);
  ipcMain.handle('creaone:platform', () => ({ platform: process.platform, version: app.getVersion() }));
  ipcMain.handle('creaone:update-workbench-ready', () => false);
  for (const key of ['approval-notifications', 'task-notifications', 'notification-status']) {
    ipcMain.handle('creaone:' + key, () => ({ enabled: false }));
  }
  ipcMain.handle('creaone:copy-text', (_event, text) => { copiedPaths.push(String(text)); return true; });
  ipcMain.handle('creaone:deliverable', async (_event, sessionId, path, action, sheet, context) => {
    try {
      const file = await runtime.deliverable(sessionId, path, context);
      if (action === 'inspect') return { ok: true, info: describeDeliverable(file) };
      if (action === 'preview') return { ok: true, info: await inspectDeliverable(file, sheet) };
      if (action === 'copyPath') { copiedPaths.push(file.target); return { ok: true }; }
      if (action === 'openDirectory') { openedDirectories.push(file.target); return { ok: true }; }
      if (action === 'reveal') { revealedPaths.push(file.target); return { ok: true }; }
      if (action === 'openWith') { openWithPaths.push(file.target); return { ok: true }; }
      return { ok: false, reason: 'read_failed', message: '未知的文件操作' };
    } catch (error) {
      return serializeDeliverableError(error);
    }
  });
  win = new BrowserWindow({ show: false, width: 1180, height: 780, useContentSize: true, webPreferences: {
    preload: resolve('electron/dist/electron/preload.cjs'), backgroundThrottling: false, contextIsolation: true, sandbox: true,
  } });
  await win.loadFile(resolve('renderer/dist/index.html'));
  const result = await win.webContents.executeJavaScript(
    '(() => { const checks = ' + checks.toString() + '; const run = ' + rendererChecks.toString() + ';' +
    ' return (async () => { try { await run(); return null; } catch (error) { return { error: error?.message || String(error), stack: error?.stack || "" }; } })(); })()',
  );
  if (result?.error) throw new Error(result.error + '\n' + result.stack);
  await waitMain(() => openedDirectories.length >= 1, '目录左键或菜单未触发系统文件管理器动作');
  await waitMain(() => copiedPaths.includes(join(workspaceRoot, 'build', 'metalio', 'firmware', 'metalio_s31.bin')), '复制完整路径未传递真实绝对路径');
  assert.equal(openedDirectories[0], join(workspaceRoot, 'build', 'metalio', 'firmware'));
  assert.equal(copiedPaths.at(-1), join(workspaceRoot, 'build', 'metalio', 'firmware', 'metalio_s31.bin'));
  assert.equal(revealedPaths.length, 0);
  assert.equal(openWithPaths.length, 0);
  console.log('真实 Electron 文件引用识别、目录打开、文件预览、右键菜单、复制路径、同名选择与缺失提示检查通过');
}).catch(error => {
  console.error(error);
  process.exitCode = 1;
}).finally(async () => {
  win?.destroy();
  await runtime?.close();
  rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  rmSync(workspaceRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  app.exit(process.exitCode ?? 0);
});
