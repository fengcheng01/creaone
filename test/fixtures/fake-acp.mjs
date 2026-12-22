import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { appendFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { createInterface } from 'node:readline';

const send = message => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
const flag = name => process.argv.includes('--' + name);
if (flag('version')) {
  process.stdout.write(flag('omp-version') ? 'omp/19.3.0\n' : '0.2.2-rc.5\n');
  process.exit(0);
}
const options = [
  { kind: 'allow_always', optionId: 'yes-always', name: '始终允许' },
  { kind: 'reject_always', optionId: 'no-always', name: '始终拒绝' },
  { kind: 'allow_once', optionId: 'yes', name: '允许' },
  { kind: 'reject_once', optionId: 'no', name: '拒绝' },
];
const model = { id: 'model', type: 'select', category: 'model', currentValue: '原模型' };
const approvals = new Map();
let setup, sessionId, promptId, stopped = false;
// 模拟 OMP 19.3.0 的行为：load 后首个提示被拒一次；或提示一律被拒（会话不存在）。
let loadRaceUsed = false;
const notify = update => send({ method: 'session/update', params: { sessionId, update } });
const chunk = (text, sessionUpdate = 'agent_message_chunk') => notify({ sessionUpdate, content: { type: 'text', text } });
const finish = stopReason => send({ id: promptId, result: { stopReason } });

function permission(call, toolCall, offered = options) {
  const id = 'permission-' + call;
  const pending = Promise.withResolvers();
  approvals.set(id, pending.resolve);
  send({ id, method: 'session/request_permission', params: { sessionId, toolCall: { toolCallId: call, ...toolCall }, options: offered } });
  return pending.promise;
}

async function callMcp(name, args) {
  const [mcp] = setup.mcpServers;
  assert.equal(mcp.name, 'creaone-orchestrator');
  const response = await fetch(mcp.url, {
    method: 'POST', signal: AbortSignal.timeout(15000),
    headers: { ...Object.fromEntries(mcp.headers.map(({ name, value }) => [name, value])),
      'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  });
  const { result, error } = await response.json();
  assert.equal(error, undefined);
  assert.equal(result.isError, undefined, JSON.stringify(result));
  return result.structuredContent.result;
}

async function prompt(params) {
  assert.equal(params.sessionId, sessionId);
  const text = params.prompt[0].text;
  // MiMo 无凭据的几种表现：正常结束却什么都不产出（可先往标准错误写一条会被脱敏的诊断）。
  if (flag('mimo-silent')) { finish('end_turn'); return; }
  if (flag('mimo-stderr-key')) {
    console.error('upstream 401, api_key=sk-leaky12345678');
    finish('end_turn');
    return;
  }
  if (flag('mimo-auth-error')) {
    send({ id: promptId, error: { code: -32000, message: 'Upstream auth failed: invalid api key sk-secret1234 for model' } });
    return;
  }
  if (flag('mimo-tool-only')) {
    notify({ sessionUpdate: 'tool_call', toolCallId: 'grep', title: '查找', kind: 'search', status: 'completed',
      content: [{ type: 'content', content: { type: 'text', text: '匹配结果' } }] });
    finish('end_turn');
    return;
  }
  // 手动停止：一直不回结果，等 CreaOne 发出 session/cancel。
  if (flag('mimo-hold')) return;
  if (flag('omp')) appendFileSync(join(setup.cwd, 'omp-prompts.txt'), text + '\n');
  const master = text.endsWith('委派工作树写入');
  const worker = !master && text.endsWith('工作树写入');
  if (flag('master-mcp')) assert.equal(setup.mcpServers[0]?.type, 'http');
  if (flag('no-mcp') || flag('expect-no-mcp') || worker) assert.deepEqual(setup.mcpServers, []);
  if (flag('env-added')) assert.equal(process.env.CREAONE_ACP_FIXTURE, '仅供测试的值');
  if (flag('env-removed')) assert.equal(process.env.CREAONE_ACP_FIXTURE, undefined);
  if (text.endsWith('实测用量')) {
    chunk('正在核对文档。');
    notify({ sessionUpdate: 'tool_call', toolCallId: 'read', title: '核对文档', kind: 'read', status: 'completed' });
    chunk('已核对示例。');
    notify({ sessionUpdate: 'usage_update', used: 2345, size: 64000 });
    send({ id: promptId, result: { stopReason: 'end_turn', usage: { inputTokens: 3000, outputTokens: 120, cachedReadTokens: 900 } } });
    return;
  }
  if (flag('omp-prompt-missing') || (flag('omp-load-race') && setup.sessionId && !loadRaceUsed)) {
    loadRaceUsed = true;
    send({ id: promptId, error: { code: -32002, message: 'Resource not found: ' } });
    return;
  }
  if (master) {
    // 普通聊天的写入派单必须声明 fileScope；这里只允许改动 note.txt。
    const task = await callMcp('dispatch_task', {
      workerHarness: 'acp-worker', role: '编辑', taskPrompt: '工作树写入', mode: 'workspace_write', fileScope: ['note.txt'],
    });
    const [completed] = await callMcp('wait_tasks', { taskIds: [task.id] });
    assert.equal(completed.status, 'completed', completed.errorMessage);
    assert.equal(completed.files.length, 1);
  } else if (worker) {
    const check = await permission('shell', { kind: 'execute', rawInput: { command: 'echo test > check.txt', cwd: setup.cwd } });
    assert.equal(check.optionId, 'yes');
    const path = join(setup.cwd, 'note.txt');
    const outcome = await permission('write', { kind: 'edit', locations: [{ path }], title: '修改文件' });
    assert.equal(outcome.optionId, 'yes');
    writeFileSync(path, 'ACP Worker 已修改');
  } else if (text.endsWith('审批')) {
    chunk('思考', 'agent_thought_chunk');
    notify({ sessionUpdate: 'tool_call', toolCallId: 'edit', kind: 'edit', title: '修改文件',
      locations: [{ path: join(setup.cwd, 'note.txt') }], status: 'pending' });
    const edit = await permission('edit', {});
    notify({ sessionUpdate: 'tool_call_update', toolCallId: 'edit', status: 'in_progress' });
    notify({ sessionUpdate: 'tool_call_update', toolCallId: 'edit', status: edit.optionId === 'yes' ? 'completed' : 'failed',
      content: [{ type: 'content', content: { type: 'text', text: '处理结果' } }] });
    const cmd = await permission('cmd', { kind: 'execute',
      rawInput: { command: 'echo test', cwd: setup.cwd, serverName: 'creaone-orchestrator' }, title: '执行命令' });
    const mcp = await permission('mcp', { kind: 'other', rawInput: { serverName: 'creaone-orchestrator' }, title: '派单' });
    const durable = await permission('durable', { kind: 'read', title: '读取文件' }, options.slice(0, 2));
    const unknownEdit = await permission('unknown-edit', { kind: 'edit', title: '未知路径编辑' });
    chunk([edit, cmd, mcp, durable, unknownEdit].map(outcome => outcome.optionId ?? outcome.outcome).join(','));
  } else if (text.endsWith('中止')) {
    chunk('开始中止测试');
    const outcome = await permission('cancel', { kind: 'edit', locations: [{ path: join(setup.cwd, 'note.txt') }] });
    assert.equal(outcome.outcome, 'cancelled');
    if (stopped && !flag('no-cancel-reply')) finish('cancelled');
    return;
  } else if (text.endsWith('进程断开')) {
    const child = spawn(process.execPath, ['-e', "process.stdout.write('ready'); setInterval(() => {}, 1000)"],
      { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    writeFileSync(join(setup.cwd, 'child.pid'), String(child.pid));
    await once(child.stdout, 'data');
    process.exit(1);
  } else {
    chunk((setup.sessionId ? '已续接 ' : '新会话 ') + basename(setup.cwd) + ' ' + text);
  }
  finish('end_turn');
}

createInterface({ input: process.stdin }).on('line', async line => {
  const { jsonrpc, id, method, params, result } = JSON.parse(line);
  assert.equal(jsonrpc, '2.0');
  const reply = result => send({ id, result });
  if (approvals.has(id)) {
    approvals.get(id)(result.outcome);
    approvals.delete(id);
  } else if (method === 'initialize') {
    assert.equal(params.protocolVersion, 1);
    // 模拟低版本 OMP：initialize 方法不存在，握手失败；提示应指向升级而不是去掉受限参数。
    if (flag('omp-acp-unsupported')) {
      send({ id, error: { code: -32601, message: 'Method not found: initialize' } });
      return;
    }
    if (!flag('no-initialize')) reply({ protocolVersion: flag('bad-version') ? 2 : 1,
      agentInfo: { version: flag('placeholder-version') ? '0.0.1' : '1.2.3', ...(flag('omp') ? { name: 'omp' } : {}) },
      agentCapabilities: { loadSession: !flag('no-resume'), mcpCapabilities: { http: !flag('no-mcp') } } });
  } else if (method === 'session/new' || method === 'session/load') {
    assert.ok(Array.isArray(params.mcpServers));
    if (method === 'session/new' && flag('authentication-required')) {
      send({ id, error: { code: -32000, message: 'Authentication required' } });
      return;
    }
    if (method === 'session/new' && flag('auth-required')) {
      send({ id, error: { code: -32000, message: '需要登录' } });
      return;
    }
    if (method === 'session/new' && flag('session-failed')) {
      send({ id, error: { code: -32000, message: '配置版本不兼容 engine-session-build-1234567890abcdefghijklmnopqrstuvwxyz' } });
      return;
    }
    if (params.sessionId === 'disconnected') process.exit(1);
    if (params.sessionId === 'invalid') {
      send({ id, error: { code: -32002, message: '会话不存在' } });
      return;
    }
    setup = params;
    sessionId = params.sessionId ?? 'saved';
    if (params.sessionId) chunk('历史回放不得重复进入时间线');
    // 与 OMP 一致：未登录时建会话成功，只是没有 model 配置项。
    const configOptions = flag('omp-no-login')
      ? [{ id: 'mode', category: 'mode', type: 'select', currentValue: 'default', options: [] }] : [model];
    reply({ ...(params.sessionId ? {} : { sessionId }), configOptions });
  } else if (method === 'session/set_config_option') {
    assert.equal(params.configId, 'model');
    assert.equal(params.value, '测试模型');
    reply({ configOptions: [{ ...model, currentValue: params.value }] });
  } else if (method === 'session/prompt') {
    promptId = id;
    await prompt(params);
  } else if (method === 'session/cancel') {
    assert.equal(id, undefined);
    assert.equal(params.sessionId, sessionId);
    stopped = true;
    if (flag('no-cancel-reply')) writeFileSync(join(setup.cwd, 'cancelled.txt'), '收到中止通知');
  }
});
