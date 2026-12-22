import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createKeychain } from '../electron/keychain.ts';
import { ORCHESTRATOR_MCP_NAME } from '../src/runtime/orchestrator-mcp.ts';
import { externalCapabilities } from '../src/runtime/harnesses/types.ts';
import { stream } from '../scripts/verify-smoke.mjs';
import { startRuntime } from '../src/runtime/server.ts';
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
 */
async function setup(t, { respond, master } = {}) {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-autonomous-')));
  const project = join(home, 'project');
  const data = join(home, 'data');
  mkdirSync(project);
  writeFileSync(join(project, 'context.txt'), '可读取的文件');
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
  const api = async (path, method = 'GET', body) => {
    const response = await fetch(baseUrl + path, { method, headers, body: JSON.stringify(body), signal: AbortSignal.timeout(15_000) });
    const result = await response.json();
    assert.equal(result.code, 0, JSON.stringify(result));
    return result.data;
  };
  const provider = { apiType: 'openai-compatible', baseUrl: fakeModel.baseUrl, apiKey: 'smoke-secret' };
  await api('/models', 'POST', { ...provider, name: '主模型', models: ['primary'], isDefault: true });
  await api('/models', 'POST', { ...provider, name: '辅助模型', models: ['utility'], isUtility: true });
  await api('/harnesses/codex/config', 'PATCH', { executablePath: process.execPath });
  const session = await api('/sessions', 'POST', { workspaceId: PERSONAL_WORKSPACE_ID });
  const route = '/sessions/' + session.id;
  /** 后台事件流：主轮结束后继续收集 Worker 的 task_* 事件与后续轮次。 */
  const live = async () => {
    const controller = new AbortController();
    const events = [];
    const collected = (async () => {
      for await (const event of await fetch(baseUrl + route + '/stream', {
        headers, signal: AbortSignal.any([controller.signal, AbortSignal.timeout(40_000)]),
      }).then(stream)) events.push(event);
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
  return { api, route, live, waitTerminal, sleep };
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
  const { api, route, waitTerminal } = await setup(t, {
    respond: async ({ body, write }) => {
      if (!isMaster(body)) return false;
      requests.push(body);
      if (requests.length === 1) await release.promise;
      return simpleMaster(write);
    },
  });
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
  assert.equal((await waitTerminal(started.turnId)).type, 'turn_completed');
  assert.match(requests[0].messages[0].content, /本轮优先并行.*2-4 个 Worker/u, '第一轮按受理时的 parallel/4 执行');
  await until(() => requests.length >= 3, 20_000);
  // 队首在入队时冻结的是 auto/并发 4，不受之后改成 single/1 的影响。
  assert.ok(toolNames(requests[1]).includes('orchestrator_dispatch_task'), '队列项沿用入队时的模式');
  assert.match(requests[1].messages[0].content, /并发上限 4/u);
  assert.ok(requests[1].messages.some(message => message.role === 'user' && message.content.includes('排队正文已修改')));
  assert.ok(!toolNames(requests[2]).includes('spawn_subagent'), '显式单 Agent 的队列项按自己的选择执行');
  assert.match(requests[2].messages[0].content, /用户已选择单 Agent/u);
  await until(async () => (await api(route + '/queue')).items.length === 0, 20_000);
  // 之后新提交的消息才使用新的默认设置。
  const latest = await api(route + '/messages', 'POST', { content: '设置修改后的新消息' });
  assert.equal((await waitTerminal(latest.turnId)).type, 'turn_completed');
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
      } else if (body.messages.some(message => typeof message.content === 'string' && message.content.includes(unfinishedReminder))) {
        // 收到提醒：放行 Worker 后等待终态并核对输出，再汇总。
        releaseWorker.resolve();
        const dispatch = body.messages.find(message => message.role === 'tool' && typeof message.content === 'string'
          && /"status":"(?:queued|running)"/u.test(message.content));
        const taskId = /"id":"([^"]+)"/u.exec(dispatch.content)[1];
        writeToolCalls(write, ['orchestrator_wait_tasks', { timeoutMs: 10_000 }], ['orchestrator_get_task_output', { taskId }]);
      } else {
        write({ content: '已派发' }, 'stop');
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

test('single 模式下外部引擎的 MCP 只暴露会话回查，调用派单工具直接拒绝', { timeout: 30_000 }, async t => {
  const seen = { tools: [], dispatch: null, systemAppend: '' };
  const { api, route, waitTerminal } = await setup(t, {
    master: async request => {
      seen.systemAppend = request.systemAppend ?? '';
      const mcp = mcpClient(request.mcpServers[ORCHESTRATOR_MCP_NAME]);
      seen.tools = await mcp.open();
      seen.dispatch = await mcp.call('tools/call', { name: 'dispatch_task', arguments: { workerHarness: 'creaone-native', role: '调研', taskPrompt: 'x' } });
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
