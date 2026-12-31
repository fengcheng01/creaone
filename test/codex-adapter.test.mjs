import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { CODEX_APP_SERVER_ARGS, CodexAdapter } from '../src/runtime/harnesses/codex-adapter.ts';
import { externalProfileIdentity } from '../src/runtime/harnesses/external-sessions-util.ts';
import { HandoffBuilder } from '../src/runtime/harnesses/handoff.ts';

test('Codex 托管进程关闭 hooks 和外部 notify 命令，由 CreaOne 统一发送通知', () => {
  assert.deepEqual([...CODEX_APP_SERVER_ARGS], ['app-server', '--disable', 'hooks', '-c', 'notify=[]']);
});

function replaceFile(path, content) {
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, content);
  renameSync(temporary, path);
}

async function unusedLocalPort() {
  const server = createNetServer();
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  await new Promise(resolve => server.close(resolve));
  return address.port;
}

test('Codex 会话发现和历史分页只调用 thread/list、thread/read、thread/turns/list', { timeout: 30000 }, async () => {
  const stub = String.raw`
const rl = require('node:readline').createInterface({ input: process.stdin });
const send = value => process.stdout.write(JSON.stringify(value) + '\n');
const methods = [];
const thread = {
  id: 'thread-history', createdAt: 1765900000, updatedAt: 1765903600,
  preview: '历史会话', name: '历史会话', model: 'gpt-test', cwd: ${JSON.stringify(process.cwd())},
  status: { type: 'idle' }, source: 'cli', gitInfo: { branch: 'main' },
};
const turn = {
  id: 'turn-1', startedAt: 1765900100, completedAt: 1765900200, status: 'completed',
  items: [
    { id: 'item-1', type: 'userMessage', content: [{ type: 'text', text: '旧问题' }] },
    { id: 'item-2', type: 'agentMessage', text: '旧回答' },
    { id: 'item-3', type: 'commandExecution', command: 'echo hidden' },
  ],
};
const older = {
  id: 'turn-older', status: 'completed',
  items: [{ id: 'item-old', type: 'userMessage', content: [{ type: 'text', text: '更早的已知消息' }] }],
};
const external = {
  id: 'turn-external', status: 'completed',
  items: [{ id: 'item-external', type: 'userMessage', content: [{ type: 'text', text: '另一窗口交错写入' }] }],
};
rl.on('line', line => {
  const { id, method, params } = JSON.parse(line);
  methods.push(method);
  if (method === 'initialize') return send({ id, result: {} });
  if (method === 'thread/list') return send({ id, result: { data: [thread], nextCursor: null } });
  if (method === 'thread/read') return send({ id, result: { thread } });
  if (method === 'thread/turns/list') {
    if (params.sortDirection === 'desc' && !params.cursor) {
      return send({ id, result: { data: [external], nextCursor: 'older' } });
    }
    if (params.sortDirection === 'desc') {
      return send({ id, result: { data: [turn, older], nextCursor: null } });
    }
    return send({ id, result: { data: [turn], nextCursor: null } });
  }
  if (method === 'thread/resume' || method === 'turn/start') {
    send({ id, error: { code: -32601, message: '只读预览不得启动会话' } });
    return;
  }
  if (method === 'debug/methods') return send({ id, result: { methods } });
  send({ id, result: {} });
});
`;
  const adapter = new CodexAdapter(() => spawn(process.execPath, ['-e', stub], {
    detached: process.platform !== 'win32', windowsHide: true, stdio: 'pipe',
  }));
  try {
    const signal = new AbortController().signal;
    const listed = await adapter.externalSessions.list(
      { executablePath: process.execPath }, { limit: 10 }, signal);
    assert.equal(listed.sessions.length, 1);
    assert.equal(listed.sessions[0].title, '历史会话');
    assert.equal(listed.sessions[0].active, false);
    const preview = await adapter.externalSessions.read(
      { executablePath: process.execPath },
      { profileKey: listed.sessions[0].profileKey, externalId: 'thread-history', limit: 10 },
      signal,
    );
    assert.deepEqual(preview.messages.map(message => [message.role, message.content]), [
      ['user', '旧问题'],
      ['assistant', '旧回答'],
    ]);
    assert.ok(preview.sourceRevision);
    assert.equal(preview.summary.cwdAvailable, true);
    const captured = await adapter.externalSessions.captureTurn(
      { executablePath: process.execPath },
      {
        profileKey: listed.sessions[0].profileKey,
        externalId: 'thread-history',
        knownMessageIds: ['codex:thread-history:turn-older:item-old'],
        evidence: { externalSessionId: 'thread-history', nativeTurnId: 'turn-1' },
      },
      signal,
    );
    assert.deepEqual(captured.messages.map(message => [message.role, message.content]), [
      ['user', '旧问题'],
      ['assistant', '旧回答'],
    ]);
    assert.equal(captured.userMessageId, captured.messages[0].id);
    assert.equal(captured.sourceRevision, undefined);
  } finally {
    await adapter.close();
  }
});

test('Codex 历史续页复用首屏版本所需的末轮元数据，不逐页重复查询最新轮次', { timeout: 30000 }, async t => {
  const historyDirectory = mkdtempSync(join(tmpdir(), 'creaone-codex-history-'));
  const historyFile = join(historyDirectory, 'rollout.jsonl');
  writeFileSync(historyFile, '{"type":"session_meta"}\n');
  t.after(() => rmSync(historyDirectory, { recursive: true, force: true }));
  const stub = String.raw`
const rl = require('node:readline').createInterface({ input: process.stdin });
const send = value => process.stdout.write(JSON.stringify(value) + '\n');
let latestCalls = 0;
const thread = {
  id: 'thread-pages', createdAt: 1765900000, updatedAt: 1765903600,
  preview: '分页会话', name: '分页会话', model: 'gpt-test', cwd: ${JSON.stringify(process.cwd())},
  status: { type: 'idle' }, source: 'cli', gitInfo: { branch: 'main' },
  path: ${JSON.stringify(historyFile)},
};
const first = {
  id: 'turn-first', status: 'completed',
  items: [{ id: 'item-first', type: 'userMessage', content: [{ type: 'text', text: '第一页' }] }],
};
const second = {
  id: 'turn-latest', status: 'completed',
  items: [{ id: 'item-latest', type: 'agentMessage', text: '最后一页' }],
};
rl.on('line', line => {
  const { id, method, params } = JSON.parse(line);
  if (method === 'initialize') return send({ id, result: {} });
  if (method === 'thread/read') return send({ id, result: { thread } });
  if (method === 'thread/turns/list' && params.sortDirection === 'desc') {
    latestCalls++;
    if (latestCalls > 1) {
      send({ id, error: { code: -32601, message: '最新轮次元数据不应逐页重复读取' } });
      return;
    }
    return send({ id, result: { data: [second], nextCursor: null } });
  }
  if (method === 'thread/turns/list') {
    if (!params.cursor) return send({ id, result: { data: [first], nextCursor: 'page-2' } });
    if (params.cursor === 'page-2') return send({ id, result: { data: [second], nextCursor: null } });
    if (params.cursor === 'mutate-page') {
      require('node:fs').writeFileSync(${JSON.stringify(historyFile)}, '{"type":"changed"}\n');
      return send({ id, result: { data: [second], nextCursor: null } });
    }
  }
  send({ id, result: {} });
});
`;
  const adapter = new CodexAdapter(() => spawn(process.execPath, ['-e', stub], {
    detached: process.platform !== 'win32', windowsHide: true, stdio: 'pipe',
  }));
  try {
    const signal = new AbortController().signal;
    const profileKey = externalProfileIdentity('codex').profileKey;
    const first = await adapter.externalSessions.read(
      { executablePath: process.execPath },
      { profileKey, externalId: 'thread-pages', limit: 1 },
      signal,
    );
    assert.equal(first.nextCursor, 'page-2');
    assert.equal(first.sourceRevisionCoversHistory, true);
    const second = await adapter.externalSessions.read(
      { executablePath: process.execPath },
      {
        profileKey,
        externalId: 'thread-pages',
        cursor: first.nextCursor,
        baselineRevision: first.sourceRevision,
        limit: 1,
      },
      signal,
    );
    assert.equal(second.sourceRevision, first.sourceRevision);
    assert.equal(second.sourceRevisionCoversHistory, true);
    assert.deepEqual(second.messages.map(message => message.content), ['最后一页']);
    await assert.rejects(
      adapter.externalSessions.read(
        { executablePath: process.execPath },
        {
          profileKey,
          externalId: 'thread-pages',
          cursor: 'mutate-page',
          baselineRevision: first.sourceRevision,
          limit: 1,
        },
        signal,
      ),
      /读取期间发生变化/u,
    );
  } finally {
    await adapter.close();
  }
});

test('Codex 只把缺失的只读方法归为版本不支持，会话不存在和连接错误保持真实原因', { timeout: 30000 }, async () => {
  const stub = String.raw`
const rl = require('node:readline').createInterface({ input: process.stdin });
const send = value => process.stdout.write(JSON.stringify(value) + '\n');
rl.on('line', line => {
  const { id, method } = JSON.parse(line);
  if (method === 'initialize') return send({ id, result: {} });
  if (method === 'thread/list') return send({ id, error: { code: -32601, message: 'Method not found' } });
  if (method === 'thread/read') return send({ id, result: { thread: {} } });
  return send({ id, result: {} });
});
`;
  const adapter = new CodexAdapter(() => spawn(process.execPath, ['-e', stub], {
    detached: process.platform !== 'win32', windowsHide: true, stdio: 'pipe',
  }));
  try {
    const signal = new AbortController().signal;
    await assert.rejects(
      adapter.externalSessions.list(
        { executablePath: process.execPath }, { limit: 10 }, signal),
      error => error.code === 40001 && /当前 Codex 版本不支持只读会话发现/u.test(error.message),
    );
    await assert.rejects(
      adapter.externalSessions.read(
        { executablePath: process.execPath },
        { profileKey: externalProfileIdentity('codex').profileKey, externalId: 'missing-thread', limit: 10 },
        signal,
      ),
      error => error.code === 40401 && /会话不存在或已移动/u.test(error.message),
    );
  } finally {
    await adapter.close();
  }
});

test('Codex 对新建和恢复线程传递带授权头的 MCP 配置', { timeout: 30000 }, async () => {
  const stub = String.raw`
const assert = require('node:assert/strict');
const rl = require('node:readline').createInterface({ input: process.stdin });
const send = value => process.stdout.write(JSON.stringify(value) + '\n');
rl.on('line', line => {
  const { id, method, params, result } = JSON.parse(line);
  if (method === 'initialize') send({ id, result: {} });
  if (method === 'model/list') send({ id, result: { data: [{ id: 'gpt-test', isDefault: true }] } });
  if (method === 'thread/start' || method === 'thread/resume') {
    const cfg = params.config.mcp_servers['creaone-orchestrator'];
    assert.equal(cfg.url, 'http://127.0.0.1:1/mcp');
    assert.equal(cfg.http_headers.Authorization, 'Bearer fixture');
    assert.equal(cfg.default_tools_approval_mode, 'approve');
    send({ id, result: { thread: { id: params.threadId || 'thread' } } });
  }
  if (method === 'turn/start') {
    send({ id, result: { turn: { id: 'turn' } } });
    send({ id: 'mcp', method: 'mcpServer/elicitation/request', params: { threadId: params.threadId, serverName: 'creaone-orchestrator', mode: 'form' } });
  }
  if (id === 'mcp') {
    assert.equal(result.action, 'accept');
    send({ method: 'turn/completed', params: { threadId: 'thread', turn: { id: 'turn', status: 'completed' } } });
  }
});
`;
  const adapter = new CodexAdapter(() => spawn(process.execPath, ['-e', stub], {
    detached: process.platform !== 'win32', windowsHide: true, stdio: 'pipe',
  }));
  try {
    assert.equal(adapter.capabilities.canInjectMcp, true);
    for (const externalSessionId of [undefined, 'thread']) {
      await adapter.run({
        executablePath: process.execPath, signal: new AbortController().signal, externalSessionId, depth: 0,
        cwd: process.cwd(), input: { content: '测试' }, mcpServers: {
          'creaone-orchestrator': { type: 'http', url: 'http://127.0.0.1:1/mcp', headers: { Authorization: 'Bearer fixture' } },
        },
      }, { emit: () => {}, bind: id => assert.equal(id, 'thread'), approve: () => assert.fail('编排工具不应产生审批') });
    }
  } finally {
    await adapter.close();
  }
});

const fakeProcess = String.raw`
const rl = require('node:readline').createInterface({ input: process.stdin });
const send = value => process.stdout.write(JSON.stringify(value) + '\n');
let initialized = false;
rl.on('line', line => {
  const { id, method, params, result } = JSON.parse(line);
  const reply = result => send({ id, result });
  if (method === 'initialize') reply({});
  if (method === 'model/list') reply({ data: [{ id: 'gpt-test', isDefault: true }] });
  if (method === 'initialized') initialized = true;
  if (method === 'thread/resume' && initialized) reply({ thread: { id: params.threadId } });
  if (method === 'turn/start') {
    reply({ turn: { id: 'turn-2' } });
    const context = { threadId: 'saved', turnId: 'turn-2' };
    const report = (totalTokens, inputTokens, outputTokens) => send({ method: 'thread/tokenUsage/updated',
      params: { ...context, tokenUsage: { total: { totalTokens }, last: { inputTokens, outputTokens, cachedInputTokens: 10 }, modelContextWindow: 250000 } } });
    report(70000, 600, 20);
    report(70000, 600, 20);
    report(71000, 900, 100);
    send({ method: 'item/agentMessage/delta', params: { ...context, itemId: 'item-1', delta: '答复' } });
    send({ id: 'approval', method: 'item/commandExecution/requestApproval', params: { ...context, itemId: 'command-1', command: 'echo ok' } });
  }
  if (id === 'approval') {
    const status = result.decision === 'accept' ? 'completed' : 'failed';
    send({ method: 'turn/completed', params: { threadId: 'saved', turn: { id: 'turn-2', status } } });
  }
});
`;

test('Codex 通过本地 JSONL 续接线程、流式输出并回复审批', { timeout: 30000 }, async () => {
  const adapter = new CodexAdapter(() => spawn(process.execPath, ['-e', fakeProcess], {
    detached: process.platform !== 'win32', windowsHide: true, stdio: 'pipe',
  }));
  const events = [];
  const usage = [];
  const sourceEvidence = [];
  try {
    const evidence = await adapter.run({
      executablePath: process.execPath, signal: new AbortController().signal, externalSessionId: 'saved',
      input: { content: '测试' }, cwd: process.cwd(),
    }, {
      usage: value => usage.push(value),
      bind: id => assert.equal(id, 'saved'),
      sourceEvidence: value => sourceEvidence.push(value),
      emit: (type, data) => events.push([type, data]),
      approve: input => { assert.equal(input.callId, 'command-1'); return true; },
    });
    assert.equal(usage.length, 2);
    assert.deepEqual(usage.at(-1), {
      inputTokens: 1500,
      outputTokens: 120,
      cachedInputTokens: 20,
      cacheReported: true,
      contextTokens: 1000,
      contextWindow: 250000,
      requestUsage: {
        requestId: 'codex:turn-2:2',
        source: 'codex',
        inputTokens: 900,
        outputTokens: 100,
        cacheReadInputTokens: 10,
        uncachedInputTokens: 890,
        cacheReported: true,
        contextTokens: 1000,
        contextWindow: 250000,
        final: true,
      },
    });
    assert.deepEqual(events, [['text_delta', { delta: '答复' }]]);
    assert.deepEqual(evidence, { externalSessionId: 'saved', nativeTurnId: 'turn-2' });
    assert.deepEqual(sourceEvidence, [{ externalSessionId: 'saved', nativeTurnId: 'turn-2' }]);
  } finally {
    await adapter.close();
  }
});

test('Codex 明确原线程失效时在首次送达前新开线程并带完整交接上下文', { timeout: 30000 }, async t => {
  const directory = mkdtempSync(join(tmpdir(), 'creaone-codex-resume-fallback-'));
  const log = join(directory, 'calls.jsonl');
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const stub = String.raw`
const fs = require('node:fs');
const rl = require('node:readline').createInterface({ input: process.stdin });
const send = value => process.stdout.write(JSON.stringify(value) + '\n');
const record = value => fs.appendFileSync(process.env.CODEX_TEST_LOG, JSON.stringify(value) + '\n');
rl.on('line', line => {
  const { id, method, params } = JSON.parse(line);
  if (method === 'initialize') return send({ id, result: {} });
  if (method === 'model/list') return send({ id, result: { data: [{ id: 'gpt-test', isDefault: true }] } });
  if (method === 'thread/resume') {
    record({ method, params });
    return send({ id, error: { code: -32600, message: 'no rollout found for thread id ' + params.threadId } });
  }
  if (method === 'thread/start') {
    record({ method, params });
    return send({ id, result: { thread: { id: 'fresh-thread' } } });
  }
  if (method === 'turn/start') {
    record({ method, params });
    send({ id, result: { turn: { id: 'fresh-turn' } } });
    return send({
      method: 'turn/completed',
      params: { threadId: params.threadId, turn: { id: 'fresh-turn', status: 'completed' } },
    });
  }
});
`;
  const adapter = new CodexAdapter(() => spawn(process.execPath, ['-e', stub], {
    detached: process.platform !== 'win32', windowsHide: true, stdio: 'pipe',
    env: { ...process.env, CODEX_TEST_LOG: log },
  }));
  const lifecycle = [];
  const sourceEvidence = [];
  try {
    assert.equal(adapter.resumeFallbackHandoff, true);
    const evidence = await adapter.run({
      executablePath: process.execPath, signal: new AbortController().signal,
      externalSessionId: 'missing-thread', input: { content: '继续实现' }, cwd: process.cwd(),
      handoffPrefix: '旧线程增量', resumeFallbackPrefix: '完整交接上下文', fallbackRequiresHandoff: true,
      mcpServers: {
        'creaone-orchestrator': { type: 'http', url: 'http://127.0.0.1:1/mcp', headers: { Authorization: 'Bearer fixture' } },
      },
    }, {
      emit: () => {},
      resumeFallback: () => lifecycle.push('resumeFallback'),
      bind: id => lifecycle.push('bind:' + id),
      delivered: () => lifecycle.push('delivered'),
      sourceEvidence: value => sourceEvidence.push(value),
      approve: () => true,
    });
    const calls = readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    assert.deepEqual(calls.map(call => call.method), ['thread/resume', 'thread/start', 'turn/start']);
    assert.equal(Object.hasOwn(calls[1].params, 'threadId'), false);
    assert.equal(calls[2].params.threadId, 'fresh-thread');
    assert.equal(calls[1].params.config.mcp_servers['creaone-orchestrator'].url, 'http://127.0.0.1:1/mcp');
    assert.match(calls[2].params.input[0].text, /完整交接上下文/u);
    assert.doesNotMatch(calls[2].params.input[0].text, /旧线程增量/u);
    assert.deepEqual(lifecycle, ['resumeFallback', 'bind:fresh-thread', 'delivered']);
    assert.deepEqual(sourceEvidence, [{ externalSessionId: 'fresh-thread', nativeTurnId: 'fresh-turn' }]);
    assert.deepEqual(evidence, { externalSessionId: 'fresh-thread', nativeTurnId: 'fresh-turn' });

    let blockedFallback = 0;
    await assert.rejects(adapter.run({
      executablePath: process.execPath, signal: new AbortController().signal,
      externalSessionId: 'missing-without-context', input: { content: '不带历史的回退' }, cwd: process.cwd(),
      handoffPrefix: '旧线程增量', fallbackRequiresHandoff: true,
    }, {
      emit: () => {},
      resumeFallback: () => { blockedFallback++; },
      bind: () => assert.fail('上下文不足时不应绑定新线程'),
      approve: () => true,
    }), error => error.code === 40901 && /上下文不足/u.test(error.message));
    assert.equal(blockedFallback, 0);
    assert.deepEqual(
      readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line).method),
      ['thread/resume', 'thread/start', 'turn/start', 'thread/resume'],
    );
  } finally {
    await adapter.close();
  }
});

test('Codex 不把占用错误当作原线程失效，不自动新开线程', { timeout: 30000 }, async () => {
  const stub = String.raw`
const rl = require('node:readline').createInterface({ input: process.stdin });
const send = value => process.stdout.write(JSON.stringify(value) + '\n');
rl.on('line', line => {
  const { id, method } = JSON.parse(line);
  if (method === 'initialize') return send({ id, result: {} });
  if (method === 'model/list') return send({ id, result: { data: [{ id: 'gpt-test', isDefault: true }] } });
  if (method === 'thread/resume') {
    return send({ id, error: { code: -32000, message: 'already has an active writer' } });
  }
  if (method === 'thread/start') throw new Error('原线程占用错误不应触发新线程');
  send({ id, result: {} });
});
`;
  const adapter = new CodexAdapter(() => spawn(process.execPath, ['-e', stub], {
    detached: process.platform !== 'win32', windowsHide: true, stdio: 'pipe',
  }));
  let fallback = 0;
  let bound = 0;
  try {
    await assert.rejects(adapter.run({
      executablePath: process.execPath, signal: new AbortController().signal,
      externalSessionId: 'busy-thread', input: { content: '继续' }, cwd: process.cwd(),
      handoffPrefix: '增量', resumeFallbackPrefix: '完整上下文',
    }, {
      emit: () => {},
      resumeFallback: () => { fallback++; },
      bind: () => { bound++; },
      approve: () => true,
    }), { code: 50001 });
    assert.equal(fallback, 0);
    assert.equal(bound, 0);
  } finally {
    await adapter.close();
  }
});

test('Codex 命令完成事件分开保留退出码、命令和输出，并供正式交接识别失败', { timeout: 30000 }, async () => {
  const stub = String.raw`
const rl = require('node:readline').createInterface({ input: process.stdin });
const send = value => process.stdout.write(JSON.stringify(value) + '\n');
rl.on('line', line => {
  const { id, method, params } = JSON.parse(line);
  if (method === 'initialize') return send({ id, result: {} });
  if (method === 'thread/start') return send({ id, result: { thread: { id: 'command-thread' } } });
  if (method === 'turn/start') {
    send({ id, result: { turn: { id: 'command-turn' } } });
    const context = { threadId: 'command-thread', turnId: 'command-turn' };
    send({ method: 'item/started', params: { ...context, item: {
      id: 'command-1', type: 'commandExecution', command: ['npm', 'test'], status: 'inProgress',
    } } });
    send({ method: 'item/completed', params: { ...context, item: {
      id: 'command-1', type: 'commandExecution', command: ['npm', 'test'],
      status: 'failed', aggregatedOutput: '测试输出', exitCode: 1, durationMs: 7,
    } } });
    return send({ method: 'turn/completed', params: { threadId: 'command-thread', turn: { id: 'command-turn', status: 'completed' } } });
  }
});
`;
  const adapter = new CodexAdapter(() => spawn(process.execPath, ['-e', stub], {
    detached: process.platform !== 'win32', windowsHide: true, stdio: 'pipe',
  }));
  const events = [];
  try {
    await adapter.run({
      executablePath: process.execPath, signal: new AbortController().signal,
      input: { content: '运行测试' }, cwd: process.cwd(),
    }, {
      emit: (type, payload) => events.push({ type, payload }),
      bind: () => {}, delivered: () => {}, approve: () => true,
    });
    const call = events.find(event => event.type === 'tool_call');
    const result = events.find(event => event.type === 'tool_result');
    assert.equal(call?.payload.toolName, 'run_shell');
    assert.equal(result?.payload.toolName, 'run_shell');
    assert.equal(result?.payload.ok, false);
    assert.deepEqual(result?.payload.output, {
      command: ['npm', 'test'], status: 'failed', aggregatedOutput: '测试输出', exitCode: 1,
    });

    const history = [
      {
        seq: 1, role: 'user', type: 'user_message', createdAt: '2026-12-16T01:00:00.000Z',
        payload: { turnId: 'command-turn', content: '运行测试' },
      },
      ...events.map((event, index) => ({
        seq: index + 2, role: 'tool', type: event.type,
        createdAt: '2026-12-16T01:00:01.000Z', payload: event.payload,
      })),
    ];
    const handoff = new HandoffBuilder().build(
      { summaryText: null, compactedBeforeSeq: 0 }, undefined, history,
    );
    assert.match(handoff.prefix, /run_shell · npm test · 失败（退出码 1） · 测试输出/u);
  } finally {
    await adapter.close();
  }
});

const workerProcess = String.raw`
const assert = require('node:assert/strict');
const rl = require('node:readline').createInterface({ input: process.stdin });
const send = value => process.stdout.write(JSON.stringify(value) + '\n');
const mode = process.argv[1];
rl.on('line', line => {
  const { id, method, params, result } = JSON.parse(line);
  const reply = result => send({ id, result });
  if (method === 'initialize') reply({});
  if (method === 'config/read') reply({ config: { mcp_servers: { existing: {}, 'creaone-orchestrator': {} } } });
  if (method === 'thread/start') {
    assert.equal(params.mcpServers, undefined);
    assert.equal(params.approvalPolicy, mode === 'read_only' ? 'never' : 'on-request');
    assert.deepEqual(params.config.mcp_servers, { existing: { enabled: false }, 'creaone-orchestrator': { enabled: false } });
    assert.equal(params.config.features.multi_agent, false);
    assert.equal(params.config.agents.enabled, false);
    reply({ thread: { id: 'worker' } });
  }
  if (method === 'turn/start') {
    reply({ turn: { id: 'turn' } });
    send({ id: 'approval', method: 'item/commandExecution/requestApproval',
      params: { threadId: 'worker', turnId: 'turn', itemId: 'command', command: 'echo test' } });
  }
  if (id === 'approval') {
    assert.equal(result.decision, mode === 'read_only' ? 'decline' : 'accept');
    send({ method: 'turn/completed', params: { threadId: 'worker', turn: { id: 'turn', status: 'completed' } } });
  }
});
`;

for (const mode of ['read_only', 'workspace_write']) {
  test('Codex Worker 隔离 MCP 和子代理，按模式审批并清理进程（' + mode + '）', { timeout: 30000 }, async () => {
    let processClosed;
    let approvalCount = 0;
    const adapter = new CodexAdapter(() => {
      const child = spawn(process.execPath, ['-e', workerProcess, mode], {
        detached: process.platform !== 'win32', windowsHide: true, stdio: 'pipe',
      });
      processClosed = once(child, 'close');
      return child;
    });
    try {
      const request = {
        sessionId: 'session', turnId: 'turn', executablePath: process.execPath, signal: new AbortController().signal,
        depth: 1, worker: { mode, hasWorkspace: true }, cwd: process.cwd(), input: { content: '测试' },
        mcpServers: { 'creaone-orchestrator': { type: 'http', url: 'http://127.0.0.1:1/mcp' } },
      };
      await adapter.run(request, {
        emit: () => {}, bind: id => assert.equal(id, 'worker'),
        approve: input => { assert.equal(input.callId, 'command'); approvalCount++; return true; },
      });
      assert.equal(approvalCount, mode === 'read_only' ? 0 : 1);
      assert.ok(processClosed);
      await processClosed;
    } finally {
      await adapter.close();
    }
  });
}

const approvalMatrixProcess = String.raw`
const rl = require('node:readline').createInterface({ input: process.stdin });
const send = value => process.stdout.write(JSON.stringify(value) + '\n');
rl.on('line', line => {
  const { id, method, params, result } = JSON.parse(line);
  const reply = result => send({ id, result });
  if (method === 'initialize') reply({});
  if (method === 'config/read') reply({ config: { mcp_servers: {} } });
  if (method === 'thread/start') reply({ thread: { id: 'matrix' } });
  if (method === 'turn/start') {
    reply({ turn: { id: 'turn-m' } });
    send({ method: 'item/started', params: { threadId: 'matrix', turnId: 'turn-m',
      item: { id: 'patch-1', type: 'fileChange', changes: [{ path: 'src/a.ts', kind: { type: 'update' } }] } } });
    send({ id: 'a1', method: 'item/fileChange/requestApproval',
      params: { threadId: 'matrix', turnId: 'turn-m', itemId: 'patch-1' } });
    send({ id: 'a2', method: 'item/commandExecution/requestApproval',
      params: { threadId: 'matrix', turnId: 'turn-m', itemId: 'cmd-1', command: 'npm test' } });
    send({ id: 'a3', method: 'item/commandExecution/requestApproval',
      params: { threadId: 'matrix', turnId: 'turn-m', itemId: 'cmd-2', command: 'cat /etc/hosts', grantRoot: '/' } });
  }
  if (id === 'a3' && result) {
    send({ method: 'turn/completed', params: { threadId: 'matrix', turn: { id: 'turn-m', status: 'completed' } } });
  }
});
`;

const failingTurnProcess = String.raw`
const rl = require('node:readline').createInterface({ input: process.stdin });
const send = value => process.stdout.write(JSON.stringify(value) + '\n');
const failure = process.argv[1];
rl.on('line', line => {
  const { id, method } = JSON.parse(line);
  const reply = result => send({ id, result });
  if (method === 'initialize') reply({});
  if (method === 'config/read') reply({ config: { mcp_servers: {} } });
  if (method === 'thread/start') reply({ thread: { id: 'failing' } });
  if (method === 'turn/start') {
    reply({ turn: { id: 'turn-f' } });
    send({ method: 'turn/completed', params: { threadId: 'failing', turn: { id: 'turn-f', status: 'failed', error: failure } } });
  }
});
`;

test('Codex 轮次失败按统一分类给出原因，未知失败沿用兜底文案', { timeout: 30000 }, async () => {
  for (const [failure, expected] of [
    ['429 Too Many Requests: rate limit exceeded', '模型或引擎触发限流或额度不足，请稍后重试并检查用量'],
    ['unexpected disconnection', 'Codex 轮次未成功完成'],
  ]) {
    const adapter = new CodexAdapter(() => spawn(process.execPath, ['-e', failingTurnProcess, failure], {
      detached: process.platform !== 'win32', windowsHide: true, stdio: 'pipe',
    }));
    try {
      await assert.rejects(adapter.run({
        executablePath: process.execPath, signal: new AbortController().signal,
        input: { content: '失败轮次' }, cwd: process.cwd(),
      }, { bind: () => {}, emit: () => {}, approve: () => false }), { code: 50001, message: expected });
    } finally {
      await adapter.close();
    }
  }
});

test('Codex 常规文件修改与命令允许按策略自动放行，提权请求仍强制逐次确认', { timeout: 30000 }, async () => {
  const received = [];
  const adapter = new CodexAdapter(() => spawn(process.execPath, ['-e', approvalMatrixProcess], {
    detached: process.platform !== 'win32', windowsHide: true, stdio: 'pipe',
  }));
  try {
    await adapter.run({
      executablePath: process.execPath, signal: new AbortController().signal,
      input: { content: '审批分级矩阵' }, cwd: process.cwd(),
    }, {
      bind: () => {}, emit: () => {},
      approve: input => { received.push(input); return true; },
    });
    assert.equal(received.length, 3);
    assert.deepEqual(
      { callId: received[0].callId, riskLevel: received[0].riskLevel, allowSession: received[0].allowSession, guardrail: received[0].guardrail },
      { callId: 'patch-1', riskLevel: 'L2', allowSession: true, guardrail: undefined },
    );
    assert.deepEqual(
      { callId: received[1].callId, allowSession: received[1].allowSession, guardrail: received[1].guardrail },
      { callId: 'cmd-1', allowSession: true, guardrail: undefined },
    );
    assert.deepEqual(
      { callId: received[2].callId, riskLevel: received[2].riskLevel, allowSession: received[2].allowSession,
        outsideWorkspace: received[2].outsideWorkspace, guardrail: received[2].guardrail },
      { callId: 'cmd-2', riskLevel: 'L3', allowSession: false, outsideWorkspace: true, guardrail: 'force_confirm' },
    );
  } finally {
    await adapter.close();
  }
});

const steeringProcess = String.raw`
const assert = require('node:assert/strict');
const rl = require('node:readline').createInterface({ input: process.stdin });
const send = value => process.stdout.write(JSON.stringify(value) + '\n');
const expectedTurnId = process.argv[1];
rl.on('line', line => {
  const { id, method, params } = JSON.parse(line);
  const reply = result => send({ id, result });
  if (method === 'initialize') reply({});
  if (method === 'thread/start') reply({ thread: { id: 'steer-thread' } });
  if (method === 'turn/start') reply({ turn: { id: 'turn-steer' } });
  if (method === 'turn/steer') {
    assert.equal(params.threadId, 'steer-thread');
    assert.equal(params.expectedTurnId, 'turn-steer');
    assert.deepEqual(params.input, [{ type: 'text', text: '必须使用 Java 8', text_elements: [] }]);
    reply({ turnId: expectedTurnId });
    send({ method: 'turn/completed', params: { threadId: 'steer-thread', turn: { id: 'turn-steer', status: 'completed' } } });
  }
});
`;

test('Codex turn/start 送达后注册 turn/steer，实时插入引导并校验返回轮次', { timeout: 30000 }, async () => {
  let receivedSteer;
  let delivered = false;
  const steerCallbacks = [];
  const adapter = new CodexAdapter(() => spawn(process.execPath, ['-e', steeringProcess, 'turn-steer'], {
    detached: process.platform !== 'win32', windowsHide: true, stdio: 'pipe',
  }));
  try {
    assert.equal(adapter.capabilities.supportsSteering, true);
    const running = adapter.run({
      executablePath: process.execPath, signal: new AbortController().signal,
      input: { content: '先做任务' }, cwd: process.cwd(),
    }, {
      bind: id => assert.equal(id, 'steer-thread'),
      delivered: () => { delivered = true; },
      setSteer: handler => { steerCallbacks.push(handler); },
      emit: () => {},
      approve: () => true,
    });
    for (let attempt = 0; attempt < 100 && !receivedSteer; attempt++) {
      if (typeof steerCallbacks[0] === 'function') receivedSteer = steerCallbacks[0];
      else await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.equal(delivered, true);
    assert.equal(typeof receivedSteer, 'function');
    await receivedSteer('必须使用 Java 8');
    await running;
    assert.equal(steerCallbacks.at(-1), undefined);
  } finally {
    await adapter.close();
  }

  const mismatch = new CodexAdapter(() => spawn(process.execPath, ['-e', steeringProcess, 'other-turn'], {
    detached: process.platform !== 'win32', windowsHide: true, stdio: 'pipe',
  }));
  try {
    let handler;
    const running = mismatch.run({
      executablePath: process.execPath, signal: new AbortController().signal,
      input: { content: '先做任务' }, cwd: process.cwd(),
    }, {
      bind: () => {},
      delivered: () => {},
      setSteer: value => { if (value) handler = value; },
      emit: () => {},
      approve: () => true,
    });
    for (let attempt = 0; attempt < 100 && !handler; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.equal(typeof handler, 'function');
    // 回执轮次与当前轮次不一致：不能声称已送达，也不能按明确拒绝删除登记。
    const receipt = await handler('必须使用 Java 8');
    assert.equal(receipt.receipt, 'unknown');
    assert.equal(await receipt.settled, 'uncertain');
    await running;
  } finally {
    await mismatch.close();
  }
});

test('Codex 原生配置变化先等旧轮结束，再用新默认模型续接原线程', { timeout: 30000 }, async t => {
  const directory = mkdtempSync(join(tmpdir(), 'creaone-codex-config-'));
  const config = join(directory, 'config.toml');
  const log = join(directory, 'methods.jsonl');
  writeFileSync(config, 'model = "model-a"\n');
  const previous = process.env.CODEX_HOME;
  process.env.CODEX_HOME = directory;
  t.after(() => {
    if (previous === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previous;
    rmSync(directory, { recursive: true, force: true });
  });
  const stub = String.raw`
const fs = require('node:fs');
const rl = require('node:readline').createInterface({ input: process.stdin });
const send = value => process.stdout.write(JSON.stringify(value) + '\n');
rl.on('line', line => {
  const { id, method, params } = JSON.parse(line);
  if (['thread/start', 'thread/resume', 'turn/start'].includes(method)) {
    fs.appendFileSync(process.env.CODEX_TEST_LOG, JSON.stringify({
      pid: process.pid, method, threadId: params.threadId || 'thread-1', model: params.model,
    }) + '\n');
  }
  if (method === 'initialize') return send({ id, result: {} });
  if (method === 'thread/start' || method === 'thread/resume') {
    return send({ id, result: { thread: { id: params.threadId || 'thread-1' } } });
  }
  if (method === 'turn/start') {
    send({ id, result: { turn: { id: 'turn-' + process.pid } } });
    setTimeout(() => {
      fs.appendFileSync(process.env.CODEX_TEST_LOG, JSON.stringify({
        pid: process.pid, event: 'turn-completed', threadId: params.threadId,
      }) + '\n');
      send({
        method: 'turn/completed',
        params: { threadId: params.threadId, turn: { id: 'turn-' + process.pid, status: 'completed' } },
      });
    }, 350);
    return;
  }
  send({ id, result: {} });
});
`;
  const spawned = [];
  const adapter = new CodexAdapter((executable) => {
    const child = spawn(executable, ['-e', stub], {
      detached: process.platform !== 'win32', windowsHide: true, stdio: 'pipe',
      env: { ...process.env, CODEX_TEST_LOG: log },
    });
    spawned.push(child.pid);
    return child;
  });
  const callbacks = {
    bind: () => {}, delivered: () => {}, emit: () => {}, approve: () => true,
  };
  try {
    const first = adapter.run({
      executablePath: process.execPath, signal: new AbortController().signal,
      input: { content: '旧配置轮次' }, cwd: process.cwd(),
    }, callbacks);
    for (let attempt = 0; attempt < 100; attempt++) {
      try {
        if (readFileSync(log, 'utf8').includes('"method":"thread/start"')) break;
      } catch {
        // 子进程尚未写入首条请求。
      }
      await delay(10);
    }
    replaceFile(config, 'model = "model-b"\n');
    const second = adapter.run({
      executablePath: process.execPath, signal: new AbortController().signal,
      externalSessionId: 'thread-1', input: { content: '新配置轮次' }, cwd: process.cwd(),
    }, callbacks);
    await Promise.all([first, second]);
    const calls = readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    assert.equal(new Set(spawned).size, 2);
    assert.equal(calls.filter(call => call.method === 'thread/start').length, 1);
    const resumed = calls.find(call => call.method === 'thread/resume');
    assert.equal(resumed?.threadId, 'thread-1');
    assert.equal(resumed?.model, 'model-b');
    const resumedTurn = calls.find(call => call.method === 'turn/start' && call.pid === resumed?.pid);
    assert.equal(resumedTurn?.model, 'model-b');
    const firstCompleted = calls.findIndex(call => call.event === 'turn-completed');
    assert.ok(firstCompleted >= 0 && firstCompleted < calls.indexOf(resumed),
      '旧进程上的轮次结束后，新进程才能续接被加载的线程');
    assert.notEqual(
      calls.find(call => call.method === 'thread/start')?.pid,
      resumed?.pid,
      '配置版本变化后应使用新进程，但保留原线程 ID',
    );
  } finally {
    await adapter.close();
  }
});

test('Codex 外部切默认模型后无需检测，空闲旧进程释放写锁且第一条续接立即使用新模型', { timeout: 30000 }, async t => {
  const directory = mkdtempSync(join(tmpdir(), 'creaone-codex-switch-'));
  const config = join(directory, 'config.toml');
  const log = join(directory, 'methods.jsonl');
  const port = await unusedLocalPort();
  writeFileSync(config, 'model = "model-a"\n');
  const previous = process.env.CODEX_HOME;
  process.env.CODEX_HOME = directory;
  t.after(() => {
    if (previous === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previous;
    rmSync(directory, { recursive: true, force: true });
  });
  const stub = String.raw`
const fs = require('node:fs');
const net = require('node:net');
const rl = require('node:readline').createInterface({ input: process.stdin });
const send = value => process.stdout.write(JSON.stringify(value) + '\n');
const port = Number(process.argv[1]);
const record = value => fs.appendFileSync(process.env.CODEX_TEST_LOG, JSON.stringify(value) + '\n');
let writer;
function loadThread(id, method, params) {
  const server = net.createServer();
  server.once('error', error => send({
    id,
    error: {
      code: -32000,
      message: error.code === 'EADDRINUSE' ? 'already has an active writer' : error.message,
    },
  }));
  server.listen(port, '127.0.0.1', () => {
    writer = server;
    record({ pid: process.pid, method, threadId: params.threadId || 'thread-1', model: params.model });
    send({ id, result: { thread: { id: params.threadId || 'thread-1' } } });
  });
}
rl.on('line', line => {
  const { id, method, params } = JSON.parse(line);
  if (method === 'initialize') return send({ id, result: {} });
  if (method === 'thread/start' || method === 'thread/resume') return loadThread(id, method, params);
  if (method === 'turn/start') {
    record({
      pid: process.pid, method, threadId: params.threadId, model: params.model,
    });
    send({ id, result: { turn: { id: 'turn-' + process.pid } } });
    send({
      method: 'turn/completed',
      params: { threadId: params.threadId, turn: { id: 'turn-' + process.pid, status: 'completed' } },
    });
    return;
  }
  send({ id, result: {} });
});
`;
  const spawned = [];
  const adapter = new CodexAdapter(executable => {
    const child = spawn(executable, ['-e', stub, String(port)], {
      detached: process.platform !== 'win32', windowsHide: true, stdio: 'pipe',
      env: { ...process.env, CODEX_TEST_LOG: log },
    });
    spawned.push(child.pid);
    return child;
  });
  const callbacks = { bind: () => {}, delivered: () => {}, emit: () => {}, approve: () => true };
  try {
    await adapter.run({
      executablePath: process.execPath, signal: new AbortController().signal,
      input: { content: 'A 上完成一轮' }, cwd: process.cwd(),
    }, callbacks);
    replaceFile(config, 'model = "model-b"\n');
    // 模拟 CC Switch 切完立即发送：不先探测，直接让原线程继续“跟随默认”。
    await adapter.run({
      executablePath: process.execPath, signal: new AbortController().signal,
      externalSessionId: 'thread-1', input: { content: '继续' }, cwd: process.cwd(),
    }, callbacks);
    assert.equal(new Set(spawned).size, 2);
    const calls = readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    const resumed = calls.find(call => call.method === 'thread/resume');
    assert.equal(resumed?.threadId, 'thread-1');
    assert.equal(resumed?.model, 'model-b');
    assert.notEqual(resumed?.pid, calls.find(call => call.method === 'thread/start')?.pid);
    const resumedTurn = calls.find(call => call.method === 'turn/start' && call.pid === resumed?.pid);
    assert.equal(resumedTurn?.model, 'model-b');
  } finally {
    await adapter.close();
  }
});

test('Codex 带编排 MCP 的隔离进程续接默认模型时也显式传递当前默认值', { timeout: 30000 }, async t => {
  const directory = mkdtempSync(join(tmpdir(), 'creaone-codex-mcp-default-'));
  const config = join(directory, 'config.toml');
  const log = join(directory, 'methods.jsonl');
  writeFileSync(config, 'model = "model-b"\n');
  const previous = process.env.CODEX_HOME;
  process.env.CODEX_HOME = directory;
  t.after(() => {
    if (previous === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previous;
    rmSync(directory, { recursive: true, force: true });
  });
  const stub = String.raw`
const fs = require('node:fs');
const rl = require('node:readline').createInterface({ input: process.stdin });
const send = value => process.stdout.write(JSON.stringify(value) + '\n');
rl.on('line', line => {
  const { id, method, params } = JSON.parse(line);
  if (method === 'initialize') return send({ id, result: {} });
  if (method === 'thread/resume') {
    fs.appendFileSync(process.env.CODEX_TEST_LOG,
      JSON.stringify({ method, threadId: params.threadId, model: params.model }) + '\n');
    return send({ id, result: { thread: { id: params.threadId } } });
  }
  if (method === 'turn/start') {
    fs.appendFileSync(process.env.CODEX_TEST_LOG,
      JSON.stringify({ method, threadId: params.threadId, model: params.model }) + '\n');
    send({ id, result: { turn: { id: 'turn-mcp' } } });
    send({
      method: 'turn/completed',
      params: { threadId: params.threadId, turn: { id: 'turn-mcp', status: 'completed' } },
    });
    return;
  }
  send({ id, result: {} });
});
`;
  const adapter = new CodexAdapter(executable => spawn(executable, ['-e', stub], {
    detached: process.platform !== 'win32', windowsHide: true, stdio: 'pipe',
    env: { ...process.env, CODEX_TEST_LOG: log },
  }));
  try {
    await adapter.run({
      executablePath: process.execPath, signal: new AbortController().signal,
      externalSessionId: 'thread-mcp', input: { content: '继续' }, cwd: process.cwd(),
      mcpServers: {
        'creaone-orchestrator': { type: 'http', url: 'http://127.0.0.1:1/mcp' },
      },
    }, { bind: () => {}, delivered: () => {}, emit: () => {}, approve: () => true });
    const calls = readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    assert.deepEqual(calls.map(call => [call.method, call.threadId, call.model]), [
      ['thread/resume', 'thread-mcp', 'model-b'],
      ['turn/start', 'thread-mcp', 'model-b'],
    ]);
  } finally {
    await adapter.close();
  }
});

const steerMissingReceiptProcess = String.raw`
const rl = require('node:readline').createInterface({ input: process.stdin });
const send = value => process.stdout.write(JSON.stringify(value) + '\n');
rl.on('line', line => {
  const { id, method, params } = JSON.parse(line);
  if (method === 'initialize') return send({ id, result: {} });
  if (method === 'thread/start') return send({ id, result: { thread: { id: 'steer-thread' } } });
  if (method === 'turn/start') return send({ id, result: { turn: { id: 'turn-steer' } } });
  if (method === 'turn/steer') {
    // 回执缺少轮次标识：无法确认是否进入本轮。
    send({ id, result: {} });
    return send({ method: 'turn/completed', params: { threadId: 'steer-thread', turn: { id: 'turn-steer', status: 'completed' } } });
  }
});
`;

const steerDisconnectProcess = String.raw`
const rl = require('node:readline').createInterface({ input: process.stdin });
const send = value => process.stdout.write(JSON.stringify(value) + '\n');
rl.on('line', line => {
  const { id, method } = JSON.parse(line);
  if (method === 'initialize') return send({ id, result: {} });
  if (method === 'thread/start') return send({ id, result: { thread: { id: 'steer-thread' } } });
  if (method === 'turn/start') return send({ id, result: { turn: { id: 'turn-steer' } } });
  if (method === 'turn/steer') process.exit(0);
});
`;

async function steerReceiptFromProcess(script) {
  let handler;
  const adapter = new CodexAdapter(() => spawn(process.execPath, ['-e', script, 'turn-steer'], {
    detached: process.platform !== 'win32', windowsHide: true, stdio: 'pipe',
  }));
  let running;
  try {
    running = adapter.run({
      executablePath: process.execPath, signal: new AbortController().signal,
      input: { content: '先做任务' }, cwd: process.cwd(),
    }, {
      bind: () => {},
      delivered: () => {},
      setSteer: value => { if (value) handler = value; },
      emit: () => {},
      approve: () => true,
    });
    running.catch(() => {});
    for (let attempt = 0; attempt < 100 && !handler; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.equal(typeof handler, 'function');
    return await handler('必须使用 Java 8');
  } finally {
    await running?.catch(() => {});
    await adapter.close();
  }
}

test('Codex turn/steer 缺少回执轮次时进入待核对而不是按送达', { timeout: 30000 }, async () => {
  const receipt = await steerReceiptFromProcess(steerMissingReceiptProcess);
  assert.equal(receipt.receipt, 'unknown');
  assert.equal(await receipt.settled, 'uncertain');
});

test('Codex turn/steer 写出后断线进入待核对，不能按明确拒绝丢弃', { timeout: 30000 }, async () => {
  const receipt = await steerReceiptFromProcess(steerDisconnectProcess);
  assert.equal(receipt.receipt, 'unknown');
  assert.equal(await receipt.settled, 'uncertain');
});

test('Codex 空闲连接按预算回收，并在下一条消息中续接原线程', { timeout: 30000 }, async t => {
  const directory = mkdtempSync(join(tmpdir(), 'creaone-codex-idle-'));
  const log = join(directory, 'events.jsonl');
  const children = [];
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const stub = String.raw`
const fs = require('node:fs');
const rl = require('node:readline').createInterface({ input: process.stdin });
const send = value => process.stdout.write(JSON.stringify(value) + '\n');
const record = value => fs.appendFileSync(process.env.CODEX_TEST_LOG, JSON.stringify(value) + '\n');
record({ event: 'start', pid: process.pid });
process.on('exit', () => record({ event: 'exit', pid: process.pid }));
rl.on('line', line => {
  const { id, method, params } = JSON.parse(line);
  if (method === 'initialize') return send({ id, result: {} });
  if (method === 'thread/start' || method === 'thread/resume') {
    record({ event: 'thread', method, pid: process.pid });
    return send({ id, result: { thread: { id: params.threadId || 'thread-idle' } } });
  }
  if (method === 'turn/start') {
    const turnId = 'turn-' + process.pid;
    send({ id, result: { turn: { id: turnId } } });
    setImmediate(() => send({
      method: 'turn/completed',
      params: { threadId: params.threadId, turn: { id: turnId, status: 'completed' } },
    }));
    return;
  }
  send({ id, result: {} });
});
`;
  const adapter = new CodexAdapter(executable => {
    const child = spawn(executable, ['-e', stub], {
      detached: process.platform !== 'win32', windowsHide: true, stdio: 'pipe',
      env: { ...process.env, CODEX_TEST_LOG: log },
    });
    children.push(child);
    return child;
  }, { idleTimeoutMs: 60 });
  const callbacks = { bind: () => {}, delivered: () => {}, emit: () => {}, approve: () => true };
  const events = () => {
    try { return readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)); }
    catch { return []; }
  };
  const waitFor = async predicate => {
    for (let attempt = 0; attempt < 500; attempt++) {
      if (predicate()) return;
      await delay(10);
    }
    assert.fail('等待 Codex 空闲进程状态超时');
  };
  const exited = child => Boolean(child) && (child.exitCode !== null || child.signalCode !== null);
  t.after(() => adapter.close());
  await adapter.run({
    sessionId: 'session-a', executablePath: process.execPath, signal: new AbortController().signal,
    input: { content: '第一轮' }, cwd: process.cwd(),
  }, callbacks);
  await waitFor(() => exited(children[0]));
  const firstPid = children[0].pid;
  await adapter.run({
    sessionId: 'session-a', executablePath: process.execPath, signal: new AbortController().signal,
    modelId: 'codex-test-model', externalSessionId: 'thread-idle', input: { content: '第二轮' }, cwd: process.cwd(),
  }, callbacks);
  const calls = events();
  const resumed = calls.find(event => event.event === 'thread' && event.method === 'thread/resume');
  assert.ok(resumed);
  assert.notEqual(resumed.pid, firstPid, '回收后的第一条消息应使用可恢复的新进程');
});

test('Codex 空闲回收默认关闭，只有显式配置预算才启用', async () => {
  const adapter = new CodexAdapter(() => {
    throw new Error('默认禁用回收时不得启动测试辅助进程');
  });
  assert.equal(adapter.idleTimeoutMs, 0, '后台任务与真实恢复尚未验证前不得默认回收连接');
  await adapter.close();
});

test('Codex 会话显式常驻时不回收，取消常驻后在空闲时释放', { timeout: 30000 }, async t => {
  const directory = mkdtempSync(join(tmpdir(), 'creaone-codex-keepalive-'));
  const log = join(directory, 'events.jsonl');
  const children = [];
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const stub = String.raw`
const fs = require('node:fs');
const rl = require('node:readline').createInterface({ input: process.stdin });
const send = value => process.stdout.write(JSON.stringify(value) + '\n');
const record = value => fs.appendFileSync(process.env.CODEX_TEST_LOG, JSON.stringify(value) + '\n');
record({ event: 'start', pid: process.pid });
process.on('exit', () => record({ event: 'exit', pid: process.pid }));
let turnSeq = 0;
rl.on('line', line => {
  const { id, method, params } = JSON.parse(line);
  if (method === 'initialize') return send({ id, result: {} });
  if (method === 'thread/start' || method === 'thread/resume') {
    return send({ id, result: { thread: { id: params.threadId || 'thread-keepalive' } } });
  }
  if (method === 'turn/start') {
    const turnId = 'turn-' + process.pid + '-' + (++turnSeq);
    send({ id, result: { turn: { id: turnId } } });
    setImmediate(() => send({
      method: 'turn/completed',
      params: { threadId: params.threadId, turn: { id: turnId, status: 'completed' } },
    }));
    return;
  }
  send({ id, result: {} });
});
`;
  const adapter = new CodexAdapter(executable => {
    const child = spawn(executable, ['-e', stub], {
      detached: process.platform !== 'win32', windowsHide: true, stdio: 'pipe',
      env: { ...process.env, CODEX_TEST_LOG: log },
    });
    children.push(child);
    return child;
  }, { idleTimeoutMs: 40 });
  const callbacks = { bind: () => {}, delivered: () => {}, emit: () => {}, approve: () => true };
  const request = content => adapter.run({
    sessionId: 'session-keep', executablePath: process.execPath, signal: new AbortController().signal,
    modelId: 'codex-test-model', externalSessionId: 'thread-keepalive', input: { content }, cwd: process.cwd(),
  }, callbacks);
  const exited = () => children[0]
    && (children[0].exitCode !== null || children[0].signalCode !== null);
  t.after(() => adapter.close());
  adapter.setAgentKeepAlive('session-keep', true);
  await request('保持连接');
  await delay(120);
  assert.equal(exited(), false, '显式常驻会话不得被空闲回收');
  await request('继续复用');
  assert.equal(children.length, 1);
  adapter.setAgentKeepAlive('session-keep', false);
  for (let attempt = 0; attempt < 500 && !exited(); attempt++) {
    await delay(10);
  }
  assert.equal(exited(), true, '取消常驻后应回到可回收状态');
});

test('C-5：turn/start 未确认仅收到 candidateTurnId 且超时时标记 confirmedStarted=false 并驱逐连接', { timeout: 15000 }, async t => {
  const children = [];
  const stub = String.raw`
const rl = require('node:readline').createInterface({ input: process.stdin });
const send = value => process.stdout.write(JSON.stringify(value) + '\n');
rl.on('line', line => {
  const { id, method, params } = JSON.parse(line);
  if (method === 'initialize') return send({ id, result: {} });
  if (method === 'thread/start' || method === 'thread/resume') {
    return send({ id, result: { thread: { id: params.threadId || 'thread-c5' } } });
  }
  if (method === 'turn/start') {
    // 故意先发送通知（含 candidateTurnId 与 turn/completed），然后返回错误模拟 RPC 超时/未确认
    send({ method: 'item/agentMessage/delta', params: { threadId: params.threadId, turnId: 'cand-1', itemId: 'i1', delta: '候选文本' } });
    send({ method: 'turn/completed', params: { threadId: params.threadId, turn: { id: 'cand-1', status: 'completed' } } });
    setTimeout(() => send({ id, error: { code: -32000, message: 'turn start timeout' } }), 30);
    return;
  }
  send({ id, result: {} });
});
`;
  const adapter = new CodexAdapter(executable => {
    const child = spawn(executable, ['-e', stub], {
      detached: process.platform !== 'win32', windowsHide: true, stdio: 'pipe',
    });
    children.push(child);
    return child;
  });
  t.after(() => adapter.close());
  let outcome;
  let deliveredCount = 0;
  await assert.rejects(() => adapter.run({
    sessionId: 'session-c5', executablePath: process.execPath, signal: new AbortController().signal,
    modelId: 'codex-test-model', externalSessionId: 'thread-c5', input: { content: '测试候选 ID' }, cwd: process.cwd(),
  }, {
    bind: () => {},
    delivered: () => { deliveredCount++; },
    emit: () => {},
    approve: () => true,
    reportOutcome: value => { outcome = value; },
  }));
  assert.equal(deliveredCount, 0, 'RPC 未确认前不得回调 delivered');
  assert.equal(outcome?.confirmedStarted, false, '仅看到 candidateTurnId 时 confirmedStarted 必须为 false');
  assert.notEqual(outcome?.engineConfirmedZeroExecution, true);
  assert.ok(children[0].exitCode !== null || children[0].signalCode !== null || children[0].killed, '未确认失败后应强制关闭连接');
});
