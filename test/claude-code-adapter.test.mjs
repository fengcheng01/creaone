import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { resolveCliExecutable, runProcess } from '../src/platform/process.ts';
import {
  buildClaudeManagedSettings,
  buildClaudePermissionRules,
  buildClaudeSdkOptions,
  ClaudeCodeAdapter,
  isClaudeIdleTimeoutError,
} from '../src/runtime/harnesses/claude-code-adapter.ts';
import { TurnPerformanceMeter } from '../src/runtime/telemetry.ts';

test('Claude Worker 的只读工具不进入主动审批规则', () => {
  const reads = ['Read', 'Glob', 'Grep', 'LS'];
  const writes = ['Write', 'Edit', 'MultiEdit', 'NotebookEdit'];
  const shells = ['Bash', 'PowerShell'];
  assert.deepEqual(buildClaudePermissionRules(reads).ask, []);
  assert.deepEqual(buildClaudePermissionRules([...reads, ...writes, ...shells]).ask, [...writes, ...shells]);
  assert.deepEqual(buildClaudePermissionRules().ask, [...shells, ...writes, 'Agent', 'Task']);
});

test('Claude 托管会话关闭自身通知与 hooks，统一交给 CreaOne 提醒', () => {
  assert.deepEqual(buildClaudeManagedSettings(['Read']), {
    disableAllHooks: true,
    preferredNotifChannel: 'notifications_disabled',
    permissions: { ask: [] },
  });
});

test('Claude 仅给 Master 注入编排 MCP 并放行已配置服务的工具', async () => {
  const mcpServers = { 'creaone-orchestrator': { type: 'http', url: 'http://127.0.0.1:1/mcp', headers: { Authorization: 'Bearer fixture' } } };
  let master = true;
  const adapter = new ClaudeCodeAdapter(async function* (_path, options) {
    assert.deepEqual(options.mcpServers, master ? mcpServers : undefined);
    assert.equal(await options.approve('mcp__creaone-orchestrator__list_agents', {}, 'api'), master);
    if (!master) {
      assert.equal(await options.approve('Write', { file_path: 'file' }, 'write'), false);
      assert.equal(await options.approve('Task', {}, 'nested'), false);
    }
    yield { type: 'result', subtype: 'success' };
  });
  const request = { executablePath: process.execPath, signal: new AbortController().signal, input: { content: '测试' }, cwd: process.cwd(), mcpServers };
  const callbacks = { bind: () => {}, emit: () => {}, approve: () => assert.fail('该审批应在适配器处理') };
  await adapter.run({ ...request, depth: 0 }, callbacks);
  master = false;
  await adapter.run({ ...request, depth: 1, worker: { mode: 'read_only', hasWorkspace: true } }, callbacks);
});

test('Claude 会话发现和预览只调用只读 SDK，不启动 runner 或恢复会话', async () => {
  let runnerCalled = false;
  const cwd = process.cwd();
  const info = {
    sessionId: 'claude-session-1',
    summary: '整理需求',
    lastModified: Date.parse('2026-12-17T08:00:00Z'),
    fileSize: 1234,
    cwd,
    gitBranch: 'main',
    createdAt: Date.parse('2026-12-16T08:00:00Z'),
  };
  const rawMessages = [
    {
      type: 'user', uuid: 'u1', session_id: info.sessionId, parent_tool_use_id: null, parent_agent_id: null,
      timestamp: '2026-12-16T08:01:00Z',
      message: { content: [{ type: 'text', text: '查看这个' }, { type: 'image' }] },
    },
    {
      type: 'assistant', uuid: 'a1', session_id: info.sessionId, parent_tool_use_id: null, parent_agent_id: null,
      message: { content: [{ type: 'text', text: '已经查看' }, { type: 'tool_use', id: 't1', name: 'Read', input: {} }] },
    },
    {
      type: 'user', uuid: 'u2', session_id: info.sessionId, parent_tool_use_id: null, parent_agent_id: null,
      message: { content: [{ type: 'text', text: '继续处理' }] },
    },
    {
      type: 'assistant', uuid: 'a2', session_id: info.sessionId, parent_tool_use_id: null, parent_agent_id: null,
      message: { content: [{ type: 'text', text: '处理完成' }] },
    },
    {
      type: 'user', uuid: 'u-external', session_id: info.sessionId, parent_tool_use_id: null, parent_agent_id: null,
      message: { content: [{ type: 'text', text: '另一窗口交错写入' }] },
    },
  ];
  const adapter = new ClaudeCodeAdapter(
    async function* () { runnerCalled = true; yield { type: 'result', subtype: 'success' }; },
    async () => ({
      async listSessions() { return [info, { ...info, sessionId: 'claude-session-2', summary: '另一个会话' }]; },
      async getSessionInfo() { return info; },
      async getSessionMessages(_id, options = {}) {
        const offset = options.offset ?? 0;
        return rawMessages.slice(offset, offset + (options.limit ?? rawMessages.length));
      },
    }),
  );
  const signal = new AbortController().signal;
  const listed = await adapter.externalSessions.list({}, { limit: 1 }, signal);
  assert.equal(listed.sessions.length, 1);
  assert.equal(listed.sessions[0].title, '整理需求');
  assert.equal(listed.sessions[0].active, null);
  assert.equal(listed.nextCursor, '1');

  const first = await adapter.externalSessions.read({}, {
    profileKey: listed.sessions[0].profileKey,
    externalId: info.sessionId,
    limit: 2,
  }, signal);
  assert.equal(first.summary.cwdAvailable, true);
  assert.equal(first.messages[0].content, '查看这个\n[图片附件未导入]');
  assert.equal(first.messages[0].createdAt, '2026-12-16T08:01:00.000Z');
  assert.equal(first.messages[1].content, '已经查看');
  assert.equal(first.messages[1].id, 'a1');
  assert.equal(first.nextCursor, '2');
  assert.ok(first.sourceRevision);
  assert.equal(runnerCalled, false);
  const captured = await adapter.externalSessions.captureTurn({}, {
    profileKey: listed.sessions[0].profileKey,
    externalId: info.sessionId,
    knownMessageIds: ['u1', 'a1'],
    evidence: {
      externalSessionId: info.sessionId,
      messages: [
        { id: 'u2', role: 'user' },
        { id: 'a2', role: 'assistant' },
      ],
    },
  }, signal);
  assert.deepEqual(captured.messages.map(message => [message.id, message.content]), [
    ['u2', '继续处理'],
    ['a2', '处理完成'],
  ]);
  assert.equal(captured.userMessageId, 'u2');
  assert.equal(captured.sourceRevision, undefined);
});

test('Claude 本地 JSONL 的完整历史指纹会随转录文件变化', async t => {
  const previous = process.env.CLAUDE_CONFIG_DIR;
  const config = mkdtempSync(join(tmpdir(), 'creaone-claude-history-'));
  const project = join(config, 'projects', '-tmp-project');
  mkdirSync(project, { recursive: true });
  process.env.CLAUDE_CONFIG_DIR = config;
  t.after(() => {
    if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = previous;
    rmSync(config, { recursive: true, force: true });
  });
  const sessionId = 'claude-history-session';
  const transcript = join(project, `${sessionId}.jsonl`);
  writeFileSync(transcript, '{"type":"user"}\n');
  const info = {
    sessionId,
    summary: '历史指纹',
    lastModified: Date.parse('2026-12-17T08:00:00Z'),
    fileSize: 16,
    cwd: process.cwd(),
    createdAt: Date.parse('2026-12-16T08:00:00Z'),
  };
  let mutateDuringRead = false;
  const adapter = new ClaudeCodeAdapter(
    async function* () { yield { type: 'result', subtype: 'success' }; },
    async () => ({
      async listSessions() { return [info]; },
      async getSessionInfo() { return info; },
      async getSessionMessages() {
        if (mutateDuringRead) writeFileSync(transcript, '{"type":"assistant","during":true}\n');
        return [{
          type: 'assistant', uuid: 'assistant-history', session_id: sessionId,
          parent_tool_use_id: null, parent_agent_id: null,
          message: { content: [{ type: 'text', text: '完整历史' }] },
        }];
      },
    }),
  );
  const signal = new AbortController().signal;
  const listed = await adapter.externalSessions.list({}, { limit: 1 }, signal);
  const first = await adapter.externalSessions.read({}, {
    profileKey: listed.sessions[0].profileKey,
    externalId: sessionId,
    limit: 10,
  }, signal);
  assert.equal(first.sourceRevisionCoversHistory, true);
  writeFileSync(transcript, '{"type":"assistant","changed":true}\n');
  const second = await adapter.externalSessions.read({}, {
    profileKey: listed.sessions[0].profileKey,
    externalId: sessionId,
    limit: 10,
  }, signal);
  assert.equal(second.sourceRevisionCoversHistory, true);
  assert.notEqual(second.sourceRevision, first.sourceRevision);
  mutateDuringRead = true;
  await assert.rejects(
    adapter.externalSessions.read({}, {
      profileKey: listed.sessions[0].profileKey,
      externalId: sessionId,
      limit: 10,
    }, signal),
    /读取期间发生变化/u,
  );
});

test('Claude 续接流归一化并把工具审批交给调用者', async () => {
  const events = [];
  const ids = [];
  let inputUuid = '';
  const adapter = new ClaudeCodeAdapter(async function* (_path, options) {
    assert.equal(options.resume, 'previous');
    assert.equal(options.includePartialMessages, true);
    assert.match(options.prompt, /^交接/u);
    inputUuid = options.messageUuid;
    assert.match(inputUuid, /^[0-9a-f-]{36}$/u);
    assert.equal(await options.approve('Bash', { command: 'echo ok' }, 'use-1'), false);
    yield { type: 'system', session_id: 'previous' };
    yield {
      type: 'user', uuid: inputUuid, session_id: 'previous', message: { content: [{ type: 'text', text: '问题' }] },
    };
    yield { type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '答复' } } };
    yield {
      type: 'assistant', uuid: 'assistant-local', session_id: 'previous',
      message: { content: [{ type: 'text', text: '答复' }, { type: 'tool_use', id: 'use-1', name: 'Bash', input: {} }] },
    };
    yield { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'use-1', is_error: true, content: '已拒绝' }] } };
    yield { type: 'result', subtype: 'success' };
  });
  const evidence = await adapter.run({
    executablePath: process.execPath, signal: new AbortController().signal, externalSessionId: 'previous',
    input: { content: '问题' }, handoffPrefix: '交接', cwd: process.cwd(),
  }, {
    bind: id => ids.push(id), emit: (type, data) => events.push([type, data]),
    approve: input => { assert.equal(input.callId, 'use-1'); return false; },
  });
  assert.deepEqual(ids, ['previous']);
  assert.deepEqual(events.map(([type]) => type), ['text_delta', 'tool_call', 'tool_result']);
  assert.equal(events.at(-1)[1].ok, false);
  assert.deepEqual(evidence, {
    externalSessionId: 'previous',
    messages: [
      { id: inputUuid, role: 'user' },
      { id: 'assistant-local', role: 'assistant' },
    ],
  });
});

test('Claude Code 失败结果按统一分类给出原因，未知失败保留脱敏真实错误而不误报登录态', async () => {
  for (const [event, expected] of [
    [{ type: 'result', subtype: 'error_during_execution', is_error: true,
      errors: ['API Error: 429 {"error":{"type":"rate_limit_error","message":"Number of requests has exceeded your rate limit"}}'] },
    '模型或引擎触发限流或额度不足，请稍后重试并检查用量'],
    [{ type: 'result', subtype: 'error_max_turns', is_error: true, result: 'Reached max turns' },
      'Claude Code 未成功完成请求：Reached max turns'],
  ]) {
    const adapter = new ClaudeCodeAdapter(async function* () { yield event; });
    await assert.rejects(adapter.run({
      executablePath: process.execPath, signal: new AbortController().signal, input: { content: '失败' }, cwd: process.cwd(),
    }, { bind: () => {}, emit: () => {}, approve: () => false }), { code: 50001, message: expected });
  }
});

test('Claude 零轮次错误终帧不确认送达也不绑定新会话', async () => {
  const bound = [];
  let delivered = 0;
  const adapter = new ClaudeCodeAdapter(async function* () {
    yield { type: 'system', session_id: 'unaccepted-session' };
    yield { type: 'result', subtype: 'error_during_execution', is_error: true, num_turns: 0,
      session_id: 'unaccepted-session', result: 'failed before accepting input' };
  });
  await assert.rejects(adapter.run({
    executablePath: process.execPath, signal: new AbortController().signal,
    input: { content: '需要交接' }, handoffPrefix: '待交接内容', cwd: process.cwd(),
  }, {
    bind: id => bound.push(id), delivered: () => delivered++, emit: () => {}, approve: () => false,
  }));
  assert.deepEqual(bound, []);
  assert.equal(delivered, 0);
});

test('Claude 已有助手响应后失败仍保留送达证据和新会话绑定', async () => {
  const bound = [];
  let delivered = 0;
  const sourceEvidence = [];
  const adapter = new ClaudeCodeAdapter(async function* () {
    yield { type: 'system', session_id: 'accepted-session' };
    yield {
      type: 'assistant', uuid: 'partial-assistant', session_id: 'accepted-session',
      message: { content: [{ type: 'text', text: '已开始' }] },
    };
    yield { type: 'result', subtype: 'error_during_execution', is_error: true, num_turns: 1, session_id: 'accepted-session' };
  });
  await assert.rejects(adapter.run({
    executablePath: process.execPath, signal: new AbortController().signal,
    input: { content: '继续' }, cwd: process.cwd(),
  }, {
    bind: id => bound.push(id), delivered: () => delivered++,
    sourceEvidence: value => sourceEvidence.push(value),
    emit: () => {}, approve: () => false,
  }));
  assert.deepEqual(bound, ['accepted-session']);
  assert.equal(delivered, 1);
  assert.deepEqual(sourceEvidence.at(-1)?.messages.map(message => [message.id, message.role]), [
    [sourceEvidence[0].messages[0].id, 'user'],
    ['partial-assistant', 'assistant'],
  ]);
});

test('Claude 流式正文增量不重复上报相同消息集，停止时仍保留最新证据', async () => {
  const counts = [];
  for (const deltaCount of [2, 80]) {
    const adapter = new ClaudeCodeAdapter(async function* () {
      yield { type: 'system', session_id: 'stream-session' };
      yield { type: 'stream_event', session_id: 'stream-session', event: {
        type: 'message_start', message: { id: 'assistant-stream', role: 'assistant', content: [] },
      } };
      for (let index = 0; index < deltaCount; index++) {
        yield { type: 'stream_event', session_id: 'stream-session', event: {
          type: 'content_block_delta', delta: { type: 'text_delta', text: String(index % 10) },
        } };
      }
      yield {
        type: 'assistant', uuid: 'assistant-stream', session_id: 'stream-session',
        message: { id: 'assistant-stream', content: [{ type: 'text', text: '最终回答' }] },
      };
      yield { type: 'result', subtype: 'success', session_id: 'stream-session' };
    });
    const evidence = [];
    await adapter.run({
      executablePath: process.execPath, signal: new AbortController().signal,
      input: { content: '流式输出' }, cwd: process.cwd(),
    }, {
      bind: () => {}, delivered: () => {}, emit: () => {}, approve: () => false,
      sourceEvidence: value => evidence.push(value),
    });
    counts.push(evidence.length);
    assert.ok(evidence.at(-1)?.messages.some(message => message.id === 'assistant-stream'));
  }
  assert.equal(counts[0], counts[1]);
  assert.ok(counts[0] <= 3, String(counts[0]));
});

test('Claude 终端审批同时保留原始命令和越界提示', async () => {
  const cwd = process.cwd();
  const blockedPath = join(cwd, '..', 'outside.txt');
  const adapter = new ClaudeCodeAdapter(async function* (_path, options) {
    assert.equal(await options.approve('Bash', { command: 'cat ../outside.txt' }, 'shell', undefined, blockedPath), false);
    yield { type: 'result', subtype: 'success' };
  });
  await adapter.run({
    executablePath: process.execPath, cwd, depth: 1, worker: { mode: 'workspace_write', hasWorkspace: true },
    signal: new AbortController().signal, input: { content: '读取文件' },
  }, {
    bind: () => {}, emit: () => {},
    approve: request => {
      assert.equal(request.commandOrPath, 'cat ../outside.txt');
      assert.equal(request.outsideWorkspace, true);
      assert.equal(request.blockedPath, blockedPath);
      return false;
    },
  });
});

test('Windows 批处理入口可从带空格的路径启动', { skip: process.platform !== 'win32', timeout: 30000 }, async () => {
  const directory = mkdtempSync(join(tmpdir(), 'creaone batch '));
  try {
    const shim = join(directory, 'fake.cmd');
    writeFileSync(shim, '@echo off\r\necho [%~1]\r\n');
    assert.equal(resolveCliExecutable('fake', shim), realpathSync.native(shim));
    // cmd 的当前代码页由 Windows 用户设置决定，使用 ASCII 校验参数分组。
    const quoted = await runProcess(shim, ['version value'], directory, new AbortController().signal, 10000);
    assert.equal(quoted.exitCode, 0);
    assert.equal(quoted.stdout.trim(), '[version value]');
    await assert.rejects(runProcess(shim, ['"bad argument"'], directory, new AbortController().signal, 10000), /批处理入口参数/u);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('Claude 保留用户 settings.json 配置与认证探测，且 default 不覆盖自定义模型', async t => {
  // 1. SDK 选项必须包含 'user' 设置源以读取 ~/.claude/settings.json 的自定义模型与鉴权配置
  const sdkOpts = buildClaudeSdkOptions('claude', new AbortController(), new Set());
  assert.deepEqual(sdkOpts.settingSources, ['user']);

  // 2. modelId 为 'default' 时不向 runner 传 model，具体模型 ID 时原样透传
  const passedModels = [];
  const adapter = new ClaudeCodeAdapter(async function* (_path, options) {
    passedModels.push(options.model);
    yield { type: 'result', subtype: 'success' };
  });
  const baseReq = { executablePath: process.execPath, signal: new AbortController().signal, input: { content: 'hi' }, cwd: process.cwd() };
  const noop = { bind: () => {}, emit: () => {}, approve: () => true };
  await adapter.run({ ...baseReq, modelId: 'default' }, noop);
  await adapter.run({ ...baseReq, modelId: 'claude-sonnet-4-5' }, noop);
  assert.deepEqual(passedModels, [undefined, 'claude-sonnet-4-5']);

  // 3. 当用户仅通过 ~/.claude/settings.json 的 env 注入 token 时，probe 识别为已认证且不泄露密钥
  const claudeDir = mkdtempSync(join(tmpdir(), 'creaone-claude-settings-'));
  const prevConfigDir = process.env.CLAUDE_CONFIG_DIR;
  const prevKeys = [process.env.ANTHROPIC_API_KEY, process.env.ANTHROPIC_AUTH_TOKEN, process.env.CLAUDE_CODE_OAUTH_TOKEN];
  delete process.env.ANTHROPIC_API_KEY;
  delete process.env.ANTHROPIC_AUTH_TOKEN;
  delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
  process.env.CLAUDE_CONFIG_DIR = claudeDir;
  t.after(() => {
    if (prevConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = prevConfigDir;
    if (prevKeys[0] !== undefined) process.env.ANTHROPIC_API_KEY = prevKeys[0];
    if (prevKeys[1] !== undefined) process.env.ANTHROPIC_AUTH_TOKEN = prevKeys[1];
    if (prevKeys[2] !== undefined) process.env.CLAUDE_CODE_OAUTH_TOKEN = prevKeys[2];
    rmSync(claudeDir, { recursive: true, force: true });
  });
  const fakeToken = 'sk-ant-fixture-secret-token';
  writeFileSync(join(claudeDir, 'settings.json'), JSON.stringify({
    env: { ANTHROPIC_BASE_URL: 'https://example.invalid', ANTHROPIC_AUTH_TOKEN: fakeToken, ANTHROPIC_MODEL: 'custom-model' },
  }));
  const info = await adapter.probe({ executablePath: 'missing-claude-for-probe-test' }, new AbortController().signal);
  assert.equal(info.authenticated, true);
  assert.equal(JSON.stringify(info).includes(fakeToken), false);
});

test('Claude 流式思考与正文紧跟 assistant 帧时不重复输出，且只读/命令审批分级正确', async () => {
  const events = [];
  const approvalRequests = [];
  const adapter = new ClaudeCodeAdapter(async function* (_path, options) {
    assert.equal(await options.approve('Read', { file_path: 'src/a.ts' }, 'read-1'), true);
    assert.equal(await options.approve('Grep', { path: 'src' }, 'grep-1'), true);
    assert.equal(await options.approve('Bash', { command: 'grep -rn foo src | head -10' }, 'bash-1'), true);
    // 消息 1：流式先发 thinking(index=0) + text(index=1)，随后分别下发 assistant 汇总帧与 tool_use
    yield { type: 'stream_event', event: { type: 'message_start', message: { id: 'msg-1' } } };
    yield { type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: '先思考' } } };
    yield { type: 'stream_event', event: { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: '第一段' } } };
    yield { type: 'assistant', message: { id: 'msg-1', content: [{ type: 'thinking', thinking: '先思考' }] } };
    yield { type: 'assistant', message: { id: 'msg-1', content: [{ type: 'text', text: '第一段' }] } };
    yield { type: 'assistant', message: { id: 'msg-1', content: [{ type: 'tool_use', id: 'read-1', name: 'Read', input: { file_path: 'src/a.ts' } }] } };
    yield { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'read-1', is_error: false, content: 'ok' }] } };
    // 消息 2：新消息流式输出后跟 assistant 帧，再跟一个未走流式的纯文本消息 3 应兜底输出
    yield { type: 'stream_event', event: { type: 'message_start', message: { id: 'msg-2' } } };
    yield { type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '第二段' } } };
    yield { type: 'assistant', message: { id: 'msg-2', content: [{ type: 'text', text: '第二段' }] } };
    yield { type: 'assistant', message: { id: 'msg-3', content: [{ type: 'text', text: '第三段' }] } };
    yield { type: 'result', subtype: 'success' };
  });
  await adapter.run({
    executablePath: process.execPath, signal: new AbortController().signal,
    input: { content: '测试流式去重' }, cwd: process.cwd(),
  }, {
    bind: () => {},
    emit: (type, data) => events.push([type, data]),
    approve: request => { approvalRequests.push(request); return true; },
  });
  const text = events.filter(([type]) => type === 'text_delta').map(([, data]) => data.delta).join('');
  const reasoning = events.filter(([type]) => type === 'reasoning_delta').map(([, data]) => data.delta).join('');
  assert.equal(text, '第一段第二段第三段');
  assert.equal(reasoning, '先思考');
  assert.equal(approvalRequests[0].riskLevel, 'L1');
  assert.equal(approvalRequests[1].riskLevel, 'L1');
  assert.equal(approvalRequests[2].toolName, 'run_shell');
  assert.equal(approvalRequests[2].allowSession, true);
});

test('Claude 收到成功 result 即结束回合，不被后台任务或常驻进程留住的流阻塞', async () => {
  const events = [];
  let runnerClosed = false;
  const adapter = new ClaudeCodeAdapter(async function* () {
    try {
      yield { type: 'system', session_id: 'claude-with-background-task' };
      yield { type: 'assistant', session_id: 'claude-with-background-task',
        message: { content: [{ type: 'text', text: '本轮回复已经完成' }] } };
      yield { type: 'result', subtype: 'success', num_turns: 1, session_id: 'claude-with-background-task' };
      // 真实引擎可能在根任务 result 之后继续接收后台子任务通知；它不应继续占用本轮状态。
      await new Promise(() => {});
    } finally {
      runnerClosed = true;
    }
  });
  await Promise.race([
    adapter.run({
      executablePath: process.execPath,
      signal: new AbortController().signal,
      input: { content: '启动服务并报告结果' },
      cwd: process.cwd(),
    }, {
      bind: () => {},
      emit: (type, data) => events.push([type, data]),
      approve: () => false,
    }),
    new Promise((_, reject) => setTimeout(() => reject(new Error('result 后仍在等待后台流结束')), 500)),
  ]);
  assert.equal(runnerClosed, true);
  assert.deepEqual(events.map(([type]) => type), ['text_delta']);
  assert.equal(events[0][1].delta, '本轮回复已经完成');
});

test('Claude 分离末次上下文与整轮统计，输入包含缓存读取与写入', async () => {
  const adapter = new ClaudeCodeAdapter(async function* () {
    yield { type: 'assistant', message: { content: [], usage: { input_tokens: 100, output_tokens: 18, cache_read_input_tokens: 30 } } };
    yield { type: 'result', subtype: 'success', modelUsage: { primary: { contextWindow: 200000 } },
      usage: { input_tokens: 300, output_tokens: 48, cache_read_input_tokens: 90, cache_creation_input_tokens: 20 } };
  });
  const snapshots = [];
  await adapter.run({ executablePath: process.execPath, signal: new AbortController().signal, input: { content: '测试' }, cwd: process.cwd() },
    { bind: () => {}, emit: () => {}, usage: report => snapshots.push(report), approve: () => false });
  assert.deepEqual(snapshots, [
    {
      contextTokens: 148,
      requestUsage: {
        requestId: 'claude-msg-1',
        source: 'claude-code',
        inputTokens: 130,
        uncachedInputTokens: 100,
        cacheReadInputTokens: 30,
        outputTokens: 18,
        contextTokens: 148,
        cacheReported: true,
        final: true,
      },
    },
    {
      inputTokens: 410,
      uncachedInputTokens: 300,
      outputTokens: 48,
      cachedInputTokens: 90,
      cacheCreationInputTokens: 20,
      cacheReported: true,
      cacheCreationReported: true,
      contextWindow: 200000,
      authoritative: true,
    },
  ]);
});

test('Claude 原生流按 message id 归属请求，不把整轮 result 用量重复算到每次请求', { timeout: 10_000 }, async () => {
  const adapter = new ClaudeCodeAdapter(async function* () {
    yield { type: 'stream_event', event: { type: 'message_start', message: { id: 'msg-1' } } };
    yield { type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: '思考' } } };
    await new Promise(resolve => setTimeout(resolve, 15));
    yield { type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'input_json_delta', partial_json: '{"a":1}' } } };
    yield { type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: '答复' } } };
    yield { type: 'assistant', message: { id: 'msg-1', content: [], usage: { input_tokens: 100, output_tokens: 17 } } };
    yield { type: 'stream_event', event: { type: 'message_start', message: { id: 'msg-2' } } };
    yield { type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: '第二请求' } } };
    await new Promise(resolve => setTimeout(resolve, 15));
    yield { type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: '完成' } } };
    yield { type: 'assistant', message: { id: 'msg-2', content: [], usage: { input_tokens: 120, output_tokens: 9 } } };
    // result 是整轮汇总，不能再次作为某个请求的 usage。
    yield { type: 'result', subtype: 'success', usage: { input_tokens: 220, output_tokens: 99 } };
  });
  const meter = new TurnPerformanceMeter();
  const events = [];
  await adapter.run({
    executablePath: process.execPath, signal: new AbortController().signal,
    input: { content: '测试原生请求归属' }, cwd: process.cwd(),
  }, {
    bind: () => {}, emit: () => {}, approve: () => false,
    metric: event => {
      events.push(event);
      meter.accept(event);
    },
  });
  assert.deepEqual(
    events.filter(event => event.type === 'usage').map(event => [event.requestId, event.outputTokens]),
    [['msg-1', 17], ['msg-2', 9]],
  );
  const snapshot = meter.snapshot();
  assert.equal(snapshot.requestCount, 2);
  assert.equal(snapshot.outputTokens, 26);
  assert.equal(snapshot.estimated, false);
  assert.equal(snapshot.ttftMs, undefined, '原生事件没有可靠请求发出时刻时不能伪造 TTFT');
  assert.ok(snapshot.tokensPerSec > 0, '首末有效增量足以计算解码速度');
});

test('Claude 原生流独立收口重试与取消，不把已完成请求改记成后续请求的结果', async () => {
  const adapter = new ClaudeCodeAdapter(async function* () {
    yield { type: 'stream_event', event: { type: 'message_start', message: { id: 'retry-failed' } } };
    yield { type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: '半截' } } };
    // 没收到 message_stop 就出现新请求，按重试前的失败请求处理。
    yield { type: 'stream_event', event: { type: 'message_start', message: { id: 'done' } } };
    yield { type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: '完成' } } };
    yield { type: 'assistant', message: { id: 'done', content: [], usage: { input_tokens: 10, output_tokens: 2 } } };
    yield { type: 'stream_event', event: { type: 'message_stop' } };
    yield { type: 'stream_event', event: { type: 'message_start', message: { id: 'cancelled' } } };
    yield { type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: '取消前' } } };
    yield { type: 'result', subtype: 'error_during_execution' };
  });
  const events = [];
  await assert.rejects(() => adapter.run({
    executablePath: process.execPath, signal: new AbortController().signal,
    input: { content: '测试请求终态' }, cwd: process.cwd(),
  }, {
    bind: () => {}, emit: () => {}, approve: () => false,
    metric: event => events.push(event),
  }));
  assert.deepEqual(
    events.filter(event => event.type === 'finish').map(event => [event.requestId, event.outcome]),
    [['retry-failed', 'error'], ['done', 'complete'], ['cancelled', 'error']],
  );
});

test('Claude 经 CreaOne Relay 时由 Relay 独占请求计时，避免与原生事件重复', async () => {
  const adapter = new ClaudeCodeAdapter(async function* () {
    yield { type: 'stream_event', event: { type: 'message_start', message: { id: 'msg-shared' } } };
    yield { type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: '共享模型' } } };
    yield { type: 'assistant', message: { id: 'msg-shared', content: [], usage: { input_tokens: 10, output_tokens: 5 } } };
    yield { type: 'result', subtype: 'success', usage: { input_tokens: 10, output_tokens: 5 } };
  });
  const metrics = [];
  await adapter.run({
    executablePath: process.execPath, signal: new AbortController().signal,
    input: { content: '测试' }, cwd: process.cwd(),
    modelRoute: {
      baseUrl: 'http://127.0.0.1:1/creaone-model/test', token: 'ticket',
      protocol: 'anthropic-messages', modelId: 'model-a', identity: 'route', expiresAt: Date.now() + 60_000,
    },
  }, {
    bind: () => {}, emit: () => {}, approve: () => false,
    metric: event => metrics.push(event),
  });
  assert.deepEqual(metrics, []);
});

test('Claude 空 success 且 num_turns=0 不确认送达、不绑定会话并如实上报零执行证据', async () => {
  const adapter = new ClaudeCodeAdapter(async function* () {
    yield { type: 'system', subtype: 'init', session_id: 'claude-empty-0' };
    yield { type: 'result', subtype: 'success', is_error: false, num_turns: 0, session_id: 'claude-empty-0', result: '' };
  });
  let delivered = false;
  let bound = '';
  let outcome;
  await adapter.run({
    executablePath: process.execPath, signal: new AbortController().signal,
    input: { content: '你好' }, cwd: process.cwd(),
  }, {
    bind: id => { bound = id; },
    delivered: () => { delivered = true; },
    emit: () => {},
    approve: () => false,
    reportOutcome: evidence => { outcome = evidence; },
  });
  assert.equal(delivered, false);
  assert.equal(bound, '');
  assert.equal(outcome.numTurns, 0);
  assert.equal(outcome.effectiveTextLength, 0);
  assert.equal(outcome.toolCallCount, 0);
  assert.equal(outcome.confirmedStarted, false);
});

test('Claude result-only 成功终态补充发射最终正文且标记 resultFallbackUsed', async () => {
  const adapter = new ClaudeCodeAdapter(async function* () {
    yield { type: 'system', subtype: 'init', session_id: 'claude-result-only' };
    yield {
      type: 'result',
      subtype: 'success',
      is_error: false,
      num_turns: 1,
      session_id: 'claude-result-only',
      result: '仅在 result 中返回的最终正文',
    };
  });
  const texts = [];
  let delivered = false;
  let outcome;
  await adapter.run({
    executablePath: process.execPath, signal: new AbortController().signal,
    input: { content: '总结一下' }, cwd: process.cwd(),
  }, {
    bind: () => {},
    delivered: () => { delivered = true; },
    emit: (type, data) => { if (type === 'text_delta') texts.push(data.delta); },
    approve: () => false,
    reportOutcome: evidence => { outcome = evidence; },
  });
  assert.equal(delivered, true);
  assert.equal(texts.join(''), '仅在 result 中返回的最终正文');
  assert.equal(outcome.resultFallbackUsed, true);
  assert.ok(outcome.effectiveTextLength > 0);
});

test('Claude 工具型无正文任务正确统计工具调用与副作用工具计数', async () => {
  const adapter = new ClaudeCodeAdapter(async function* () {
    yield {
      type: 'assistant',
      session_id: 'claude-tool-only',
      message: { id: 'm1', content: [{ type: 'tool_use', id: 'tu-1', name: 'Write', input: { file_path: 'a.txt' } }] },
    };
    yield {
      type: 'user',
      session_id: 'claude-tool-only',
      message: { content: [{ type: 'tool_result', tool_use_id: 'tu-1', content: 'ok', is_error: false }] },
    };
    yield { type: 'result', subtype: 'success', is_error: false, num_turns: 1, session_id: 'claude-tool-only', result: '' };
  });
  let outcome;
  await adapter.run({
    executablePath: process.execPath, signal: new AbortController().signal,
    input: { content: '写入文件' }, cwd: process.cwd(),
  }, {
    bind: () => {},
    emit: () => {},
    approve: () => true,
    reportOutcome: evidence => { outcome = evidence; },
  });
  assert.equal(outcome.effectiveTextLength, 0);
  assert.equal(outcome.toolCallCount, 1);
  assert.equal(outcome.toolResultCount, 1);
  assert.equal(outcome.sideEffectToolCount, 1);
});

test('Claude 错误 result 绝不作为正文输出并抛出分类错误', async () => {
  const adapter = new ClaudeCodeAdapter(async function* () {
    yield {
      type: 'result',
      subtype: 'error_during_execution',
      is_error: true,
      num_turns: 1,
      result: 'Unauthorized: invalid api key',
    };
  });
  const texts = [];
  let outcome;
  await assert.rejects(() => adapter.run({
    executablePath: process.execPath, signal: new AbortController().signal,
    input: { content: 'hi' }, cwd: process.cwd(),
  }, {
    bind: () => {},
    emit: (type, data) => { if (type === 'text_delta') texts.push(data.delta); },
    approve: () => false,
    reportOutcome: evidence => { outcome = evidence; },
  }), /鉴权|认证/u);
  assert.deepEqual(texts, []);
  assert.equal(outcome.isError, true);
});

test('C-3：Claude 构造函数支持注入短 idleTimeoutMs 并正确识别空闲超时错误', async () => {
  let receivedTimeout;
  const adapter = new ClaudeCodeAdapter(async function* (_path, options) {
    receivedTimeout = options.idleTimeoutMs;
    const error = Object.assign(new Error('连续无输出超时'), { idleTimeout: true });
    throw error;
  }, undefined, 123);
  await assert.rejects(() => adapter.run({
    executablePath: process.execPath, signal: new AbortController().signal,
    input: { content: 'hi' }, cwd: process.cwd(),
  }, { bind: () => {}, emit: () => {}, approve: () => true }), err => isClaudeIdleTimeoutError(err));
  assert.equal(receivedTimeout, 123);
  assert.equal(isClaudeIdleTimeoutError(new Error('普通错误')), false);
});

const staleResumeRequest = (overrides = {}) => ({
  executablePath: process.execPath,
  signal: new AbortController().signal,
  externalSessionId: 'stale',
  input: { content: '继续' },
  cwd: process.cwd(),
  handoffPrefix: '增量交接标记',
  resumeFallbackPrefix: '完整交接历史标记',
  fallbackRequiresHandoff: true,
  ...overrides,
});

const freshSessionEvents = function* () {
  yield { type: 'system', subtype: 'init', session_id: 'fresh' };
  yield { type: 'assistant', session_id: 'fresh', message: { content: [{ type: 'text', text: '已恢复' }] } };
  yield { type: 'result', subtype: 'success', is_error: false, num_turns: 1, session_id: 'fresh', result: '已恢复' };
};

test('Claude 原会话失效时带完整交接新开会话，只回退一次且顺序为 resumeFallback→bind→delivered', async () => {
  const calls = [];
  const lifecycle = [];
  const outcomes = [];
  const adapter = new ClaudeCodeAdapter(async function* (_path, options) {
    calls.push({ resume: options.resume, prompt: options.prompt });
    if (calls.length === 1) {
      yield { type: 'system', subtype: 'init', session_id: 'stale' };
      yield {
        type: 'result', subtype: 'error_during_execution', is_error: true, num_turns: 0,
        session_id: 'stale', result: 'No conversation found with session ID: stale',
      };
      return;
    }
    yield* freshSessionEvents();
  });
  assert.equal(adapter.resumeFallbackHandoff, true);
  const evidence = await adapter.run(staleResumeRequest(), {
    bind: id => lifecycle.push('bind:' + id),
    delivered: () => lifecycle.push('delivered'),
    resumeFallback: () => lifecycle.push('resumeFallback'),
    reportOutcome: value => outcomes.push(value),
    emit: () => {},
    approve: () => false,
  });
  assert.equal(calls.length, 2);
  assert.equal(calls[0].resume, 'stale');
  assert.match(calls[0].prompt, /增量交接标记/u);
  assert.doesNotMatch(calls[0].prompt, /完整交接历史标记/u);
  assert.equal(calls[1].resume, undefined);
  assert.match(calls[1].prompt, /完整交接历史标记/u);
  assert.doesNotMatch(calls[1].prompt, /增量交接标记/u);
  assert.deepEqual(lifecycle, ['resumeFallback', 'bind:fresh', 'delivered']);
  assert.equal(evidence.externalSessionId, 'fresh');
  // 回退路径跳过旧尝试的终态证据上报，本轮只剩新会话尝试的成功证据。
  assert.ok(outcomes.length > 0 && outcomes.every(outcome => outcome.isError !== true));
});

test('Claude 原会话失效两条通道都可回退：迭代器抛错与 result 打标', async () => {
  for (const firstAttempt of [
    async function* () {
      yield { type: 'system', subtype: 'init', session_id: 'stale' };
      throw new Error('Session stale not found');
    },
    async function* () {
      yield { type: 'system', subtype: 'init', session_id: 'stale' };
      // 原文会被错误分类改写成模型不可用，必须靠 resultError 用原始文本打标才能识别。
      yield {
        type: 'result', subtype: 'error_during_execution', is_error: true, num_turns: 0,
        session_id: 'stale', result: 'Session stale does not exist',
      };
    },
  ]) {
    const calls = [];
    let fallbacks = 0;
    const adapter = new ClaudeCodeAdapter(async function* (_path, options) {
      calls.push(options.resume);
      if (calls.length === 1) {
        yield* firstAttempt();
        return;
      }
      yield* freshSessionEvents();
    });
    const evidence = await adapter.run(staleResumeRequest(), {
      bind: () => {},
      delivered: () => {},
      resumeFallback: () => { fallbacks++; },
      emit: () => {},
      approve: () => false,
    });
    assert.deepEqual(calls, ['stale', undefined]);
    assert.equal(fallbacks, 1);
    assert.equal(evidence.externalSessionId, 'fresh');
  }
});

test('Claude 原会话失效但完整交接缺失时 40901 阻断，不回调不新开空会话', async () => {
  let calls = 0;
  let fallbacks = 0;
  const adapter = new ClaudeCodeAdapter(async function* () {
    calls++;
    yield {
      type: 'result', subtype: 'error_during_execution', is_error: true, num_turns: 0,
      session_id: 'stale', result: 'No conversation found with session ID: stale',
    };
  });
  await assert.rejects(
    adapter.run(staleResumeRequest({ resumeFallbackPrefix: undefined }), {
      bind: () => assert.fail('阻断时不应绑定新会话'),
      resumeFallback: () => { fallbacks++; },
      emit: () => {},
      approve: () => false,
    }),
    error => error.code === 40901 && /原会话已失效/u.test(error.message) && /上下文不足/u.test(error.message),
  );
  assert.equal(calls, 1);
  assert.equal(fallbacks, 0);
});

test('Claude 非会话失效的确定性/通用错误不回退', async () => {
  const failures = [
    // 已知分类（鉴权/限流）即使原文带 session 措辞也不打标、不回退。
    { type: 'result', subtype: 'error_during_execution', is_error: true, num_turns: 0,
      result: '401 Unauthorized: invalid api key (session stale not found)' },
    { type: 'result', subtype: 'error_during_execution', is_error: true, num_turns: 0,
      result: '429 rate limit exceeded; session stale not found' },
    { type: 'result', subtype: 'error_during_execution', is_error: true, num_turns: 0,
      result: 'model x does not exist' },
    { type: 'result', subtype: 'error_during_execution', is_error: true, num_turns: 0,
      result: 'file not found: /tmp/missing.txt' },
    new Error('Claude Code 在返回终态前退出（退出码 1）'),
  ];
  for (const failure of failures) {
    let calls = 0;
    let fallbacks = 0;
    const adapter = new ClaudeCodeAdapter(async function* () {
      calls++;
      if (failure instanceof Error) throw failure;
      yield failure;
    });
    await assert.rejects(adapter.run(staleResumeRequest(), {
      bind: () => {},
      resumeFallback: () => { fallbacks++; },
      emit: () => {},
      approve: () => false,
    }));
    assert.equal(calls, 1, String(failure.result ?? failure.message));
    assert.equal(fallbacks, 0, String(failure.result ?? failure.message));
  }
});

test('Claude 会话权限/网络/读取失败不回退新会话，适配器只执行一次', async () => {
  const failures = [
    // result 通道：会话文件读取权限错误，不能因「load session」措辞误判原会话不存在。
    { type: 'result', subtype: 'error_during_execution', is_error: true, num_turns: 0,
      session_id: 'stale',
      result: "Failed to load session stale: EACCES: permission denied, open '/home/user/.claude/projects/demo/stale.jsonl'" },
    // 即使同时出现明确的 not found 措辞，权限错误也说明未能确认原会话不存在，必须否决回退。
    { type: 'result', subtype: 'error_during_execution', is_error: true, num_turns: 0,
      session_id: 'stale',
      result: 'No conversation found with session ID: stale (EACCES: permission denied reading the session file)' },
    { type: 'result', subtype: 'error_during_execution', is_error: true, num_turns: 0,
      session_id: 'stale', result: 'Failed to load session stale: EIO: i/o error, read' },
    // 迭代器抛错通道：原错误原样抛出，不静默丢历史、不重复执行。
    new Error("Failed to load session stale: EACCES: permission denied, open '/home/user/.claude/projects/demo/stale.jsonl'"),
    new Error('Unable to resume session stale: fetch failed (ENOTFOUND)'),
    new Error('Failed to resume session stale: ECONNRESET socket hang up'),
    new Error('Could not load conversation stale: EIO read error'),
  ];
  for (const failure of failures) {
    let calls = 0;
    let fallbacks = 0;
    const adapter = new ClaudeCodeAdapter(async function* () {
      calls++;
      if (calls > 1) {
        yield* freshSessionEvents();
        return;
      }
      if (failure instanceof Error) throw failure;
      yield failure;
    });
    await assert.rejects(adapter.run(staleResumeRequest(), {
      bind: () => {},
      resumeFallback: () => { fallbacks++; },
      emit: () => {},
      approve: () => false,
    }), error => !(failure instanceof Error) || error.message === failure.message);
    assert.equal(calls, 1, String(failure.result ?? failure.message));
    assert.equal(fallbacks, 0, String(failure.result ?? failure.message));
  }
});

test('Claude 会话失效识别须绑定 resume 目标，未绑定或仅加载失败不回退', async () => {
  const failures = [
    // 不存在的是别的会话、或根本没指明目标，都不能确认本轮 resume 的原会话已失效。
    new Error('Session other-session not found'),
    { type: 'result', subtype: 'error_during_execution', is_error: true, num_turns: 0,
      result: 'Session other-session does not exist' },
    { type: 'result', subtype: 'error_during_execution', is_error: true, num_turns: 0,
      result: 'No conversation found' },
    new Error('会话不存在'),
    // 只有加载失败、没有明确不存在语义：原因未明，按原错误失败。
    new Error('Failed to load session stale'),
  ];
  for (const failure of failures) {
    let calls = 0;
    let fallbacks = 0;
    const adapter = new ClaudeCodeAdapter(async function* () {
      calls++;
      if (calls > 1) {
        yield* freshSessionEvents();
        return;
      }
      if (failure instanceof Error) throw failure;
      yield failure;
    });
    await assert.rejects(adapter.run(staleResumeRequest(), {
      bind: () => {},
      resumeFallback: () => { fallbacks++; },
      emit: () => {},
      approve: () => false,
    }));
    assert.equal(calls, 1, String(failure.result ?? failure.message));
    assert.equal(fallbacks, 0, String(failure.result ?? failure.message));
  }
  // 护栏：与 resume 目标绑定的明确不存在仍一次性回退新会话。
  for (const message of [
    'Session stale not found in any project directory',
    'No conversation found with session ID: stale',
  ]) {
    const calls = [];
    let fallbacks = 0;
    const adapter = new ClaudeCodeAdapter(async function* (_path, options) {
      calls.push(options.resume);
      if (calls.length === 1) throw new Error(message);
      yield* freshSessionEvents();
    });
    const evidence = await adapter.run(staleResumeRequest(), {
      bind: () => {},
      delivered: () => {},
      resumeFallback: () => { fallbacks++; },
      emit: () => {},
      approve: () => false,
    });
    assert.deepEqual(calls, ['stale', undefined], message);
    assert.equal(fallbacks, 1, message);
    assert.equal(evidence.externalSessionId, 'fresh', message);
  }
});

test('Claude 已送达后报错、未 opt-in、已取消时都不回退', async () => {
  // 已送达（已有助手正文）后才报会话失效：不能丢弃已产生的输出重开。
  {
    let calls = 0;
    let fallbacks = 0;
    const adapter = new ClaudeCodeAdapter(async function* () {
      calls++;
      yield { type: 'assistant', session_id: 'stale', message: { content: [{ type: 'text', text: '半截' }] } };
      yield {
        type: 'result', subtype: 'error_during_execution', is_error: true, num_turns: 1,
        session_id: 'stale', result: 'Session stale not found',
      };
    });
    await assert.rejects(adapter.run(staleResumeRequest(), {
      bind: () => {}, delivered: () => {},
      resumeFallback: () => { fallbacks++; }, emit: () => {}, approve: () => false,
    }));
    assert.equal(calls, 1);
    assert.equal(fallbacks, 0);
  }
  // 路由层未 opt-in（无完整前缀且未声明 fallbackRequiresHandoff）：保持现状原样报错。
  {
    let calls = 0;
    let fallbacks = 0;
    const adapter = new ClaudeCodeAdapter(async function* () {
      calls++;
      yield {
        type: 'result', subtype: 'error_during_execution', is_error: true, num_turns: 0,
        session_id: 'stale', result: 'Session stale not found',
      };
    });
    await assert.rejects(adapter.run(
      staleResumeRequest({ resumeFallbackPrefix: undefined, fallbackRequiresHandoff: undefined }),
      {
        bind: () => {},
        resumeFallback: () => { fallbacks++; }, emit: () => {}, approve: () => false,
      },
    ));
    assert.equal(calls, 1);
    assert.equal(fallbacks, 0);
  }
  // 已取消：不回退。
  {
    const controller = new AbortController();
    let calls = 0;
    let fallbacks = 0;
    const adapter = new ClaudeCodeAdapter(async function* () {
      calls++;
      yield { type: 'system', subtype: 'init', session_id: 'stale' };
      controller.abort();
      throw new Error('Session stale not found');
    });
    await assert.rejects(adapter.run(staleResumeRequest({ signal: controller.signal }), {
      bind: () => {},
      resumeFallback: () => { fallbacks++; }, emit: () => {}, approve: () => false,
    }));
    assert.equal(calls, 1);
    assert.equal(fallbacks, 0);
  }
});

test('Claude 回退后新会话仍报失效时只回退一次并如实抛错，不循环', async () => {
  const calls = [];
  let fallbacks = 0;
  const adapter = new ClaudeCodeAdapter(async function* (_path, options) {
    calls.push(options.resume);
    yield {
      type: 'result', subtype: 'error_during_execution', is_error: true, num_turns: 0,
      result: 'No conversation found with session ID: stale',
    };
  });
  await assert.rejects(adapter.run(staleResumeRequest(), {
    bind: () => {},
    resumeFallback: () => { fallbacks++; },
    emit: () => {},
    approve: () => false,
  }));
  assert.deepEqual(calls, ['stale', undefined]);
  assert.equal(fallbacks, 1);
});
