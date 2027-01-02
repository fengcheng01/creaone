import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createKeychain } from '../electron/keychain.ts';
import { stream } from '../scripts/verify-smoke.mjs';
import { collapseStaleDesktopObservations } from '../src/runtime/agent-loop.ts';
import { OrchestratorMcpServer } from '../src/runtime/orchestrator-mcp.ts';
import { SessionHostTools } from '../src/runtime/session-host-tools.ts';
import { startRuntime } from './runtime-test-support.mjs';
import { Snapshots } from '../src/storage/snapshots.ts';
import { createSimulatedDesktop, sampleDesktop } from '../src/integrations/computer-use/simulated-driver.ts';
import { createDesktopRig } from './fixtures/desktop-helper.mjs';
import { startFakeModel, writeToolCalls } from './fixtures/fake-model.mjs';

const pngPrefix = 'data:image/png;base64,iVBORw0KGgo';
const m1Tools = ['desktop_list_targets', 'desktop_observe', 'desktop_find', 'desktop_read', 'desktop_act', 'desktop_wait',
  'desktop_status', 'desktop_stop', 'desktop_request_handoff'];

/** 最近一次工具结果：模型看到的是 { ok, summary, output } 的 JSON 文本。 */
const lastToolOutput = body => JSON.parse(body.messages.filter(message => message.role === 'tool').at(-1).content).output;
/** 已返回过的窗口绑定：动作之后原观察失效，后续调用沿用同一轮的 windowBindingId。 */
const boundOutput = body => body.messages.filter(message => message.role === 'tool')
  .map(message => JSON.parse(message.content).output).find(output => output.windowBindingId);

function countedBridge(options) {
  const bridge = createSimulatedDesktop({ apps: sampleDesktop(), ...options });
  let starts = 0;
  const start = bridge.start.bind(bridge);
  bridge.start = async signal => { starts += 1; return start(signal); };
  return { bridge, starts: () => starts };
}

async function setup(t, bridge, respond, streamTimeoutMs = 8000) {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-computer-use-e2e-')));
  const runtime = await startRuntime({ host: { ...createKeychain(), desktop: bridge }, home });
  const fake = await startFakeModel({ respond });
  t.after(async () => {
    await runtime.close();
    await fake.close();
    rmSync(home, { recursive: true, force: true });
  });
  const { baseUrl, token } = runtime.config;
  const headers = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' };
  const raw = (path, method = 'GET', body) => fetch(baseUrl + path, {
    method, headers, body: JSON.stringify(body), signal: AbortSignal.timeout(path.endsWith('/stream') ? streamTimeoutMs : 8000),
  });
  const api = async (...args) => {
    const { code, data, message } = await (await raw(...args)).json();
    assert.equal(code, 0, message);
    return data;
  };
  await api('/models', 'POST', { apiType: 'openai-compatible', baseUrl: fake.baseUrl,
    apiKey: 'smoke-secret', name: '主模型', models: ['primary'], isDefault: true });
  const session = async (permissionMode = 'standard') => (await api('/sessions', 'POST', {
    workspaceId: 'personal', title: '电脑操作测试', permissionMode,
  })).id;
  const run = async (sessionId, content, handler) => {
    const live = await stream(await raw('/sessions/' + sessionId + '/stream'));
    await api('/sessions/' + sessionId + '/messages', 'POST', { content });
    const events = [];
    for await (const event of live) {
      assert.notEqual(event.type, 'turn_error', JSON.stringify(event.data));
      events.push(event);
      await handler?.(event);
      if (event.type === 'turn_completed') return events;
    }
    assert.fail('未收到轮次完成事件');
  };
  return { api, session, run, fake };
}

test('默认关闭：普通对话不注册 desktop_* 工具、不启动 helper、不采集画面', { timeout: 30000 }, async t => {
  const { bridge, starts } = countedBridge();
  const { api, session, run, fake } = await setup(t, bridge, ({ write }) => { write({ content: '完成' }, 'stop'); return true; });
  const sessionId = await session();
  await run(sessionId, '普通对话，不涉及桌面');
  for (const body of fake.contexts) {
    const names = (body.tools ?? []).map(tool => tool.function.name);
    assert.equal(names.some(name => name.startsWith('desktop_')), false, '关闭时不向模型暴露任何 desktop_* 工具');
    assert.equal(JSON.stringify(body.messages[0]).includes('desktop_list_targets'), false, '关闭时不注入电脑操作指引');
    assert.match(JSON.stringify(body.messages[0]), /本机桌面窗口操作功能当前未启用/u, '关闭时如实提示未启用且禁止改用脚本绕过');
  }
  assert.equal(starts(), 0, '普通对话不启动 helper');
  assert.equal(bridge.simulate.requests.length, 0);
  assert.equal(bridge.simulate.captures.count, 0);

  const view = await api('/computer-use');
  assert.equal(view.config.enabled, false);
  assert.equal(view.config.stagePolicy, 'adaptive');
  assert.equal(view.config.stage, 'm3');
  assert.equal(view.host.available, true);
  assert.deepEqual(view.tools, []);
  assert.equal(view.lease, null);
  const state = await api('/computer-use/sessions/' + sessionId);
  assert.equal(state.supported, true);
  assert.equal(state.enabled, false);
  assert.equal(state.binding, null);
  assert.equal(state.blockingReason, 'not_bound');
});

test('启用后内置 Agent 经审批绑定窗口、语义观察并执行可逆动作；语义模式零采集，落库事件不含输入正文',
  { timeout: 60000 }, async t => {
    const { bridge, starts } = countedBridge();
    const approvals = [];
    const requests = [];
    const { api, session, run } = await setup(t, bridge, ({ body, toolCount, write }) => {
      requests.push(body);
      switch (toolCount) {
        case 0: writeToolCalls(write, ['desktop_list_targets', {}]); break;
        case 1: {
          const { targets } = lastToolOutput(body);
          writeToolCalls(write, ['desktop_observe', {
            targetRef: targets.find(target => target.appId === 'com.example.notes').targetRef,
            scope: { capabilities: ['read', 'act'] },
          }]);
          break;
        }
        case 2: {
          const observation = lastToolOutput(body);
          const toggle = observation.elements.find(element => element.name === '自动保存');
          writeToolCalls(write, ['desktop_act', {
            windowBindingId: observation.windowBindingId, observationId: observation.observationId,
            action: { actionId: 'a1', kind: 'click', elementId: toggle.elementId, purpose: '打开自动保存' },
          }]);
          break;
        }
        case 3: writeToolCalls(write, ['desktop_read', { windowBindingId: boundOutput(body).windowBindingId, mode: 'text', maxChars: 200 }]);
          break;
        case 4: writeToolCalls(write, ['desktop_status', {}]); break;
        default: write({ content: '已打开自动保存。' }, 'stop');
      }
      return true;
    }, 30000);
    const view = await api('/computer-use', 'PATCH', { enabled: true });
    assert.deepEqual(view.tools, m1Tools, '无视觉模型且未开图像去向时仅注册 9 个核心语义工具');
    const sessionId = await session();

    const events = await run(sessionId, '帮我把记事本的自动保存打开', async ({ type, data }) => {
      if (type === 'approval_required') {
        approvals.push(data);
        await new Promise(resolve => setTimeout(resolve, 10_000));
        await api('/approvals/' + data.approvalId + '/resolve', 'POST', { decision: 'allow_once' });
      }
    });

    assert.equal(approvals.length, 1, '只在首次绑定时确认一次');
    assert.equal(approvals[0].toolName, 'desktop_observe');
    assert.equal(approvals[0].allowSession, true, '常规窗口绑定支持当前会话允许常规操作');
    assert.equal(approvals[0].sessionGrantLabel, '当前会话允许常规操作');
    assert.equal(approvals[0].riskLevel, 'L2');
    assert.match(approvals[0].commandOrPath, /Notes/u, '审批卡写明目标应用与窗口');
    assert.match(approvals[0].detail, /允许本次/u);

    const results = events.filter(event => event.type === 'tool_result').map(event => event.data);
    const observe = results.find(event => event.toolName === 'desktop_observe');
    assert.equal(observe.ok, true);
    const metrics = events.at(-1).data.stats.lastTurnTelemetry;
    t.diagnostic(JSON.stringify({ metrics, observeMs: observe.durationMs }));
    assert.equal(metrics.approvals, 1);
    assert.equal(metrics.desktopActions, 1);
    assert.equal(metrics.desktopScreenshots, 0);
    assert.equal(metrics.modelRequests, requests.length);
    assert.equal(metrics.toolCalls, results.length);
    assert.ok(metrics.approvalWaitMs >= 9900 && metrics.approvalWaitMs < 12000);
    assert.ok(observe.durationMs < 2000 && metrics.toolDurationMs < 2000, '工具与单条回执均排除 10 秒人工等待');
    assert.ok(metrics.setupMs + metrics.approvalWaitMs + metrics.modelRequestMs + metrics.retryMs +
      metrics.toolDurationMs + metrics.validationMs <= metrics.totalElapsedMs);
    assert.ok(observe.output.windowBindingId);
    const secure = observe.output.elements.find(element => element.name === '密码');
    assert.equal(secure.role, 'secure_text_field');
    assert.equal(secure.value, undefined, '安全输入框的值永不返回');
    assert.equal(secure.actions.length, 0, '安全输入框不允许写入');
    assert.equal(observe.output.elements.find(element => element.name === '标题').value, undefined, '默认不返回输入框的值');
    const act = results.find(event => event.toolName === 'desktop_act');
    assert.equal(act.ok, true);
    assert.equal(act.output.receipts.length, 1);
    assert.equal(act.output.receipts[0].state, 'verified');
    assert.equal(act.output.receipts[0].targetName, '自动保存');
    const read = results.find(event => event.toolName === 'desktop_read');
    assert.equal(read.ok, true);
    assert.ok(read.output.text.length > 0, '直读拿到正文');
    assert.equal(results.some(event => event.toolName === 'desktop_status'), true);

    const actCall = events.find(event => event.type === 'tool_call' && event.data.toolName === 'desktop_act').data;
    assert.equal(actCall.args.action.kind, 'click');
    assert.equal(actCall.args.action.purpose, '打开自动保存');
    assert.equal(actCall.args.observationId, undefined, '工具调用事件只保留脱敏后的参数');

    assert.equal(starts(), 1, '首次实际调用才启动 helper');
    assert.equal(bridge.simulate.captures.count, 0, '语义模式不采集画面');
    assert.equal(requests[0].tools.some(tool => tool.function.name === 'desktop_observe'), true);
    assert.equal(JSON.stringify(requests[0].messages[0]).includes('desktop_list_targets'), true, '启用后才注入使用规则');
    assert.equal(requests.some(body => JSON.stringify(body).includes(pngPrefix)), false, '未授权视觉时不向模型发送任何画面');

    // 轮次结束后本轮授权结束：租约经 helper 确认后释放。
    for (let i = 0; i < 100 && (await api('/computer-use/sessions/' + sessionId)).binding; i++) {
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    const settled = await api('/computer-use/sessions/' + sessionId);
    assert.equal(settled.binding, null);
    assert.equal(bridge.simulate.stops() >= 1, true);

    const stored = await api('/sessions/' + sessionId + '/events');
    const serialized = JSON.stringify(stored);
    assert.equal(serialized.includes('iVBORw0KGgo'), false, '会话历史不含图像字节');
    assert.equal(serialized.includes('secret-value'), false, '安全输入框的值不进入会话历史');
    const storedResults = stored.filter(event => event.type === 'tool_result').map(event => event.payload);
    assert.equal(storedResults.some(event => event.toolName === 'desktop_observe'), true);
    assert.match(storedResults.find(event => event.toolName === 'desktop_read').output.text, /正文/u);
  });

test('正常对话入口：后置验证异常记为失败，保留单次派发且模型不会自动重做动作',
  { timeout: 60000 }, async t => {
    const { bridge } = countedBridge({
      respond(method) {
        if (method === 'window/wait') throw new Error('postcondition unavailable');
        return undefined;
      },
    });
    const modelRequests = [];
    const { api, session, run } = await setup(t, bridge, ({ body, toolCount, write }) => {
      modelRequests.push(toolCount);
      switch (toolCount) {
        case 0: writeToolCalls(write, ['desktop_list_targets', {}]); break;
        case 1: {
          const { targets } = lastToolOutput(body);
          writeToolCalls(write, ['desktop_observe', {
            targetRef: targets.find(target => target.appId === 'com.example.notes').targetRef,
            scope: { capabilities: ['read', 'act'] },
          }]);
          break;
        }
        case 2: {
          const observation = lastToolOutput(body);
          const title = observation.elements.find(element => element.name === '标题');
          writeToolCalls(write, ['desktop_act', {
            windowBindingId: observation.windowBindingId, observationId: observation.observationId,
            action: { actionId: 'postcondition-error', kind: 'set_value', elementId: title.elementId, value: '007', purpose: '改标题' },
            waitFor: { elementId: title.elementId, valueEquals: '007', timeoutMs: 200 },
          }]);
          break;
        }
        default: write({ content: '动作已派发，但结果尚未核实。' }, 'stop');
      }
      return true;
    });
    await api('/computer-use', 'PATCH', { enabled: true });
    const sessionId = await session();
    const events = await run(sessionId, '把记事本标题改为 007 并确认结果', async ({ type, data }) => {
      if (type === 'approval_required') await api('/approvals/' + data.approvalId + '/resolve', 'POST', { decision: 'allow_once' });
    });
    const results = events.filter(event => event.type === 'tool_result').map(event => event.data);
    const acts = results.filter(event => event.toolName === 'desktop_act');
    assert.equal(acts.length, 1);
    assert.equal(acts[0].ok, false, '后置验证异常不能统计为工具成功');
    assert.match(acts[0].summary, /动作已派发.*后置条件未核实.*不要重复动作/u);
    assert.equal(acts[0].output.receipts[0].state, 'verified', '动作自身回执仍是真实的已核实派发结果');
    assert.deepEqual(acts[0].output.postcondition, { status: 'unverified', reason: 'verification_error' });
    assert.equal(bridge.simulate.requests.filter(request => request.method === 'window/act').length, 1,
      '验证异常后不得自动重复派发动作');
    assert.equal(modelRequests.length, 4, '模型只收到一次失败回执并直接结束，没有追加动作');
    const metrics = events.at(-1).data.stats.lastTurnTelemetry;
    assert.equal(metrics.desktopActions, 1);
    assert.equal(metrics.toolFailures, 1);
    assert.equal(metrics.toolCalls, results.length);
  });

test('M3 截图：画面只进入紧随其后的那次模型请求，历史与工具事件只保留句柄', { timeout: 60000 }, async t => {
  const { bridge } = countedBridge();
  const requests = [];
  const { api, session, run } = await setup(t, bridge, ({ body, toolCount, write }) => {
    requests.push({ toolCount, hasImage: JSON.stringify(body).includes(pngPrefix), userImages: body.messages
      .filter(message => message.role === 'user' && Array.isArray(message.content))
      .flatMap(message => message.content.filter(part => part.type === 'image_url')) });
    switch (toolCount) {
      case 0: writeToolCalls(write, ['desktop_list_targets', {}]); break;
      case 1: {
        const { targets } = lastToolOutput(body);
        writeToolCalls(write, ['desktop_observe', {
          targetRef: targets.find(target => target.appId === 'com.example.notes').targetRef,
          scope: { capabilities: ['read', 'vision'] },
        }]);
        break;
      }
      case 2: writeToolCalls(write, ['desktop_screenshot', { windowBindingId: lastToolOutput(body).windowBindingId }]); break;
      case 3: writeToolCalls(write, ['desktop_status', {}]); break;
      default: write({ content: '已看清界面。' }, 'stop');
    }
    return true;
  });
  const view = await api('/computer-use', 'PATCH', { enabled: true, stage: 'm3', sessionImageProjection: true });
  assert.equal(view.tools.includes('desktop_screenshot'), true);
  assert.equal(view.tools.includes('desktop_locate'), false, '没有视觉模型时不注册视觉定位');
  const sessionId = await session();
  const events = await run(sessionId, '看一下记事本现在长什么样', async ({ type, data }) => {
    if (type === 'approval_required') await api('/approvals/' + data.approvalId + '/resolve', 'POST', { decision: 'allow_once' });
  });

  assert.equal(events.at(-1).data.stats.lastTurnTelemetry.desktopScreenshots, 1);
  assert.equal(bridge.simulate.captures.count, 1, '只在视觉观察期捕获一次');
  const shot = events.find(event => event.type === 'tool_result' && event.data.toolName === 'desktop_screenshot');
  assert.equal(shot.data.ok, true);
  assert.ok(shot.data.output.screenshotId);
  assert.equal(JSON.stringify(shot).includes('iVBORw0KGgo'), false, '工具事件只保存句柄');
  // 截图后的第一次模型请求带画面（以临时的用户图片消息），再下一步就不再携带。
  assert.equal(requests.find(request => request.toolCount === 3).hasImage, true);
  assert.equal(requests.find(request => request.toolCount === 3).userImages.length, 1);
  assert.equal(requests.find(request => request.toolCount === 2).hasImage, false);
  assert.equal(requests.find(request => request.toolCount === 4).hasImage, false, '模型回应后画面即释放');
  assert.equal((await api('/sessions/' + sessionId + '/events')).some(event => JSON.stringify(event).includes('iVBORw0KGgo')), false);
});

test('外部 Agent 经编排 MCP 使用同一 Manager：授权、审计、图片投影与令牌撤销', { timeout: 60000 }, async t => {
  const rig = await createDesktopRig(t, { config: { stage: 'm3', sessionImageProjection: true } });
  const hostTools = new SessionHostTools({
    store: rig.store, snapshots: new Snapshots(rig.store, rig.home), browser: { get: () => ({ supported: false }) },
    gate: rig.gate, publish() {}, denials: {
      wasDeniedInTurn: () => false, noteDeniedOperation() {},
    }, desktop: rig.manager,
  });
  const context = { sessionId: rig.session.id, turnId: 'external-turn', depth: 0, masterHarness: 'codex', signal: new AbortController().signal };
  const server = await new OrchestratorMcpServer({
    listAgents: () => [], readSessionHistory: scope => scope,
  }, scope => scope.turnId === 'external-turn', hostTools).start();
  t.after(() => server.close());
  const token = server.issueSessionToken(context);
  const rpc = async (method, params) => {
    const response = await fetch(server.url, {
      method: 'POST', signal: AbortSignal.timeout(15000),
      headers: {
        'Content-Type': 'application/json', Authorization: 'Bearer ' + token, Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ id: 1, jsonrpc: '2.0', method, params }),
    });
    if (response.status !== 200) return { status: response.status };
    return (await response.json()).result;
  };

  const listed = await rpc('tools/list', {});
  for (const name of [...m1Tools, 'desktop_screenshot']) {
    assert.equal(listed.tools.some(tool => tool.name === name), true, '外部 Agent 看到与内置 Agent 相同的工具：' + name);
  }
  const status = await rpc('tools/call', { name: 'desktop_status', arguments: {} });
  assert.equal(status.structuredContent.result.supported, true);
  assert.equal(status.structuredContent.result.binding, null);

  const targets = (await rpc('tools/call', { name: 'desktop_list_targets', arguments: {} })).structuredContent.result;
  const targetRef = targets.targets.find(target => target.appId === 'com.example.notes').targetRef;
  const observing = rpc('tools/call', { name: 'desktop_observe', arguments: { targetRef, scope: { capabilities: ['read', 'vision'] } } });
  const approval = await rig.nextApproval();
  assert.equal(approval.toolName, 'desktop_observe');
  rig.gate.resolve(approval.approvalId, 'allow_once');
  const observation = (await observing).structuredContent.result;
  assert.ok(observation.windowBindingId);
  assert.equal(rig.manager.publicState(rig.session.id).binding.windowBindingId, observation.windowBindingId,
    '外部 Agent 与内置 Agent 共用同一份绑定和租约');

  // 未授权「向外部 Agent 返回图像」：截图只返回句柄与说明，不发送图片内容。
  rig.store.patchComputerUseConfig({ externalImageProjection: false });
  const denied = await rpc('tools/call', { name: 'desktop_screenshot', arguments: { windowBindingId: observation.windowBindingId } });
  assert.equal(denied.content.some(part => part.type === 'image'), false);
  assert.equal(JSON.stringify(denied.content).includes('iVBORw0KGgo'), false);
  assert.match(denied.content[0].text, /截图未投影/u);

  rig.store.patchComputerUseConfig({ externalImageProjection: true });
  const projected = await rpc('tools/call', { name: 'desktop_screenshot', arguments: { windowBindingId: observation.windowBindingId } });
  assert.equal(projected.structuredContent.result.projection, 'external', '外部 Agent 通道必须准确上报 external 投影去向');
  const image = projected.content.find(part => part.type === 'image');
  assert.equal(image.mimeType, 'image/png');
  assert.equal(image.data, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64').toString('base64'));
  assert.equal(JSON.stringify(projected.structuredContent).includes('iVBORw0KGgo'), false, '结构化结果只有句柄');

  const trace = rig.store.events(rig.session.id)
    .filter(event => event.type === 'tool_result' && event.payload.toolName === 'creaone_computer_use_trace').map(event => event.payload);
  assert.ok(trace.length >= 5, '每次宿主工具调用都有一条审计记录');
  assert.equal(trace.every(event => event.output === null), true, '审计记录不复制窗口内容、输入或截图');
  assert.equal(trace.every(event => event.callId.startsWith('creaone-computer-use:')), true);
  assert.equal(JSON.stringify(trace).includes('测试文稿'), false, '审计记录不含窗口标题');
  assert.equal(JSON.stringify(trace).includes('iVBOR'), false, '审计记录不含图像');

  // 令牌撤销即本轮授权结束。
  server.revokeSessionToken(token);
  for (let i = 0; i < 100 && rig.manager.publicState(rig.session.id).binding; i++) {
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.equal(rig.manager.publicState(rig.session.id).binding, null);
  assert.equal((await rpc('tools/list', {})).status, 401);
});

test('内置 Agent：dispatched 动作记为成功，纯文本模型遇临时截图自动降级继续', { timeout: 60000 }, async t => {
  const { bridge } = countedBridge();
  let sawImageRejected = false;
  const { api, session, run } = await setup(t, bridge, ({ body, toolCount, write, res }) => {
    const hasImage = JSON.stringify(body).includes(pngPrefix);
    if (hasImage && !sawImageRejected) {
      sawImageRejected = true;
      res.write('data: ' + JSON.stringify({ error: { message: 'This model does not support image input' } }) + '\n\n');
      res.end();
      return 'hold';
    }
    switch (toolCount) {
      case 0: writeToolCalls(write, ['desktop_list_targets', {}]); break;
      case 1: {
        const { targets } = lastToolOutput(body);
        writeToolCalls(write, ['desktop_observe', {
          targetRef: targets.find(target => target.appId === 'com.example.notes').targetRef,
          scope: { capabilities: ['read', 'act', 'vision'] },
        }]);
        break;
      }
      case 2: {
        const observation = lastToolOutput(body);
        const title = observation.elements.find(element => element.name === '标题');
        writeToolCalls(write, ['desktop_act', {
          windowBindingId: observation.windowBindingId, observationId: observation.observationId,
          action: { actionId: 'scroll-1', kind: 'scroll', elementId: title.elementId, purpose: '滚动标题' },
        }]);
        break;
      }
      case 3: {
        writeToolCalls(write, ['desktop_screenshot', { windowBindingId: boundOutput(body).windowBindingId }]);
        break;
      }
      default: write({ content: '已降级纯文本继续完成。' }, 'stop');
    }
    return true;
  });
  await api('/computer-use', 'PATCH', { enabled: true, stage: 'm3', sessionImageProjection: true });
  const sessionId = await session();
  const events = await run(sessionId, '滚动标题并尝试截图', async ({ type, data }) => {
    if (type === 'approval_required') await api('/approvals/' + data.approvalId + '/resolve', 'POST', { decision: 'allow_once' });
  });
  assert.equal(sawImageRejected, true, '确实触发过一次纯文本模型拒收临时截图');
  const actEvent = events.find(event => event.type === 'tool_result' && event.data.toolName === 'desktop_act').data;
  assert.equal(actEvent.output.receipts[0].state, 'dispatched');
  assert.equal(actEvent.ok, true, 'dispatched 动作在内置 Agent 中应记为成功');
  assert.equal(actEvent.summary, '动作已发出，请用附带观察核对结果');
  const completed = events.find(event => event.type === 'turn_completed');
  assert.ok(completed, '降级后轮次应正常完成');
});

test('外部引擎通道：read_only、个人助手话题与受限 botId 轮次不暴露也不允许调用 desktop_* 工具', { timeout: 20000 }, async t => {
  const rig = await createDesktopRig(t, { config: { enabled: true, stage: 'm3' } });
  const snapshots = new Snapshots(rig.home);
  const hostTools = new SessionHostTools({
    store: rig.store, snapshots, browser: { get: () => ({ supported: false }) }, gate: rig.gate,
    publish() {}, desktop: rig.manager,
  });
  const baseContext = {
    sessionId: rig.session.id, turnId: rig.turnId, masterHarness: 'codex', depth: 0,
    signal: new AbortController().signal,
  };
  const normalNames = hostTools.tools(baseContext).map(tool => tool.name);
  assert.ok(normalNames.includes('desktop_list_targets'), '普通用户外部轮次应暴露 desktop_* 工具');

  const readOnlyNames = hostTools.tools({ ...baseContext, permissionCap: 'read_only' }).map(tool => tool.name);
  assert.equal(readOnlyNames.some(name => name.startsWith('desktop_')), false, 'read_only 轮次不得暴露 desktop_*');

  const botNames = hostTools.tools({ ...baseContext, botId: 'bot-guardian-1' }).map(tool => tool.name);
  assert.equal(botNames.some(name => name.startsWith('desktop_')), false, '受限 botId 轮次不得暴露 desktop_*');

  // 真实个人助手话题（home 与 extra）均不得暴露或直接调用 desktop_* 工具。
  const homeTopicSession = rig.store.createSession({ workspaceId: rig.session.workspaceId, title: '助手主对话' });
  rig.store.run(
    `INSERT OR IGNORE INTO assistant_topics(session_id, topic_kind, created_at, updated_at)
     VALUES (?, 'home', ?, ?)`,
    homeTopicSession.id, new Date().toISOString(), new Date().toISOString(),
  );
  const extraTopicSession = rig.store.createSession({ workspaceId: rig.session.workspaceId, title: '助手独立话题' });
  rig.store.run(
    `INSERT INTO assistant_topics(session_id, topic_kind, created_at, updated_at)
     VALUES (?, 'extra', ?, ?)`,
    extraTopicSession.id, new Date().toISOString(), new Date().toISOString(),
  );
  for (const topicSession of [homeTopicSession, extraTopicSession]) {
    const topicNames = hostTools.tools({ ...baseContext, sessionId: topicSession.id }).map(tool => tool.name);
    assert.equal(topicNames.some(name => name.startsWith('desktop_')), false, `${topicSession.title} 不得暴露 desktop_*`);
  }

  // 即使直接绕过 ListTools 强行执行，desktopTool 内部也必须再次拒绝。
  const listTargets = hostTools.tools(baseContext).find(tool => tool.name === 'desktop_list_targets');
  assert.ok(listTargets);
  const spec = { description: 'test', schema: listTargets.schema, run: () => { throw new Error('不应执行'); }, assess: () => ({ riskLevel: 'L1', commandOrPath: 'test' }) };
  await assert.rejects(hostTools['desktopTool']('desktop_list_targets', spec, { ...baseContext, permissionCap: 'read_only' }).run({}), error => error.code === 40301);
  await assert.rejects(hostTools['desktopTool']('desktop_list_targets', spec, { ...baseContext, botId: 'bot-guardian-1' }).run({}), error => error.code === 40301);
  await assert.rejects(hostTools['desktopTool']('desktop_list_targets', spec, { ...baseContext, sessionId: homeTopicSession.id }).run({}), error => error.code === 40301);
  await assert.rejects(hostTools['desktopTool']('desktop_list_targets', spec, { ...baseContext, sessionId: extraTopicSession.id }).run({}), error => error.code === 40301);
});

test('统一实时提示与自然语言无工具名任务：不额外调用模型分类，路由支持刷新权限', { timeout: 30000 }, async t => {
  const { bridge } = countedBridge({
    permissions: { accessibility: true, screenRecording: false, inputObservation: false },
  });
  let modelCalls = 0;
  const { api, session, run, fake } = await setup(t, bridge, ({ body, toolCount, write }) => {
    modelCalls += 1;
    switch (toolCount) {
      case 0: writeToolCalls(write, ['desktop_list_targets', {}]); break;
      case 1: {
        const { targets } = lastToolOutput(body);
        writeToolCalls(write, ['desktop_observe', {
          targetRef: targets.find(target => target.appId === 'com.example.notes').targetRef,
          scope: { capabilities: ['read'] },
        }]);
        break;
      }
      case 2: writeToolCalls(write, ['desktop_read', { windowBindingId: boundOutput(body).windowBindingId, mode: 'text', maxChars: 200 }]); break;
      default: write({ content: '已读取当前打开的记事本正文。' }, 'stop');
    }
    return true;
  });
  await api('/computer-use', 'PATCH', { enabled: true });
  const sessionId = await session();
  // 自然语言提示词中不包含任何 desktop_* 或 Computer Use 字样。
  await run(sessionId, '帮我读取当前打开的记事本内容', async ({ type, data }) => {
    if (type === 'approval_required') await api('/approvals/' + data.approvalId + '/resolve', 'POST', { decision: 'allow_once' });
  });
  const sys = JSON.stringify(fake.contexts[0].messages[0]);
  assert.match(sys, /操作已打开的桌面应用/u);
  assert.match(sys, /明确指定操作已打开的真实浏览器窗口/u);
  assert.match(sys, /代码修改、文件处理、构建命令和 API 查询继续优先使用/u);
  assert.equal(modelCalls, 4, '无额外分类模型请求，仅正常工具往返与最终回复');

  const refreshed = await api('/computer-use/permissions/refresh', 'POST', { restartHelper: false, sessionId });
  assert.equal(refreshed.permissions.accessibility, true);
  assert.equal(refreshed.permissions.screenRecording, false);
  assert.equal(refreshed.view.config.enabled, true);
});

test('阶段感知工具 schema：M1 不暴露未开放参数与真实键鼠；M2 开放微批/delta/分页并显著收敛调用次数',
  { timeout: 60000 }, async t => {
    const apps = sampleDesktop();
    apps[0].windows[0].elements.push(
      { path: [9], role: 'tab', name: '详情页', enabled: true, actions: ['press', 'click'] },
      { path: [10], role: 'button', name: '查看详情', enabled: true, actions: ['press', 'click'] },
    );
    const { bridge } = countedBridge({ apps });
    const capturedTools = {};
    const { api, session, run } = await setup(t, bridge, ({ body, toolCount, write }) => {
      const stageKey = body.tools?.some(tool => tool.function.name === 'desktop_screenshot') ? 'm3'
        : JSON.stringify(body.tools?.find(tool => tool.function.name === 'desktop_act')?.function?.parameters ?? {}).includes('"steps"') ? 'm2' : 'm1';
      capturedTools[stageKey] = Object.fromEntries(
        (body.tools ?? []).filter(tool => tool.function.name.startsWith('desktop_'))
          .map(tool => [tool.function.name, tool.function.parameters]),
      );
      if (stageKey === 'm2') {
        switch (toolCount) {
          case 0: writeToolCalls(write, ['desktop_list_targets', { query: '测试文稿' }]); break;
          case 1: {
            const ref = lastToolOutput(body).targets[0].windows[0].targetRef;
            writeToolCalls(write, ['desktop_observe', { targetRef: ref, scope: { capabilities: ['read', 'act'] } }]);
            break;
          }
          case 2: writeToolCalls(write, ['desktop_read', { windowBindingId: boundOutput(body).windowBindingId, mode: 'text', maxChars: 200 }]); break;
          case 3: writeToolCalls(write, ['desktop_read', { windowBindingId: boundOutput(body).windowBindingId, mode: 'table', maxChars: 500 }]); break;
          case 4: {
            const obs = body.messages.filter(m => m.role === 'tool').map(m => JSON.parse(m.content).output).find(o => o.observationId);
            writeToolCalls(write, ['desktop_act', {
              windowBindingId: obs.windowBindingId, observationId: obs.observationId, observeAfter: true,
              steps: [
                { actionId: 'c1', kind: 'click', elementId: obs.elements.find(e => e.name === '自动保存').elementId, purpose: '勾选自动保存' },
                { actionId: 'c2', kind: 'set_value', elementId: obs.elements.find(e => e.name === '标题').elementId, value: '界面联调', purpose: '修改标题' },
                { actionId: 'c3', kind: 'click', elementId: obs.elements.find(e => e.name === '详情页').elementId, purpose: '切换详情页' },
                { actionId: 'c4', kind: 'click', elementId: obs.elements.find(e => e.name === '查看详情').elementId, purpose: '打开常规详情' },
              ],
            }]);
            break;
          }
          case 5: {
            const res = lastToolOutput(body);
            const save = res.observation.elements.find(e => e.name === '保存');
            writeToolCalls(write, ['desktop_act', {
              windowBindingId: res.windowBindingId, observationId: res.observation.observationId, observeAfter: true,
              action: { actionId: 'save-1', kind: 'click', elementId: save.elementId, purpose: '点击保存' },
            }]);
            break;
          }
          default: write({ content: 'M2 收敛流程完成。' }, 'stop');
        }
        return true;
      }
      write({ content: 'ok' }, 'stop');
      return true;
    });

    // M1：验证未开放参数与真实键鼠字段全部移除。
    await api('/computer-use', 'PATCH', { enabled: true, stage: 'm1' });
    const s1 = await session();
    await run(s1, '测试 M1 schema');
    const m1 = capturedTools.m1;
    assert.ok(m1.desktop_observe.properties.mode === undefined, 'M1 不暴露 delta mode');
    assert.ok(m1.desktop_observe.properties.baseObservationId === undefined, 'M1 不暴露 baseObservationId');
    assert.ok(m1.desktop_read.properties.allowPaginate === undefined, 'M1 不暴露 allowPaginate');
    assert.ok(m1.desktop_read.properties.maxPages === undefined, 'M1 不暴露 maxPages');
    assert.ok(m1.desktop_read.properties.cursor === undefined, 'M1 不暴露 cursor');
    assert.ok(m1.desktop_act.properties.steps === undefined, 'M1 不暴露微批 steps');
    const m1ActStr = JSON.stringify(m1.desktop_act);
    assert.equal(m1ActStr.includes('click_point'), false, 'M1 不暴露 click_point');
    assert.equal(m1ActStr.includes('"press"'), false, 'M1 不暴露 press');
    const m1ScopeStr = JSON.stringify(m1.desktop_observe.properties.scope);
    assert.equal(m1ScopeStr.includes('drive'), false, 'M1 不暴露 drive 模式');
    assert.equal(m1ScopeStr.includes('paginate'), false, 'M1 不暴露 paginate 能力');
    assert.equal(m1ScopeStr.includes('vision'), false, 'M1 不暴露 vision 能力');
    assert.equal(m1ScopeStr.includes('coordinate'), false, 'M1 不暴露 coordinate 能力');

    // M2：开放微批/delta/翻页；完整访问模式下首次目标窗口授权后，保存不再二次弹窗，全程仅 1 次绑定审批。
    await api('/computer-use', 'PATCH', { enabled: true, stage: 'm2' });
    const s2 = await session('full');
    const m2Approvals = [];
    const events = await run(s2, '完整测试表单与切换页面并保存', async ({ type, data }) => {
      if (type === 'approval_required') {
        m2Approvals.push(data);
        const decision = data.allowSession ? 'allow_session' : 'allow_once';
        await api('/approvals/' + data.approvalId + '/resolve', 'POST', { decision });
      }
    });
    const m2Calls = events.filter(event => event.type === 'tool_call');
    assert.equal(m2Calls.length, 6, 'M2 完整读表+读正文+勾选+改标题+切换页面+保存应收敛为 6 次工具调用');
    assert.equal(m2Approvals.length, 1, '完整访问模式下常规操作与保存应仅在首次目标窗口绑定时确认 1 次');
    const m2ScopeStr = JSON.stringify(capturedTools.m2.desktop_observe.properties.scope);
    assert.equal(m2ScopeStr.includes('drive'), false, 'M2 不暴露 drive 模式');
    assert.equal(m2ScopeStr.includes('vision'), false, 'M2 不暴露 vision 能力');
  });

test('内置与外部 Agent 统一契约与遥测：execution.computerUse 一致记录，缺权限第 1 次即收敛停止',
  { timeout: 60000 }, async t => {
    const { bridge } = countedBridge({
      permissions: { accessibility: false, screenRecording: false, inputObservation: false },
    });
    const { api, session, run } = await setup(t, bridge, ({ body, toolCount, write }) => {
      switch (toolCount) {
        case 0: writeToolCalls(write, ['desktop_list_targets', { query: '测试文稿' }]); break;
        case 1: {
          const ref = lastToolOutput(body).targets[0].windows[0].targetRef;
          writeToolCalls(write, ['desktop_observe', { targetRef: ref, scope: { capabilities: ['read'] } }]);
          break;
        }
        default: write({ content: '检测到缺少辅助功能权限，请授权后继续。' }, 'stop');
      }
      return true;
    });
    await api('/computer-use', 'PATCH', { enabled: true });
    const s = await session();
    const events = await run(s, '读取测试文稿窗口内容');
    const obsRes = events.find(event => event.type === 'tool_result' && event.data.toolName === 'desktop_observe');
    assert.ok(obsRes);
    assert.equal(obsRes.data.ok, false);
    assert.equal(obsRes.data.execution?.backend, 'desktop');
    assert.equal(obsRes.data.execution?.computerUse?.capability, 'semantic');
    assert.ok(obsRes.data.execution?.computerUse?.recoveryHint, '失败应附带可读恢复建议');
    const observeCalls = events.filter(event => event.type === 'tool_call' && event.data.toolName === 'desktop_observe');
    assert.equal(observeCalls.length, 1, '缺系统权限第 1 次应立即收敛停止，不反复重试');
  });

test('P1-4 独立复现：collapseStaleDesktopObservations 仅折叠过期控件树，完整保留多页 desktop_read 业务数据', () => {
  const page1 = { page: 1, rows: Array.from({ length: 80 }, (_, i) => ({ id: i, text: `第1页数据行-${i}` })) };
  const page2 = { page: 2, rows: Array.from({ length: 80 }, (_, i) => ({ id: i + 80, text: `第2页数据行-${i}` })) };
  const page3 = { page: 3, rows: Array.from({ length: 80 }, (_, i) => ({ id: i + 160, text: `第3页数据行-${i}` })) };
  assert.ok(JSON.stringify(page1).length > 2000);
  const messages = [
    { role: 'tool', content: [{ type: 'tool-result', toolCallId: 'o1', toolName: 'desktop_observe', output: { type: 'json', value: { observationId: 'obs1', elements: [{ elementId: 'e1' }] } } }] },
    { role: 'tool', content: [{ type: 'tool-result', toolCallId: 'r1', toolName: 'desktop_read', output: { type: 'json', value: page1 } }] },
    { role: 'tool', content: [{ type: 'tool-result', toolCallId: 'o2', toolName: 'desktop_observe', output: { type: 'json', value: { observationId: 'obs2', elements: [{ elementId: 'e2' }] } } }] },
    { role: 'tool', content: [{ type: 'tool-result', toolCallId: 'r2', toolName: 'desktop_read', output: { type: 'json', value: page2 } }] },
    { role: 'tool', content: [{ type: 'tool-result', toolCallId: 'o3', toolName: 'desktop_observe', output: { type: 'json', value: { observationId: 'obs3', elements: [{ elementId: 'e3' }] } } }] },
    { role: 'tool', content: [{ type: 'tool-result', toolCallId: 'r3', toolName: 'desktop_read', output: { type: 'json', value: page3 } }] },
  ];
  collapseStaleDesktopObservations(messages);
  assert.deepEqual(messages[0].content[0].output.value.elements, [], '较早 desktop_observe 控件数组应折叠');
  assert.deepEqual(messages[2].content[0].output.value.elements, [], '次早 desktop_observe 控件数组应折叠');
  assert.deepEqual(messages[4].content[0].output.value.elements, [{ elementId: 'e3' }], '最新 desktop_observe 应完整保留');
  assert.deepEqual(messages[1].content[0].output.value, page1, '第 1 页 desktop_read 必须完整保留');
  assert.deepEqual(messages[3].content[0].output.value, page2, '第 2 页 desktop_read 必须完整保留');
  assert.deepEqual(messages[5].content[0].output.value, page3, '第 3 页 desktop_read 必须完整保留');
});
