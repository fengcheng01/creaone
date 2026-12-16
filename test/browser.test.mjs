import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createKeychain } from '../electron/keychain.ts';
import { stream } from '../scripts/verify-smoke.mjs';
import { BrowserManager } from '../src/runtime/browser-manager.ts';
import { startRuntime } from '../src/runtime/server.ts';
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
  assert.match(actions[1].summary, /stale_observation/u);
  const browserNames = body => body.tools?.map(item => item.function.name).filter(name => name.startsWith('browser_')) ?? [];
  assert.equal(browserNames(fake.contexts[0]).length, 6);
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
