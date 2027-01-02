import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createKeychain } from '../electron/keychain.ts';
import { stream } from '../scripts/verify-smoke.mjs';
import { BrowserManager } from '../src/runtime/browser-manager.ts';
import { startRuntime } from './runtime-test-support.mjs';
import { ApiError } from '../src/shared/errors.ts';
import { browserToolSpecs } from '../src/tools/browser-tools.ts';
import { memoryBrowser, screenshot } from './fixtures/browser-bridge.mjs';
import { startFakeModel, writeToolCalls } from './fixtures/fake-model.mjs';

async function setup(t, respond, browser = memoryBrowser()) {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-browser-')));
  const runtime = await startRuntime({ host: { ...createKeychain(), browser }, home });
  const fake = respond && await startFakeModel({ respond });
  t.after(async () => {
    await runtime.close();
    await fake?.close();
    rmSync(home, { recursive: true, force: true });
  });
  const { baseUrl, token } = runtime.config;
  const headers = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' };
  const raw = (path, method = 'GET', body) => fetch(baseUrl + path, {
    method, headers, body: JSON.stringify(body), signal: AbortSignal.timeout(8000),
  });
  const api = async (...args) => {
    const { code, data, message } = await (await raw(...args)).json();
    assert.equal(code, 0, message);
    return data;
  };
  async function session() {
    const { id } = await api('/sessions', 'POST', { workspaceId: 'personal', title: '浏览器测试' });
    return '/sessions/' + id;
  }
  const connect = async route => stream(await raw(route + '/stream'));
  if (fake) await api('/models', 'POST', { apiType: 'openai-compatible', baseUrl: fake.baseUrl,
    apiKey: 'smoke-secret', name: '主模型', models: ['primary'], isDefault: true });
  return { api, raw, session, browser, connect, fake };
}

async function collect(live, onEvent) {
  const events = [];
  for await (const event of live) {
    assert.notEqual(event.type, 'turn_error', JSON.stringify(event.data));
    events.push(event);
    await onEvent?.(event);
    if (event.type === 'turn_completed') return events;
  }
  assert.fail('未收到轮次完成事件');
}

test('浏览器 REST 隔离两个会话并拒绝过期观察及危险协议', async t => {
  const { api, raw, session, browser, connect } = await setup(t);
  const a = await session();
  const b = await session();
  const path = a + '/browser';
  const state = await api(path);
  assert.equal(state.supported, true);
  assert.equal(state.isOpen, false);
  for (const url of ['javascript:alert(1)', 'file:///tmp/test', 'data:text/html,test', 'chrome://settings']) {
    const response = await raw(path + '/open', 'POST', { url });
    assert.equal(response.status, 400);
    assert.equal((await response.json()).code, 40001);
  }
  const url = 'https://example.test/';
  await api(path + '/open', 'POST', { url });
  const { sessionId } = await api(path);
  browser.storage(sessionId).set('cookie', 'work');
  const live = await connect(a);
  const first = await api(path + '/observe', 'POST', {});
  assert.equal(first.screenshotDataUrl, screenshot);
  let update;
  for await (const event of live) {
    if (event.type !== 'browser_state_updated') continue;
    update = event.data;
    break;
  }
  assert.equal(update.screenshotDataUrl, screenshot);
  const history = (await api(a + '/events')).filter(event => event.type === 'browser_state_updated');
  assert.ok(history.length > 0);
  assert.ok(!history.some(event => event.payload.screenshotDataUrl));
  const second = await api(path + '/observe', 'POST', {});
  const act = observationId => raw(path + '/act', 'POST', { observationId, action: 'click', targetId: 'button' });
  async function stale(observationId) {
    const response = await act(observationId);
    assert.equal(response.status, 409);
    const error = await response.json();
    assert.equal(error.code, 40902);
    assert.match(error.message, /^stale_observation:/u);
  }
  await stale(first.lastObservationId);
  assert.equal((await act(second.lastObservationId)).status, 200);
  await stale(second.lastObservationId);
  const third = await api(path + '/observe', 'POST', {});
  await api(path + '/open', 'POST', { url: url + 'other' });
  await stale(third.lastObservationId);
  const fourth = await api(path + '/observe', 'POST', {});
  await api(path + '/open', 'POST', { url, mode: 'ephemeral' });
  await stale(fourth.lastObservationId);
  assert.equal(browser.storage(sessionId).has('cookie'), false);
  browser.storage(sessionId).set('cookie', 'ephemeral');
  const other = await api(b + '/browser/open', 'POST', { url, mode: 'ephemeral' });
  assert.equal(browser.storage(other.sessionId).has('cookie'), false);
  await api(path + '/open', 'POST', { url, mode: 'work' });
  assert.equal(browser.storage(sessionId).get('cookie'), 'work');
  const closed = await api(path + '/close', 'POST', {});
  assert.equal(closed.isOpen, false);
  assert.equal(browser.storage(sessionId).get('cookie'), 'work');
  await api(path + '/open', 'POST', { url, mode: 'work' });
  assert.equal(browser.storage(sessionId).get('cookie'), 'work');
  assert.deepEqual(await api('/browser/work/clear', 'POST', {}), { cleared: true });
  assert.equal(browser.storage(sessionId).has('cookie'), false);
  assert.equal(browser.temporary.get(sessionId).get('cookie'), 'ephemeral');
  assert.equal((await api(path + '/visibility', 'POST', { visible: true })).isVisible, true);
  await api(a, 'DELETE');
  assert.equal(browser.temporary.has(sessionId), false);
  assert.ok(browser.closed.includes(sessionId));
  assert.equal((await raw(path)).status, 404);
});

test('工作浏览器偏好按会话生效，并可关闭且不改工作浏览器权限', { timeout: 15000 }, async t => {
  const prompts = new Map();
  const { api, session } = await setup(t, ({ body, task, write }) => {
    prompts.set(task, body.messages[0].content);
    write({ content: '完成' }, 'stop');
    return true;
  });
  const a = await session();
  const b = await session();
  const updated = await api(a, 'PATCH', { preferWorkBrowser: true });
  assert.equal(updated.preferWorkBrowser, true);
  const send = async (path, content) => {
    const accepted = await api(path + '/messages', 'POST', { content });
    for (let i = 0; i < 120; i++) {
      const events = await api(path + '/events');
      const terminal = events.find(event => event.payload.turnId === accepted.turnId &&
        ['turn_completed', 'turn_error'].includes(event.type));
      if (terminal) {
        assert.equal(terminal.type, 'turn_completed', JSON.stringify(terminal));
        return;
      }
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    assert.fail('没有收到轮次完成事件：' + content);
  };
  await send(a, '首选工作浏览器');
  await send(b, '另一会话不继承');
  assert.match(prompts.get('首选工作浏览器'), /优先使用 CreaOne 工作浏览器/u);
  assert.doesNotMatch(prompts.get('另一会话不继承'), /优先使用 CreaOne 工作浏览器/u);
  const disabled = await api(a, 'PATCH', { preferWorkBrowser: false });
  assert.equal(Boolean(disabled.preferWorkBrowser), false);
  assert.equal(disabled.permissionMode, updated.permissionMode);
  await send(a, '关闭本会话偏好');
  assert.doesNotMatch(prompts.get('关闭本会话偏好'), /优先使用 CreaOne 工作浏览器/u);
});

test('人工接管开始后拒绝关闭网页并保留接管状态', async () => {
  const browser = memoryBrowser();
  const manager = new BrowserManager({
    session: id => ({ id }),
    append() {},
  }, () => {}, browser);
  await manager.open('handoff-close', 'https://example.test/login', 'work');
  const pending = manager.handoff({
    sessionId: 'handoff-close', turnId: 'turn-1', signal: new AbortController().signal,
  }, '人工确认');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(manager.get('handoff-close').handoffRequired, true);
  assert.equal(manager.get('handoff-close').isOpen, true);
  await assert.rejects(manager.closePage('handoff-close'),
    error => error.code === 40301 && /取消或完成.*人工接管.*关闭网页/u.test(error.message));
  assert.equal(manager.get('handoff-close').handoffRequired, true);
  assert.equal(manager.get('handoff-close').isOpen, true);
  await manager.resolve('handoff-close', 'cancel');
  await assert.rejects(pending, error => error.code === 40301);
  assert.equal((await manager.closePage('handoff-close')).isOpen, false);
  await manager.close();
});

test('交还给 Agent 后自动重新观察，并使用新的观察目标交回后续动作', async () => {
  const browser = memoryBrowser();
  const manager = new BrowserManager({
    session: id => ({ id }),
    append() {},
  }, () => {}, browser);
  const scope = { sessionId: 'handoff-observe', turnId: 'turn-1', signal: new AbortController().signal };
  await manager.open(scope.sessionId, 'https://example.test/login', 'work');
  const pending = manager.handoff(scope, '人工处理登录');
  await new Promise(resolve => setImmediate(resolve));
  const oldObservation = manager.get(scope.sessionId).lastObservationId;
  const returned = await manager.resolve(scope.sessionId, 'resume');
  assert.equal(returned.handoffRequired, false);
  assert.ok(returned.lastObservationId);
  assert.notEqual(returned.lastObservationId, oldObservation);
  assert.equal(returned.elements.length, 1);
  assert.equal((await pending).lastObservationId, returned.lastObservationId);
  await manager.close();
});

test('交还成功但自动观察失败时保留交还结果并明确提示刷新', async () => {
  const base = memoryBrowser();
  let failObserve = false;
  const browser = {
    ...base,
    observe: (...args) => failObserve
      ? Promise.reject(new Error('页面暂时没有响应'))
      : base.observe(...args),
  };
  const manager = new BrowserManager({
    session: id => ({ id }),
    append() {},
  }, () => {}, browser);
  const scope = { sessionId: 'handoff-observe-fail', turnId: 'turn-1', signal: new AbortController().signal };
  await manager.open(scope.sessionId, 'https://example.test/login', 'work');
  const pending = manager.handoff(scope, '人工处理登录');
  await new Promise(resolve => setImmediate(resolve));
  failObserve = true;
  const returned = await manager.resolve(scope.sessionId, 'resume');
  assert.equal(returned.handoffRequired, false);
  assert.equal(returned.lastObservationId, null);
  assert.match(returned.error ?? '', /自动重新观察失败.*页面暂时没有响应.*手动刷新/u);
  assert.equal((await pending).error, returned.error);
  await manager.close();
});

test('浏览器工具按插件装配，经过审批、人工接管和中止，子代理工具保持只读', { timeout: 15_000 }, async t => {
  const isSubagent = body => body.messages[0].content.includes('CreaOne 只读子代理');
  const { api, session, connect, fake, browser } = await setup(t, ({ body, task, toolCount, write }) => {
    if (isSubagent(body) || task === '停用浏览器') write({ content: '完成' }, 'stop');
    else if (task === '主动接管') {
      if (!toolCount) writeToolCalls(write, ['browser_request_human_handoff', { reason: '人工确认' }]);
      else write({ content: '完成' }, 'stop');
    } else {
      switch (toolCount) {
        case 0: writeToolCalls(write, ['browser_open', { url: 'https://example.test/login' }]); break;
        case 1: writeToolCalls(write, ['browser_observe', {}]); break;
        case 2: writeToolCalls(write, ['browser_read', { maxChars: 2000, query: '登录', includeValues: true }]); break;
        case 3: writeToolCalls(write, ['browser_scroll_to', { snapshotId: 'read-snapshot', offset: 1 }]); break;
        case 4: writeToolCalls(write, ['browser_observe', {}]); break;
        case 5:
        case 6: {
          const observation = body.messages.filter(message => message.role === 'tool')[4];
          const { observationId } = JSON.parse(observation.content).output;
          writeToolCalls(write, ['browser_act', { observationId, action: 'reload' }]);
          break;
        }
        case 7: writeToolCalls(write, ['spawn_subagent', { role: '复核', task: '只读复核' }]); break;
        default: write({ content: '完成' }, 'stop');
      }
    }
    return true;
  });
  const route = await session();
  async function run(content, handler) {
    const live = await connect(route);
    await api(route + '/messages', 'POST', { content });
    return collect(live, handler);
  }
  const events = await run('浏览器工具', async ({ type, data }) => {
    if (type === 'approval_required') await api('/approvals/' + data.approvalId + '/resolve', 'POST', { decision: 'allow_once' });
    if (type === 'browser_handoff_required') {
      assert.equal(data.reason, '页面需要人工登录');
      assert.equal((await api(route + '/browser')).handoffRequired, true);
      await api(route + '/browser/handoff/resolve', 'POST', { action: 'resume' });
    }
  });
  assert.ok(events.some(event => event.type === 'browser_handoff_resolved' && event.data.action === 'resume'));
  const results = events.filter(event => event.type === 'tool_result').map(event => event.data);
  assert.ok(results.some(event => event.toolName === 'browser_open' && event.ok));
  assert.ok(results.some(event => event.toolName === 'browser_observe' && event.ok));
  const read = results.find(event => event.toolName === 'browser_read');
  assert.equal(read?.ok, true);
  assert.equal(read.output.snapshotId, 'read-snapshot');
  assert.equal(read.output.includesValues, true);
  assert.deepEqual(read.output.redactions, []);
  assert.match(read.output.text, /项目详情/u);
  assert.equal(read.output.matchCount, 1);
  assert.equal(read.output.matches[0].snippet, '# 项目详情\n修复登录问题');
  assert.deepEqual(read.output.links, [{ text: '详情', url: 'https://example.test/issue/42', offset: null }]);
  const scroll = results.find(event => event.toolName === 'browser_scroll_to');
  assert.equal(scroll?.ok, true);
  assert.equal(browser.revealed[0].snapshotId, 'read-snapshot');
  assert.equal(browser.revealed[0].offset, 1);
  const actions = results.filter(event => event.toolName === 'browser_act');
  assert.equal(actions[0].ok, true);
  assert.equal(actions[0].output.receipt.state, 'dispatched');
  // 过期观察：动作没有发出，作为「未发出」的回执返回，而不是笼统的失败。
  assert.equal(actions[1].ok, false);
  assert.equal(actions[1].output.receipt.state, 'not_dispatched');
  assert.match(actions[1].output.receipt.error, /^stale_observation:/u);
  assert.match(actions[1].output.next, /重新 browser_observe/u);
  assert.equal(actions[1].code, undefined);
  const browserNames = body => body.tools?.map(item => item.function.name).filter(name => name.startsWith('browser_')) ?? [];
  assert.equal(browserNames(fake.contexts[0]).length, 7);
  assert.ok(browserNames(fake.contexts[0]).includes('browser_screenshot'), '应包含独立授权截图工具 browser_screenshot');
  const child = fake.contexts.find(isSubagent);
  assert.ok(child);
  assert.deepEqual(browserNames(child), []);

  const aborted = await run('主动接管', async ({ type }) => {
    if (type === 'browser_handoff_required') assert.equal((await api(route + '/abort', 'POST')).aborted, true);
  });
  assert.ok(aborted.some(event => event.type === 'browser_handoff_resolved' && event.data.action === 'cancel'));
  assert.equal(aborted.at(-1).data.finishReason, 'aborted');
  assert.equal((await api(route + '/browser')).handoffRequired, false);

  await api('/extensions/plugins/work-browser', 'PATCH', { enabled: false });
  await run('停用浏览器');
  assert.deepEqual(browserNames(fake.contexts.at(-1)), []);
});

test('没有桌面宿主时浏览器状态和错误可识别', async t => {
  const { api, raw, session } = await setup(t, undefined, null);
  const path = await session() + '/browser';
  assert.equal((await api(path)).supported, false);
  const response = await raw(path + '/observe', 'POST', {});
  assert.equal(response.status, 500);
  assert.equal((await response.json()).code, 50001);
});

/** 记录真正到达页面的动作：用例决定每一次动作的回执，返回 Error 表示宿主在发出前报错。 */
function pageBridge(outcomeFor) {
  const reachedPage = [];
  const signals = [];
  const browser = memoryBrowser({
    act: (id, action, _state, signal) => {
      signals.push(signal);
      const outcome = outcomeFor(action, reachedPage);
      if (outcome instanceof Error) throw outcome;
      // 回执为「未发出」的动作同样没有到达页面。
      if (outcome.state !== 'not_dispatched') reachedPage.push(action);
      return outcome;
    },
  });
  return { browser, reachedPage, signals };
}

function receiptManager(t, browser) {
  const manager = new BrowserManager({ session: id => ({ id }), append() {} }, () => {}, browser);
  t.after(() => manager.close());
  return manager;
}

test('提交已到达页面但回执丢失：同一个动作不会被自动重放，页面只收到一次提交', async t => {
  let lost = true;
  const { browser, reachedPage } = pageBridge(action => {
    if (lost && action.action === 'click') {
      lost = false;
      return { state: 'unknown', error: '页面在动作执行途中跳转或变化，无法确认动作是否完整执行' };
    }
    return { state: 'dispatched' };
  });
  const manager = receiptManager(t, browser);
  await manager.open('receipt', 'https://example.test/form');
  let observed = await manager.observe('receipt');
  const click = { observationId: observed.lastObservationId, action: 'click', targetId: 'button' };
  const first = await manager.act('receipt', click);
  assert.equal(first.lastAction.state, 'unknown');
  assert.match(first.lastAction.error, /执行途中跳转/u);
  assert.equal(first.lastAction.action, 'click');
  assert.equal(reachedPage.length, 1);

  // 动作发出后原观察失效：拿旧观察再点，连页面都不会到达。
  await assert.rejects(manager.act('receipt', click), error => error.code === 40902 && /^stale_observation:/u.test(error.message));
  // 重新观察后原样再点一次：上一个提交可能已经生效，被拦下。
  observed = await manager.observe('receipt');
  await assert.rejects(manager.act('receipt', { ...click, observationId: observed.lastObservationId }),
    error => error.code === 40902 && /^action_replay_blocked:/u.test(error.message) && /retry: true/u.test(error.message));
  assert.equal(reachedPage.length, 1, '页面只能收到一次提交');
  assert.equal(manager.receipt('receipt').state, 'unknown', '被拦下的重放不改变上一次的回执');
  // 被拦下不消耗这次观察：确认未生效后显式重试，才会真正发出。
  const retry = await manager.act('receipt', { ...click, observationId: observed.lastObservationId, retry: true });
  assert.equal(retry.lastAction.state, 'dispatched');
  assert.equal(reachedPage.length, 2);
  assert.deepEqual(manager.receipt('receipt'), retry.lastAction);
});

test('动作确实没有发出：刷新目标后可以直接重试，不需要显式重试标记', async t => {
  let covered = true;
  const { browser, reachedPage } = pageBridge(action => {
    if (covered && action.action === 'click') {
      covered = false;
      return new ApiError(40001, '目标被遮挡，未执行点击');
    }
    return { state: 'dispatched' };
  });
  const manager = receiptManager(t, browser);
  await manager.open('receipt', 'https://example.test/form');
  let observed = await manager.observe('receipt');
  const click = { action: 'click', targetId: 'button' };
  await assert.rejects(manager.act('receipt', { ...click, observationId: observed.lastObservationId }),
    error => error.code === 40001 && /目标被遮挡/u.test(error.message));
  assert.deepEqual(manager.receipt('receipt'), {
    state: 'not_dispatched', action: 'click', error: '目标被遮挡，未执行点击',
    at: manager.receipt('receipt').at,
  });
  assert.equal(reachedPage.length, 0);
  observed = await manager.observe('receipt');
  const retried = await manager.act('receipt', { ...click, observationId: observed.lastObservationId });
  assert.equal(retried.lastAction.state, 'dispatched');
  assert.equal(reachedPage.length, 1);
  // 上一次确实发出之后，再点同一个提交就需要显式重试。
  observed = await manager.observe('receipt');
  await assert.rejects(manager.act('receipt', { ...click, observationId: observed.lastObservationId }),
    error => /^action_replay_blocked:/u.test(error.message));
});

test('防重放只针对同一页面上的同一个提交类动作；换了页面、元素或动作，以及滚动、返回、选择都不受影响', async t => {
  const { browser, reachedPage } = pageBridge(action => ({ state: 'dispatched' }));
  const manager = receiptManager(t, browser);
  await manager.open('receipt', 'https://example.test/form');
  let observed = await manager.observe('receipt');
  await manager.act('receipt', { observationId: observed.lastObservationId, action: 'click', targetId: 'button' });
  for (const action of [
    { action: 'scroll', deltaY: 300 }, { action: 'back' }, { action: 'reload' },
    { action: 'type', targetId: 'button', text: '第二条留言' },
  ]) {
    observed = await manager.observe('receipt');
    const result = await manager.act('receipt', { observationId: observed.lastObservationId, ...action });
    assert.equal(result.lastAction.state, 'dispatched', action.action);
  }
  // 页面跳转后，新页面上的同名按钮是另一个动作。
  await manager.open('receipt', 'https://example.test/form/next');
  observed = await manager.observe('receipt');
  const moved = await manager.act('receipt', { observationId: observed.lastObservationId, action: 'click', targetId: 'button' });
  assert.equal(moved.lastAction.state, 'dispatched');
  assert.equal(reachedPage.length, 6);
  // 同一个按键连按两次需要显式重试，同一段输入连发两次也是。
  for (const action of [{ action: 'press', key: 'Enter' }, { action: 'type', targetId: 'button', text: '你好' }]) {
    observed = await manager.observe('receipt');
    await manager.act('receipt', { observationId: observed.lastObservationId, ...action });
    observed = await manager.observe('receipt');
    await assert.rejects(manager.act('receipt', { observationId: observed.lastObservationId, ...action }),
      error => /^action_replay_blocked:/u.test(error.message), action.action);
  }
  assert.equal(reachedPage.length, 8);
});

test('提交回执未知后，重新观察并滚动再点同一按钮：未确认的回执不被无关动作覆盖，页面仍只收到一次提交', async t => {
  let lost = true;
  const { browser, reachedPage } = pageBridge(action => {
    if (lost && action.action === 'click') {
      lost = false;
      return { state: 'unknown', error: '页面在动作执行途中跳转或变化，无法确认动作是否完整执行' };
    }
    return { state: 'dispatched' };
  });
  const manager = receiptManager(t, browser);
  const scope = { sessionId: 'receipt', turnId: 'turn', signal: new AbortController().signal };
  await manager.open('receipt', 'https://example.test/form');
  let observed = await manager.observe('receipt');
  const click = { action: 'click', targetId: 'button' };
  const first = await manager.act('receipt', { ...click, observationId: observed.lastObservationId });
  assert.equal(first.lastAction.state, 'unknown');
  // 复现步骤：重新观察，滚动一次（动作滚动与正文滚动都做），再点同一个按钮。
  observed = await manager.observe('receipt');
  await manager.act('receipt', { observationId: observed.lastObservationId, action: 'scroll', deltaY: 300 });
  await manager.read('receipt', scope);
  await manager.scrollTo('receipt', scope, { snapshotId: 'read-snapshot', offset: 0 });
  observed = await manager.observe('receipt');
  await assert.rejects(manager.act('receipt', { ...click, observationId: observed.lastObservationId }),
    error => error.code === 40902 && /^action_replay_blocked:/u.test(error.message));
  assert.deepEqual(reachedPage.map(action => action.action), ['click', 'scroll'], '页面只能收到一次提交');
  // 最近一次动作的回执照常是滚动；被拦下的重放不改变它。
  assert.equal(manager.receipt('receipt').action, 'scroll');
  // 确认未生效后显式重试，才会真正发出第二次。
  const retry = await manager.act('receipt', { ...click, observationId: observed.lastObservationId, retry: true });
  assert.equal(retry.lastAction.state, 'dispatched');
  assert.equal(reachedPage.filter(action => action.action === 'click').length, 2);
});

test('未确认的提交回执按动作各自保留：其它点击、输入或按键不会把它顶掉，各自都要显式重试', async t => {
  const { browser, reachedPage } = pageBridge(action => (action.action === 'click' && reachedPage.length === 0)
    ? { state: 'unknown', error: '页面在动作执行途中跳转或变化，无法确认动作是否完整执行' }
    : { state: 'dispatched' });
  const manager = receiptManager(t, browser);
  await manager.open('receipt', 'https://example.test/form');
  const act = async input => {
    const observed = await manager.observe('receipt');
    return manager.act('receipt', { observationId: observed.lastObservationId, ...input });
  };
  assert.equal((await act({ action: 'click', targetId: 'button' })).lastAction.state, 'unknown');
  // 中间做了别的提交类动作：输入两段不同的内容、按一次回车，都正常发出。
  assert.equal((await act({ action: 'type', targetId: 'button', text: '第一条留言' })).lastAction.state, 'dispatched');
  assert.equal((await act({ action: 'press', key: 'Enter' })).lastAction.state, 'dispatched');
  assert.equal((await act({ action: 'type', targetId: 'button', text: '第二条留言' })).lastAction.state, 'dispatched');
  // 最早的那次点击没有被顶掉；之后发出过的输入与按键也各自保留，原样重放都被拦下。
  for (const input of [
    { action: 'click', targetId: 'button' },
    { action: 'type', targetId: 'button', text: '第一条留言' },
    { action: 'press', key: 'Enter' },
    { action: 'type', targetId: 'button', text: '第二条留言' },
  ]) {
    await assert.rejects(act(input),
      error => error.code === 40902 && /^action_replay_blocked:/u.test(error.message), input.action);
  }
  assert.deepEqual(reachedPage.map(action => action.action), ['click', 'type', 'press', 'type']);
  // 显式重试只放行被重试的那一个动作，别的动作照旧拦下。
  assert.equal((await act({ action: 'click', targetId: 'button', retry: true })).lastAction.state, 'dispatched');
  await assert.rejects(act({ action: 'press', key: 'Enter' }), error => /^action_replay_blocked:/u.test(error.message));
  assert.equal(reachedPage.length, 5);
});

test('显式重试在发出前失败：更早那次可能已经到达页面，同一个动作仍然不能原样重放', async t => {
  let failRetry = true;
  const { browser, reachedPage } = pageBridge(action => {
    if (action.action !== 'click') return { state: 'dispatched' };
    if (reachedPage.length === 0) {
      return { state: 'unknown', error: '页面在动作执行途中跳转或变化，无法确认动作是否完整执行' };
    }
    if (failRetry) {
      failRetry = false;
      return new ApiError(40001, '目标被遮挡，未执行点击');
    }
    return { state: 'dispatched' };
  });
  const manager = receiptManager(t, browser);
  await manager.open('receipt', 'https://example.test/form');
  const click = extra => ({ action: 'click', targetId: 'button', ...extra });
  let observed = await manager.observe('receipt');
  assert.equal((await manager.act('receipt', click({ observationId: observed.lastObservationId }))).lastAction.state, 'unknown');
  observed = await manager.observe('receipt');
  await assert.rejects(manager.act('receipt', click({ observationId: observed.lastObservationId, retry: true })),
    error => error.code === 40001 && /目标被遮挡/u.test(error.message));
  assert.equal(manager.receipt('receipt').state, 'not_dispatched');
  observed = await manager.observe('receipt');
  await assert.rejects(manager.act('receipt', click({ observationId: observed.lastObservationId })),
    error => error.code === 40902 && /^action_replay_blocked:/u.test(error.message));
  assert.equal(reachedPage.length, 1);
  const retried = await manager.act('receipt', click({ observationId: observed.lastObservationId, retry: true }));
  assert.equal(retried.lastAction.state, 'dispatched');
  assert.equal(reachedPage.length, 2);
});

test('页面需要人工处理时动作没有发出：如实返回未发出，不冒充已经执行', async t => {
  const { browser, reachedPage } = pageBridge(() => ({
    state: 'not_dispatched', error: '页面需要人工处理后才能操作', page: { handoffReason: '页面需要人工登录' },
  }));
  const manager = receiptManager(t, browser);
  const tools = browserToolSpecs(manager, {
    sessionId: 'receipt', turnId: 'turn', signal: new AbortController().signal,
  });
  await manager.open('receipt', 'https://example.test/login');
  const observed = await manager.observe('receipt');
  const pending = tools.browser_act.run({ observationId: observed.lastObservationId, action: 'click', targetId: 'button' });
  // 工具先等人工接管；用户交还后得到「未发出」的回执，而不是「已经执行」。
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(manager.get('receipt').handoffRequired, true);
  await manager.resolve('receipt', 'resume');
  const result = await pending;
  assert.equal(result.receipt.state, 'not_dispatched');
  assert.match(result.receipt.error, /人工处理/u);
  assert.ok(result.observation?.observationId);
  assert.match(result.next, /已由用户处理并重新观察.*最新 observationId/u);
  assert.equal(reachedPage.length, 0);
});

test('工具回执：回执丢失时模型的原样重试被拦下，页面只收到一次提交，显式重试才发出第二次', { timeout: 15_000 }, async t => {
  const { browser, reachedPage } = pageBridge(action => (action.action === 'click' && reachedPage.length === 0)
    ? { state: 'unknown', error: '页面在动作执行途中跳转或变化，无法确认动作是否完整执行' }
    : { state: 'dispatched' });
  const { api, session, connect } = await setup(t, ({ body, toolCount, write }) => {
    const toolMessage = index => JSON.parse(body.messages.filter(message => message.role === 'tool')[index].content);
    switch (toolCount) {
      case 0: writeToolCalls(write, ['browser_open', { url: 'https://example.test/form' }]); break;
      case 1: writeToolCalls(write, ['browser_observe', {}]); break;
      case 2: writeToolCalls(write, ['browser_act', { observationId: toolMessage(1).output.observationId, action: 'click', targetId: 'button' }]); break;
      case 3: writeToolCalls(write, ['browser_observe', {}]); break;
      // 模型没有理会「结果未知」，原样再点一次。
      case 4: writeToolCalls(write, ['browser_act', { observationId: toolMessage(3).output.observationId, action: 'click', targetId: 'button' }]); break;
      case 5: writeToolCalls(write, ['browser_act', {
        observationId: toolMessage(3).output.observationId, action: 'click', targetId: 'button', retry: true,
      }]); break;
      default: write({ content: '完成' }, 'stop');
    }
    return true;
  }, browser);
  const route = await session();
  const live = await connect(route);
  await api(route + '/messages', 'POST', { content: '提交表单' });
  const events = await collect(live, async ({ type, data }) => {
    if (type === 'approval_required') await api('/approvals/' + data.approvalId + '/resolve', 'POST', { decision: 'allow_once' });
  });
  const actions = events.filter(event => event.type === 'tool_result' && event.data.toolName === 'browser_act').map(event => event.data);
  assert.equal(actions.length, 3);
  assert.equal(actions[0].ok, false);
  assert.match(actions[0].summary, /结果未知.*不要重复/u);
  assert.equal(actions[0].output.receipt.state, 'unknown');
  assert.match(actions[0].output.next, /不要重复提交或发送.*retry: true.*人工检查/u);
  assert.equal(actions[1].ok, false);
  assert.equal(actions[1].output.receipt.state, 'not_dispatched');
  assert.match(actions[1].output.receipt.error, /^action_replay_blocked:/u);
  assert.match(actions[1].summary, /^动作未发出：action_replay_blocked/u);
  assert.equal(actions[2].ok, true);
  assert.equal(actions[2].summary, '动作已发出，待重新观察确认结果');
  assert.equal(actions[2].output.receipt.state, 'dispatched');
  assert.deepEqual(reachedPage.map(action => action.action), ['click', 'click']);
  // 运行时状态与界面事件带回执，且不带页面输入内容。
  const state = await api(route + '/browser');
  assert.equal(state.lastAction.state, 'dispatched');
  const updates = (await api(route + '/events')).filter(event => event.type === 'browser_state_updated');
  assert.ok(updates.some(event => event.payload.lastAction?.state === 'unknown'));
});

test('工具回执：提交回执未知后模型重新观察并滚动，再点同一按钮仍被拦下，页面只收到一次提交', { timeout: 15_000 }, async t => {
  const { browser, reachedPage } = pageBridge(action => (action.action === 'click' && reachedPage.length === 0)
    ? { state: 'unknown', error: '页面在动作执行途中跳转或变化，无法确认动作是否完整执行' }
    : { state: 'dispatched' });
  const { api, session, connect } = await setup(t, ({ body, toolCount, write }) => {
    const toolMessage = index => JSON.parse(body.messages.filter(message => message.role === 'tool')[index].content);
    switch (toolCount) {
      case 0: writeToolCalls(write, ['browser_open', { url: 'https://example.test/form' }]); break;
      case 1: writeToolCalls(write, ['browser_observe', {}]); break;
      case 2: writeToolCalls(write, ['browser_act', { observationId: toolMessage(1).output.observationId, action: 'click', targetId: 'button' }]); break;
      case 3: writeToolCalls(write, ['browser_observe', {}]); break;
      // 模型重新观察后滚动了一次。
      case 4: writeToolCalls(write, ['browser_act', { observationId: toolMessage(3).output.observationId, action: 'scroll', deltaY: 300 }]); break;
      case 5: writeToolCalls(write, ['browser_observe', {}]); break;
      // 滚动之后把同一个提交又点了一次。
      case 6: writeToolCalls(write, ['browser_act', { observationId: toolMessage(5).output.observationId, action: 'click', targetId: 'button' }]); break;
      default: write({ content: '完成' }, 'stop');
    }
    return true;
  }, browser);
  const route = await session();
  const live = await connect(route);
  await api(route + '/messages', 'POST', { content: '提交表单' });
  const events = await collect(live, async ({ type, data }) => {
    if (type === 'approval_required') await api('/approvals/' + data.approvalId + '/resolve', 'POST', { decision: 'allow_once' });
  });
  const actions = events.filter(event => event.type === 'tool_result' && event.data.toolName === 'browser_act').map(event => event.data);
  assert.equal(actions.length, 3);
  assert.equal(actions[0].output.receipt.state, 'unknown');
  assert.equal(actions[1].output.receipt.state, 'dispatched');
  assert.equal(actions[1].output.receipt.action, 'scroll');
  assert.equal(actions[2].ok, false);
  assert.equal(actions[2].output.receipt.state, 'not_dispatched');
  assert.match(actions[2].output.receipt.error, /^action_replay_blocked:/u);
  assert.match(actions[2].output.receipt.error, /retry: true/u);
  assert.deepEqual(reachedPage.map(action => action.action), ['click', 'scroll']);
});

test('fill_form 参与防重放指纹：原样重复被拦下，修改值或显式 retry 放行', async t => {
  const { browser, reachedPage } = pageBridge(() => ({ state: 'dispatched' }));
  const manager = receiptManager(t, browser);
  await manager.open('batch', 'https://example.test/form');
  let observed = await manager.observe('batch');
  const first = {
    observationId: observed.lastObservationId,
    action: 'fill_form',
    fields: [{ targetId: 'button', kind: 'type', text: '甲' }],
  };
  assert.equal((await manager.act('batch', first)).lastAction.state, 'dispatched');

  observed = await manager.observe('batch');
  await assert.rejects(
    manager.act('batch', { ...first, observationId: observed.lastObservationId }),
    error => error.code === 40902 && /^action_replay_blocked:/u.test(error.message),
  );
  assert.equal(reachedPage.length, 1);

  // 修改字段值后允许直接执行。
  const changed = await manager.act('batch', {
    observationId: observed.lastObservationId,
    action: 'fill_form',
    fields: [{ targetId: 'button', kind: 'type', text: '乙' }],
  });
  assert.equal(changed.lastAction.state, 'dispatched');
  assert.equal(reachedPage.length, 2);

  // 显式 retry: true 允许重放之前的相同表单。
  observed = await manager.observe('batch');
  const retried = await manager.act('batch', {
    ...first,
    observationId: observed.lastObservationId,
    retry: true,
  });
  assert.equal(retried.lastAction.state, 'dispatched');
  assert.equal(reachedPage.length, 3);
});

test('批量填表取消信号传至宿主，部分回执保留且只续填剩余字段不会被整批指纹误拦', async t => {
  const controller = new AbortController();
  let actionCount = 0;
  const { browser, reachedPage, signals } = pageBridge(() => {
    actionCount++;
    if (actionCount === 1) {
      controller.abort();
      return {
        state: 'unknown',
        error: '操作已取消，已停止后续字段',
        fields: [
          { targetId: 'first', targetName: '第一项', kind: 'type', status: 'verified' },
          { targetId: 'second', targetName: '第二项', kind: 'type', status: 'skipped', error: '操作已取消，已停止后续字段' },
        ],
      };
    }
    return {
      state: 'dispatched',
      fields: [{ targetId: 'second', targetName: '第二项', kind: 'type', status: 'verified' }],
    };
  });
  const manager = receiptManager(t, browser);
  await manager.open('cancel', 'https://example.test/form');
  let observed = await manager.observe('cancel');
  const scope = { sessionId: 'cancel', turnId: 'turn', signal: controller.signal };
  const first = await manager.act('cancel', {
    observationId: observed.lastObservationId,
    action: 'fill_form',
    fields: [
      { targetId: 'first', kind: 'type', text: '甲' },
      { targetId: 'second', kind: 'type', text: '乙' },
    ],
  }, scope);
  assert.equal(signals[0], controller.signal);
  assert.equal(controller.signal.aborted, true);
  assert.equal(first.lastAction.state, 'unknown');
  assert.deepEqual(first.lastAction.fields.map(field => field.status), ['verified', 'skipped']);
  assert.deepEqual(manager.receipt('cancel'), first.lastAction);
  assert.equal(reachedPage.length, 1);

  observed = await manager.observe('cancel');
  const resumed = await manager.act('cancel', {
    observationId: observed.lastObservationId,
    action: 'fill_form',
    fields: [{ targetId: 'second', kind: 'type', text: '乙' }],
  });
  assert.equal(resumed.lastAction.state, 'dispatched');
  assert.deepEqual(resumed.lastAction.fields.map(field => field.status), ['verified']);
  assert.equal(reachedPage.length, 2);
});

test('browser_act 支持 observeAfter 链式执行；unknown 或人工接管时不附带观察', async t => {
  let mode = 'normal';
  const { browser } = pageBridge(() => {
    if (mode === 'unknown') return { state: 'unknown', error: '超时' };
    if (mode === 'handoff') {
      return { state: 'not_dispatched', error: '页面需要人工处理后才能操作', page: { handoffReason: '页面需要人工登录' } };
    }
    return { state: 'dispatched' };
  });
  const manager = receiptManager(t, browser);
  const tools = browserToolSpecs(manager, {
    sessionId: 'chain', turnId: 'turn-1', signal: new AbortController().signal,
  });
  await manager.open('chain', 'https://example.test/form');
  const initial = await manager.observe('chain');
  const step1 = await tools.browser_act.run({
    observationId: initial.lastObservationId,
    action: 'scroll',
    deltaY: 200,
    observeAfter: true,
  });
  assert.equal(step1.receipt.state, 'dispatched');
  assert.ok(step1.observation?.observationId);
  assert.match(step1.next, /observation\.observationId/u);

  // 直接复用上一步返回的 observationId，不再单独调用 browser_observe。
  mode = 'unknown';
  const step2 = await tools.browser_act.run({
    observationId: step1.observation.observationId,
    action: 'click',
    targetId: 'button',
    observeAfter: true,
  });
  assert.equal(step2.receipt.state, 'unknown');
  assert.equal(step2.observation, undefined);

  // 需要人工接管时也不附带观察。
  mode = 'handoff';
  const refreshed = await manager.observe('chain');
  const pending = tools.browser_act.run({
    observationId: refreshed.lastObservationId,
    action: 'click',
    targetId: 'button',
    observeAfter: true,
  });
  await new Promise(resolve => setImmediate(resolve));
  await manager.resolve('chain', 'resume');
  const step3 = await pending;
  assert.equal(step3.receipt.state, 'not_dispatched');
  assert.equal(step3.observation, undefined);
});

test('B-4 & B-5：主机目标分类覆盖内网/云元数据/IPv4-mapped IPv6，表单值读取与内网打开强制确认', async () => {
  const { classifyHostTarget } = await import('../src/platform/loopback.ts');
  assert.equal(classifyHostTarget('example.com'), 'public');
  assert.equal(classifyHostTarget('localhost'), 'loopback');
  assert.equal(classifyHostTarget('127.0.0.1'), 'loopback');
  assert.equal(classifyHostTarget('::ffff:127.0.0.1'), 'loopback');
  assert.equal(classifyHostTarget('::ffff:7f00:1'), 'loopback');
  assert.equal(classifyHostTarget('10.0.0.5'), 'private');
  assert.equal(classifyHostTarget('172.16.1.2'), 'private');
  assert.equal(classifyHostTarget('192.168.1.1'), 'private');
  assert.equal(classifyHostTarget('100.64.0.1'), 'private');
  assert.equal(classifyHostTarget('169.254.10.20'), 'private');
  assert.equal(classifyHostTarget('fe80::1'), 'private');
  assert.equal(classifyHostTarget('fd12:3456::1'), 'private');
  assert.equal(classifyHostTarget('::ffff:192.168.1.9'), 'private');
  assert.equal(classifyHostTarget('169.254.169.254'), 'metadata');
  assert.equal(classifyHostTarget('metadata.google.internal'), 'metadata');
  assert.equal(classifyHostTarget('api.internal'), 'internal_name');
  assert.equal(classifyHostTarget('printer.local'), 'internal_name');

  const { browserToolSpecs } = await import('../src/tools/browser-tools.ts');
  const specs = browserToolSpecs({}, { sessionId: 's-b4', turnId: 't-b4', workspaceId: 'w-b4' });
  const readPlain = specs.browser_read.assess({});
  assert.equal(readPlain.riskLevel, 'L1');
  const readValues = specs.browser_read.assess({ includeValues: true });
  assert.equal(readValues.riskLevel, 'L2');
  assert.equal(readValues.allowSession, false);
  assert.equal(readValues.guardrail, 'force_confirm');
  assert.equal(readValues.requireApproval, true);
  const openLocal = specs.browser_open.assess({ url: 'http://192.168.1.2:8080/admin' });
  assert.equal(openLocal.allowSession, false);
  assert.equal(openLocal.guardrail, 'force_confirm');
  assert.equal(openLocal.requireApproval, true);
  const openPublic = specs.browser_open.assess({ url: 'https://example.com/' });
  assert.equal(openPublic.requireApproval, undefined);
});
