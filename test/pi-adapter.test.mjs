import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { PiAdapter } from '../src/runtime/harnesses/pi-adapter.ts';
import { agentPackage } from '../src/runtime/harnesses/install.ts';
import { createKeychain } from '../electron/keychain.ts';
import { startRuntime } from '../src/runtime/server.ts';

// 独立进程模拟 Pi JSONL 协议。只加载适配器明确传入的审批扩展，无需安装 Pi 或登录。
const fixture = String.raw`
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const args = process.argv.slice(2);
if (args.includes('--version')) { console.log('1.10.0'); process.exit(0); }
const option = key => args[args.indexOf(key) + 1];
const send = value => process.stdout.write(JSON.stringify(value) + '\n');
const emit = (type, fields = {}) => send({ type, ...fields });
const nativeModel = { provider: 'demo', id: 'series/mini', contextWindow: 32000 };
const handlers = {};
let confirm;
const ctx = { ui: {
  notify: message => emit('extension_ui_request', { method: 'notify', message }),
  confirm: (title, message) => new Promise(resolve => {
    confirm = resolve;
    emit('extension_ui_request', { method: 'confirm', id: 'tool', title, message });
  }),
} };
require('node:readline').createInterface({ input: process.stdin }).on('line', async line => {
  const { type, id, message, confirmed, provider, modelId } = JSON.parse(line);
  const ok = data => emit('response', { id, success: true, command: type, data });
  if (type === 'get_state') {
    if (args.includes('--extension') && !fs.existsSync('no-bridge')) {
      const ext = await import(pathToFileURL(option('--extension')).href);
      ext.default({ on: (name, fn) => { handlers[name] = fn; } });
      await handlers.session_start({}, ctx);
    }
    ok({ model: nativeModel, sessionId: 'pi-123' });
  } else if (type === 'get_available_models') ok({ models: [nativeModel] });
  else if (type === 'set_model') {
    if (provider === 'creaone') {
      const json = fs.readFileSync(path.join(option('--agent-dir'), 'models.json'), 'utf8');
      if (json.includes('mock-ticket') || process.env.CREAONE_PI_TOKEN !== 'mock-ticket' ||
          JSON.parse(json).providers.creaone.apiKey !== '$CREAONE_PI_TOKEN') process.exit(2);
    }
    ok({ provider, id: modelId });
  } else if (type === 'extension_ui_response') confirm(confirmed);
  else if (type === 'prompt') {
    if (args.includes('--session-dir')) fs.writeFileSync(path.join(option('--session-dir'), 'test_pi-123.jsonl'), '{}');
    fs.writeFileSync('submitted.json', JSON.stringify({ message, args }));
    ok({ disposition: 'started' });
    if (message === 'hold') return;
    const tool = { toolName: 'write', toolCallId: 'x', input: { path: 'note.txt' } };
    emit('tool_execution_start', { ...tool, args: tool.input });
    const blocked = Boolean((await handlers.tool_call(tool, ctx))?.block);
    emit('tool_execution_end', { ...tool, isError: blocked });
    const text = (blocked ? 'denied' : 'allowed') + '\u2028中文';
    emit('message_update', { assistantMessageEvent: { type: 'thinking_delta', delta: 'thought' } });
    emit('message_update', { assistantMessageEvent: { type: 'text_delta', delta: text } });
    emit('message_end', { message: { role: 'assistant', content: [{type:'text', text}],
      usage: { input: 4, output: 2, cacheRead: 1, totalTokens: 7 } } });
    emit('agent_end');
    emit('agent_settled');
  }
});
`;

function setup(t) {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-pi-test-')));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const executablePath = join(home, process.platform === 'win32' ? 'pi.cmd' : 'pi');
  if (process.platform === 'win32') {
    writeFileSync(join(home, 'cli.cjs'), fixture);
    writeFileSync(executablePath, '@echo off\r\nnode "%~dp0cli.cjs" %*\r\n');
  } else writeFileSync(executablePath, '#!/usr/bin/env node\n' + fixture, { mode: 0o700 });
  const signal = AbortSignal.timeout(10000);
  const request = { sessionId: 'session', turnId: 'turn', cwd: home, executablePath, signal,
    input: { content: '测试' }, modelId: 'demo/series/mini' };
  const events = [];
  const callbacks = {
    bind: id => events.push(['bind', id]),
    delivered: () => events.push(['delivered']),
    emit: (type, data) => events.push([type, data]),
    approve: tool => { events.push(['approve', tool]); return true; },
    usage: data => events.push(['usage', data]),
  };
  return { home, adapter: new PiAdapter(home), request, callbacks, events,
    submitted: () => JSON.parse(readFileSync(join(home, 'submitted.json'), 'utf8')) };
}

test('Pi 作为内置引擎注册，并通过 RPC 读取原生模型及上下文窗口', async t => {
  const { home, request } = setup(t);
  assert.equal(agentPackage('pi'), '@earendil-works/pi-coding-agent');
  const runtime = await startRuntime({ host: createKeychain(), home });
  try {
    const response = await fetch(runtime.config.baseUrl + '/harnesses/pi/config', {
      method: 'PATCH', headers: { Authorization: 'Bearer ' + runtime.config.token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ executablePath: request.executablePath }),
    });
    const result = await response.json();
    assert.equal(result.code, 0, result.message);
    assert.equal(result.data.id, 'pi');
    assert.equal(result.data.authenticated, true);
    assert.equal(result.data.defaultModel, 'demo/series/mini');
    assert.equal(result.data.models[0].contextWindow, 32000);
  } finally { await runtime.close(); }
});

test('Pi 续接原生会话，流式输出不重复，写入经宿主审批，统计缓存 Token', async t => {
  const { adapter, request, callbacks, events, submitted } = setup(t);
  await adapter.run(request, callbacks);
  assert.deepEqual(events.slice(0, 2), [['bind', 'pi-123'], ['delivered']]);
  assert.deepEqual(events.find(([type]) => type === 'approve')[1].writePaths, ['note.txt']);
  assert.deepEqual(events.filter(([type]) => type === 'text_delta'), [['text_delta', { delta: 'allowed\u2028中文' }]]);
  assert.deepEqual(events.at(-1)[1], { inputTokens: 5, outputTokens: 2, cachedInputTokens: 1, contextTokens: 7 });
  assert.equal(submitted().args.includes('测试'), false);
  await adapter.run({ ...request, externalSessionId: 'pi-123' }, callbacks);
  assert.ok(submitted().args.includes('--session'));
});

test('Pi 未加载审批扩展时拒绝发送，缺失会话时执行本地交接', async t => {
  const { home, adapter, request, callbacks, events, submitted } = setup(t);
  writeFileSync(join(home, 'no-bridge'), '');
  await assert.rejects(adapter.run(request, callbacks), { code: 40301 });
  assert.deepEqual(events, []);
  assert.throws(submitted, { code: 'ENOENT' });
  rmSync(join(home, 'no-bridge'));
  await adapter.run({ ...request, externalSessionId: 'missing', resumeFallbackPrefix: 'old' }, callbacks);
  assert.equal(submitted().message, 'old\n\n测试');
});

test('Pi 只读 Worker 禁用写入和终端，不绑定会话，共享路由临时配置在退出时删除', async t => {
  const { adapter, request, callbacks, events, submitted } = setup(t);
  await adapter.run({ ...request, depth: 1, worker: { mode: 'read_only' },
    modelRoute: { protocol: 'anthropic-messages', baseUrl: 'http://localhost', token: 'mock-ticket', modelId: 'shared' },
  }, callbacks);
  assert.equal(events.some(([type]) => ['approve', 'bind'].includes(type)), false);
  assert.equal(events.find(([type]) => type === 'tool_result')[1].ok, false);
  const { args } = submitted();
  assert.ok(args.includes('--no-session'));
  assert.equal(args[args.indexOf('--tools') + 1], 'read,ls,find,grep');
  assert.throws(() => readFileSync(args[args.indexOf('--extension') + 1]), { code: 'ENOENT' });
});

test('Pi 等待模型时响应停止请求', async t => {
  const { adapter, request, callbacks } = setup(t);
  const controller = new AbortController();
  await assert.rejects(adapter.run({ ...request, input: { content: 'hold' },
    signal: AbortSignal.any([controller.signal, request.signal]) },
  { ...callbacks, delivered: () => controller.abort() }), { name: 'AbortError' });
});
