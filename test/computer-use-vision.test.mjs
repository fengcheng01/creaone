import assert from 'node:assert/strict';
import test from 'node:test';
import { deflateSync } from 'node:zlib';
import { MockLanguageModelV3 } from 'ai/test';
import { inspectDesktopProfile } from '../src/integrations/computer-use/app-profiles.ts';
import { annotatePngWithSom, buildSomMarks } from '../src/integrations/computer-use/som.ts';
import { ComputerUseTelemetry } from '../src/integrations/computer-use/telemetry.ts';
import { VisionLocator } from '../src/integrations/computer-use/vision-locator.ts';
import { createDesktopRig, userScope } from './fixtures/desktop-helper.mjs';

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

function makeSolidPng(width, height, r = 240, g = 240, b = 240) {
  const stride = width * 3;
  const raw = Buffer.alloc(height * (stride + 1));
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0;
    for (let x = 0; x < width; x++) {
      const idx = y * (stride + 1) + 1 + x * 3;
      raw[idx] = r;
      raw[idx + 1] = g;
      raw[idx + 2] = b;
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

function visionTextResponse(text) {
  return {
    content: [{ type: 'text', text }],
    finishReason: { unified: 'stop' },
    usage: { inputTokens: { total: 20 }, outputTokens: { total: 20 } },
    warnings: [],
  };
}

test('SoM 标记生成跳过敏感与屏幕外控件，PNG 叠加不修改原图，非 PNG 优雅降级', () => {
  const elements = [
    { elementId: 'e1', role: 'button', name: '导出', depth: 1, actions: ['click'], enabled: true, box: { x: 10, y: 10, width: 60, height: 24 } },
    { elementId: 'e2', role: 'button', name: '', depth: 1, actions: ['click'], enabled: true, box: { x: 10, y: 44, width: 28, height: 28 } },
    { elementId: 'e3', role: 'secure_text_field', name: '密码', depth: 1, actions: [], enabled: true, redacted: 'secure_value', box: { x: 90, y: 10, width: 100, height: 24 } },
    { elementId: 'e4', role: 'button', name: '离屏按钮', depth: 1, actions: ['click'], enabled: true, offscreen: true, box: { x: 10, y: 80, width: 40, height: 20 } },
  ];
  const marks = buildSomMarks(elements, { width: 200, height: 120, roi: { x: 0, y: 0, width: 200, height: 120 }, scale: 1 });
  assert.equal(marks.length, 2, '敏感控件和离屏控件不得生成 SoM 标记');
  assert.deepEqual(marks.map(item => item.elementId), ['e1', 'e2']);
  assert.deepEqual(marks.map(item => item.markId), [1, 2]);

  const original = makeSolidPng(200, 120);
  const snapshot = Buffer.from(original);
  const annotated = annotatePngWithSom(original, 'image/png', marks);
  assert.equal(annotated.annotated, true);
  assert.equal(original.equals(snapshot), true, '叠加标注不得修改原始 Buffer');
  assert.equal(annotated.buffer.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  assert.equal(annotated.buffer.equals(original), false, '叠加后应产出新的图像字节');

  const rawJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
  const fallback = annotatePngWithSom(rawJpeg, 'image/jpeg', marks);
  assert.equal(fallback.annotated, false);
  assert.equal(fallback.buffer, rawJpeg);
});

test('应用 Profile 识别 IDEA、Electron 无标签控件与通用稀疏自绘窗口', () => {
  const idea = inspectDesktopProfile({ appId: 'com.jetbrains.intellij', appName: 'IntelliJ IDEA' }, [
    { elementId: 'w', role: 'window', name: 'IDEA', depth: 1, actions: [], enabled: true },
  ]);
  assert.equal(idea.profile, 'jetbrains');
  assert.equal(idea.semanticCoverage, 'limited');
  assert.match(idea.hint ?? '', /IDEA MCP/u);

  const electron = inspectDesktopProfile({ appId: 'com.example.electron', appName: 'Electron App' }, [
    { elementId: 'w', role: 'web_area', name: '', depth: 1, actions: [], enabled: true },
    { elementId: 'b1', role: 'button', name: '', depth: 2, actions: ['click'], enabled: true },
    { elementId: 'b2', role: 'button', name: '', depth: 2, actions: ['click'], enabled: true },
    { elementId: 'b3', role: 'button', name: '', depth: 2, actions: ['click'], enabled: true },
    { elementId: 'b4', role: 'button', name: '确定', depth: 2, actions: ['click'], enabled: true },
    { elementId: 'b5', role: 'text_field', name: '搜索', depth: 2, actions: ['set_value'], enabled: true },
    { elementId: 'b6', role: 'static_text', name: '标题', depth: 2, actions: [], enabled: true },
  ]);
  assert.equal(electron.profile, 'electron');
  assert.equal(electron.semanticCoverage, 'normal');
  assert.match(electron.hint ?? '', /SoM/u);

  const canvas = inspectDesktopProfile({ appId: 'com.example.paint', appName: 'Canvas' }, [
    { elementId: 'c1', role: 'generic', name: '画布', depth: 1, actions: [], enabled: true },
  ]);
  assert.equal(canvas.profile, 'generic');
  assert.equal(canvas.semanticCoverage, 'limited');
});

test('desktop_locate 返回 SoM markId 映射、歧义评估并剔除落入敏感区域的候选', { timeout: 20000 }, async t => {
  const pngBytes = makeSolidPng(200, 120).toString('base64');
  let callCount = 0;
  const model = new MockLanguageModelV3({
    doGenerate: async () => {
      callCount += 1;
      if (callCount === 1) {
        // 第一个候选落在密码框敏感区域内，必须被剔除；第二个通过 markId=1 准确映射回保存按钮。
        return visionTextResponse(JSON.stringify([
          { x: 110, y: 12, width: 50, height: 20, confidence: 'high', label: '密码输入框' },
          { x: 12, y: 12, width: 60, height: 24, markId: 1, confidence: 'high', label: '保存按钮' },
        ]));
      }
      return visionTextResponse(JSON.stringify([
        { x: 10, y: 10, width: 40, height: 20, confidence: 'high', label: '候选 A' },
        { x: 60, y: 10, width: 40, height: 20, confidence: 'high', label: '候选 B' },
      ]));
    },
  });

  const rig = await createDesktopRig(t, {
    config: {
      stage: 'm3',
      visionServiceAllowed: true,
      sessionImageProjection: true,
    },
    manager: { vision: () => ({ model, providerId: 'p1', providerName: 'P1', modelId: 'vision-1', source: 'override' }) },
    bridge: {
      apps: [{
        pid: 2001, processStartTime: 1_700_000_000_000, appId: 'com.example.canvas', appName: 'CanvasApp',
        windows: [{
          nativeWindowId: 'cw-1', windowEpoch: 1, title: '主界面', onScreen: true,
          elements: [
            { path: [0], role: 'button', name: '保存', enabled: true, actions: ['click'], box: { x: 10, y: 10, width: 60, height: 24 } },
            { path: [1], role: 'secure_text_field', name: '密码', enabled: true, actions: [], secure: true, box: { x: 100, y: 10, width: 80, height: 24 } },
          ],
        }],
      }],
      respond: method => {
        if (method === 'window/capture') {
          return {
            mimeType: 'image/png', width: 200, height: 120, bytes: pngBytes, frameRevision: 1,
            windowWidth: 200, windowHeight: 120, scale: 1, roi: { x: 0, y: 0, width: 200, height: 120 },
          };
        }
        return undefined;
      },
    },
  });

  rig.store.saveProvider({
    name: 'P1', apiType: 'openai-compatible', baseUrl: 'http://127.0.0.1', apiKey: 'test-key', models: ['vision-1'],
  }, { encrypt: value => value, decrypt: value => value }, 'p1');
  rig.store.patchComputerUseConfig({ visionModel: { providerId: 'p1', modelId: 'vision-1' }, visionServiceAllowed: true });

  const scope = userScope(rig.session.id);
  const targets = await rig.manager.listTargets(scope);
  const targetRef = targets.targets[0].targetRef;
  const obsPromise = rig.manager.observe(scope, { targetRef, scope: { capabilities: ['read', 'vision'] } });
  const approval = await rig.nextApproval();
  rig.gate.resolve(approval.approvalId, 'allow_once');
  const obs = await obsPromise;
  assert.equal(obs.semanticCoverage, 'limited', '稀疏控件窗口应标记语义覆盖受限');

  const shot = await rig.manager.screenshot(scope, { windowBindingId: obs.windowBindingId });
  const located = await rig.manager.locate(scope, { windowBindingId: obs.windowBindingId, screenshotId: shot.screenshotId, description: '找到保存按钮' });
  assert.equal(located.somMarks, 1, '密码框不计入 SoM 标号');
  assert.equal(located.candidates.length, 1, '落入敏感区域的候选必须被剔除');
  assert.equal(located.candidates[0].markId, 1);
  assert.equal(located.candidates[0].matchedElementId, obs.elements[0].elementId);
  assert.equal(located.ambiguity, 'none');
  assert.equal(located.frameRevision, shot.frameRevision);
  assert.equal(located.observationId, obs.observationId);

  const ambiguous = await rig.manager.locate(scope, { windowBindingId: obs.windowBindingId, screenshotId: shot.screenshotId, description: '多个相同按钮' });
  assert.equal(ambiguous.candidates.length, 2);
  assert.equal(ambiguous.ambiguity, 'possible');
});

test('drive 模式权限门禁、click_point 越界/敏感区域拦截与 emergency_stop/user_input 立即中止', { timeout: 20000 }, async t => {
  // 1. 缺少 inputGuard 时拒绝绑定 drive
  const noGuardRig = await createDesktopRig(t, {
    config: { stage: 'm3' },
    bridge: { capabilities: { inputGuard: false, modes: ['background'] } },
  });
  const noGuardScope = userScope(noGuardRig.session.id);
  const noGuardRef = await noGuardRig.listMainTarget(noGuardScope);
  await assert.rejects(
    noGuardRig.manager.observe(noGuardScope, { targetRef: noGuardRef, scope: { mode: 'drive', capabilities: ['read', 'act', 'coordinate'] } }),
    error => error.desktopCode === 'mode_not_granted',
  );

  // 2. inputGuard 为 true 但权限缺失（inputObservation: false）时仍拒绝
  const noPermRig = await createDesktopRig(t, {
    config: { stage: 'm3' },
    bridge: { capabilities: { inputGuard: true, modes: ['background', 'drive'] }, permissions: { inputObservation: false } },
  });
  const noPermScope = userScope(noPermRig.session.id);
  const noPermRef = await noPermRig.listMainTarget(noPermScope);
  await assert.rejects(
    noPermRig.manager.observe(noPermScope, { targetRef: noPermRef, scope: { mode: 'drive', capabilities: ['read', 'act', 'coordinate'] } }),
    error => error.desktopCode === 'mode_not_granted',
  );

  // 3. 均就绪时强确认绑定 drive，click_point 命中敏感框或越界被宿主拦截
  const driveRig = await createDesktopRig(t, {
    config: { stage: 'm3', sessionImageProjection: true },
    bridge: {
      apps: [{
        pid: 3001, processStartTime: 1_700_000_000_000, appId: 'com.example.drive', appName: 'DriveApp',
        windows: [{
          nativeWindowId: 'dw-1', windowEpoch: 1, title: '驱动测试', onScreen: true,
          elements: [
            { path: [0], role: 'secure_text_field', name: '密码', enabled: true, actions: [], secure: true, box: { x: 100, y: 100, width: 80, height: 24 } },
          ],
        }],
      }],
      capabilities: { inputGuard: true, modes: ['background', 'drive'] },
      permissions: { accessibility: true, screenRecording: true, inputObservation: true },
    },
  });
  const scope = userScope(driveRig.session.id);
  const targets = await driveRig.manager.listTargets(scope);
  const obsPromise = driveRig.manager.observe(scope, {
    targetRef: targets.targets[0].targetRef,
    scope: { mode: 'drive', capabilities: ['read', 'act', 'coordinate', 'vision'] },
  });
  const approval = await driveRig.nextApproval();
  assert.equal(approval.allowSession, false);
  driveRig.gate.resolve(approval.approvalId, 'allow_once');
  const obs = await obsPromise;
  await driveRig.manager.screenshot(scope, { windowBindingId: obs.windowBindingId });

  await assert.rejects(
    driveRig.manager.act(scope, {
      windowBindingId: obs.windowBindingId,
      observationId: obs.observationId,
      action: { actionId: 'hit-sec', kind: 'click_point', point: { x: 120, y: 110 }, purpose: '点击测试' },
    }),
    error => error.desktopCode === 'sensitive_target',
  );

  await assert.rejects(
    driveRig.manager.act(scope, {
      windowBindingId: obs.windowBindingId,
      observationId: obs.observationId,
      action: { actionId: 'oob', kind: 'click_point', point: { x: 999, y: 10 }, purpose: '越界点击' },
    }),
    error => error.desktopCode === 'action_blocked',
  );

  // 4. user_input / emergency_stop 事件立即释放租约
  driveRig.sim.emit({ type: 'user_input' });
  for (let i = 0; i < 100 && driveRig.manager.publicState(driveRig.session.id).binding; i++) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(driveRig.manager.publicState(driveRig.session.id).binding, null);
  assert.equal(driveRig.manager.publicState(driveRig.session.id).blockingReason, 'user_took_over');

  // 重新绑定后验证 emergency_stop
  const scope2 = userScope(driveRig.session.id);
  const targets2 = await driveRig.manager.listTargets(scope2);
  const obs2Promise = driveRig.manager.observe(scope2, {
    targetRef: targets2.targets[0].targetRef,
    scope: { mode: 'drive', capabilities: ['read', 'act', 'coordinate'] },
  });
  const approval2 = await driveRig.nextApproval();
  driveRig.gate.resolve(approval2.approvalId, 'allow_once');
  await obs2Promise;
  driveRig.sim.emit({ type: 'emergency_stop' });
  for (let i = 0; i < 100 && driveRig.manager.publicState(driveRig.session.id).binding; i++) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(driveRig.manager.publicState(driveRig.session.id).binding, null);
  assert.equal(driveRig.manager.publicState(driveRig.session.id).blockingReason, 'user_took_over');
});

test('Six Clocks 分类记录分位数且完全脱敏', () => {
  const telemetry = new ComputerUseTelemetry();
  telemetry.record('semantic', { wallMs: 42, observeMs: 20, transportMs: 18, ok: true });
  telemetry.record('read', { wallMs: 30, observeMs: 25, ok: true });
  telemetry.record('delta', { wallMs: 15, observeMs: 10, ok: true });
  telemetry.record('visual', { wallMs: 240, observeMs: 90, inferenceMs: 140, ok: false, failureReason: 'sensitive_target' });
  telemetry.record('drive', { wallMs: 180, dispatchMs: 35, appResponseMs: 120, feedbackMs: 25, ok: true, staleRef: true });

  const summary = telemetry.summary();
  assert.deepEqual(summary.categories.map(item => item.category), ['semantic', 'read', 'delta', 'visual', 'drive']);
  assert.equal(summary.categories.find(item => item.category === 'visual').failures, 1);
  assert.equal(summary.categories.find(item => item.category === 'drive').staleRefs, 1);
  assert.equal(summary.categories.find(item => item.category === 'visual').inferenceMs.p50, 140);
  const serialized = JSON.stringify(summary);
  assert.equal(serialized.includes('secret'), false);
  assert.equal(serialized.includes('sensitive_target'), false, '汇总只留计数与分位数，不暴露原因原文');
});

test('截图隐私扫描不完整时必须拒绝输出且不缓存任何帧', { timeout: 20000 }, async t => {
  const rig = await createDesktopRig(t, {
    config: { stage: 'm3', sessionImageProjection: true },
    bridge: {
      respond: method => {
        if (method === 'window/capture') {
          throw Object.assign(new Error('privacy_scan_incomplete'), { rpcCode: 4001 });
        }
        return undefined;
      },
    },
  });
  const scope = userScope(rig.session.id);
  const { windowBindingId } = await rig.bind(scope, ['read', 'vision']);
  await assert.rejects(
    rig.manager.screenshot(scope, { windowBindingId }),
    error => Boolean(error?.desktopCode),
  );
  // 确认没有留下任何可投影的帧句柄。
  assert.throws(() => rig.manager.projectFrame(scope, '00000000-0000-0000-0000-000000000000', 'session'));
});

test('高 DPI（150%）下逻辑坐标统一：SoM 标注、定位还原与 click_point 敏感框核对全链一致', { timeout: 20000 }, async t => {
  // 模拟 150% 缩放：逻辑窗口 400x300，截图像素 600x450（scale = 1.5）
  const scale = 1.5;
  const pngBytes = makeSolidPng(600, 450).toString('base64');
  const model = new MockLanguageModelV3({
    doGenerate: async () => visionTextResponse(JSON.stringify([
      { x: 30, y: 30, width: 120, height: 45, markId: 1, confidence: 'high', label: '提交按钮' },
    ])),
  });
  const rig = await createDesktopRig(t, {
    config: { stage: 'm3', sessionImageProjection: true, visionServiceAllowed: true },
    manager: { vision: () => ({ model, providerId: 'dpi-p', providerName: 'DPI', modelId: 'dpi-v', source: 'override' }) },
    bridge: {
      apps: [{
        pid: 4001, processStartTime: 1_700_000_000_000, appId: 'com.example.dpi', appName: 'DpiApp',
        windows: [{
          nativeWindowId: 'dpi-w1', windowEpoch: 1, title: '高 DPI 测试', onScreen: true,
          elements: [
            { path: [0], role: 'button', name: '提交', enabled: true, actions: ['click'], box: { x: 20, y: 20, width: 80, height: 30 } },
            { path: [1], role: 'secure_text_field', name: '密码', enabled: true, actions: [], secure: true, box: { x: 200, y: 20, width: 100, height: 30 } },
          ],
        }],
      }],
      capabilities: { inputGuard: true, modes: ['background', 'drive'], vision: true },
      permissions: { accessibility: true, screenRecording: true, inputObservation: true },
      respond: method => {
        if (method === 'window/capture') {
          return {
            mimeType: 'image/png', width: 600, height: 450, bytes: pngBytes, frameRevision: 1,
            windowWidth: 400, windowHeight: 300, scale, roi: { x: 0, y: 0, width: 400, height: 300 },
          };
        }
        return undefined;
      },
    },
  });
  rig.store.saveProvider({
    name: 'DPI', apiType: 'openai-compatible', baseUrl: 'http://127.0.0.1', apiKey: 'test-key', models: ['dpi-v'],
  }, { encrypt: value => value, decrypt: value => value }, 'dpi-p');
  rig.store.patchComputerUseConfig({ visionModel: { providerId: 'dpi-p', modelId: 'dpi-v' }, visionServiceAllowed: true });

  const scope = userScope(rig.session.id);
  const targets = await rig.manager.listTargets(scope);
  const obsPromise = rig.manager.observe(scope, {
    targetRef: targets.targets[0].targetRef,
    scope: { mode: 'drive', capabilities: ['read', 'act', 'coordinate', 'vision'] },
  });
  const approval = await rig.nextApproval();
  rig.gate.resolve(approval.approvalId, 'allow_once');
  const obs = await obsPromise;

  const shot = await rig.manager.screenshot(scope, { windowBindingId: obs.windowBindingId });
  assert.equal(shot.window.width, 400);
  assert.equal(shot.window.scale, scale);

  const located = await rig.manager.locate(scope, {
    windowBindingId: obs.windowBindingId, screenshotId: shot.screenshotId, description: '提交按钮',
  });
  assert.equal(located.candidates.length, 1);
  // 像素框 (30,30,120,45) 除以 scale=1.5 还原为逻辑坐标 (20,20,80,30)。
  assert.equal(located.candidates[0].x, 20);
  assert.equal(located.candidates[0].y, 20);
  assert.equal(located.candidates[0].width, 80);
  assert.equal(located.candidates[0].height, 30);

  // 点击落在逻辑密码框 (200,20,100,30) 内必须被宿主拦截。
  await assert.rejects(
    rig.manager.act(scope, {
      windowBindingId: obs.windowBindingId,
      observationId: obs.observationId,
      action: { actionId: 'dpi-sec', kind: 'click_point', point: { x: 250, y: 35 }, purpose: '测试敏感坐标' },
    }),
    error => error.desktopCode === 'sensitive_target',
  );
  // 逻辑坐标超出 400x300 必须被拦截（不能被误当作 600x450 物理坐标放行）。
  await assert.rejects(
    rig.manager.act(scope, {
      windowBindingId: obs.windowBindingId,
      observationId: obs.observationId,
      action: { actionId: 'dpi-oob', kind: 'click_point', point: { x: 450, y: 100 }, purpose: '测试越界逻辑坐标' },
    }),
    error => error.desktopCode === 'action_blocked',
  );
});

test('VisionLocator 过滤敏感控件提示，避免敏感名称或坐标发送给视觉模型', async () => {
  let capturedPrompt = '';
  const model = new MockLanguageModelV3({
    doGenerate: async options => {
      capturedPrompt = JSON.stringify(options.prompt);
      return {
        content: [{ type: 'text', text: '[]' }],
        finishReason: { unified: 'stop', raw: 'stop' },
        usage: { inputTokens: { total: 10 }, outputTokens: { total: 2 } },
        warnings: [],
      };
    },
  });
  const locator = new VisionLocator(() => ({ model, providerName: 'mock', modelId: 'mock-vision' }));
  await locator.locate({
    image: makeSolidPng(120, 80),
    mimeType: 'image/png',
    width: 120,
    height: 80,
    description: '登录按钮',
    elements: [
      {
        elementId: 'e-secret', role: 'secure_text_field', name: '银行主密码', depth: 1,
        actions: ['focus', 'set_value'], enabled: true, box: { x: 10, y: 10, width: 80, height: 24 },
      },
      {
        elementId: 'e-login', role: 'button', name: '登录', depth: 1,
        actions: ['click'], enabled: true, box: { x: 10, y: 40, width: 80, height: 24 },
      },
    ],
  });
  assert.equal(capturedPrompt.includes('e-secret'), false, '敏感控件 ID 不得发给视觉模型');
  assert.equal(capturedPrompt.includes('银行主密码'), false, '敏感控件名称不得发给视觉模型');
  assert.equal(capturedPrompt.includes('e-login'), true, '普通非敏感控件提示应正常保留');
});

test('VisionLocator 遇 unsupported_vision 时触发反馈回调', async () => {
  let feedbackCalled = false;
  const model = new MockLanguageModelV3({
    doGenerate: async () => {
      throw new Error('image input is not supported for this model');
    },
  });
  const locator = new VisionLocator(() => ({
    model,
    providerId: 'p-text',
    providerName: 'TextOnly',
    modelId: 'text-only-1',
    source: 'session',
    onUnsupportedVision: () => { feedbackCalled = true; },
  }));
  await assert.rejects(
    locator.locate({
      image: makeSolidPng(100, 60), mimeType: 'image/png', width: 100, height: 60,
      description: '找按钮', elements: [],
    }),
    error => error.desktopCode === 'vision_unavailable',
  );
  assert.equal(feedbackCalled, true, '供应商拒绝图片时必须通知运行时缓存能力反馈');
});
