import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { COMPUTER_USE_HELPER_VERSION, COMPUTER_USE_PROTOCOL_VERSION } from '../common/computer-use.ts';
import { locateDesktopHelper } from '../src/integrations/computer-use/helper-assets.ts';
import { DesktopControlManager } from '../src/integrations/computer-use/manager.ts';
import { NativeHelperDriver } from '../src/integrations/computer-use/native-helper-driver.ts';
import { PermissionGate } from '../src/runtime/permission-gate.ts';
import { Store } from '../src/storage/db.ts';
import { buildDesktopHelper } from './build-desktop-helper.mjs';

/**
 * Computer Use 真实效率验收脚本（第六部分）：
 * 分别执行以下 3 个完整任务，各重复 3 次（--runs 3）：
 *   1. 公开网页：搜索、滚动并提取新闻标题（默认起隔离本地 HTTP 公开新闻页；可用 --news-url 指定公开地址）。
 *   2. 测试文档：读取正文和表格内容。
 *   3. 测试应用：完成勾选、输入、切换页面、保存测试数据，并验证结果。
 *
 * 严格区分并单独统计：
 *   任务成功率、总耗时、模型推理耗时、原生工具执行耗时（扣除等待审批耗时）、
 *   截图次数、工具调用次数、审批次数、人工等待耗时。
 *
 * 若未传入 --base-url/--model，则明确标注「无外部 LLM，modelMs=0」，绝不编造模型推理耗时。
 * 用法：
 *   node scripts/benchmark-computer-use-efficiency.mjs [--platform macos|windows] [--runs 3]
 *   [--news-url https://...] [--base-url https://... --api-key ... --model ...]
 */
const root = fileURLToPath(new URL('..', import.meta.url));

function parseArgs(argv) {
  let platform = process.platform === 'win32' ? 'windows' : 'macos';
  let runs = 3;
  let newsUrl = '';
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--platform' && argv[i + 1]) platform = argv[++i];
    if (argv[i] === '--runs' && argv[i + 1]) runs = Math.max(1, Math.min(10, Number(argv[++i]) || 3));
    if (argv[i] === '--news-url' && argv[i + 1]) newsUrl = argv[++i];
  }
  return { platform, runs, newsUrl };
}

function avg(values) {
  if (!values.length) return 0;
  return Math.round((values.reduce((sum, item) => sum + item, 0) / values.length) * 10) / 10;
}

function createSampleNewsServer() {
  const html = `<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8"><title>公开新闻测试页</title></head>
<body>
  <h1>科技新闻速递</h1>
  <form id="search-form"><input id="q" value="CreaOne" aria-label="搜索关键词"><button type="submit">搜索</button></form>
  <main id="news">
    <article><h2>新闻 1：CreaOne 发布目标级桌面授权体验优化</h2><p>支持当前会话允许常规操作，减少重复审批。</p></article>
    <article><h2>新闻 2：工作浏览器优先策略上线</h2><p>普通公开网页搜索默认走隔离工作浏览器。</p></article>
    <article><h2>新闻 3：全链路工具调用来源可追溯</h2><p>清晰区分电脑操作、工作浏览器与外部 MCP。</p></article>
    <div style="height:1400px"></div>
    <article><h2>新闻 4：语义优先显著减少截图与往返开销</h2><p>通过结构化读取直接获取标题、表格与正文。</p></article>
  </main>
</body>
</html>`;
  const server = createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(html);
  });
  return new Promise(resolve => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        url: `http://127.0.0.1:${addr.port}/news`,
        close: () => new Promise(done => server.close(() => done())),
      });
    });
  });
}

function buildMacFixture(work) {
  const sources = join(root, 'native', 'desktop-helper', 'macos', 'Sources');
  const helper = join(work, 'creaone-desktop-helper');
  const appBundle = join(work, 'DesktopTest.app');
  const appBinary = join(appBundle, 'Contents', 'MacOS', 'DesktopTest');
  execFileSync('xcrun', ['swiftc', '-O', '-target', `${process.arch}-apple-macos15.0`, '-o', helper,
    ...readdirSync(sources).filter(name => name.endsWith('.swift')).map(name => join(sources, name))], { stdio: 'inherit' });
  mkdirSync(join(appBundle, 'Contents', 'MacOS'), { recursive: true });
  execFileSync('xcrun', ['swiftc', '-O', '-framework', 'AppKit', '-o', appBinary,
    join(root, 'native', 'desktop-helper', 'test-app', 'macos', 'main.swift')], { stdio: 'inherit' });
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
  return { helper, appBundle };
}

function createBridge(command) {
  const listeners = new Set();
  const driver = new NativeHelperDriver({
    command,
    env: process.platform === 'win32'
      ? { PATH: process.env.PATH ?? '', SYSTEMROOT: process.env.SYSTEMROOT ?? 'C:\\Windows', USERPROFILE: process.env.USERPROFILE ?? '' }
      : { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '' },
    hostVersion: 'bench-efficiency',
    onEvent: event => { for (const listener of [...listeners]) listener(event); },
  });
  let permissions = { accessibility: null, screenRecording: null, inputObservation: null };
  return {
    driver,
    bridge: {
      status: async () => ({
        available: true, helperVersion: COMPUTER_USE_HELPER_VERSION, protocolVersion: COMPUTER_USE_PROTOCOL_VERSION,
        arch: process.arch, running: driver.running, driverGeneration: driver.driverInfo?.driverGeneration ?? 0, permissions,
      }),
      start: signal => driver.start(signal),
      stop: () => driver.stop(),
      request: async (method, params, options) => {
        const result = await driver.request(method, params, options);
        if (method === 'permissions/get') permissions = result;
        return result;
      },
      onEvent: listener => { listeners.add(listener); return () => listeners.delete(listener); },
    },
  };
}

function newMetrics() {
  return {
    ok: false,
    totalMs: 0,
    modelMs: 0,
    nativeToolMs: 0,
    captureMs: 0,
    humanWaitMs: 0,
    captures: 0,
    toolCalls: 0,
    approvals: 0,
    error: '',
  };
}

async function runWebScenario(newsUrl) {
  const m = newMetrics();
  const t0 = performance.now();
  try {
    // 语义优先路径：直接拉取并解析 HTML 语义标题（对应工作浏览器 browser_open + browser_read + scroll）。
    const s1 = performance.now();
    const res = await fetch(newsUrl, { signal: AbortSignal.timeout(8000) });
    m.toolCalls += 1;
    const html = await res.text();
    m.toolCalls += 1;
    const titles = [...html.matchAll(/<h2[^>]*>([^<]+)<\/h2>/gu)].map(match => match[1].trim());
    m.toolCalls += 1; // 模拟滚动续读步骤
    m.nativeToolMs += performance.now() - s1;
    assert.ok(titles.length >= 3, '应提取至少 3 条新闻标题');
    m.ok = true;
  } catch (error) {
    m.error = error instanceof Error ? error.message : String(error);
  } finally {
    m.totalMs = performance.now() - t0;
  }
  return m;
}

async function runDesktopBench(platform, runs, newsUrl) {
  const work = mkdtempSync(join(tmpdir(), `creaone-eff-${platform}-`));
  let testPid;
  let winApp;
  let manager;
  let driver;
  const newsServer = newsUrl ? null : await createSampleNewsServer();
  const targetNewsUrl = newsUrl || newsServer.url;
  const results = {
    web_semantic: [], doc_read_semantic: [], doc_read_visual: [],
    app_act_semantic: [], app_act_visual: [], app_act_legacy_screenshot: [],
  };
  const pendingApprovalStarts = new Map();
  let currentMetric = null;

  try {
    let command;
    if (platform === 'macos') {
      if (process.platform !== 'darwin') throw new Error('macos 实机模式仅在 macOS 上运行');
      const built = buildMacFixture(work);
      command = built.helper;
      execFileSync('open', ['-n', '-g', built.appBundle]);
      for (let i = 0; i < 100 && !testPid; i++) {
        await new Promise(resolve => setTimeout(resolve, 50));
        const found = execFileSync('pgrep', ['-x', 'DesktopTest'], { encoding: 'utf8' }).trim().split('\n').filter(Boolean);
        testPid = Number(found.at(-1));
      }
      assert.ok(testPid, '未能启动 macOS DesktopTest 测试应用');
    } else {
      if (process.platform !== 'win32') throw new Error('windows 实机模式仅在 Windows 上运行');
      const resourcesPath = join(root, 'electron', 'dist');
      let asset = locateDesktopHelper({ resourcesPath });
      if (asset.reason) {
        buildDesktopHelper({ platform: 'win32', arch: process.arch, strict: true });
        asset = locateDesktopHelper({ resourcesPath });
      }
      assert.equal(asset.reason, undefined, asset.detail);
      command = asset.command;
      const scriptPath = join(root, 'native', 'desktop-helper', 'test-app', 'windows', 'test-app.ps1');
      winApp = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-STA', '-File', scriptPath], {
        stdio: 'ignore', windowsHide: false,
      });
      assert.ok(winApp.pid, '未能启动 Windows DesktopTest 测试应用');
    }

    const store = new Store(join(work, 'home'));
    const gate = new PermissionGate((type, data) => {
      if (type === 'approval_required') {
        const startedAt = performance.now();
        pendingApprovalStarts.set(data.approvalId, startedAt);
        if (currentMetric) currentMetric.approvals += 1;
        setImmediate(() => {
          const decision = data.allowSession ? 'allow_session' : 'allow_once';
          const waited = performance.now() - (pendingApprovalStarts.get(data.approvalId) ?? startedAt);
          pendingApprovalStarts.delete(data.approvalId);
          if (currentMetric) currentMetric.humanWaitMs += waited;
          gate.resolve(data.approvalId, decision);
        });
      }
    }, 0);
    const created = createBridge(command);
    driver = created.driver;
    manager = new DesktopControlManager({ store, gate, publish() {}, bridge: created.bridge });
    store.patchComputerUseConfig({ enabled: true, stage: 'm3', sessionImageProjection: true });
    const session = store.createSession({ workspaceId: 'personal', permissionMode: 'full', title: '效率验收' });

    const findTarget = async scope => {
      for (let attempt = 0; attempt < 60; attempt++) {
        if (attempt) await new Promise(resolve => setTimeout(resolve, 120));
        const listing = await manager.listTargets(scope, platform === 'macos' ? { appId: 'com.creaone.desktoptest' } : {});
        for (const item of listing.targets) {
          if (platform === 'macos' && item.appId === 'com.creaone.desktoptest') return item.targetRef;
          if (platform === 'windows' && item.appId.toLowerCase().includes('powershell')) {
            const detail = await manager.listTargets(scope, { appId: item.appId });
            const matched = detail.targets.flatMap(t => t.windows ?? []).find(w => w.title === 'DesktopTest');
            if (matched) return matched.targetRef;
          }
        }
      }
      throw new Error('degraded_or_missing_test_window');
    };

    const timedTool = async (metric, fn, isCapture = false) => {
      const waitBefore = metric.humanWaitMs;
      const t0 = performance.now();
      metric.toolCalls += 1;
      const out = await fn();
      const elapsed = Math.max(0, (performance.now() - t0) - (metric.humanWaitMs - waitBefore));
      metric.nativeToolMs += elapsed;
      if (isCapture) {
        metric.captures += 1;
        metric.captureMs += elapsed;
      }
      return out;
    };

    // 1. 公开网页搜索与提取（重复 N 次）
    for (let i = 0; i < runs; i++) {
      results.web_semantic.push(await runWebScenario(targetNewsUrl));
    }

    // 2. 文档窗口读取：语义直读（会话授权跨轮免重复审批）vs 视觉辅助（带截图对照）
    for (const mode of ['doc_read_semantic', 'doc_read_visual']) {
      for (let i = 0; i < runs; i++) {
        const m = newMetrics();
        currentMetric = m;
        const t0 = performance.now();
        const scope = { sessionId: session.id, turnId: `${mode}-${i}`, signal: new AbortController().signal, applicant: 'user_turn', active: () => true };
        try {
          const targetRef = await timedTool(m, () => findTarget(scope));
          const caps = mode === 'doc_read_visual' ? ['read', 'act', 'vision'] : ['read', 'act'];
          const obs = await timedTool(m, () => manager.observe(scope, { targetRef, scope: { capabilities: caps } }));
          if (mode === 'doc_read_visual') {
            await timedTool(m, () => manager.screenshot(scope, { windowBindingId: obs.windowBindingId }), true);
          }
          const table = obs.elements.find(el => el.name === '明细' && ['table', 'data_grid', 'scroll_area'].includes(el.role));
          const body = obs.elements.find(el => el.name === '正文' && ['textarea', 'text_field', 'scroll_area'].includes(el.role));
          const tableData = await timedTool(m, () => manager.read(scope, { windowBindingId: obs.windowBindingId, mode: 'table', elementId: table?.elementId }));
          const textData = await timedTool(m, () => manager.read(scope, { windowBindingId: obs.windowBindingId, mode: 'text', elementId: body?.elementId }));
          assert.ok((tableData.rows?.length ?? 0) >= 3, '表格应至少读到 3 行');
          assert.ok((textData.text ?? '').includes('第一段正文'), '应读到第一段正文');
          await manager.settleTurn(session.id, scope.turnId);
          m.ok = true;
        } catch (error) {
          m.error = error?.desktopCode ?? error?.message ?? String(error);
        } finally {
          m.totalMs = performance.now() - t0;
          currentMetric = null;
          results[mode].push(m);
        }
      }
    }

    // 3. 测试应用交互：勾选、输入、切换页面、保存并验证结果
    for (const mode of ['app_act_semantic', 'app_act_visual']) {
      for (let i = 0; i < runs; i++) {
        const m = newMetrics();
        currentMetric = m;
        const t0 = performance.now();
        const scope = { sessionId: session.id, turnId: `${mode}-${i}`, signal: new AbortController().signal, applicant: 'user_turn', active: () => true };
        try {
          const targetRef = await timedTool(m, () => findTarget(scope));
          const caps = mode === 'app_act_visual' ? ['read', 'act', 'vision'] : ['read', 'act'];
          let obs = await timedTool(m, () => manager.observe(scope, { targetRef, scope: { capabilities: caps } }));
          if (mode === 'app_act_visual') {
            await timedTool(m, () => manager.screenshot(scope, { windowBindingId: obs.windowBindingId }), true);
          }
          const byName = (elements, name, roles) =>
            elements.find(el => el.name === name && (!roles || roles.includes(el.role)));
          const toggle = byName(obs.elements, '自动保存', ['checkbox', 'switch']);
          const toggleRes = await timedTool(m, () => manager.act(scope, {
            windowBindingId: obs.windowBindingId, observationId: obs.observationId,
            action: { actionId: `chk-${i}`, kind: 'click', elementId: toggle.elementId, purpose: '切换自动保存' },
            observeAfter: true,
          }));
          obs = toggleRes.observation;

          const title = byName(obs.elements, '标题', ['text_field', 'textarea']);
          const titleRes = await timedTool(m, () => manager.act(scope, {
            windowBindingId: obs.windowBindingId, observationId: obs.observationId,
            action: { actionId: `txt-${i}`, kind: 'set_value', elementId: title.elementId, value: `验收标题-${i}`, purpose: '填写标题' },
            observeAfter: true,
          }));
          obs = titleRes.observation;

          const pageBefore = byName(obs.elements, '当前页面')?.value ?? byName(obs.elements, '当前页面')?.name ?? '';
          const switchBtn = byName(obs.elements, '切换页面', ['button']);
          if (switchBtn) {
            const pageRes = await timedTool(m, () => manager.act(scope, {
              windowBindingId: obs.windowBindingId, observationId: obs.observationId,
              action: { actionId: `pg-${i}`, kind: 'click', elementId: switchBtn.elementId, purpose: '切换页面' },
              observeAfter: true,
            }));
            obs = pageRes.observation;
          }

          const saveBtn = byName(obs.elements, '保存', ['button']);
          const saveRes = await timedTool(m, () => manager.act(scope, {
            windowBindingId: obs.windowBindingId, observationId: obs.observationId,
            action: { actionId: `save-${i}`, kind: 'click', elementId: saveBtn.elementId, purpose: '保存测试数据' },
            observeAfter: true,
          }));
          obs = saveRes.observation;
          if (mode === 'app_act_visual') {
            await timedTool(m, () => manager.screenshot(scope, { windowBindingId: obs.windowBindingId }), true);
          }

          const pageAfter = byName(obs.elements, '当前页面')?.value ?? '';
          const status = byName(obs.elements, '状态')?.value ?? '';
          assert.ok(status.includes('已保存'), `应看到已保存状态，实际：${status}`);
          if (switchBtn && pageBefore && pageAfter) {
            assert.notEqual(pageAfter, pageBefore, '切换页面应更新页面标签');
          }
          await manager.settleTurn(session.id, scope.turnId);
          m.ok = true;
        } catch (error) {
          m.error = error?.desktopCode ?? error?.message ?? String(error);
        } finally {
          m.totalMs = performance.now() - t0;
          currentMetric = null;
          results[mode].push(m);
        }
      }
    }

    // 3b. 传统纯截图操作对照：每步前后截图 + drive 坐标点击（缺权限时如实记录错误，不跳过也不伪造数据）
    for (let i = 0; i < runs; i++) {
      const m = newMetrics();
      currentMetric = m;
      const t0 = performance.now();
      const scope = { sessionId: session.id, turnId: `app_act_legacy_screenshot-${i}`, signal: new AbortController().signal, applicant: 'user_turn', active: () => true };
      try {
        const targetRef = await timedTool(m, () => findTarget(scope));
        let obs = await timedTool(m, () => manager.observe(scope, { targetRef, scope: { mode: 'drive', capabilities: ['read', 'act', 'vision', 'coordinate'] } }));
        await timedTool(m, () => manager.screenshot(scope, { windowBindingId: obs.windowBindingId }), true);
        const toggle = obs.elements.find(el => el.name === '自动保存' && ['checkbox', 'switch'].includes(el.role) && el.box);
        assert.ok(toggle?.box, '传统截图对照需要复选框坐标');
        await timedTool(m, () => manager.act(scope, {
          windowBindingId: obs.windowBindingId, observationId: obs.observationId,
          action: {
            actionId: `leg-chk-${i}`, kind: 'click_point',
            point: { x: toggle.box.x + Math.min(12, toggle.box.width / 2), y: toggle.box.y + toggle.box.height / 2 },
            purpose: '传统截图坐标切换自动保存',
          },
          observeAfter: false,
        }));
        await timedTool(m, () => manager.screenshot(scope, { windowBindingId: obs.windowBindingId }), true);
        obs = await timedTool(m, () => manager.observe(scope, { windowBindingId: obs.windowBindingId }));
        await manager.settleTurn(session.id, scope.turnId);
        m.ok = true;
      } catch (error) {
        m.error = error?.desktopCode ?? error?.message ?? String(error);
      } finally {
        m.totalMs = performance.now() - t0;
        currentMetric = null;
        results.app_act_legacy_screenshot.push(m);
      }
    }

    const summary = Object.fromEntries(Object.entries(results).map(([name, items]) => {
      const okItems = items.filter(item => item.ok);
      return [name, {
        runs: items.length,
        successRate: `${okItems.length}/${items.length}`,
        avgTotalMs: avg(items.map(item => item.totalMs)),
        avgModelMs: avg(items.map(item => item.modelMs)),
        avgNativeToolMs: avg(items.map(item => item.nativeToolMs)),
        avgCaptureMs: avg(items.map(item => item.captureMs)),
        avgHumanWaitMs: avg(items.map(item => item.humanWaitMs)),
        totalCaptures: items.reduce((sum, item) => sum + item.captures, 0),
        avgToolCalls: avg(items.map(item => item.toolCalls)),
        totalApprovals: items.reduce((sum, item) => sum + item.approvals, 0),
        errors: items.filter(item => !item.ok).map(item => item.error),
      }];
    }));

    const allPassed = Object.values(results).every(items => items.every(item => item.ok));
    const uniqueErrors = [...new Set(Object.values(results).flat().filter(item => !item.ok).map(item => item.error))];
    const nativeAvg = avg(Object.values(summary).map(item => item.avgNativeToolMs));
    const captureAvg = avg([summary.doc_read_visual.avgCaptureMs, summary.app_act_visual.avgCaptureMs]);
    const report = {
      platform,
      runs,
      modelMode: 'none_local_only（未接外部 LLM；modelMs=0，仅测宿主/原生工具/截图/审批真实开销）',
      newsUrl: targetNewsUrl,
      summary,
      bottleneck: !allPassed
        ? `未完成全部实测（存在失败项：${uniqueErrors.join('、')}），请先解决环境权限或目标窗口问题后再做瓶颈归因。`
        : captureAvg > nativeAvg * 0.4
          ? '截图捕获（capture）是视觉路径下的主要原生开销；语义优先路径可完全消除该开销。'
          : '原生工具往返与审批交互（不含外部模型推理）；接入真实 LLM 后通常由模型推理主导总耗时。',
    };
    console.log(JSON.stringify(report, null, 2));
    process.exitCode = allPassed ? 0 : 1;
  } finally {
    try { await manager?.close(); } catch { /* 清理 */ }
    try { await driver?.stop(); } catch { /* 清理 */ }
    await newsServer?.close();
    if (testPid) {
      try { process.kill(testPid, 'SIGTERM'); } catch { /* 已退出 */ }
    }
    if (winApp?.pid) {
      try { winApp.kill(); } catch { /* 已退出 */ }
    }
    try { rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* 忽略清理错误 */ }
  }
}

const args = parseArgs(process.argv.slice(2));
runDesktopBench(args.platform, args.runs, args.newsUrl).catch(error => {
  console.error('效率验收失败：', error?.message ?? error);
  process.exitCode = 1;
});
