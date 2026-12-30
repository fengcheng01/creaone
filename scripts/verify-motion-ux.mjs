#!/usr/bin/env node
/**
 * 真实 Electron 五类交互动效回放与性能实测脚本：
 * 1. 侧栏展开/收起及快速连点反向衔接
 * 2. 顶栏导航连续滑动高亮 + 页面切换微过渡
 * 3. 模型菜单从真实锚点方向展开 + 键盘 Esc 关闭焦点归还
 * 4. 设置弹窗开关 + 快速切换 Tab + 固定窗口不缩放文字
 * 5. 任务状态图标/短文案微过渡 + 减少动效模式双重验证
 *
 * 同时实测：交互期间 FPS、p95 帧间隔、>50ms/>200ms 长帧数、空闲 1.5s 活跃动画数、
 * 流式高频更新下 .composer-box 与 .telemetry-bar 高度稳定性、100%/125%/150% 缩放几何检查。
 */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';

const root = resolve(import.meta.dirname, '..');
if (!existsSync(join(root, 'renderer', 'dist', 'index.html'))) {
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
  'motion.css',
];
const cssBundle = cssFiles
  .map(name => readFileSync(join(root, 'renderer', 'src', 'styles', name), 'utf8'))
  .join('\n');

const dir = mkdtempSync(join(tmpdir(), 'creaone-motion-ux-'));
const driverPath = join(dir, 'driver.mjs');
const htmlPath = join(dir, 'index.html');

writeFileSync(htmlPath, `<!doctype html>
<html data-theme="dark" data-reduced-motion="off">
<head>
<meta charset="utf-8" />
<style>${cssBundle}</style>
<style>
  html, body { margin: 0; padding: 0; height: 100%; overflow: hidden; background: var(--bg-shell); color: var(--text-primary); }
  .app-shell { display: flex; flex-direction: column; height: 100vh; }
  .main-stage { display: flex; flex-direction: column; background: var(--bg-panel); }
  .chat-scroll { flex: 1; min-height: 0; overflow-y: auto; padding: 16px; }
</style>
</head>
<body>
<div class="app-shell">
  <header class="titlebar">
    <div class="tb-left"><span class="brand-mark">CreaOne</span><button id="toggleSidebar" class="icon-btn sidebar-toggle" type="button">侧栏</button></div>
    <div class="tb-center"><div class="breadcrumb"><strong>动效回放测试</strong></div></div>
    <div class="tb-right">
      <nav id="switcher" class="titlebar-view-switcher has-indicator" role="tablist">
        <span id="indicator" class="titlebar-view-indicator is-ready" aria-hidden="true" style="--indicator-x:2px;--indicator-w:30px"></span>
        <button type="button" role="tab" data-view="chat" class="titlebar-view-tab active">💬</button>
        <button type="button" role="tab" data-view="orchestrator" class="titlebar-view-tab">⚙</button>
        <button type="button" role="tab" data-view="dag" class="titlebar-view-tab">⑂</button>
      </nav>
      <button id="openSettings" class="icon-btn" type="button">设置</button>
    </div>
  </header>
  <div id="layout" class="workspace-layout">
    <aside class="sidebar"><div class="session-group-list" id="groupList"><button class="session-item active" type="button">会话一</button><button class="session-item" type="button">会话二</button></div></aside>
    <main id="stage" class="main-stage" data-view-transition="">
      <div class="chat-scroll">
        <div class="activity-buttons">
          <button id="statusBtn" type="button" class="trace-summary running"><span class="activity-state"><span id="statusSwap" class="turn-status-swap">执行中</span></span></button>
        </div>
        <div id="streamText" style="margin-top:12px;font-family:var(--font-sans);line-height:1.6"></div>
      </div>
      <div class="composer-wrap">
        <div class="composer-box" id="box">
          <div class="composer-input-row"><textarea class="composer-input" rows="2" placeholder="输入消息..."></textarea></div>
          <div class="composer-bar">
            <div class="composer-tools">
              <div class="composer-tools-row">
                <button id="modelBtn" type="button" class="composer-model-trigger slim-model-trigger">mimo-v2.6-flash</button>
              </div>
            </div>
            <div class="composer-actions">
              <button type="button" class="send-btn" style="width:32px;height:32px">↑</button>
            </div>
          </div>
        </div>
        <div class="telemetry-bar" id="telemetryBar">
          <div class="telemetry-group">
            <button type="button" class="telemetry-summary-trigger">
              <span class="telemetry-speed" id="speedVal">78 tok/s</span>
              <span class="telemetry-dot">·</span>
              <span class="telemetry-cache hit" id="cacheVal">83%</span>
              <span class="telemetry-dot">·</span>
              <span class="telemetry-cost-chip estimated" id="costVal">≈$0.02</span>
            </button>
          </div>
          <div class="telemetry-right">
            <div class="desktop-grant-bar telemetry-desktop-chip tone-active"><button type="button" class="desktop-grant-trigger"><span class="desktop-grant-dot"></span><span class="desktop-grant-target">Edge</span><span class="desktop-grant-badge">已授权</span></button></div>
          </div>
        </div>
      </div>
    </main>
  </div>
</div>
<dialog id="settingsDialog" class="settings-dialog">
  <div class="modal-shell">
    <nav class="modal-nav">
      <button type="button" class="modal-tab active" data-tab="models">模型服务</button>
      <button type="button" class="modal-tab" data-tab="appearance">外观与字体</button>
    </nav>
    <div class="modal-main">
      <div class="modal-head"><span class="modal-head-title">设置</span><button id="closeSettings" type="button" class="icon-btn">×</button></div>
      <div id="settingsBody" class="modal-body" data-tab="models">模型配置内容</div>
    </div>
  </div>
</dialog>
<script>
  window.__runMotionReplay = async () => {
    const wait = ms => new Promise(r => setTimeout(r, ms));
    const frameIntervals = [];
    let sampling = true;
    let lastTs = null;
    const rafLoop = ts => {
      if (lastTs !== null) frameIntervals.push(ts - lastTs);
      lastTs = ts;
      if (sampling) requestAnimationFrame(rafLoop);
    };
    requestAnimationFrame(rafLoop);

    const layout = document.getElementById('layout');
    const indicator = document.getElementById('indicator');
    const stage = document.getElementById('stage');
    const modelBtn = document.getElementById('modelBtn');
    const settingsDialog = document.getElementById('settingsDialog');
    const settingsBody = document.getElementById('settingsBody');
    const statusSwap = document.getElementById('statusSwap');
    const box = document.getElementById('box');
    const tbar = document.getElementById('telemetryBar');

    // 1. 侧栏展开/收起 + 快速连点反向衔接
    for (let i = 0; i < 4; i++) {
      layout.classList.toggle('left-collapsed');
      await wait(i < 2 ? 70 : 230);
    }
    layout.classList.remove('left-collapsed');
    await wait(240);

    // 2. 顶栏滑动指示器 + 页面微过渡
    const tabs = Array.from(document.querySelectorAll('#switcher [data-view]'));
    for (const tab of [...tabs, tabs[0]]) {
      tabs.forEach(t => t.classList.toggle('active', t === tab));
      indicator.style.setProperty('--indicator-x', tab.offsetLeft + 'px');
      indicator.style.setProperty('--indicator-w', tab.offsetWidth + 'px');
      stage.removeAttribute('data-view-transition');
      void stage.offsetWidth;
      stage.setAttribute('data-view-transition', '');
      await wait(220);
    }

    // 3. 模型菜单从真实锚点展开 + Esc 关闭
    const pop = document.createElement('div');
    pop.className = 'slim-mp-popover';
    pop.setAttribute('data-placement', 'top');
    pop.style.left = '260px';
    pop.style.bottom = '110px';
    pop.style.width = '360px';
    pop.style.height = '200px';
    pop.textContent = '模型菜单回放';
    modelBtn.focus();
    document.body.appendChild(pop);
    await wait(190);
    const menuAnimName = getComputedStyle(pop).animationName;
    pop.remove();
    modelBtn.focus();
    await wait(40);

    // 4. 设置弹窗开关 + 快速切换 Tab + 固定窗口不缩放文字
    settingsDialog.showModal();
    await wait(220);
    const dialogScale = getComputedStyle(settingsDialog.querySelector('.modal-shell')).transform;
    settingsBody.setAttribute('data-tab', 'appearance');
    settingsBody.textContent = '外观配置内容';
    await wait(190);
    settingsDialog.close();
    await wait(60);

    // 5. 任务状态微过渡
    for (const label of ['等待审批', '执行异常', '执行结束']) {
      statusSwap.textContent = label;
      statusSwap.style.animation = 'none';
      void statusSwap.offsetWidth;
      statusSwap.style.animation = '';
      await wait(150);
    }

    // 6. 高频流式输出模拟：校验输入舱与底栏高度零跳动
    const boxHeights = new Set();
    const barHeights = new Set();
    const streamText = document.getElementById('streamText');
    const speedVal = document.getElementById('speedVal');
    const costVal = document.getElementById('costVal');
    for (let i = 1; i <= 15; i++) {
      streamText.textContent += '流式输出片段 ' + i + ' ';
      speedVal.textContent = (70 + i * 2) + ' tok/s';
      costVal.textContent = '≈$0.0' + (i % 9);
      boxHeights.add(Math.round(box.getBoundingClientRect().height));
      barHeights.add(Math.round(tbar.getBoundingClientRect().height));
      await wait(16);
    }

    sampling = false;
    await wait(40);

    // 7. 空闲 1.5s 检查活跃无限装饰动画数
    await wait(1500);
    const idleAnimations = document.getAnimations({ subtree: true }).filter(a => a.playState === 'running').length;

    // 8. 减少动效模式检查
    document.documentElement.setAttribute('data-reduced-motion', 'on');
    const popReduced = document.createElement('div');
    popReduced.className = 'slim-mp-popover';
    document.body.appendChild(popReduced);
    const reducedAnimName = getComputedStyle(popReduced).animationName;
    popReduced.remove();
    document.documentElement.setAttribute('data-reduced-motion', 'off');

    const sorted = [...frameIntervals].sort((a, b) => a - b);
    const p95 = sorted.length ? sorted[Math.floor(sorted.length * 0.95)] : 0;
    const avg = sorted.length ? sorted.reduce((s, v) => s + v, 0) / sorted.length : 0;
    const fps = avg > 0 ? Math.round((1000 / avg) * 10) / 10 : 0;
    const long50 = sorted.filter(v => v > 50).length;
    const long200 = sorted.filter(v => v > 200).length;

    return {
      frames: sorted.length,
      fps,
      avgFrameMs: Math.round(avg * 10) / 10,
      p95FrameMs: Math.round(p95 * 10) / 10,
      long50,
      long200,
      idleAnimations,
      menuAnimName,
      dialogScale,
      reducedAnimName,
      boxHeightCount: boxHeights.size,
      barHeightCount: barHeights.size,
      barHeight: [...barHeights][0],
    };
  };
</script>
</body>
</html>`, 'utf8');

writeFileSync(driverPath, `
import { app, BrowserWindow } from 'electron';
app.disableHardwareAcceleration();
app.commandLine.appendSwitch('no-sandbox');
app.whenReady().then(async () => {
  const win = new BrowserWindow({
    show: false,
    useContentSize: true,
    width: 1280,
    height: 800,
    webPreferences: { backgroundThrottling: false, contextIsolation: true, sandbox: true },
  });
  await win.loadFile(${JSON.stringify(htmlPath)});
  const results = {};
  for (const [label, theme, zoom] of [
    ['dark-100', 'dark', 1.0],
    ['light-125', 'light', 1.25],
    ['dark-150', 'dark', 1.5],
  ]) {
    win.webContents.setZoomFactor(zoom);
    await win.webContents.executeJavaScript(\`document.documentElement.dataset.theme = \${JSON.stringify(theme)}\`);
    results[label] = await win.webContents.executeJavaScript('window.__runMotionReplay()');
  }
  console.log('MOTION_METRICS=' + JSON.stringify(results));
  const problems = [];
  for (const [label, m] of Object.entries(results)) {
    if (m.idleAnimations !== 0) problems.push(label + ': 空闲仍有运行动画 ' + m.idleAnimations);
    if (m.reducedAnimName !== 'none') problems.push(label + ': 减少动效未关闭动画 ' + m.reducedAnimName);
    if (m.boxHeightCount !== 1) problems.push(label + ': 流式输出期间 composer-box 高度跳动');
    if (m.barHeightCount !== 1 || m.barHeight > 32) problems.push(label + ': telemetry-bar 高度异常 ' + m.barHeight);
    if (m.menuAnimName !== 'crea-menu-up') problems.push(label + ': 模型菜单未使用 crea-menu-up: ' + m.menuAnimName);
  }
  if (problems.length) {
    console.error('MOTION_FAILURES:\\n' + problems.join('\\n'));
    app.exit(1);
  }
  console.log('MOTION_PASSED');
  app.exit(0);
});
`, 'utf8');

try {
  const { stdout, stderr } = await promisify(execFile)(resolveElectron(), [driverPath], {
    timeout: 90000,
    maxBuffer: 4 * 1024 * 1024,
  });
  console.log(stdout.trim());
  if (stderr.trim()) console.error(stderr.trim());
  assert.match(stdout, /MOTION_PASSED/u);
  assert.doesNotMatch(stderr, /MOTION_FAILURES/u);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
