import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';
import { MockLanguageModelV3 } from 'ai/test';
import { COMPUTER_USE_HELPER_VERSION, COMPUTER_USE_PROTOCOL_VERSION } from '../common/computer-use.ts';
import { DesktopControlManager } from '../src/integrations/computer-use/manager.ts';
import { NativeHelperDriver } from '../src/integrations/computer-use/native-helper-driver.ts';
import { createSimulatedDesktop, sampleDesktop } from '../src/integrations/computer-use/simulated-driver.ts';
import { PermissionGate } from '../src/runtime/permission-gate.ts';
import { Store } from '../src/storage/db.ts';

/**
 * Six Clocks A/B 基准对照脚本：
 * 在同一任务上真实对比「语义优先路径」与「视觉定位 + 截图路径」的端到端耗时、分段时钟、
 * 截图次数、真实 PNG 图片字节、inferenceMs 与 STALE_REF。数据完全脱敏，不含业务原文、凭据或截图。
 *
 * 用法：node scripts/benchmark-computer-use-six-clocks.mjs [--mode simulated|macos] [--runs 5]
 */
const root = fileURLToPath(new URL('..', import.meta.url));

function parseArgs(argv) {
  let mode = 'simulated';
  let runs = 5;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--mode' && argv[i + 1]) mode = argv[++i];
    if (argv[i] === '--runs' && argv[i + 1]) runs = Math.max(1, Math.min(50, Number(argv[++i]) || 5));
  }
  return { mode, runs };
}

function quantile(values, ratio) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return Math.round(sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * ratio))] * 100) / 100;
}

function crc32(data) {
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i++) {
    crc ^= data[i];
    for (let bit = 0; bit < 8; bit++) {
      crc = (crc & 1) ? ((crc >>> 1) ^ 0xedb88320) : (crc >>> 1);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const header = Buffer.alloc(8);
  header.writeUInt32BE(data.length, 0);
  header.write(type, 4, 4, 'ascii');
  const tail = Buffer.alloc(4);
  tail.writeUInt32BE(crc32(Buffer.concat([header.subarray(4), data])), 0);
  return Buffer.concat([header, data, tail]);
}

function makeFixturePng(width, height) {
  const stride = width * 3;
  const raw = Buffer.alloc(height * (stride + 1));
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0;
    for (let x = 0; x < width; x++) {
      const idx = y * (stride + 1) + 1 + x * 3;
      raw[idx] = (x + 200) % 256;
      raw[idx + 1] = (y + 210) % 256;
      raw[idx + 2] = 235;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function createMockVisionModel(targetMarkId = 1) {
  return new MockLanguageModelV3({
    doGenerate: async () => ({
      content: [{
        type: 'text',
        text: JSON.stringify([{ x: 20, y: 20, width: 80, height: 24, markId: targetMarkId, confidence: 'high', label: '目标控件' }]),
      }],
      finishReason: { unified: 'stop' },
      usage: { inputTokens: { total: 120 }, outputTokens: { total: 32 } },
      warnings: [],
    }),
  });
}

function registerVisionModel(store, modelId = 'bench-vision') {
  store.saveProvider({
    name: 'Bench Vision', apiType: 'openai-compatible', baseUrl: 'http://127.0.0.1', apiKey: 'bench-key', models: [modelId],
  }, { encrypt: value => value, decrypt: value => value }, 'bench-p');
  store.patchComputerUseConfig({
    enabled: true, stage: 'm3', sessionImageProjection: true, visionServiceAllowed: true,
    visionModel: { providerId: 'bench-p', modelId },
  });
}

function withElementBoxes(apps) {
  return apps.map(app => ({
    ...app,
    windows: app.windows.map(win => ({
      ...win,
      elements: win.elements.map((element, index) => ({
        ...element,
        box: { x: 16, y: 12 + index * 14, width: 120, height: 12 },
      })),
    })),
  }));
}

async function runSimulatedSuite(pathKind, runs) {
  const work = mkdtempSync(join(tmpdir(), 'creaone-bench-six-clocks-'));
  const store = new Store(work);
  const gate = new PermissionGate((type, data) => {
    if (type === 'approval_required') setImmediate(() => gate.resolve(data.approvalId, 'allow_once'));
  }, 0);
  const fixturePng = makeFixturePng(200, 120);
  const fixtureBase64 = fixturePng.toString('base64');
  let frameRev = 0;
  const bridge = createSimulatedDesktop({
    apps: withElementBoxes(sampleDesktop()),
    capabilities: { inputGuard: true, modes: ['background', 'drive'], reads: ['table', 'list', 'tree', 'text'], vision: true },
    permissions: { accessibility: true, screenRecording: true, inputObservation: true },
    respond: method => {
      if (method === 'window/capture') {
        frameRev += 1;
        return {
          mimeType: 'image/png', width: 200, height: 120, bytes: fixtureBase64,
          frameRevision: frameRev, windowWidth: 200, windowHeight: 120, scale: 1,
          roi: { x: 0, y: 0, width: 200, height: 120 },
        };
      }
      return undefined;
    },
  });
  const model = createMockVisionModel(2);
  const manager = new DesktopControlManager({
    store, gate, publish() {}, bridge,
    vision: () => ({ model, providerName: 'Bench Vision', modelId: 'bench-vision' }),
  });
  registerVisionModel(store);

  const wallSamples = [];
  let captures = 0;
  let imageBytes = 0;
  let staleRefs = 0;
  let failures = 0;

  try {
    for (let i = 0; i < runs; i++) {
      const session = store.createSession({ workspaceId: 'personal', permissionMode: 'full', title: `基准 ${pathKind} ${i}` });
      const controller = new AbortController();
      const scope = { sessionId: session.id, turnId: `bench-${pathKind}-${i}`, signal: controller.signal, applicant: 'user_turn', active: () => true };
      const started = performance.now();
      try {
        const listing = await manager.listTargets(scope, {});
        const target = listing.targets.find(item => item.appId === 'com.example.notes');
        const caps = pathKind === 'visual' ? ['read', 'act', 'vision', 'coordinate'] : ['read', 'act'];
        const mode = pathKind === 'visual' ? 'drive' : 'background';
        let obs = await manager.observe(scope, { targetRef: target.targetRef, scope: { capabilities: caps, mode } });
        const binding = obs.windowBindingId;

        if (pathKind === 'semantic') {
          const found = await manager.find(scope, { windowBindingId: binding, observationId: obs.observationId, name: '标题' });
          const title = found.element ?? obs.elements.find(element => element.name === '标题');
          const setRes = await manager.act(scope, {
            windowBindingId: binding,
            observationId: obs.observationId,
            action: { actionId: `set-${i}`, kind: 'set_value', elementId: title.elementId, value: `标题-${i}`, purpose: '填写测试标题' },
            observeAfter: true,
          });
          obs = setRes.observation ?? obs;
          const toggle = obs.elements.find(element => element.name === '自动保存');
          await manager.act(scope, {
            windowBindingId: binding,
            observationId: obs.observationId,
            action: { actionId: `tog-${i}`, kind: 'click', elementId: toggle.elementId, purpose: '切换自动保存' },
            observeAfter: true,
          });
          await manager.read(scope, { windowBindingId: binding, mode: 'table' });
          await manager.wait(scope, { windowBindingId: binding, condition: { exists: { name: '保存' }, timeoutMs: 1000 } });
        } else {
          // 真正的视觉定位 + 键鼠路径：截图 -> SoM 叠加与定位 -> drive click_point -> 截图核对。
          const shot1 = await manager.screenshot(scope, { windowBindingId: binding });
          const frame1 = manager.projectFrame(scope, shot1.screenshotId, 'session');
          captures += 1;
          imageBytes += frame1.bytes.length;
          const located = await manager.locate(scope, {
            windowBindingId: binding, screenshotId: shot1.screenshotId, description: '定位自动保存开关',
          });
          const candidate = located.candidates[0];
          const clickX = candidate ? candidate.x + Math.floor(candidate.width / 2) : 40;
          const clickY = candidate ? candidate.y + Math.floor(candidate.height / 2) : 30;
          await manager.act(scope, {
            windowBindingId: binding,
            observationId: obs.observationId,
            action: { actionId: `click-${i}`, kind: 'click_point', point: { x: clickX, y: clickY }, purpose: '视觉点击目标' },
            observeAfter: true,
          });
          const shot2 = await manager.screenshot(scope, { windowBindingId: binding });
          const frame2 = manager.projectFrame(scope, shot2.screenshotId, 'session');
          captures += 1;
          imageBytes += frame2.bytes.length;
        }
        await manager.settleTurn(session.id, scope.turnId);
        wallSamples.push(performance.now() - started);
      } catch (error) {
        failures += 1;
        if (error?.desktopCode === 'stale_observation') staleRefs += 1;
      }
    }
    return {
      path: pathKind,
      runs,
      failures,
      staleRefs,
      captures,
      imageBytes,
      wallMs: { p50: quantile(wallSamples, 0.5), p95: quantile(wallSamples, 0.95) },
      telemetry: manager.telemetrySummary(),
    };
  } finally {
    await manager.close().catch(() => {});
    store.close();
    rmSync(work, { recursive: true, force: true });
  }
}

async function runMacosSuite(runs) {
  if (process.platform !== 'darwin') {
    console.error('macOS 实机基准只能在 macOS 上运行。');
    return { code: 1 };
  }
  const work = mkdtempSync(join(tmpdir(), 'creaone-bench-mac-'));
  const sources = join(root, 'native', 'desktop-helper', 'macos', 'Sources');
  const helper = join(work, 'creaone-desktop-helper');
  const appBundle = join(work, 'DesktopTest.app');
  const appBinary = join(appBundle, 'Contents', 'MacOS', 'DesktopTest');
  let testPid;
  let manager;
  let driver;
  let store;

  try {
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
    execFileSync('open', ['-n', '-g', appBundle]);
    for (let i = 0; i < 100 && !testPid; i++) {
      await new Promise(resolve => setTimeout(resolve, 50));
      const found = execFileSync('pgrep', ['-x', 'DesktopTest'], { encoding: 'utf8' }).trim().split('\n').filter(Boolean);
      testPid = Number(found.at(-1));
    }
    if (!testPid) {
      console.error('DesktopTest 测试应用未能启动。');
      return { code: 1 };
    }

    const listeners = new Set();
    driver = new NativeHelperDriver({
      command: helper, env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '' }, hostVersion: 'bench-macos',
      onEvent: event => { for (const listener of [...listeners]) listener(event); },
    });
    let permissions = { accessibility: null, screenRecording: null, inputObservation: null };
    const bridge = {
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
    };

    store = new Store(join(work, 'home'));
    const gate = new PermissionGate((type, data) => {
      if (type === 'approval_required') setImmediate(() => gate.resolve(data.approvalId, 'allow_once'));
    }, 0);
    const model = createMockVisionModel(1);
    manager = new DesktopControlManager({
      store, gate, publish() {}, bridge,
      vision: () => ({ model, providerName: 'Bench Vision', modelId: 'bench-vision' }),
    });
    registerVisionModel(store);

    const probeScope = { sessionId: store.createSession({ workspaceId: 'personal', permissionMode: 'full', title: 'mac 探测' }).id,
      turnId: 'probe-mac', signal: new AbortController().signal, applicant: 'user_turn', active: () => true };
    let target;
    for (let attempt = 0; attempt < 50 && !target; attempt++) {
      if (attempt) await new Promise(resolve => setTimeout(resolve, 100));
      const listing = await manager.listTargets(probeScope, { appId: 'com.creaone.desktoptest' });
      target = listing.targets.find(item => item.appId === 'com.creaone.desktoptest');
    }
    const perms = await bridge.request('permissions/get', {});
    if (perms.accessibility !== true || perms.screenRecording !== true) {
      console.error(`macOS 实机基准权限不足：accessibility=${perms.accessibility}, screenRecording=${perms.screenRecording}。请在系统设置授权后重试。`);
      return { code: 2 };
    }
    if (!target?.windows?.length) {
      console.error('macOS 实机基准未获取到可授权的 DesktopTest 真实窗口（辅助功能权限可能被降级）。');
      return { code: 3 };
    }

    const measurePath = async pathKind => {
      const wallSamples = [];
      let captures = 0;
      let imageBytes = 0;
      let staleRefs = 0;
      let failures = 0;
      for (let i = 0; i < runs; i++) {
        const session = store.createSession({ workspaceId: 'personal', permissionMode: 'full', title: `mac 基准 ${pathKind} ${i}` });
        const scope = { sessionId: session.id, turnId: `mac-${pathKind}-${i}`, signal: new AbortController().signal, applicant: 'user_turn', active: () => true };
        const started = performance.now();
        try {
          const listing = await manager.listTargets(scope, { appId: 'com.creaone.desktoptest' });
          const currentTarget = listing.targets.find(item => item.appId === 'com.creaone.desktoptest');
          const caps = pathKind === 'visual' ? ['read', 'act', 'vision'] : ['read', 'act'];
          let obs = await manager.observe(scope, { targetRef: currentTarget.targetRef, scope: { capabilities: caps } });
          const binding = obs.windowBindingId;
          if (pathKind === 'semantic') {
            await manager.read(scope, { windowBindingId: binding, mode: 'table' });
            await manager.read(scope, { windowBindingId: binding, mode: 'text' });
            const autoSave = obs.elements.find(element => element.name === '自动保存');
            if (autoSave) {
              const toggled = await manager.act(scope, {
                windowBindingId: binding, observationId: obs.observationId,
                action: { actionId: `mac-tog-${i}`, kind: 'click', elementId: autoSave.elementId, purpose: '切换自动保存' },
                observeAfter: true,
              });
              obs = toggled.observation ?? obs;
            }
            const title = obs.elements.find(element => element.name === '标题');
            if (title) {
              await manager.act(scope, {
                windowBindingId: binding, observationId: obs.observationId,
                action: { actionId: `mac-set-${i}`, kind: 'set_value', elementId: title.elementId, value: `基准-${i}`, purpose: '填写标题' },
                observeAfter: true,
              });
            }
            await manager.wait(scope, { windowBindingId: binding, condition: { exists: { name: '保存' }, timeoutMs: 2000 } });
          } else {
            const shot1 = await manager.screenshot(scope, { windowBindingId: binding });
            const frame1 = manager.projectFrame(scope, shot1.screenshotId, 'session');
            captures += 1;
            imageBytes += frame1.bytes.length;
            await manager.locate(scope, { windowBindingId: binding, screenshotId: shot1.screenshotId, description: '定位保存按钮' });
            const shot2 = await manager.screenshot(scope, { windowBindingId: binding });
            const frame2 = manager.projectFrame(scope, shot2.screenshotId, 'session');
            captures += 1;
            imageBytes += frame2.bytes.length;
          }
          await manager.settleTurn(session.id, scope.turnId);
          wallSamples.push(performance.now() - started);
        } catch (error) {
          failures += 1;
          if (error?.desktopCode === 'stale_observation') staleRefs += 1;
        }
      }
      return {
        path: pathKind, runs, failures, staleRefs, captures, imageBytes,
        wallMs: { p50: quantile(wallSamples, 0.5), p95: quantile(wallSamples, 0.95) },
      };
    };

    const semantic = await measurePath('semantic');
    const visual = await measurePath('visual');
    return {
      code: 0,
      results: [semantic, visual],
      telemetry: manager.telemetrySummary(),
    };
  } catch (error) {
    console.error('macOS 实机基准执行失败：', error?.message ?? error);
    return { code: error?.desktopCode === 'permission_missing' ? 2 : 1 };
  } finally {
    try { await manager?.close(); } catch { /* 忽略清理错误 */ }
    try { await driver?.stop(); } catch { /* 忽略清理错误 */ }
    try { store?.close(); } catch { /* 忽略清理错误 */ }
    if (testPid) {
      try { process.kill(testPid, 'SIGTERM'); } catch { /* 已退出 */ }
    }
    try { rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* 忽略 */ }
  }
}

function renderMarkdown(results, mode) {
  const lines = [
    `## Six Clocks A/B 基准对照（模式：${mode}）`,
    '',
    '| 路径 | 轮次 | 失败 | STALE_REF | 截图次数 | 图片字节 | Wall p50 (ms) | Wall p95 (ms) |',
    '|---|---:|---:|---:|---:|---:|---:|---:|',
  ];
  for (const item of results) {
    const label = item.path === 'semantic' ? '语义优先' : '视觉定位 + 截图';
    lines.push(`| ${label} | ${item.runs} | ${item.failures} | ${item.staleRefs} | ${item.captures} | ${item.imageBytes} | ${item.wallMs.p50} | ${item.wallMs.p95} |`);
  }
  return lines.join('\n');
}

const { mode, runs } = parseArgs(process.argv.slice(2));
if (mode === 'macos') {
  const outcome = await runMacosSuite(runs);
  if (outcome.code !== 0) process.exit(outcome.code);
  console.log(renderMarkdown(outcome.results, mode));
  console.log('\n' + JSON.stringify({ mode, generatedAt: new Date().toISOString(), results: outcome.results, telemetry: outcome.telemetry }, null, 2));
} else if (mode === 'simulated') {
  const semantic = await runSimulatedSuite('semantic', runs);
  const visual = await runSimulatedSuite('visual', runs);
  console.log(renderMarkdown([semantic, visual], mode));
  console.log('\n' + JSON.stringify({ mode, generatedAt: new Date().toISOString(), results: [semantic, visual] }, null, 2));
} else {
  console.error(`不支持的基准模式：${mode}（可选：simulated、macos）`);
  process.exit(1);
}
