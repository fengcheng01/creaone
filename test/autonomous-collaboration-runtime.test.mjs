import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createKeychain } from '../electron/keychain.ts';
import { ORCHESTRATOR_MCP_NAME } from '../src/runtime/orchestrator-mcp.ts';
import { externalCapabilities } from '../src/runtime/harnesses/types.ts';
import { stream } from '../scripts/verify-smoke.mjs';
import { startRuntime } from './runtime-test-support.mjs';
import { PERSONAL_WORKSPACE_ID } from '../src/shared/contract.ts';
import { startFakeModel, writeToolCalls } from './fixtures/fake-model.mjs';

const DISPATCH_TOOLS = ['list_agents', 'dispatch_task', 'wait_tasks', 'get_task_output', 'cancel_task'];
const unfinishedReminder = '派单成功不等于任务完成';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(condition, timeoutMs = 10_000) {
  const started = Date.now();
  while (!await condition()) {
    if (Date.now() - started > timeoutMs) throw new Error('等待条件超时');
    await sleep(20);
  }
}

/** 假外部引擎通过 MCP 调用编排工具，完整覆盖外部主 Agent 的派单路径。 */
function mcpClient(server) {
  let rpcId = 0;
  return {
    async call(method, params) {
      const response = await fetch(server.url, {
        method: 'POST',
        headers: { ...server.headers, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: method.startsWith('notifications/') ? undefined : ++rpcId, method, params }),
      });
      const text = await response.text();
      return text ? JSON.parse(text) : null;
    },
    async open() {
      await this.call('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'fake-codex', version: '1' } });
      await this.call('notifications/initialized', {});
      return (await this.call('tools/list', {})).result.tools.map(tool => tool.name);
    },
  };
}

/**
 * 真实运行时：内置引擎走假模型，外部主 Agent 走可注入 MCP 的假引擎。
 * git 为 true 时项目目录是带初始提交的 Git 仓库，会话绑定到这个编码工作区（写入型 Worker 可以获得隔离工作树）。
 */
async function setup(t, { respond, master, git } = {}) {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-autonomous-')));
  const project = join(home, 'project');
  const data = join(home, 'data');
  mkdirSync(project);
  writeFileSync(join(project, 'context.txt'), '可读取的文件');
  if (git) {
    execFileSync('git', ['-C', project, 'init', '-q']);
    execFileSync('git', ['-C', project, 'add', '.']);
    execFileSync('git', ['-C', project, '-c', 'user.name=T', '-c', 'user.email=t@t.local', 'commit', '-qm', 'init']);
  }
  const fakeModel = await startFakeModel({ respond });
  const fakeHarness = {
    id: 'codex', name: 'Codex', capabilities: { ...externalCapabilities, canInjectMcp: true },
    async probe() { return { id: 'codex', available: true, authenticated: true }; },
    async run(request, callbacks) {
      callbacks.bind('external-' + request.turnId);
      callbacks.delivered?.();
      const handled = await master?.(request, callbacks);
      if (!handled) callbacks.emit('text_delta', { delta: '外部引擎已回复' });
    },
  };
  const runtime = await startRuntime({ host: createKeychain(), home: data, externalHarnesses: [fakeHarness] });
  t.after(async () => {
    await runtime.close();
    await fakeModel.close();
    rmSync(home, { recursive: true, force: true });
  });
  const { baseUrl, token } = runtime.config;
  const headers = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' };
  const request = async (path, method = 'GET', body) => (await fetch(baseUrl + path, {
    method, headers, body: JSON.stringify(body), signal: AbortSignal.timeout(30_000),
  })).json();
  const api = async (path, method = 'GET', body) => {
    const result = await request(path, method, body);
    assert.equal(result.code, 0, JSON.stringify(result));
    return result.data;
  };
  const provider = { apiType: 'openai-compatible', baseUrl: fakeModel.baseUrl, apiKey: 'smoke-secret' };
  await api('/models', 'POST', { ...provider, name: '主模型', models: ['primary'], isDefault: true });
  const utility = await api('/models', 'POST', { ...provider, name: '辅助模型', models: ['utility'] });
  await api('/models/utility', 'PUT', { providerId: utility.id, modelId: 'utility' });
  await api('/harnesses/codex/config', 'PATCH', { executablePath: process.execPath });
  const workspaceId = git ? (await api('/workspaces', 'POST', { name: '项目', kind: 'coding', rootPath: project })).id
    : PERSONAL_WORKSPACE_ID;
  const session = await api('/sessions', 'POST', { workspaceId });
  const route = '/sessions/' + session.id;
  /** 后台事件流：主轮结束后继续收集 Worker 的 task_* 事件与后续轮次。 */
  const live = async () => {
    const controller = new AbortController();
    const events = [];
    const response = await fetch(baseUrl + route + '/stream', {
      headers, signal: AbortSignal.any([controller.signal, AbortSignal.timeout(40_000)]),
    });
    const collected = (async () => {
      for await (const event of stream(response)) events.push(event);
    })().catch(() => {});
    return { events, stop: () => { controller.abort(); return collected; } };
  };
  const waitTerminal = async turnId => {
    let terminal;
    for (let attempt = 0; attempt < 400 && !terminal; attempt++) {
      terminal = (await api(route + '/events')).find(event => event.payload.turnId === turnId
        && ['turn_completed', 'turn_error'].includes(event.type));
      if (!terminal) await sleep(25);
    }
    assert.ok(terminal, '轮次未结束');
    return terminal;
  };
  return { api, request, route, live, waitTerminal, sleep, project, runtime, sessionId: session.id };
}

const isWorker = body => body.messages[0]?.role === 'system' && body.messages[0].content.includes('你是独立 Worker');
const isMaster = body => body.messages[0]?.role === 'system' && !isWorker(body);
const toolNames = body => body.tools.map(tool => tool.function.name);
const simpleMaster = write => { write({ content: '已完成' }, 'stop'); return true; };

test('single 模式下内置引擎同时不注册 5 个编排工具与 spawn_subagent，提示词只说明边界', { timeout: 20_000 }, async t => {
  const requests = [];
  const { api, route, waitTerminal } = await setup(t, {
    respond: ({ body, write }) => { if (isMaster(body)) requests.push(body); return isMaster(body) ? simpleMaster(write) : false; },
  });
  const started = await api(route + '/messages', 'POST', { content: '只解释这段代码', collaborationMode: 'single' });
  assert.equal((await waitTerminal(started.turnId)).type, 'turn_completed');
  const names = toolNames(requests.at(-1));
  assert.ok(!names.includes('spawn_subagent'), names.join(','));
  for (const name of DISPATCH_TOOLS) assert.ok(!names.includes('orchestrator_' + name), names.join(','));
  assert.ok(names.includes('read_session_history'), '会话历史回查保留');
  assert.match(requests.at(-1).messages[0].content, /单 Agent 模式：用户已选择单 Agent/u);
  assert.doesNotMatch(requests.at(-1).messages[0].content, /并发派出/u);
  assert.doesNotMatch(requests.at(-1).messages[0].content, /多 Agent 编排规则/u, '单 Agent 模式不注入派单分工规则');
  assert.deepEqual(await api(route + '/tasks'), []);
});

test('手动引擎池为空时即使不选单 Agent 也真正进入单 Agent 模式；auto 模式才暴露派单能力', { timeout: 30_000 }, async t => {
  const requests = [];
  const { api, route, waitTerminal } = await setup(t, {
    respond: ({ body, write }) => { if (isMaster(body)) requests.push(body); return isMaster(body) ? simpleMaster(write) : false; },
  });
  await api('/orchestration/profile', 'PATCH', { autonomous: { harnessPolicy: 'manual', enabledHarnesses: [] } });
  const first = await api(route + '/messages', 'POST', { content: '调研两个目录' });
  assert.equal((await waitTerminal(first.turnId)).type, 'turn_completed');
  let names = toolNames(requests.at(-1));
  assert.ok(!names.includes('spawn_subagent') && !names.includes('orchestrator_dispatch_task'), names.join(','));
  assert.match(requests.at(-1).messages[0].content, /单 Agent 模式：没有选择任何可用的派单引擎/u);

  await api('/orchestration/profile', 'PATCH', { autonomous: { harnessPolicy: 'auto_all', defaultMode: 'parallel', maxConcurrency: 3 } });
  const second = await api(route + '/messages', 'POST', { content: '调研两个目录' });
  assert.equal((await waitTerminal(second.turnId)).type, 'turn_completed');
  names = toolNames(requests.at(-1));
  assert.ok(names.includes('spawn_subagent'));
  for (const name of DISPATCH_TOOLS) assert.ok(names.includes('orchestrator_' + name), names.join(','));
  assert.match(requests.at(-1).messages[0].content, /本轮优先并行.*2-3 个 Worker/u);
  assert.match(requests.at(-1).messages[0].content, /并发上限 3/u);
  // 输入框显式选择单 Agent 优先于设置中的默认模式。
  const third = await api(route + '/messages', 'POST', { content: '只解释', collaborationMode: 'single' });
  assert.equal((await waitTerminal(third.turnId)).type, 'turn_completed');
  assert.ok(!toolNames(requests.at(-1)).includes('spawn_subagent'));
  assert.match(requests.at(-1).messages[0].content, /用户已选择单 Agent/u);
});

test('运行期改设置只影响后续消息：排队消息回读入队时冻结的快照，编辑正文不替换快照', { timeout: 40_000 }, async t => {
  const requests = [];
  const release = Promise.withResolvers();
  const { api, route, live } = await setup(t, {
    respond: async ({ body, write }) => {
      if (!isMaster(body)) return false;
      requests.push(body);
      if (requests.length === 1) await release.promise;
      return simpleMaster(write);
    },
  });
  const background = await live();
  t.after(() => background.stop());
  const started = await api(route + '/messages', 'POST', { content: '第一轮', collaborationMode: 'parallel' });
  await until(() => requests.length === 1);
  // 第一轮运行中把两条消息排队：一条沿用设置默认模式，一条显式单 Agent。
  await api(route + '/queue', 'POST', { content: '排队的默认任务' });
  const queued = await api(route + '/queue', 'POST', { content: '排队的单 Agent 任务', collaborationMode: 'single' });
  assert.equal(queued.items.length, 2);
  assert.equal(queued.items[0].input.collaborationMode, undefined);
  assert.equal(queued.items[1].input.collaborationMode, 'single');
  assert.match(queued.items[0].input.autonomousSnapshot.frozenAt, /^\d{4}-/u, '入队瞬间已冻结快照');
  const edited = await api(route + '/queue', 'PATCH', { op: 'edit', id: queued.items[0].id, revision: queued.revision,
    content: '排队正文已修改' });
  assert.equal(edited.items[0].input.content, '排队正文已修改');
  assert.equal(edited.items[0].input.autonomousSnapshot.frozenAt, queued.items[0].input.autonomousSnapshot.frozenAt, '编辑正文不替换快照');
  // 运行期改设置：只影响之后新提交的消息。
  await api('/orchestration/profile', 'PATCH', { autonomous: { defaultMode: 'single', maxConcurrency: 1 } });
  release.resolve();
  await waitTerminalEvents(background, started.turnId);
  assert.match(requests[0].messages[0].content, /本轮优先并行.*2-4 个 Worker/u, '第一轮按受理时的 parallel/4 执行');
  await until(() => requests.length >= 3
    && background.events.filter(event => event.type === 'turn_started').length >= 3, 20_000);
  const queuedTurnIds = background.events
    .filter(event => event.type === 'turn_started' && event.data.turnId !== started.turnId)
    .map(event => event.data.turnId);
  assert.equal(queuedTurnIds.length, 2);
  // 队首在入队时冻结的是 auto/并发 4，不受之后改成 single/1 的影响。
  assert.ok(toolNames(requests[1]).includes('orchestrator_dispatch_task'), '队列项沿用入队时的模式');
  assert.match(requests[1].messages[0].content, /并发上限 4/u);
  assert.ok(requests[1].messages.some(message => message.role === 'user' && message.content.includes('排队正文已修改')));
  assert.ok(!toolNames(requests[2]).includes('spawn_subagent'), '显式单 Agent 的队列项按自己的选择执行');
  assert.match(requests[2].messages[0].content, /用户已选择单 Agent/u);
  for (const turnId of queuedTurnIds) await waitTerminalEvents(background, turnId);
  await until(async () => (await api(route + '/queue')).items.length === 0, 20_000);
  // 之后新提交的消息才使用新的默认设置。
  const latest = await api(route + '/messages', 'POST', { content: '设置修改后的新消息' });
  await waitTerminalEvents(background, latest.turnId);
  assert.match(requests.at(-1).messages[0].content, /单 Agent 模式：用户已选择单 Agent/u);
});

test('内置主 Agent 派单后直接结束：最多提醒一次；仍退出时终态透出未完成数，队列等 Worker 落定后才推进', { timeout: 40_000 }, async t => {
  const masterRequests = [];
  const workerStarted = Promise.withResolvers();
  const releaseWorker = Promise.withResolvers();
  let dispatched = false;
  const { api, route, live, sleep } = await setup(t, {
    respond: async ({ body, write }) => {
      if (isWorker(body)) {
        workerStarted.resolve();
        await releaseWorker.promise;
        write({ content: '调研结论：文件存在' }, 'stop');
        return true;
      }
      if (!isMaster(body)) return false;
      const toolCount = body.messages.filter(message => message.role === 'tool').length;
      masterRequests.push(body);
      if (!toolCount && !dispatched) {
        dispatched = true;
        writeToolCalls(write, ['orchestrator_dispatch_task', { workerHarness: 'creaone-native', role: '调研', taskPrompt: '总结项目现状' }]);
      } else {
        // 模拟大模型“派单成功即当完成”：被提醒后仍直接回复结束。
        write({ content: '已派发，完成' }, 'stop');
      }
      return true;
    },
  });
  const background = await live();
  const started = await api(route + '/messages', 'POST', { content: '调研后汇报' });
  await workerStarted.promise;
  // Worker 仍在运行时排队一条消息：队列不得抢跑。
  await api(route + '/queue', 'POST', { content: '排队消息' });
  const terminal = await waitTerminalEvents(background, started.turnId);
  assert.equal(terminal.data.finishReason, 'stop');
  assert.equal(terminal.data.unfinishedTaskCount, 1);
  assert.equal(terminal.data.awaitingWorkers, true);
  const reminders = masterRequests.at(-1).messages.filter(message => message.role === 'user'
    && typeof message.content === 'string' && message.content.includes(unfinishedReminder));
  assert.equal(reminders.length, 1, '收口提醒最多一次，避免死循环');
  assert.ok(masterRequests.length >= 3, '被提醒后模型又执行了一步');
  await sleep(200);
  assert.equal((await api(route + '/queue')).items.length, 1);
  assert.equal((await api(route + '/tasks'))[0].status, 'running', '服务端任务记录仍是运行中');
  assert.equal(background.events.filter(event => event.type === 'turn_started').length, 1, '主轮结束后排队消息没有提前启动');
  releaseWorker.resolve();
  await until(() => background.events.some(event => event.type === 'task_completed'), 20_000);
  assert.equal((await api(route + '/tasks'))[0].status, 'completed');
  // Worker 落定后队列自动推进排队消息。
  await until(async () => (await api(route + '/queue')).items.length === 0, 20_000);
  await until(() => background.events.filter(event => event.type === 'turn_started').length === 2, 20_000);
  await background.stop();
});

test('上限 1：内置子代理先占用名额、跨引擎 Worker 后排队，子代理结束后 Worker 必须启动且只启动一次', { timeout: 40_000 }, async t => {
  const subagentHeld = Promise.withResolvers();
  let releaseSubagent = () => {};
  let workerStarts = 0;
  const { api, route, live } = await setup(t, {
    respond: async ({ body, write, res }) => {
      if (body.messages[0]?.role === 'system' && body.messages[0].content.includes('你是 CreaOne 只读子代理')) {
        // 子代理占着唯一的名额但不结束，直到测试放行。
        releaseSubagent = () => {
          write({ content: '子代理完成' }, 'stop');
          res.end('data: [DONE]\n\n');
        };
        subagentHeld.resolve();
        return 'hold';
      }
      if (!isMaster(body)) return false;
      const toolCount = body.messages.filter(message => message.role === 'tool').length;
      if (!toolCount) {
        writeToolCalls(write,
          ['spawn_subagent', { role: '调研', task: '只读调研' }],
          ['orchestrator_dispatch_task', { workerHarness: 'codex', role: '跨引擎 Worker', taskPrompt: '只读调研', mode: 'read_only' }]);
      } else {
        write({ content: '已派出' }, 'stop');
      }
      return true;
    },
    master: async (request, callbacks) => {
      if (request.depth !== 1) return false;
      workerStarts++;
      callbacks.emit('text_delta', { delta: '跨引擎 Worker 完成' });
      return true;
    },
  });
  await api('/orchestration/profile', 'PATCH', { autonomous: { harnessPolicy: 'auto_all', maxConcurrency: 1 } });
  const background = await live();
  const started = await api(route + '/messages', 'POST', { content: '并行调研' });
  await subagentHeld.promise;
  await until(async () => (await api(route + '/tasks')).length === 1, 10_000);
  assert.equal((await api(route + '/tasks'))[0].status, 'queued', '名额被内置子代理占用，跨引擎 Worker 只能排队');
  assert.equal(workerStarts, 0);
  releaseSubagent();
  await until(() => background.events.some(event => event.type === 'task_completed'), 20_000);
  assert.equal(workerStarts, 1, '子代理归还名额后排队中的 Worker 必须启动，且只启动一次');
  assert.equal((await api(route + '/tasks'))[0].status, 'completed');
  await waitTerminalEvents(background, started.turnId);
  await background.stop();
});

/** 等待下一条审批并在弹出后处理；返回这条审批。 */
async function nextApproval(background, after, handle) {
  let approval;
  await until(() => {
    approval = background.events.find(event => event.type === 'approval_required' && !after.includes(event.data.approvalId));
    return Boolean(approval);
  }, 20_000);
  after.push(approval.data.approvalId);
  await handle(approval.data);
  return approval.data;
}

test('主 Agent 被拒的写入：自身重试与内置 Worker 的自动放行分支在同轮直接拒绝，无关文件照常放行，全程只弹一次审批', { timeout: 40_000 }, async t => {
  const masterBodies = [];
  const workerBodies = [];
  const denial = '用户已在同轮拒绝过该操作';
  const { api, route, live } = await setup(t, {
    git: true,
    respond: async ({ body, write }) => {
      if (isWorker(body)) {
        workerBodies.push(body);
        // 内置 Worker 运行在隔离工作树里：同样的写入本来会命中“隔离 Worktree 内的常规操作”自动放行。
        if (body.messages.filter(message => message.role === 'tool').length) write({ content: 'Worker 结束' }, 'stop');
        else {
          writeToolCalls(write, ['write_file', { path: 'notes.txt', content: 'worker' }],
            ['write_file', { path: 'other.txt', content: 'worker' }]);
        }
        return true;
      }
      if (!isMaster(body)) return false;
      masterBodies.push(body);
      const toolCount = body.messages.filter(message => message.role === 'tool').length;
      if (toolCount === 0) writeToolCalls(write, ['write_file', { path: 'notes.txt', content: 'master' }]);
      else if (toolCount === 1) writeToolCalls(write, ['write_file', { path: 'notes.txt', content: 'master again' }]);
      else if (toolCount === 2) {
        writeToolCalls(write, ['orchestrator_dispatch_task', {
          workerHarness: 'creaone-native', role: '写入', taskPrompt: '写两个文件', mode: 'workspace_write', fileScope: ['notes.txt', 'other.txt'],
        }]);
      } else if (toolCount === 3) writeToolCalls(write, ['orchestrator_wait_tasks', { timeoutMs: 10_000 }]);
      else write({ content: '已处理' }, 'stop');
      return true;
    },
  });
  const background = await live();
  await api(route + '/messages', 'POST', { content: '写入文件' });
  const handled = [];
  await nextApproval(background, handled, approval => api('/approvals/' + approval.approvalId + '/resolve', 'POST', { decision: 'reject' }));
  try {
    await until(async () => (await api(route + '/events')).some(event => event.type === 'turn_completed'), 20_000);
  } catch (error) {
    const results = bodies => bodies.map(body => body.messages.filter(message => message.role === 'tool').map(message => String(message.content).slice(0, 300)));
    throw new Error([error.message, 'master=' + JSON.stringify(results(masterBodies)), 'worker=' + JSON.stringify(results(workerBodies)),
      'events=' + JSON.stringify(background.events.map(event => event.type)), 'tasks=' + JSON.stringify(await api(route + '/tasks'))].join('\n'));
  }
  await background.stop();
  const toolResults = body => body.messages.filter(message => message.role === 'tool').map(message => String(message.content));
  assert.equal(background.events.filter(event => event.type === 'approval_required').length, 1, '被拒的操作不再弹第二次审批');
  // 主 Agent：第一次进入审批并被拒，重试同一文件时直接拒绝。
  assert.equal(toolResults(masterBodies[1]).length, 1);
  assert.ok(!toolResults(masterBodies[1])[0].includes(denial), '首次写入是人工拒绝');
  assert.ok(toolResults(masterBodies[2])[1].includes(denial), '主 Agent 重试被拒的文件应直接拒绝：' + toolResults(masterBodies[2])[1]);
  // 内置 Worker：被拒的文件直接拒绝，无关文件按隔离工作树规则自动放行并落盘。
  assert.ok(toolResults(workerBodies[1])[0].includes(denial), '内置 Worker 写被拒的文件应直接拒绝：' + toolResults(workerBodies[1])[0]);
  assert.ok(!toolResults(workerBodies[1])[1].includes(denial), '无关文件不应被连带拒绝：' + toolResults(workerBodies[1])[1]);
  const [task] = await api(route + '/tasks');
  assert.equal(task.status, 'completed');
  assert.deepEqual(task.files.map(file => file.filePath), ['other.txt'], '只有无关文件被写入');
});

test('外部主 Agent 被拒的读取：同轮内自身重试与跨引擎 Worker 换工具名再读同一文件都直接拒绝', { timeout: 40_000 }, async t => {
  const asks = [];
  let target;
  const { api, route, project } = await setup(t, {
    git: true,
    master: async (request, callbacks) => {
      const ask = (callId, toolName) => callbacks.approve({ callId, toolName, commandOrPath: target, riskLevel: 'L1' });
      if (request.depth === 0) {
        asks.push({ who: 'master', results: [await ask('m1', 'Read'), await ask('m2', 'Read')] });
        const mcp = mcpClient(request.mcpServers[ORCHESTRATOR_MCP_NAME]);
        await mcp.open();
        const result = await mcp.call('tools/call', { name: 'dispatch_task', arguments: {
          workerHarness: 'codex', role: '跨引擎', taskPrompt: '再读一次', mode: 'read_only',
        } });
        assert.equal(result.result.isError, undefined, JSON.stringify(result));
      } else {
        asks.push({ who: 'worker', results: [await ask('w1', 'Read'), await ask('w2', 'read_file')] });
      }
      callbacks.emit('text_delta', { delta: request.depth === 0 ? '外部主 Agent 完成' : 'Worker 完成' });
      return true;
    },
  });
  // 明确放在项目工作区外，不能依赖个人工作区根目录在不同平台上与临时目录的相对关系。
  target = join(project, '..', 'outside.txt');
  writeFileSync(target, '工作区外的读取目标');
  await api(route + '/messages', 'POST', { harnessId: 'codex', content: '读取一个文件' });
  let approval;
  try {
    await until(async () => {
      [approval] = await api(route + '/approvals');
      return Boolean(approval);
    }, 20_000);
  } catch (error) {
    throw new Error([
      error.message,
      'asks=' + JSON.stringify(asks),
      'events=' + JSON.stringify((await api(route + '/events')).map(event => event.type)),
      'tasks=' + JSON.stringify(await api(route + '/tasks')),
    ].join('\n'));
  }
  await api('/approvals/' + approval.approvalId + '/resolve', 'POST', { decision: 'reject' });
  await until(async () => (await api(route + '/tasks'))[0]?.status === 'completed', 20_000);
  assert.deepEqual(asks, [
    { who: 'master', results: [false, false] },
    { who: 'worker', results: [false, false] },
  ]);
  const events = await api(route + '/events');
  assert.equal(events.filter(event => event.type === 'approval_required').length, 1, '等价读取不再弹新的审批');
});

/** 从后台事件流中等待指定轮次的终态事件。 */
async function waitTerminalEvents(background, turnId) {
  let terminal;
  await until(() => {
    terminal = background.events.find(event => ['turn_completed', 'turn_error'].includes(event.type) && event.data.turnId === turnId);
    return Boolean(terminal);
  }, 20_000);
  assert.equal(terminal.type, 'turn_completed', JSON.stringify(terminal.data));
  return terminal;
}

test('内置主 Agent 被提醒后等待终态再汇总：正常收口，终态不再标记后台运行', { timeout: 40_000 }, async t => {
  const masterRequests = [];
  const workerStarted = Promise.withResolvers();
  const releaseWorker = Promise.withResolvers();
  let dispatched = false;
  let reminded = false;
  const { api, route, waitTerminal } = await setup(t, {
    respond: async ({ body, write }) => {
      if (isWorker(body)) {
        workerStarted.resolve();
        await releaseWorker.promise;
        write({ content: '调研结论：可读取的文件' }, 'stop');
        return true;
      }
      if (!isMaster(body)) return false;
      const toolCount = body.messages.filter(message => message.role === 'tool').length;
      masterRequests.push(body);
      if (!toolCount && !dispatched) {
        dispatched = true;
        writeToolCalls(write, ['orchestrator_dispatch_task', { workerHarness: 'creaone-native', role: '调研', taskPrompt: '总结项目现状' }]);
      } else if (!reminded && body.messages.some(message => typeof message.content === 'string' && message.content.includes(unfinishedReminder))) {
        // 收到提醒：放行 Worker 后等待终态并核对输出，再汇总。
        reminded = true;
        releaseWorker.resolve();
        const dispatch = body.messages.find(message => message.role === 'tool' && typeof message.content === 'string'
          && /"status":"(?:queued|running)"/u.test(message.content));
        const taskId = /"id":"([^"]+)"/u.exec(dispatch.content)[1];
        writeToolCalls(write, ['orchestrator_wait_tasks', { timeoutMs: 10_000 }], ['orchestrator_get_task_output', { taskId }]);
      } else {
        write({ content: reminded ? 'Worker 已完成，调研结论是可读取的文件。' : '已派发' }, 'stop');
      }
      return true;
    },
  });
  const started = await api(route + '/messages', 'POST', { content: '调研后汇报' });
  await workerStarted.promise;
  const terminal = await waitTerminal(started.turnId);
  assert.equal(terminal.type, 'turn_completed', JSON.stringify(terminal));
  assert.equal(terminal.payload.awaitingWorkers, undefined);
  assert.equal(terminal.payload.unfinishedTaskCount, undefined);
  const outputRead = masterRequests.some(body => body.messages.some(message => message.role === 'tool'
    && typeof message.content === 'string' && message.content.includes('调研结论')));
  assert.ok(outputRead, '主 Agent 核对过任务输出');
});

test('外部主 Agent 经 MCP 派单后提前退出：不标整轮完成、Worker 继续运行、队列不抢跑，落定后以服务端状态推进', { timeout: 40_000 }, async t => {
  const workerStarted = Promise.withResolvers();
  const releaseWorker = Promise.withResolvers();
  const seen = { tools: [], systemAppend: '' };
  let dispatched = false;
  const { api, route, live, sleep } = await setup(t, {
    respond: async ({ body, write }) => {
      if (!isWorker(body)) return false;
      workerStarted.resolve();
      await releaseWorker.promise;
      write({ content: '外部派单的调研结论' }, 'stop');
      return true;
    },
    master: async (request, callbacks) => {
      seen.systemAppend = request.systemAppend ?? '';
      if (dispatched) return false;
      dispatched = true;
      const server = request.mcpServers?.[ORCHESTRATOR_MCP_NAME];
      assert.ok(server, '支持注入 MCP 的外部引擎应拿到编排 MCP');
      const mcp = mcpClient(server);
      seen.tools = await mcp.open();
      const result = await mcp.call('tools/call', { name: 'dispatch_task', arguments: {
        workerHarness: 'creaone-native', role: '外部派单', taskPrompt: '总结项目现状',
      } });
      assert.equal(result.result.isError, undefined, JSON.stringify(result));
      assert.ok(['queued', 'running'].includes(result.result.structuredContent.result.status));
      await workerStarted.promise;
      // 外部进程在 Worker 仍在运行时正常退出。
      callbacks.emit('text_delta', { delta: '已派发调研任务' });
      return true;
    },
  });
  const background = await live();
  const started = await api(route + '/messages', 'POST', { harnessId: 'codex', content: '帮我调研并汇报' });
  const terminal = await waitTerminalEvents(background, started.turnId);
  assert.equal(terminal.data.finishReason, 'stop');
  assert.equal(terminal.data.unfinishedTaskCount, 1);
  assert.equal(terminal.data.awaitingWorkers, true);
  for (const name of DISPATCH_TOOLS) assert.ok(seen.tools.includes(name), seen.tools.join(','));
  assert.match(seen.systemAppend, /自主决定是否派单/u);
  // 落库的终态事件同样带未完成标记，重连或重开均以服务端记录为准。
  const persisted = (await api(route + '/events')).find(event => event.type === 'turn_completed' && event.payload.turnId === started.turnId);
  assert.equal(persisted.payload.awaitingWorkers, true);
  assert.equal(persisted.payload.unfinishedTaskCount, 1);
  // 主轮次已结束而 Worker 继续运行：此时排队不抢跑。
  await api(route + '/queue', 'POST', { content: '排队等 Worker 结束' });
  await sleep(250);
  assert.equal((await api(route + '/tasks'))[0].status, 'running', '服务端任务记录仍是运行中');
  assert.equal(background.events.filter(event => event.type === 'turn_started').length, 1, '主轮结束后排队消息没有提前启动');
  releaseWorker.resolve();
  await until(() => background.events.some(event => event.type === 'task_completed'), 20_000);
  assert.equal((await api(route + '/tasks'))[0].status, 'completed');
  assert.ok(background.events.some(event => event.type === 'task_completed' && event.data.task.status === 'completed'), '终态事件以服务端记录为准');
  // Worker 落定后队列自动推进。
  await until(async () => (await api(route + '/queue')).items.length === 0, 20_000);
  await until(() => background.events.filter(event => event.type === 'turn_started').length === 2, 20_000);
  await background.stop();
});

test('主 Agent 提前退出后不报完成：等后台 Worker 全部落定后只发一次轮次结果，任一 Worker 失败按失败', { timeout: 40_000 }, async t => {
  const workerStarted = Promise.withResolvers();
  const releaseWorker = Promise.withResolvers();
  const { api, route, live, runtime, sessionId } = await setup(t, {
    respond: async ({ body, write }) => {
      if (!isWorker(body)) return false;
      workerStarted.resolve();
      await releaseWorker.promise;
      write({ content: '调研结论' }, 'stop');
      return true;
    },
    master: async (request, callbacks) => {
      if (request.depth === 1) throw new Error('审测 Worker 执行失败');
      const mcp = mcpClient(request.mcpServers[ORCHESTRATOR_MCP_NAME]);
      await mcp.open();
      for (const role of ['审测', '调研']) {
        const result = await mcp.call('tools/call', { name: 'dispatch_task', arguments: {
          workerHarness: role === '审测' ? 'codex' : 'creaone-native', role, taskPrompt: '各自完成任务',
        } });
        assert.equal(result.result.isError, undefined, JSON.stringify(result));
      }
      await workerStarted.promise;
      callbacks.emit('text_delta', { delta: '已派发' });
      return true;
    },
  });
  const results = [];
  runtime.subscribeActivity(change => { if (change.taskResult) results.push(change.taskResult); });
  const background = await live();
  const started = await api(route + '/messages', 'POST', { harnessId: 'codex', content: '并行调研' });
  const terminal = await waitTerminalEvents(background, started.turnId);
  assert.equal(terminal.data.awaitingWorkers, true, '主 Agent 在 Worker 落定前退出');
  await until(async () => (await api(route + '/tasks')).some(task => task.status === 'failed'), 10_000);
  assert.equal((await api(route + '/tasks')).filter(task => task.status === 'running').length, 1, '审测已失败，调研仍在运行');
  assert.deepEqual(results, [], '仍有 Worker 运行时不得向宿主发出轮次完成信号');
  releaseWorker.resolve();
  await until(() => background.events.filter(event => event.type === 'task_completed').length === 2, 20_000);
  await until(() => results.length === 1, 10_000);
  assert.deepEqual(results, [{ key: 'turn:' + started.turnId, outcome: 'failed', sessionId }],
    '全部落定后只汇总一次，任一 Worker 失败按失败');
  await sleep(300);
  assert.equal(results.length, 1, '不会重复通知');
  await background.stop();
});

test('内置 Worker 的 Token 用量逐步累计：经 Worker 回调上报并写入任务记录，终态事件携带同一份用量', { timeout: 40_000 }, async t => {
  const { api, route, live } = await setup(t, {
    respond: async ({ body, write }) => {
      if (isWorker(body)) {
        // 两步：先读文件，再给结论。
        if (body.messages.filter(message => message.role === 'tool').length) write({ content: '调研结论' }, 'stop');
        else writeToolCalls(write, ['read_file', { path: 'context.txt' }]);
        return true;
      }
      if (!isMaster(body)) return false;
      const toolCount = body.messages.filter(message => message.role === 'tool').length;
      if (!toolCount) {
        writeToolCalls(write, ['orchestrator_dispatch_task', {
          workerHarness: 'creaone-native', role: '调研', taskPrompt: '读取 context.txt 并总结',
        }]);
      } else if (toolCount === 1) writeToolCalls(write, ['orchestrator_wait_tasks', { timeoutMs: 10_000 }]);
      else write({ content: '已汇总' }, 'stop');
      return true;
    },
  });
  const background = await live();
  const started = await api(route + '/messages', 'POST', { content: '调研并汇报' });
  await waitTerminalEvents(background, started.turnId);
  await background.stop();
  // 假模型每个模型步骤返回 1280 输入、24 输出、其中 960 缓存命中；两步累计后落库。
  const [task] = await api(route + '/tasks');
  assert.equal(task.status, 'completed');
  assert.deepEqual(task.usage, { inputTokens: 2560, outputTokens: 48, cachedInputTokens: 1920 });
  const completed = background.events.find(event => event.type === 'task_completed');
  assert.deepEqual(completed.data.task.usage, { inputTokens: 2560, outputTokens: 48, cachedInputTokens: 1920 }, '终态事件与任务记录一致');
  // 进度事件随工具调用与文本节流发出，携带的是发出时刻的累计用量，不会超过已完成的步骤。
  for (const event of background.events.filter(item => item.type === 'task_progress' && item.data.usage)) {
    assert.ok([1280, 2560].includes(event.data.usage.inputTokens), JSON.stringify(event.data.usage));
  }
});

/** 外部主 Agent 派出若干内置 Worker 后立即退出；Worker 由假模型扣住，直到测试放行或被取消。 */
async function setupEarlyExit(t, roles = ['调研']) {
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  let startedCount = 0;
  let dispatched = false;
  const context = await setup(t, {
    respond: async ({ body, write, res }) => {
      if (!isWorker(body)) return false;
      if (++startedCount === roles.length) started.resolve();
      await release.promise;
      if (res.destroyed) return 'hold';
      write({ content: '调研结论' }, 'stop');
      return true;
    },
    master: async (request, callbacks) => {
      if (dispatched) {
        callbacks.emit('text_delta', { delta: '完成' });
        return true;
      }
      dispatched = true;
      const mcp = mcpClient(request.mcpServers[ORCHESTRATOR_MCP_NAME]);
      await mcp.open();
      for (const role of roles) {
        const result = await mcp.call('tools/call', { name: 'dispatch_task', arguments: {
          workerHarness: 'creaone-native', role, taskPrompt: '总结项目现状',
        } });
        assert.equal(result.result.isError, undefined, JSON.stringify(result));
      }
      await started.promise;
      callbacks.emit('text_delta', { delta: '已派发' });
      return true;
    },
  });
  const results = [];
  context.runtime.subscribeActivity(change => { if (change.taskResult) results.push(change.taskResult); });
  const background = await context.live();
  const startedTurn = await context.api(context.route + '/messages', 'POST', { harnessId: 'codex', content: '帮我调研' });
  const terminal = await waitTerminalEvents(background, startedTurn.turnId);
  assert.equal(terminal.data.awaitingWorkers, true, '主 Agent 在 Worker 落定前退出');
  // 排队一条消息：它在 Worker 全部落定后才会被自动发送。
  await context.api(context.route + '/queue', 'POST', { content: '排队等 Worker 结束' });
  assert.equal(background.events.filter(event => event.type === 'turn_started').length, 1);
  return { ...context, results, background, turnId: startedTurn.turnId, release: () => release.resolve() };
}

test('主 Agent 提前退出后停止整个会话：Worker 落定为已取消，不发完成通知，队列保持暂停不自动推进', { timeout: 40_000 }, async t => {
  const { api, route, results, background, release } = await setupEarlyExit(t);
  assert.deepEqual(await api(route + '/abort', 'POST', {}), { aborted: true });
  await until(() => background.events.some(event => event.type === 'task_completed'), 20_000);
  assert.equal((await api(route + '/tasks'))[0].status, 'cancelled');
  assert.deepEqual(results, [], '主动停止不产生任务完成通知');
  const queue = await api(route + '/queue');
  assert.equal(queue.items.length, 1, '排队消息保留');
  assert.ok(queue.paused, '停止后队列应保持暂停，等待用户确认');
  await sleep(400);
  assert.equal(background.events.filter(event => event.type === 'turn_started').length, 1, '没有自动发送下一条');
  assert.deepEqual(results, [], '落定之后也不会补发通知');
  release();
  // 用户确认后手动继续：排队消息才发送。
  await api(route + '/queue', 'PATCH', { revision: queue.revision, op: 'resume' });
  await until(() => background.events.filter(event => event.type === 'turn_started').length === 2, 20_000);
  await background.stop();
});

test('主 Agent 提前退出后带预期轮次停止：轮次已没有主 Agent 但后台 Worker 仍属于它，照样停止', { timeout: 40_000 }, async t => {
  const { api, request, route, results, background, turnId, release } = await setupEarlyExit(t);
  assert.deepEqual(await api(route + '/abort', 'POST', { turnId }), { aborted: true });
  await until(() => background.events.some(event => event.type === 'task_completed'), 20_000);
  assert.equal((await api(route + '/tasks'))[0].status, 'cancelled');
  assert.deepEqual(results, []);
  assert.ok((await api(route + '/queue')).paused);
  // 已经没有任何后台任务：带同一轮次再次停止按“轮次已变化”拒绝，不会波及之后的新轮次。
  assert.equal((await request(route + '/abort', 'POST', { turnId })).code, 40901);
  release();
  await background.stop();
});

test('单独取消某个 Worker 不等同于停止整轮：其余 Worker 继续，全部落定后照常汇总并自动推进队列', { timeout: 40_000 }, async t => {
  const { api, route, results, background, turnId, sessionId, release } = await setupEarlyExit(t, ['调研', '审测']);
  const tasks = await api(route + '/tasks');
  assert.equal(tasks.length, 2);
  const cancelled = await api(route + '/tasks/' + tasks[0].id + '/cancel', 'POST', {});
  assert.equal(cancelled.cancelled, true);
  await until(() => background.events.filter(event => event.type === 'task_completed').length === 1, 20_000);
  assert.equal((await api(route + '/tasks')).filter(task => task.status === 'running').length, 1, '另一个 Worker 不受影响');
  assert.deepEqual(results, [], '仍有 Worker 运行，不产生轮次结果');
  assert.equal((await api(route + '/queue')).paused, null, '单独取消不暂停队列');
  assert.equal(background.events.filter(event => event.type === 'turn_started').length, 1);
  release();
  await until(() => background.events.filter(event => event.type === 'task_completed').length === 2, 20_000);
  await until(() => results.length >= 1, 10_000);
  // 单独取消的 Worker 不改写结果：这一轮按主 Agent 的结果汇总一次，随后队列自动推进。
  assert.deepEqual(results[0], { key: 'turn:' + turnId, outcome: 'completed', sessionId });
  await until(() => background.events.filter(event => event.type === 'turn_started').length === 2, 20_000);
  assert.equal(background.events.filter(event => event.type === 'turn_started')[1].data.turnId !== turnId, true, '排队消息已自动发送');
  await background.stop();
});

test('主 Agent 仍在运行时停止：后台 Worker 一并取消且不发通知，队列仍由轮次中止事件按原有原因暂停', { timeout: 40_000 }, async t => {
  const workerStarted = Promise.withResolvers();
  const release = Promise.withResolvers();
  let masterHeld = false;
  const { api, route, live, waitTerminal, runtime } = await setup(t, {
    respond: async ({ body, write, res }) => {
      if (isWorker(body)) {
        workerStarted.resolve();
        await release.promise;
        if (res.destroyed) return 'hold';
        write({ content: '调研结论' }, 'stop');
        return true;
      }
      if (!isMaster(body)) return false;
      if (!body.messages.some(message => message.role === 'tool')) {
        writeToolCalls(write, ['orchestrator_dispatch_task', {
          workerHarness: 'creaone-native', role: '调研', taskPrompt: '总结项目现状',
        }]);
        return true;
      }
      // 主 Agent 等 Worker 期间模型请求一直不返回，直到用户停止。
      masterHeld = true;
      return 'hold';
    },
  });
  const results = [];
  runtime.subscribeActivity(change => { if (change.taskResult) results.push(change.taskResult); });
  const background = await live();
  const started = await api(route + '/messages', 'POST', { content: '调研并汇报' });
  await workerStarted.promise;
  await until(() => masterHeld, 10_000);
  await api(route + '/queue', 'POST', { content: '排队' });
  assert.deepEqual(await api(route + '/abort', 'POST', { turnId: started.turnId }), { aborted: true });
  const terminal = await waitTerminal(started.turnId);
  assert.equal(terminal.type, 'turn_completed');
  assert.equal(terminal.payload.finishReason, 'aborted');
  await until(() => background.events.some(event => event.type === 'task_completed'), 20_000);
  assert.equal((await api(route + '/tasks'))[0].status, 'cancelled');
  assert.deepEqual(results, [], '主动停止不产生任务完成通知');
  assert.equal((await api(route + '/queue')).paused, '上一轮已停止', '队列暂停原因保持原有口径');
  await sleep(300);
  assert.equal(background.events.filter(event => event.type === 'turn_started').length, 1, '没有自动发送下一条');
  release.resolve();
  await background.stop();
});

test('single 模式下外部引擎的 MCP 只暴露会话回查，调用派单工具直接拒绝', { timeout: 30_000 }, async t => {
  const seen = { tools: [], dispatch: null, systemAppend: '' };
  const { api, route, waitTerminal } = await setup(t, {
    master: async (request, callbacks) => {
      seen.systemAppend = request.systemAppend ?? '';
      const mcp = mcpClient(request.mcpServers[ORCHESTRATOR_MCP_NAME]);
      seen.tools = await mcp.open();
      seen.dispatch = await mcp.call('tools/call', { name: 'dispatch_task', arguments: { workerHarness: 'creaone-native', role: '调研', taskPrompt: 'x' } });
      callbacks.emit('text_delta', { delta: '单 Agent 执行已完成' });
      return true;
    },
  });
  const started = await api(route + '/messages', 'POST', { harnessId: 'codex', content: '单 Agent 执行', collaborationMode: 'single' });
  assert.equal((await waitTerminal(started.turnId)).type, 'turn_completed');
  assert.ok(seen.tools.includes('read_session_history'), seen.tools.join(','));
  for (const name of DISPATCH_TOOLS) assert.ok(!seen.tools.includes(name), seen.tools.join(','));
  assert.equal(seen.dispatch.result.isError, true);
  assert.match(seen.dispatch.result.content[0].text, /单 Agent 模式/u);
  assert.match(seen.systemAppend, /单 Agent 模式：用户已选择单 Agent/u);
  assert.match(seen.systemAppend, /原生子代理能力/u);
  assert.deepEqual(await api(route + '/tasks'), []);
});
