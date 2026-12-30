#!/usr/bin/env node
/**
 * 真实 Electron 几何与可见性验证脚本：
 * 验证输入区（.composer-tools-row / .composer-actions）与底部状态栏（.telemetry-bar / .desktop-grant-bar / Portal 浮层）
 * 在多视口宽度、深浅主题、100%/125%/150% 缩放、长名称与多状态下的几何位置、重叠、遮挡、点击可用性与高度稳定性。
 */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, readFileSync, rmSync, writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';

const root = resolve(import.meta.dirname, '..');
const rendererDist = join(root, 'renderer', 'dist', 'index.html');
if (!existsSync(rendererDist)) {
  console.error('请先运行 npm --prefix renderer run build');
  process.exit(1);
}

function resolveElectron() {
  const pathTxt = join(root, 'node_modules', 'electron', 'path.txt');
  const rel = readFileSync(pathTxt, 'utf8').trim();
  return join(dirname(pathTxt), 'dist', rel);
}

const cssFiles = [
  'tokens.css',
  'lucian-uxui.css',
  'app.css',
  'navigation.css',
  'select.css',
  'prompt-polish.css',
  'workbench.css',
  'project-control.css',
  'workbench-slim.css',
];

const cssBundle = cssFiles
  .map(name => readFileSync(join(root, 'renderer', 'src', 'styles', name), 'utf8'))
  .join('\n');

const dir = mkdtempSync(join(tmpdir(), 'creaone-composer-geom-'));
const driverPath = join(dir, 'driver.mjs');
const htmlPath = join(dir, 'index.html');

writeFileSync(htmlPath, `<!doctype html>
<html data-theme="dark">
<head>
<meta charset="utf-8" />
<style>${cssBundle}</style>
<style>
  html, body { margin: 0; padding: 0; background: var(--bg-canvas); color: var(--text-primary); }
  .verify-host { display: flex; flex-direction: column; height: 100vh; justify-content: flex-end; padding: 12px; box-sizing: border-box; }
</style>
</head>
<body>
<div class="verify-host">
  <div class="composer-wrap" id="wrap">
    <div class="composer-box" id="box">
      <div class="composer-input-row">
        <textarea class="composer-input" placeholder="输入消息..." rows="2"></textarea>
      </div>
      <div class="composer-bar" id="bar">
        <div class="composer-tools">
          <div class="composer-tools-row" id="toolsRow">
            <div class="composer-plus-wrap">
              <button type="button" class="composer-attach-btn composer-plus-btn" id="btnPlus" style="width:28px;height:28px">+</button>
            </div>
            <div class="composer-model-wrap" style="display:inline-flex;align-items:center;gap:2px;min-width:0">
              <button type="button" class="composer-engine-chip" id="btnEngine"><span class="harness-dot"></span><span class="composer-engine-chip-text">CreaOne</span></button>
              <button type="button" class="composer-model-trigger slim-model-trigger" id="btnModel">
                <span class="model-trigger-name" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">mimo-v2.6-flash-very-long-model-name-for-narrow-test</span>
              </button>
            </div>
          </div>
        </div>
        <div class="composer-actions" id="actions">
          <div class="composer-perm-wrap">
            <button type="button" class="composer-perm-trigger mode-standard" id="btnPerm">标准</button>
          </div>
          <button type="button" class="send-btn" id="btnSend" style="width:32px;height:32px">↑</button>
        </div>
      </div>
    </div>
    <div class="telemetry-bar" id="telemetryBar">
      <div class="telemetry-group">
        <div class="telemetry-summary-anchor">
          <button type="button" class="telemetry-summary-trigger" id="btnCost">
            <span class="telemetry-speed">82 tok/s</span>
            <span class="telemetry-dot telemetry-cache-part">·</span>
            <span class="telemetry-cache telemetry-cache-part hit">83%</span>
            <span class="telemetry-dot">·</span>
            <span class="telemetry-cost-chip estimated">≈$0.02</span>
          </button>
        </div>
      </div>
      <div class="telemetry-right" id="telemetryRight">
        <div class="desktop-grant-bar telemetry-desktop-chip tone-running" id="desktopChip" role="status">
          <button type="button" class="desktop-grant-trigger" id="btnDesktop">
            <span class="desktop-grant-dot tone-running"></span>
            <span class="desktop-grant-target">Microsoft Edge · Example Domain Very Long Window Title For Truncation Test</span>
            <span class="desktop-grant-badge">执行中</span>
          </button>
          <button type="button" class="desktop-grant-stop" id="btnDesktopStop">停止</button>
        </div>
        <button type="button" class="message-find" id="btnFind" style="width:22px;height:22px;flex:none">⌕</button>
        <button type="button" class="telemetry-context-btn" id="btnCtx" style="flex:none"><span class="telemetry-ctx-bar"><i></i></span><span class="telemetry-ctx-label">12%</span></button>
      </div>
    </div>
  </div>
</div>
</body>
</html>`, 'utf8');

writeFileSync(driverPath, `
import { app, BrowserWindow } from 'electron';
app.disableHardwareAcceleration();
app.commandLine.appendSwitch('no-sandbox');
const htmlPath = ${JSON.stringify(htmlPath)};
app.whenReady().then(async () => {
  const win = new BrowserWindow({
    show: false,
    useContentSize: true,
    width: 1280,
    height: 800,
    webPreferences: { backgroundThrottling: false, contextIsolation: true, sandbox: true },
  });
  await win.loadFile(htmlPath);
  const failures = [];
  const checks = [];
  const viewports = [
    [480, 640],
    [640, 640],
    [760, 720],
    [900, 800],
    [1280, 800],
  ];
  for (const theme of ['dark', 'light']) {
    for (const zoom of [1.0, 1.25, 1.5]) {
      win.webContents.setZoomFactor(zoom);
      for (const [w, h] of viewports) {
        win.setContentSize(w, h);
        await new Promise(r => setTimeout(r, 60));
        const res = await win.webContents.executeJavaScript(\`(() => {
          document.documentElement.dataset.theme = \${JSON.stringify(theme)};
          const oldPop = document.getElementById('verifyPlusPopover');
          if (oldPop) oldPop.remove();
          const box = document.getElementById('box').getBoundingClientRect();
          const toolsRow = document.getElementById('toolsRow').getBoundingClientRect();
          const actions = document.getElementById('actions').getBoundingClientRect();
          const tbar = document.getElementById('telemetryBar').getBoundingClientRect();
          const chip = document.getElementById('desktopChip').getBoundingClientRect();
          const cost = document.getElementById('btnCost').getBoundingClientRect();
          const send = document.getElementById('btnSend').getBoundingClientRect();
          const ctx = document.getElementById('btnCtx').getBoundingClientRect();
          const perm = document.getElementById('btnPerm').getBoundingClientRect();
          const problems = [];
          const overlaps = (a, b) => a.left < b.right - 2 && a.right > b.left + 2 && a.top < b.bottom - 2 && a.bottom > b.top + 2;
          if (toolsRow.height > 32) problems.push('toolsRow 超过单行高度: ' + toolsRow.height);
          if (tbar.height > 32) problems.push('telemetryBar 超过固定 30px: ' + tbar.height);
          if (toolsRow.bottom > box.bottom + 1) problems.push('toolsRow 穿透 composer-box 底边');
          if (actions.bottom > box.bottom + 1) problems.push('actions 穿透 composer-box 底边');
          if (toolsRow.bottom > tbar.top + 1) problems.push('toolsRow 遮挡 telemetry-bar');
          if (overlaps(actions, toolsRow)) problems.push('actions 与 toolsRow 重叠');
          if (perm.height > 30.5) problems.push('perm 按钮高度异常: ' + perm.height);
          if (chip.bottom > tbar.bottom + 1 || chip.top < tbar.top - 1) problems.push('desktopChip 越出 telemetry-bar 纵向边界');
          if (overlaps(chip, cost) && cost.width > 0 && chip.width > 0) problems.push('desktopChip 与费用按钮重叠');
          if (document.getElementById('telemetryBar').scrollWidth > document.getElementById('telemetryBar').clientWidth + 2) {
            problems.push('telemetry-bar 存在横向溢出');
          }
          const checkClickable = (id) => {
            const el = document.getElementById(id);
            const r = el.getBoundingClientRect();
            if (r.width === 0 || r.height === 0) return;
            const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
            if (!hit || (!el.contains(hit) && hit !== el)) {
              problems.push(id + ' 被遮挡或不可点击');
            }
          };
          for (const id of ['btnPlus', 'btnPerm', 'btnSend', 'btnCost', 'btnDesktop', 'btnFind', 'btnCtx']) checkClickable(id);

          // 验证「+」Portal 浮层菜单（挂载 document.body、position: fixed）在所有视口×主题×缩放下零裁切且菜单项真实可命中。
          const plusBtn = document.getElementById('btnPlus').getBoundingClientRect();
          const pop = document.createElement('div');
          pop.id = 'verifyPlusPopover';
          pop.className = 'composer-plus-popover';
          pop.setAttribute('role', 'menu');
          pop.innerHTML = '<button type="button" role="menuitem" class="composer-plus-item" id="verifyPlusItem1"><span class="composer-plus-item-l">添加文件或截图</span></button><button type="button" role="menuitem" class="composer-plus-item" id="verifyPlusItem2"><span class="composer-plus-item-l">开启协同编排</span></button>';
          pop.style.left = Math.max(10, Math.min(plusBtn.left, window.innerWidth - 288)) + 'px';
          pop.style.top = Math.max(10, plusBtn.top - 10 - 96) + 'px';
          pop.style.maxHeight = Math.max(120, plusBtn.top - 20) + 'px';
          document.body.appendChild(pop);
          const popRect = pop.getBoundingClientRect();
          const item1 = document.getElementById('verifyPlusItem1');
          const item1Rect = item1.getBoundingClientRect();
          const toolsRowStyle = getComputedStyle(document.getElementById('toolsRow'));
          if (toolsRowStyle.overflow === 'hidden') problems.push('toolsRow 仍存在 overflow: hidden 会裁切子浮层');
          if (getComputedStyle(pop).position !== 'fixed') problems.push('composer-plus-popover 未使用 position: fixed');
          if (popRect.top < -1 || popRect.left < -1 || popRect.right > window.innerWidth + 1 || popRect.bottom > window.innerHeight + 1) {
            problems.push('composer-plus-popover 超出视口边界');
          }
          const hitItem1 = document.elementFromPoint(item1Rect.left + item1Rect.width / 2, item1Rect.top + item1Rect.height / 2);
          if (!hitItem1 || (!item1.contains(hitItem1) && hitItem1 !== item1)) {
            problems.push('composer-plus-popover 菜单项被裁切或不可点击');
          }
          pop.remove();

          return { problems, boxH: Math.round(box.height), tbarH: Math.round(tbar.height), toolsH: Math.round(toolsRow.height) };
        })()\`);
        checks.push({ theme, zoom, w, h, ...res });
        if (res.problems.length) {
          failures.push(\`\${theme} zoom=\${zoom} \${w}x\${h}: \${res.problems.join('; ')}\`);
        }
      }
    }
  }
  console.log('GEOM_CHECKS_COUNT=' + checks.length);
  if (failures.length) {
    console.error('GEOM_FAILURES:\\n' + failures.join('\\n'));
    app.exit(1);
  }
  console.log('GEOM_PASSED');
  app.exit(0);
});
`, 'utf8');

try {
  const { stdout, stderr } = await promisify(execFile)(resolveElectron(), [driverPath], {
    timeout: 60000,
    maxBuffer: 4 * 1024 * 1024,
  });
  console.log(stdout.trim());
  if (stderr.trim()) console.error(stderr.trim());
  assert.match(stdout, /GEOM_PASSED/u);
  assert.doesNotMatch(stderr, /GEOM_FAILURES/u);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
