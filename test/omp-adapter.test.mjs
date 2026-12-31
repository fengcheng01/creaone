import assert from 'node:assert/strict';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import { writeNodeCli } from './fixtures/node-cli.mjs';
import { OmpAdapter } from '../src/runtime/harnesses/omp-adapter.ts';

const fixture = String.raw`
const fs = require('node:fs');
const readline = require('node:readline');
const args = process.argv.slice(2);
if (args.includes('--version')) {
  process.stdout.write('omp/19.9.1');
  process.exit(0);
}
const mode = process.env.OMP_ADAPTER_FIXTURE_MODE || 'normal';
const record = process.env.OMP_ADAPTER_RECORD;
const log = value => { if (record) fs.appendFileSync(record, JSON.stringify(value) + String.fromCharCode(10)); };
const send = value => process.stdout.write(JSON.stringify(value) + String.fromCharCode(10));
const sendTogether = values => process.stdout.write(values.map(v => JSON.stringify(v) + String.fromCharCode(10)).join(''));
let modelsConfig = null;
if (process.env.PI_CODING_AGENT_DIR) {
  try { modelsConfig = JSON.parse(fs.readFileSync(process.env.PI_CODING_AGENT_DIR + '/models.json', 'utf8')); } catch {}
}
log({ kind: 'launch', args, mode, piDir: process.env.PI_CODING_AGENT_DIR || null, modelsConfig,
  routeToken: process.env.CREAONE_SHARED_MODEL_TOKEN || null });
if (mode === 'handshake-fail') {
  process.stderr.write('handshake boom');
  process.exit(2);
}
if (mode === 'synthetic-only' && !args.includes('--model')) process.exit(2);
send({ type: 'ready', protocolVersion: 1, supportedProtocolVersions: [1, 2], maxFrameBytes: 1048576, maxReassembledFrameBytes: 67108864 });
let currentSessionId = 'fresh-session';
let observedModel = { provider: 'native', id: 'model-a', contextWindow: 64000 };
let selectedModelRequested = null;
let promptText = '';
let pendingUiId = null;
let pendingHostId = null;
let promptResponded = false;
const finishPrompt = () => {
  if (promptResponded) return;
  promptResponded = true;
  send({ type: 'agent_start' });
  if (mode === 'empty') {
    send({ type: 'agent_end', messages: [], isTerminal: true });
    send({ type: 'prompt_result', id: 'prompt', agentInvoked: true, status: 'completed', sessionSettled: true });
    return;
  }
  const messageId = 'msg-1';
  const content = [{ type: 'thinking', thinking: 'think' }, { type: 'text', text: 'Hello' }];
  const usage = {
    input: 1270, output: 12, cacheRead: 176128, cacheWrite: 0, totalTokens: 177410,
    contextTokens: 177422, reasoningTokens: 4,
    cost: { input: 0.001, output: 0.002, cacheRead: 0.003, cacheWrite: 0, total: 0.006 },
  };
  send({ type: 'message_start', message: { role: 'assistant', content: [] }, messageId });
  send({ type: 'message_update', message: { role: 'assistant', content: [] }, messageId,
    assistantMessageEvent: { type: 'thinking_delta', delta: 'think', partial: { content: [] } } });
  send({ type: 'message_update', message: { role: 'assistant', content: [] }, messageId,
    assistantMessageEvent: { type: 'text_delta', delta: 'Hello', partial: { content: [] } } });
  if (mode === 'tool' || mode === 'approval') {
    send({ type: 'tool_execution_start', toolCallId: 'tool-1', toolName: 'bash', args: { command: 'echo hi' } });
    send({ type: 'tool_execution_end', toolCallId: 'tool-1', toolName: 'bash', result: { stdout: 'hi' }, isError: false });
  }
  const messageEnd = { type: 'message_end', messageId, message: {
    role: 'assistant', content, usage, stopReason: 'stop', timestamp: Date.now(),
  } };
  send(messageEnd);
  if (mode === 'settle-pending') {
    send({ type: 'prompt_result', id: 'prompt', agentInvoked: true, status: 'completed', sessionSettled: false });
    setTimeout(() => {
      log({ kind: 'settled-emitted', at: Date.now() });
      send({ type: 'session_settled' });
    }, 160);
    return;
  }
  const promptResult = { type: 'prompt_result', id: 'prompt', agentInvoked: true, status: 'completed', sessionSettled: true };
  if (mode === 'normal' || mode === 'tool') {
    // 同一写入内紧跟终态后的迟到重复事件必须被丢弃，不能重复计用量。
    sendTogether([promptResult, messageEnd]);
  } else {
    send(promptResult);
  }
};
let steerSeen = false;
readline.createInterface({ input: process.stdin }).on('line', line => {
  if (!line.trim()) return;
  const frame = JSON.parse(line);
  log({ kind: 'frame', frame });
  if (frame.type === 'negotiate_protocol') {
    send({ type: 'response', id: frame.id, type: 'response', command: 'negotiate_protocol', success: true, data: { protocolVersion: 2 } });
    return;
  }
  if (frame.type === 'set_host_tools') {
    send({ type: 'response', id: frame.id, type: 'response', command: 'set_host_tools', success: true,
      data: { toolNames: (frame.tools || []).map(tool => tool.name) } });
    return;
  }
  if (frame.type === 'get_state') {
    send({ type: 'response', id: frame.id, type: 'response', command: 'get_state', success: true,
      data: { sessionId: currentSessionId, model: observedModel } });
    return;
  }
  if (frame.type === 'get_available_models') {
    const models = mode === 'synthetic-only' ? [] : [{
      provider: 'native', id: 'model-a', name: 'Model A', reasoning: true,
      thinking: { efforts: ['low', 'medium', 'high'] }, contextWindow: 64000,
    }, { provider: 'native', id: 'model-b', name: 'Model B', reasoning: false, contextWindow: 32000 }];
    send({ type: 'response', id: frame.id, type: 'response', command: 'get_available_models', success: true, data: { models } });
    return;
  }
  if (frame.type === 'set_model') {
    selectedModelRequested = { provider: frame.provider, modelId: frame.modelId };
    observedModel = mode === 'model-mismatch'
      ? { provider: 'native', id: 'other-model', contextWindow: 32000 }
      : { provider: frame.provider, id: frame.modelId, contextWindow: 64000 };
    send({ type: 'response', id: frame.id, type: 'response', command: 'set_model', success: true,
      data: (mode === 'model-mismatch' ? observedModel : { model: observedModel }) });
    return;
  }
  if (frame.type === 'switch_session') {
    const known = ['old-session', 'second-session'];
    const fileSession = mode === 'resume-file' && typeof frame.sessionPath === 'string'
      ? known.find(id => frame.sessionPath.endsWith(id + '.jsonl')) : undefined;
    const ok = (mode === 'resume-ok' && known.includes(frame.sessionId)) || Boolean(fileSession);
    const matched = mode === 'resume-ok' ? frame.sessionId : fileSession;
    if (ok && matched) currentSessionId = matched;
    send({ type: 'response', id: frame.id, type: 'response', command: 'switch_session', success: ok,
      ...(ok ? { data: { cancelled: false } } : { error: 'session not found' }) });
    return;
  }
  if (frame.type === 'open_session') {
    const ok = mode === 'resume-open' && ['old-session', 'second-session'].includes(frame.sessionId);
    if (ok) currentSessionId = frame.sessionId;
    send({ type: 'response', id: frame.id, type: 'response', command: 'open_session', success: true,
      data: { cancelled: false, resumed: ok, sessionId: frame.sessionId } });
    return;
  }
  if (frame.type === 'new_session') {
    currentSessionId = 'resumed-new';
    send({ type: 'response', id: frame.id, type: 'response', command: 'new_session', success: true, data: { cancelled: false } });
    return;
  }
  if (frame.type === 'prompt') {
    promptText = frame.message || '';
    send({ type: 'response', id: frame.id, type: 'response', command: 'prompt', success: true, data: { agentInvoked: true } });
    if (mode === 'approval-allow' || mode === 'approval-deny' || mode === 'approval-readonly') {
      pendingUiId = 'ui-1';
      const command = mode === 'approval-readonly' ? 'echo hi > out.txt' : 'echo hi';
      send({ type: 'extension_ui_request', id: pendingUiId, method: 'select',
        title: 'Allow tool: bash\nCommand: ' + command,
        options: ['Approve', 'Approve bash for this session', 'Deny'], approval: true, toolCallId: 'tool-ui-1' });
      return;
    }
    if (mode === 'approval-readonly-outside') {
      pendingUiId = 'ui-1';
      send({ type: 'extension_ui_request', id: pendingUiId, method: 'select',
        title: 'Allow tool: read\nPath: ../outside-secret.txt',
        options: ['Approve', 'Deny'], approval: true, toolCallId: 'tool-read-1' });
      return;
    }
    if (mode === 'host-tool' || mode === 'host-tool-dup') {
      pendingHostId = 'host-call-1';
      send({ type: 'host_tool_call', id: pendingHostId, toolCallId: 'tool-host-1', toolName: 'echo', arguments: { text: 'hi' } });
      return;
    }
    if (mode === 'hang') return;
    if (mode === 'crash') {
      setTimeout(() => {
        process.stderr.write('crash boom');
        process.exit(3);
      }, 30);
      return;
    }
    if (mode === 'steer-deliver' || mode === 'steer-missed') {
      setTimeout(finishPrompt, mode === 'steer-deliver' ? 220 : 110);
      return;
    }
    setTimeout(finishPrompt, 10);
    return;
  }
  if (frame.type === 'steer') {
    const response = { type: 'response', id: frame.id, type: 'response', command: 'steer', success: true, data: { queued: true } };
    if (mode === 'steer-deliver' && !steerSeen) {
      steerSeen = true;
      sendTogether([response, {
        type: 'message_end', messageId: 'user-steer-1',
        message: { role: 'user', content: frame.message, steering: true },
      }]);
    } else {
      send(response);
    }
    return;
  }
  if (frame.type === 'abort') {
    send({ type: 'response', id: frame.id, type: 'response', command: 'abort', success: true });
    return;
  }
  if (frame.type === 'extension_ui_response') {
    log({ kind: 'ui-response-value', id: frame.id, value: frame.value ?? null, cancelled: frame.cancelled === true });
    if (frame.id === pendingUiId) { pendingUiId = null; setTimeout(finishPrompt, 10); }
    return;
  }
  if (frame.type === 'host_tool_result') {
    log({ kind: 'host-result', id: frame.id, isError: frame.isError === true, result: frame.result });
    if (frame.id === pendingHostId) {
      pendingHostId = null;
      if (mode === 'host-tool-dup') {
        send({ type: 'host_tool_call', id: 'host-call-1', toolCallId: 'tool-host-1', toolName: 'echo', arguments: { text: 'hi' } });
        setTimeout(finishPrompt, 30);
      } else setTimeout(finishPrompt, 10);
    }
    return;
  }
  send({ type: 'response', id: frame.id, type: 'response', command: frame.type, success: true, data: {} });
});
`;

function setup(t, mode, options = {}) {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-omp-adapter-')));
  const executable = writeNodeCli(home, 'omp', fixture);
  const record = join(home, 'record.jsonl');
  const adapter = new OmpAdapter(home, {
    sharedStateDir: join(home, 'omp-shared-sessions'),
    ...(options.protocol ? { protocol: options.protocol } : {}),
    ...(options.acp ? { acp: options.acp } : {}),
  });
  process.env.OMP_ADAPTER_FIXTURE_MODE = mode;
  process.env.OMP_ADAPTER_RECORD = record;
  t.after(async () => {
    delete process.env.OMP_ADAPTER_FIXTURE_MODE;
    delete process.env.OMP_ADAPTER_RECORD;
    for (let attempt = 0; ; attempt++) {
      try { rmSync(home, { recursive: true, force: true }); return; } catch (error) {
        if (process.platform !== 'win32' || attempt >= 50 || !['EPERM', 'EBUSY'].includes(error.code)) throw error;
        await delay(50);
      }
    }
  });
  const readRecord = () => existsSync(record)
    ? readFileSync(record, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
  return { home, executable, adapter, readRecord };
}

function callbacksFor(extra = {}) {
  const events = [];
  const callbacks = {
    bind: id => events.push(['bind', id]),
    delivered: () => events.push(['delivered']),
    emit: (type, data) => events.push([type, data]),
    usage: data => events.push(['usage', data]),
    metric: event => events.push(['metric', event]),
    reportOutcome: data => events.push(['outcome', data]),
    sourceEvidence: data => events.push(['evidence', data]),
    setSteer: handler => { events.push(['setSteer', handler ? 'handler' : 'none']); if (handler) callbacks.steerHandler = handler; },
    approve: tool => { events.push(['approve', tool]); return true; },
    ...extra,
  };
  return { events, callbacks };
}

test('OMP 原生探测：协议版本、模型与受限工具，参数不绕过审批', async t => {
  const { adapter, executable } = setup(t, 'normal');
  const info = await adapter.probe({ executablePath: executable }, AbortSignal.timeout(10000));
  assert.equal(info.available, true);
  assert.equal(info.protocol, 'omp-rpc');
  assert.equal(info.protocolVersion, 2);
  assert.equal(info.kind, 'acp');
  assert.equal(info.name, 'Oh My Pi');
  assert.equal(info.presetId, 'omp');
  assert.ok(info.args?.includes('--approval-mode=always-ask'));
  assert.ok(info.args?.includes('--tools=read,grep,glob,todo,bash'));
  assert.ok(info.args?.includes('--mode'));
  assert.ok(info.models?.some(model => model.id === 'native/model-a'));
  assert.equal(info.capabilities.canInjectMcp, true);
});

test('OMP 探测：原生 RPC 握手失败后回退 ACP 并给出兼容提示；rpc 模式不静默回退', async t => {
  const acpInfo = {
    id: 'omp', name: 'Oh My Pi (ACP)', kind: 'acp', available: true, authenticated: true,
    capabilities: { canBeMaster: true, supportsResume: true, supportsApprovals: true, supportsStreaming: true, supportsWriteWorker: false },
    reason: null,
  };
  const fakeAcp = {
    probe: async () => acpInfo,
    run: async () => { throw new Error('unexpected acp run'); },
  };
  const auto = setup(t, 'handshake-fail', { acp: fakeAcp });
  const autoInfo = await auto.adapter.probe({ executablePath: auto.executable }, AbortSignal.timeout(10000));
  assert.equal(autoInfo.available, true);
  assert.equal(autoInfo.protocol, 'omp-acp');
  assert.match(autoInfo.compatibilityNotice ?? '', /原生 RPC 不可用/);

  const rpc = setup(t, 'handshake-fail', { protocol: 'rpc', acp: fakeAcp });
  const rpcInfo = await rpc.adapter.probe({ executablePath: rpc.executable }, AbortSignal.timeout(10000));
  assert.equal(rpcInfo.available, false);
  assert.equal(rpcInfo.protocol, undefined);
  assert.doesNotMatch(JSON.stringify(rpcInfo), /omp-acp/);
});

test('OMP 探测：原生探测失败可用临时合成配置确认 RPC，仅提示登录而不是误报不可用', async t => {
  const { adapter, executable } = setup(t, 'synthetic-only');
  const info = await adapter.probe({ executablePath: executable }, AbortSignal.timeout(10000));
  assert.equal(info.available, true);
  assert.equal(info.authenticated, false);
  assert.equal(info.protocol, 'omp-rpc');
  assert.equal(info.protocolVersion, 2);
  assert.match(info.reason ?? '', /登录|共享模型/);
});

test('OMP 运行：原生 RPC 握手前失败可回退 ACP，且未发送 prompt 或误报开始', async t => {
  let acpRun = 0;
  const fakeAcp = {
    probe: async () => ({ id: 'omp', available: true, authenticated: true, capabilities: {} }),
    run: async () => { acpRun++; return { externalSessionId: 'acp-session' }; },
  };
  const { adapter, executable } = setup(t, 'handshake-fail', { acp: fakeAcp });
  const { events, callbacks } = callbacksFor();
  const result = await adapter.run({
    sessionId: 's', turnId: 't', cwd: process.cwd(), executablePath: executable,
    signal: AbortSignal.timeout(10000), input: { content: 'hi' },
  }, callbacks);
  assert.equal(acpRun, 1);
  assert.deepEqual(result, { externalSessionId: 'acp-session' });
  assert.equal(events.some(([type]) => type === 'outcome'), false);
  assert.equal(events.some(([type]) => type === 'delivered'), false);
});

test('OMP 运行：流式文本/推理、工具、用量、缓存与迟到重复消息去重', async t => {
  const { adapter, executable, readRecord } = setup(t, 'tool');
  const { events, callbacks } = callbacksFor();
  const result = await adapter.run({
    sessionId: 's', turnId: 't', cwd: process.cwd(), executablePath: executable,
    signal: AbortSignal.timeout(10000), input: { content: 'hello' }, modelId: 'native/model-a', reasoning: 'high',
  }, callbacks);
  assert.equal(result.externalSessionId, 'fresh-session');
  assert.equal(events.filter(([type]) => type === 'delivered').length, 1);
  assert.ok(events.some(([type, data]) => type === 'text_delta' && data.delta === 'Hello'));
  assert.ok(events.some(([type, data]) => type === 'reasoning_delta' && data.delta === 'think'));
  assert.ok(events.some(([type, data]) => type === 'tool_call' && data.toolName === 'run_shell' && data.riskLevel === 'L3'));
  assert.ok(events.some(([type, data]) => type === 'tool_result' && data.ok === true));
  const usage = events.find(([type]) => type === 'usage')?.[1];
  assert.equal(usage.uncachedInputTokens, 1270);
  assert.equal(usage.cachedInputTokens, 176128);
  assert.equal(usage.inputTokens, 177398);
  assert.equal(usage.cacheReported, true);
  assert.equal(usage.cacheCreationInputTokens, 0);
  assert.equal(usage.requestUsage.source, 'omp');
  assert.equal(usage.requestUsage.cacheReadInputTokens, 176128);
  assert.equal(usage.contextWindow, 64000);
  const outcomes = events.filter(([type]) => type === 'outcome');
  assert.equal(outcomes.length, 1);
  assert.equal(outcomes[0][1].confirmedStarted, true);
  assert.equal(outcomes[0][1].isError, false);
  assert.equal(outcomes[0][1].toolCallCount, 1);
  assert.equal(outcomes[0][1].toolResultCount, 1);
  assert.equal(outcomes[0][1].lateEventsDropped, 1);
  const frames = readRecord().filter(item => item.kind === 'frame').map(item => item.frame);
  assert.ok(frames.some(frame => frame.type === 'set_model' && frame.provider === 'native' && frame.modelId === 'model-a' && frame.thinkingLevel === 'high'));
});

test('OMP 运行：空回复不得当作成功，失败不自动回退 ACP', async t => {
  let acpRun = 0;
  const fakeAcp = {
    probe: async () => ({ id: 'omp', available: true, authenticated: true, capabilities: {} }),
    run: async () => { acpRun++; },
  };
  const { adapter, executable } = setup(t, 'empty', { acp: fakeAcp });
  const { events, callbacks } = callbacksFor();
  await assert.rejects(adapter.run({
    sessionId: 's', turnId: 't', cwd: process.cwd(), executablePath: executable,
    signal: AbortSignal.timeout(10000), input: { content: 'hello' },
  }, callbacks), error => error.code === 50001 && /未返回内容/.test(error.message));
  assert.equal(acpRun, 0);
  const outcome = events.find(([type]) => type === 'outcome')?.[1];
  assert.equal(outcome.confirmedStarted, true);
  assert.equal(outcome.isError, false);
});

test('OMP 运行：prompt_result 未 settle 时必须等待 session_settled 才能报告完成', async t => {
  const { adapter, executable } = setup(t, 'settle-pending');
  const { events, callbacks } = callbacksFor();
  const startedAt = Date.now();
  const result = await adapter.run({
    sessionId: 's', turnId: 't', cwd: process.cwd(), executablePath: executable,
    signal: AbortSignal.timeout(10000), input: { content: 'background' },
  }, callbacks);
  const elapsed = Date.now() - startedAt;
  assert.ok(elapsed >= 130, '不得在 session_settled 前完成：' + elapsed);
  assert.equal(result.externalSessionId, 'fresh-session');
  assert.equal(events.filter(([type]) => type === 'outcome').length, 1);
});

test('OMP 运行：原生会话续接成功不触发交接；续接失败通过 CreaOne 交接并绑定新会话', async t => {
  const resumed = setup(t, 'resume-ok');
  const first = callbacksFor();
  await resumed.adapter.run({
    sessionId: 's', turnId: 't', cwd: process.cwd(), executablePath: resumed.executable,
    signal: AbortSignal.timeout(10000), input: { content: 'again' }, externalSessionId: 'old-session',
  }, first.callbacks);
  assert.ok(first.events.some(([type, id]) => type === 'bind' && id === 'old-session'));
  assert.equal(first.events.some(([type]) => type === 'resumeFallback'), false);

  const fallback = setup(t, 'resume-fallback');
  const fallbackEvents = [];
  const second = callbacksFor({ resumeFallback: () => fallbackEvents.push('resumeFallback') });
  await fallback.adapter.run({
    sessionId: 's', turnId: 't', cwd: process.cwd(), executablePath: fallback.executable,
    signal: AbortSignal.timeout(10000), input: { content: 'again' },
    externalSessionId: 'old-session', resumeFallbackPrefix: 'FALLBACK HISTORY',
  }, second.callbacks);
  assert.deepEqual(fallbackEvents, ['resumeFallback']);
  assert.ok(second.events.some(([type, id]) => type === 'bind' && id === 'resumed-new'));
  const prompt = fallback.readRecord().find(item => item.kind === 'frame' && item.frame.type === 'prompt')?.frame.message ?? '';
  assert.match(prompt, /FALLBACK HISTORY/);
});

test('OMP 运行：共享路由模型不匹配时禁止发送 prompt 并标明未回退原生模型', async t => {
  const { adapter, executable, readRecord } = setup(t, 'model-mismatch');
  const { events, callbacks } = callbacksFor();
  const route = {
    baseUrl: 'http://127.0.0.1:9/v1', token: 'route-token-123456', protocol: 'openai-chat-completions',
    modelId: 'group/balanced', identity: 'route-1', expiresAt: Date.now() + 60_000, contextWindow: 128000,
  };
  await assert.rejects(adapter.run({
    sessionId: 's', turnId: 't', cwd: process.cwd(), executablePath: executable,
    signal: AbortSignal.timeout(10000), input: { content: 'shared' },
    modelRoute: route,
  }, callbacks), error => error.code === 40901 && /未回退到原生模型/.test(error.message));
  const record = readRecord();
  assert.equal(record.some(item => item.kind === 'frame' && item.frame.type === 'prompt'), false);
  const launch = record.find(item => item.kind === 'launch');
  assert.equal(launch.modelsConfig.providers.creaone_shared.models[0].id, 'group/balanced');
  assert.equal(launch.routeToken, 'route-token-123456');
});

test('OMP 批准弹窗：仅选择精确 Approve/Deny，绝不选择会话级放行；只读回合直接拒绝写入', async t => {
  const allow = setup(t, 'approval-allow');
  const allowed = callbacksFor();
  await allow.adapter.run({
    sessionId: 's', turnId: 't', cwd: process.cwd(), executablePath: allow.executable,
    signal: AbortSignal.timeout(10000), input: { content: 'run' },
  }, allowed.callbacks);
  const allowUi = allow.readRecord().find(item => item.kind === 'ui-response-value');
  assert.equal(allowUi.value, 'Approve');
  assert.equal(allowed.events.some(([type]) => type === 'approve'), true);

  const deny = setup(t, 'approval-deny');
  const denied = callbacksFor({ approve: tool => { denied.events.push(['approve', tool]); return false; } });
  await deny.adapter.run({
    sessionId: 's', turnId: 't', cwd: process.cwd(), executablePath: deny.executable,
    signal: AbortSignal.timeout(10000), input: { content: 'run' },
  }, denied.callbacks);
  assert.equal(deny.readRecord().find(item => item.kind === 'ui-response-value').value, 'Deny');

  const readonly = setup(t, 'approval-readonly');
  const readOnlyEvents = [];
  const readOnly = callbacksFor({ approve: tool => { readOnlyEvents.push(tool); return true; } });
  await readonly.adapter.run({
    sessionId: 's', turnId: 't', cwd: process.cwd(), executablePath: readonly.executable,
    signal: AbortSignal.timeout(10000), input: { content: 'write' }, permissionCap: 'read_only',
  }, readOnly.callbacks);
  assert.equal(readonly.readRecord().find(item => item.kind === 'ui-response-value').value, 'Deny');
  assert.equal(readOnlyEvents.length, 0);

  const outside = setup(t, 'approval-readonly-outside');
  const outsideEvents = [];
  const outsideCallbacks = callbacksFor({ approve: tool => { outsideEvents.push(tool); return true; } });
  await outside.adapter.run({
    sessionId: 's', turnId: 't', cwd: process.cwd(), executablePath: outside.executable,
    signal: AbortSignal.timeout(10000), input: { content: 'read' }, permissionCap: 'read_only',
  }, outsideCallbacks.callbacks);
  assert.equal(outside.readRecord().find(item => item.kind === 'ui-response-value').value, 'Deny');
  assert.equal(outsideEvents.length, 0);
});

async function startEchoMcp(t) {
  const calls = [];
  const server = new McpServer({ name: 'OMP host test', version: '1.0.0' });
  server.registerTool('echo', { description: 'echo input', inputSchema: { text: z.string() } }, ({ text }) => {
    calls.push(text);
    return { content: [{ type: 'text', text: 'MCP 收到：' + text }], structuredContent: { echoed: text } };
  });
  const transports = [];
  const http = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    let transport = transports[0];
    if (!transport) {
      transport = new StreamableHTTPServerTransport({ sessionIdGenerator: randomUUID, enableJsonResponse: true });
      transports.push(transport);
      await server.connect(transport);
    }
    await transport.handleRequest(req, res, chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : undefined);
  });
  await new Promise(resolve => http.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await server.close().catch(() => {});
    await new Promise(resolve => { http.close(resolve); http.closeAllConnections?.(); });
  });
  return { calls, url: `http://127.0.0.1:${http.address().port}/mcp` };
}

test('OMP 宿主工具：非编排 MCP 调用走现有审批门，结果按 host_tool_result 回传', async t => {
  const { adapter, executable, readRecord } = setup(t, 'host-tool');
  const { calls, url } = await startEchoMcp(t);
  const { events, callbacks } = callbacksFor();
  const approvals = [];
  callbacks.approve = tool => { approvals.push(tool); return true; };
  await adapter.run({
    sessionId: 's', turnId: 't', cwd: process.cwd(), executablePath: executable,
    signal: AbortSignal.timeout(15000), input: { content: 'use host tool' },
    mcpServers: { 'test-mcp': { type: 'http', url, headers: { Authorization: 'Bearer test' } } },
    hostSkillGuidance: 'SHOULD_BE_DROPPED_WITHOUT_LOAD_SKILL',
  }, callbacks);
  assert.equal(approvals.length, 1);
  assert.equal(approvals[0].kind, 'mcp');
  assert.equal(approvals[0].mcpServerId, 'test-mcp');
  assert.deepEqual(calls, ['hi']);
  const host = readRecord().find(item => item.kind === 'host-result');
  assert.equal(host.isError, false);
  assert.equal(host.id, 'host-call-1');
  assert.equal(host.result.content[0].text, 'MCP 收到：hi');
  assert.deepEqual(host.result.details, { echoed: 'hi' });
  const prompt = readRecord().find(item => item.kind === 'frame' && item.frame.type === 'prompt')?.frame.message ?? '';
  assert.doesNotMatch(prompt, /SHOULD_BE_DROPPED_WITHOUT_LOAD_SKILL/);
  const hostTool = readRecord().find(item => item.kind === 'frame' && item.frame.type === 'set_host_tools');
  assert.equal(hostTool.frame.tools[0].name, 'echo');
});

test('OMP 宿主工具：重复 host_tool_call 不重复执行且重发已缓存结果', async t => {
  const duplicateSetup = setup(t, 'host-tool-dup');
  const { calls, url } = await startEchoMcp(t);
  const duplicateApprovals = [];
  const duplicateCallbacks = callbacksFor();
  duplicateCallbacks.callbacks.approve = tool => { duplicateApprovals.push(tool); return true; };
  await duplicateSetup.adapter.run({
    sessionId: 's', turnId: 't', cwd: process.cwd(), executablePath: duplicateSetup.executable,
    signal: AbortSignal.timeout(15000), input: { content: 'use host tool twice' },
    mcpServers: { 'test-mcp': { type: 'http', url, headers: { Authorization: 'Bearer test' } } },
  }, duplicateCallbacks.callbacks);
  assert.equal(duplicateApprovals.length, 1);
  assert.deepEqual(calls, ['hi']);
  assert.equal(duplicateSetup.readRecord().filter(item => item.kind === 'host-result').length, 2);
});

test('OMP 引导：accepted 后按 user message_end 标记 delivered；本轮结束未送达为 missed', async t => {
  const delivered = setup(t, 'steer-deliver');
  const first = callbacksFor();
  let deliveredResolve;
  const deliveredPromise = new Promise(resolve => { deliveredResolve = resolve; });
  first.callbacks.delivered = () => { first.events.push(['delivered']); deliveredResolve(); };
  const running = delivered.adapter.run({
    sessionId: 's', turnId: 't', cwd: process.cwd(), executablePath: delivered.executable,
    signal: AbortSignal.timeout(10000), input: { content: 'start' },
  }, first.callbacks);
  await deliveredPromise;
  const receipt = await first.callbacks.steerHandler('new direction');
  assert.equal(receipt.receipt, 'accepted');
  assert.equal(await receipt.settled, 'delivered');
  await running;

  const missed = setup(t, 'steer-missed');
  const second = callbacksFor();
  let missedResolve;
  const missedDelivered = new Promise(resolve => { missedResolve = resolve; });
  second.callbacks.delivered = () => { second.events.push(['delivered']); missedResolve(); };
  const runningMissed = missed.adapter.run({
    sessionId: 's', turnId: 't', cwd: process.cwd(), executablePath: missed.executable,
    signal: AbortSignal.timeout(10000), input: { content: 'start' },
  }, second.callbacks);
  await missedDelivered;
  const missedReceipt = await second.callbacks.steerHandler('late direction');
  assert.equal(missedReceipt.receipt, 'accepted');
  assert.equal(await missedReceipt.settled, 'missed');
  await runningMissed;
});

test('OMP 停止：运行中中止会发送 abort 并拒绝本轮，不误报成功或回退 ACP', async t => {
  let acpRun = 0;
  const fakeAcp = {
    probe: async () => ({ id: 'omp', available: true, authenticated: true, capabilities: {} }),
    run: async () => { acpRun++; },
  };
  const { adapter, executable, readRecord } = setup(t, 'hang', { acp: fakeAcp });
  const { events, callbacks } = callbacksFor();
  const controller = new AbortController();
  const abortReason = new Error('user stopped');
  callbacks.setSteer = handler => {
    events.push(['setSteer', handler ? 'handler' : 'none']);
    if (handler) controller.abort(abortReason);
  };
  await assert.rejects(adapter.run({
    sessionId: 's', turnId: 't', cwd: process.cwd(), executablePath: executable,
    signal: controller.signal, input: { content: 'long task' },
  }, callbacks));
  assert.equal(acpRun, 0);
  assert.equal(events.some(([type]) => type === 'delivered'), true);
  const abortFrame = readRecord().find(item => item.kind === 'frame' && item.frame.type === 'abort');
  assert.ok(abortFrame, '停止时必须向 OMP 发送 abort');
  const outcome = events.find(([type]) => type === 'outcome')?.[1];
  assert.equal(outcome.confirmedStarted, true);
  assert.notEqual(outcome.isError, false);
});

test('OMP 断线：已发送 prompt 后进程崩溃拒绝本轮且不回退 ACP', async t => {
  let acpRun = 0;
  const fakeAcp = {
    probe: async () => ({ id: 'omp', available: true, authenticated: true, capabilities: {} }),
    run: async () => { acpRun++; },
  };
  const { adapter, executable } = setup(t, 'crash', { acp: fakeAcp });
  const { events, callbacks } = callbacksFor();
  await assert.rejects(adapter.run({
    sessionId: 's', turnId: 't', cwd: process.cwd(), executablePath: executable,
    signal: AbortSignal.timeout(10000), input: { content: 'crash task' },
  }, callbacks));
  assert.equal(acpRun, 0);
  const outcome = events.find(([type]) => type === 'outcome')?.[1];
  assert.equal(outcome.confirmedStarted, true);
  assert.equal(outcome.isError, true);
});

test('OMP 迁移：旧会话按文件路径或官方 open_session 恢复，不删除旧文件', async t => {
  const byFile = setup(t, 'resume-file');
  const sessionsDir = join(byFile.home, 'omp-shared-sessions');
  mkdirSync(sessionsDir, { recursive: true });
  const oldFile = join(sessionsDir, 'legacy_old-session.jsonl');
  writeFileSync(oldFile, '{"legacy":true}\n');
  const fileCallbacks = callbacksFor();
  const fileResult = await byFile.adapter.run({
    sessionId: 's', turnId: 't', cwd: process.cwd(), executablePath: byFile.executable,
    signal: AbortSignal.timeout(10000), input: { content: 'continue old session' }, externalSessionId: 'old-session',
  }, fileCallbacks.callbacks);
  assert.equal(fileResult.externalSessionId, 'old-session');
  assert.equal(fileCallbacks.events.some(([type]) => type === 'resumeFallback'), false);
  const fileFrame = byFile.readRecord().find(item => item.kind === 'frame' && item.frame.type === 'switch_session' && item.frame.sessionPath);
  assert.equal(fileFrame.frame.sessionPath, oldFile);
  assert.equal(existsSync(oldFile), true);

  const byOpen = setup(t, 'resume-open');
  const openCallbacks = callbacksFor();
  const openResult = await byOpen.adapter.run({
    sessionId: 's', turnId: 't', cwd: process.cwd(), executablePath: byOpen.executable,
    signal: AbortSignal.timeout(10000), input: { content: 'open old session' }, externalSessionId: 'old-session',
  }, openCallbacks.callbacks);
  assert.equal(openResult.externalSessionId, 'old-session');
  assert.equal(openCallbacks.events.some(([type]) => type === 'resumeFallback'), false);
  assert.ok(byOpen.readRecord().some(item => item.kind === 'frame' && item.frame.type === 'open_session' && item.frame.sessionId === 'old-session'));
});

test('OMP 迁移：两份历史会话各自精准恢复，不串线也不删除旧文件', async t => {
  const byFile = setup(t, 'resume-file');
  const sessionsDir = join(byFile.home, 'omp-shared-sessions');
  mkdirSync(sessionsDir, { recursive: true });
  const files = ['old-session', 'second-session'].map(id => {
    const file = join(sessionsDir, `legacy_${id}.jsonl`);
    writeFileSync(file, JSON.stringify({ legacy: id }) + '\n');
    return { id, file };
  });
  for (const item of files) {
    const callbacks = callbacksFor();
    const result = await byFile.adapter.run({
      sessionId: 's', turnId: 't', cwd: process.cwd(), executablePath: byFile.executable,
      signal: AbortSignal.timeout(10000), input: { content: 'continue ' + item.id }, externalSessionId: item.id,
    }, callbacks.callbacks);
    assert.equal(result.externalSessionId, item.id);
    assert.equal(callbacks.events.some(([type]) => type === 'resumeFallback'), false);
    assert.equal(existsSync(item.file), true);
  }
  const switched = byFile.readRecord()
    .filter(entry => entry.kind === 'frame' && entry.frame.type === 'switch_session' && entry.frame.sessionPath)
    .map(entry => entry.frame.sessionPath);
  assert.deepEqual(switched, files.map(item => item.file));

  const byOpen = setup(t, 'resume-open');
  for (const item of files) {
    const callbacks = callbacksFor();
    const result = await byOpen.adapter.run({
      sessionId: 's', turnId: 't', cwd: process.cwd(), executablePath: byOpen.executable,
      signal: AbortSignal.timeout(10000), input: { content: 'open ' + item.id }, externalSessionId: item.id,
    }, callbacks.callbacks);
    assert.equal(result.externalSessionId, item.id);
    assert.equal(callbacks.events.some(([type]) => type === 'resumeFallback'), false);
  }
  const opened = byOpen.readRecord()
    .filter(entry => entry.kind === 'frame' && entry.frame.type === 'open_session')
    .map(entry => entry.frame.sessionId);
  assert.deepEqual(opened, files.map(item => item.id));
});
