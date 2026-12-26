import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
import { MockLanguageModelV3, simulateReadableStream } from 'ai/test';

// 合成基准：同一脚本分别指向基线与候选工作树，用可控延迟的模拟模型与 Codex app-server stub，
// 复现「短提示词标题生成」「轻量任务工具暴露」「排队首 Token」「Codex 闲置连接回收」四类指标。
// 不连接真实模型供应商；所有 Token 数据来自模拟模型按请求序列化内容计算的估算值。

const options = parseArgs(process.argv.slice(2));
const targetRoot = resolve(options.appRoot);
const load = path => import(pathToFileURL(join(targetRoot, path)).href);
const { Store } = await load('src/storage/db.ts');
const { Snapshots } = await load('src/storage/snapshots.ts');
const { AgentLoop } = await load('src/runtime/agent-loop.ts');
const { CodexAdapter } = await load('src/runtime/harnesses/codex-adapter.ts');
const { SessionTitleService } = await load('src/runtime/session-title.ts');
const { estimateTokens } = await load('src/runtime/telemetry.ts');
const { resolveDefaultMaxOutputTokens } = await load('src/runtime/models.ts');

const sleep = ms => new Promise(done => setTimeout(done, ms));
const round = value => (typeof value === 'number' && Number.isFinite(value) ? Math.round(value * 10) / 10 : value);

function parseArgs(argv) {
  const result = {
    appRoot: process.cwd(), iterations: 5, titleDelayMs: 150, modelDelayMs: 120,
    queueDelayMs: 200, idleTimeoutMs: 300, idleWindowMs: 1200, json: false,
  };
  const value = (arg, index) => {
    const equals = arg.indexOf('=');
    return equals >= 0 ? arg.slice(equals + 1) : argv[index + 1];
  };
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    const name = arg.includes('=') ? arg.slice(0, arg.indexOf('=')) : arg;
    if (name === '--app-root') result.appRoot = value(arg, index);
    else if (name === '--iterations') result.iterations = Math.max(1, Number(value(arg, index)) || 1);
    else if (name === '--title-delay-ms') result.titleDelayMs = Math.max(0, Number(value(arg, index)) || 0);
    else if (name === '--model-delay-ms') result.modelDelayMs = Math.max(0, Number(value(arg, index)) || 0);
    else if (name === '--queue-delay-ms') result.queueDelayMs = Math.max(0, Number(value(arg, index)) || 0);
    else if (name === '--idle-timeout-ms') result.idleTimeoutMs = Math.max(0, Number(value(arg, index)) || 0);
    else if (name === '--idle-window-ms') result.idleWindowMs = Math.max(0, Number(value(arg, index)) || 0);
    else if (name === '--json') result.json = true;
    else continue;
    if (name !== '--json' && !arg.includes('=')) index++;
  }
  return result;
}

function stats(values) {
  const numbers = values.filter(value => typeof value === 'number' && Number.isFinite(value)).sort((a, b) => a - b);
  if (!numbers.length) return { min: null, p50: null, p95: null, max: null, mean: null };
  const percentile = p => numbers[Math.min(numbers.length - 1, Math.max(0, Math.ceil(p / 100 * numbers.length) - 1))];
  return {
    min: round(numbers[0]), p50: round(percentile(50)), p95: round(percentile(95)),
    max: round(numbers.at(-1)), mean: round(numbers.reduce((sum, value) => sum + value, 0) / numbers.length),
  };
}

function gitInfo(root) {
  try {
    const head = execFileSync('git', ['-C', root, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    const status = execFileSync('git', ['-C', root, 'status', '--porcelain'], { encoding: 'utf8' }).trim();
    return { head, dirty: Boolean(status) };
  } catch {
    return { head: null, dirty: null };
  }
}

const selection = {
  id: 'mock-model',
  provider: { id: 'mock', name: 'Mock', apiType: 'openai-compatible', baseUrl: 'http://127.0.0.1', models: ['mock-model'] },
};

function finishChunk(unified, inputTokens, outputTokens) {
  return {
    type: 'finish',
    finishReason: { unified },
    usage: { inputTokens: { total: inputTokens }, outputTokens: { total: outputTokens, reasoning: 0 } },
  };
}

async function benchmarkSessionTitle(prompt, delayMs) {
  let utilityCalls = 0;
  const utilityModel = new MockLanguageModelV3({
    doGenerate: async () => {
      utilityCalls++;
      await sleep(delayMs);
      return {
        content: [{ type: 'text', text: '辅助模型标题' }],
        finishReason: { unified: 'stop' },
        usage: { inputTokens: { total: 120 }, outputTokens: { total: 12 } },
        warnings: [],
      };
    },
  });
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-eff-title-')));
  const store = new Store(home);
  try {
    const service = new SessionTitleService({
      store,
      models: {
        select: () => selection,
        utility: () => selection,
        connect: () => utilityModel,
      },
      publish: () => {},
    });
    const session = store.createSession({ workspaceId: 'personal', permissionMode: 'standard' });
    const startedAt = performance.now();
    service.schedule(session.id, { prompt });
    await service.waitIdle();
    return {
      utilityCalls, elapsedMs: round(performance.now() - startedAt),
      title: store.session(session.id).title,
    };
  } finally {
    store.close();
    rmSync(home, { recursive: true, force: true });
  }
}

const orchestrationFor = sessionId => {
  const unavailable = async () => { throw new Error('基准不执行编排工具'); };
  return {
    engine: {
      listAgents: unavailable, dispatchTask: unavailable, waitTasks: unavailable,
      getTaskOutput: unavailable, cancelTask: unavailable, readSessionHistory: unavailable,
      unfinishedTaskCount: () => 0,
    },
    context: {
      sessionId, turnId: 'bench-turn', masterHarness: 'creaone-native', depth: 0,
      signal: new AbortController().signal, collaborationMode: 'parallel',
    },
  };
};

async function benchmarkAgentTurn({ prompt, queueDelayMs = 0 }) {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-eff-agent-')));
  const dataDir = join(home, 'data');
  const root = join(home, 'workspace');
  mkdirSync(root, { recursive: true });
  const store = new Store(dataDir);
  store.togglePlugin('office-suite', true);
  store.togglePlugin('coding-essentials', true);
  const workspace = store.createWorkspace({ name: '效率基准', kind: 'coding', rootPath: root });
  const session = store.createSession({ workspaceId: workspace.id, scene: 'office', permissionMode: 'full' });
  let requestIndex = 0;
  const requestMetrics = [];
  const model = new MockLanguageModelV3({
    doStream: async request => {
      const index = requestIndex++;
      const tools = request.tools ?? [];
      const serializedTools = JSON.stringify(tools);
      const requestText = JSON.stringify({ prompt: request.prompt ?? [], tools });
      if (index === 0) {
        requestMetrics.push({
          requestIndex: index,
          toolNames: tools.map(tool => tool.name ?? tool.function?.name).filter(Boolean),
          toolDefinitions: tools.length,
          toolDefinitionChars: serializedTools.length,
          estimatedInputTokens: estimateTokens(requestText),
        });
      }
      await sleep(options.modelDelayMs);
      if (index === 0) {
        return { stream: simulateReadableStream({ chunks: [
          { type: 'tool-call', toolCallId: 'bench-list', toolName: 'list_dir', input: JSON.stringify({ path: '.' }) },
          finishChunk('tool-calls', estimateTokens(requestText), 30),
        ] }) };
      }
      return { stream: simulateReadableStream({ chunks: [
        { type: 'text-start', id: 'answer' },
        { type: 'text-delta', id: 'answer', delta: '已完成' },
        { type: 'text-end', id: 'answer' },
        finishChunk('stop', estimateTokens(requestText), 45),
      ] }) };
    },
  });
  let firstOutputAt;
  let terminal;
  let resolveTerminal;
  const terminalPromise = new Promise(resolveDone => { resolveTerminal = resolveDone; });
  const agent = new AgentLoop(store, new Snapshots(store, dataDir), {
    select: () => selection,
    contextWindow: () => 128_000,
    maxOutputTokens: value => resolveDefaultMaxOutputTokens(value),
    utility: () => selection,
    resolveUtility: () => ({ selection, availability: 'ready', detail: 'ok' }),
    connect: () => model,
  }, (type, data) => {
    if (firstOutputAt === undefined &&
        ((type === 'text_delta' && String(data?.delta ?? '').trim()) || type === 'tool_call' ||
         (type === 'reasoning_delta' && String(data?.delta ?? '').trim()))) {
      firstOutputAt = performance.now();
    }
    if (type === 'turn_completed' || type === 'turn_error') {
      terminal = { type, data };
      resolveTerminal();
    }
  });
  try {
    const sentAt = performance.now();
    await sleep(queueDelayMs);
    const startedAt = performance.now();
    agent.start(session.id, { content: prompt }, {
      startedAt, ...(queueDelayMs ? { queueWaitMs: queueDelayMs } : {}),
      orchestration: orchestrationFor(session.id),
    });
    await terminalPromise;
    if (!terminal || terminal.type !== 'turn_completed') {
      throw new Error('基准轮次未正常完成：' + (terminal?.data?.message ?? '未知错误'));
    }
    const telemetry = terminal.data.stats?.lastTurnTelemetry;
    const events = store.events(session.id);
    const toolResults = events.filter(event => event.type === 'tool_result').length;
    return {
      queueWaitMs: queueDelayMs,
      firstTokenExternalMs: round((firstOutputAt ?? performance.now()) - sentAt),
      totalElapsedExternalMs: round(performance.now() - sentAt),
      modelRequests: requestIndex,
      toolCalls: toolResults,
      toolDefinitions: requestMetrics[0].toolDefinitions,
      toolDefinitionChars: requestMetrics[0].toolDefinitionChars,
      toolNames: requestMetrics[0].toolNames,
      reportedTelemetry: {
        firstTokenLatencyMs: telemetry?.firstTokenLatencyMs ?? null,
        queueWaitMs: telemetry?.queueWaitMs ?? null,
        providerWaitMs: telemetry?.providerWaitMs ?? null,
        setupMs: telemetry?.setupMs ?? null,
        skillMatchMs: telemetry?.skillMatchMs ?? null,
        memoryQueryMs: telemetry?.memoryQueryMs ?? null,
        toolBuildMs: telemetry?.toolBuildMs ?? null,
        contextAssemblyMs: telemetry?.contextAssemblyMs ?? null,
        totalElapsedMs: telemetry?.totalElapsedMs ?? null,
        modelRequests: telemetry?.modelRequests ?? null,
        modelRequestsReported: telemetry?.modelRequestsReported ?? null,
        toolCalls: telemetry?.toolCalls ?? null,
        tokens: telemetry?.tokens ?? null,
      },
      tokens: telemetry?.tokens ?? null,
      estimatedRequestInputTokens: requestMetrics.reduce((sum, item) => sum + item.estimatedInputTokens, 0),
    };
  } finally {
    await agent.close().catch(() => {});
    store.close();
    rmSync(home, { recursive: true, force: true });
  }
}

function parsePsTime(value) {
  const parts = String(value).trim().split(':').map(Number);
  if (parts.some(part => !Number.isFinite(part))) return null;
  return parts.reduce((total, part) => total * 60 + part, 0);
}

function sampleProcess(pid) {
  if (!pid) return null;
  try {
    const output = execFileSync('ps', ['-o', 'rss=,time=', '-p', String(pid)], { encoding: 'utf8' }).trim();
    if (!output) return null;
    const [rss, time] = output.split(/\s+/u);
    return { rssKiB: Number(rss) || 0, cpuSeconds: parsePsTime(time) };
  } catch {
    return null;
  }
}

function cpuPercent(before, after, wallMs) {
  if (!before || !after || wallMs <= 0) return null;
  const deltaUs = (after.user - before.user) + (after.system - before.system);
  return round(Math.max(0, deltaUs) / (wallMs * 1000) * 100);
}

async function benchmarkCodexIdle() {
  const directory = mkdtempSync(join(tmpdir(), 'creaone-eff-codex-'));
  const log = join(directory, 'events.jsonl');
  const children = [];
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
    return send({ id, result: { thread: { id: params.threadId || 'thread-bench' } } });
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
  }, { idleTimeoutMs: options.idleTimeoutMs });
  try {
    await adapter.run({
      sessionId: 'session-bench', executablePath: process.execPath, signal: new AbortController().signal,
      input: { content: '第一轮' }, cwd: process.cwd(),
    }, { bind: () => {}, delivered: () => {}, emit: () => {}, approve: () => true });
    const child = children[0];
    const pid = child?.pid;
    const alive = () => Boolean(child) && child.exitCode === null && child.signalCode === null;
    const rssAfterTurn = sampleProcess(pid)?.rssKiB ?? null;
    const childBefore = sampleProcess(pid);
    const parentBefore = process.cpuUsage();
    const idleStartedAt = performance.now();
    await sleep(options.idleWindowMs);
    const wallMs = performance.now() - idleStartedAt;
    const parentAfter = process.cpuUsage();
    const childAfter = alive() ? sampleProcess(pid) : null;
    return {
      idleTimeoutMs: options.idleTimeoutMs,
      idleWindowMs: options.idleWindowMs,
      childAliveAfterIdle: alive(),
      childRssAfterTurnKiB: rssAfterTurn,
      childRssAfterIdleKiB: childAfter?.rssKiB ?? 0,
      childIdleCpuPercent: childAfter && childBefore && childAfter.cpuSeconds !== null && childBefore.cpuSeconds !== null
        ? round(Math.max(0, childAfter.cpuSeconds - childBefore.cpuSeconds) / (wallMs / 1000) * 100)
        : 0,
      parentIdleCpuPercent: cpuPercent(parentBefore, parentAfter, wallMs),
    };
  } finally {
    await adapter.close();
    rmSync(directory, { recursive: true, force: true });
  }
}

const aggregation = { iterations: options.iterations };
const titleShort = [];
const titleLong = [];
const light = [];
const standard = [];
const queued = [];
const codexIdle = [];
const shortPrompt = '修复登录页按钮遮挡';
const longPrompt = '请基于当前发布的多个模块，分析并验证全局辅助模型路由在迁移后的行为、兼容边界与异常恢复';

for (let index = 0; index < options.iterations; index++) {
  titleShort.push(await benchmarkSessionTitle(shortPrompt, options.titleDelayMs));
  titleLong.push(await benchmarkSessionTitle(longPrompt, options.titleDelayMs));
  light.push(await benchmarkAgentTurn({ prompt: '仅优化排版，不改文字' }));
  standard.push(await benchmarkAgentTurn({ prompt: '给设置页新增一个字段校验并在保存后提示用户' }));
  queued.push(await benchmarkAgentTurn({ prompt: '仅优化排版，不改文字', queueDelayMs: options.queueDelayMs }));
  codexIdle.push(await benchmarkCodexIdle());
}

const summarizeTitles = runs => ({
  utilityCalls: stats(runs.map(run => run.utilityCalls)),
  elapsedMs: stats(runs.map(run => run.elapsedMs)),
  titles: [...new Set(runs.map(run => run.title))],
});

const summarizeTurns = runs => ({
  firstTokenExternalMs: stats(runs.map(run => run.firstTokenExternalMs)),
  totalElapsedExternalMs: stats(runs.map(run => run.totalElapsedExternalMs)),
  modelRequests: stats(runs.map(run => run.modelRequests)),
  toolCalls: stats(runs.map(run => run.toolCalls)),
  toolDefinitions: stats(runs.map(run => run.toolDefinitions)),
  toolDefinitionChars: stats(runs.map(run => run.toolDefinitionChars)),
  hasSpawnSubagent: runs.some(run => run.toolNames.includes('spawn_subagent')),
  hasOrchestratorDispatchTask: runs.some(run => run.toolNames.includes('orchestrator_dispatch_task')),
  estimatedRequestInputTokens: stats(runs.map(run => run.estimatedRequestInputTokens)),
  reportedTelemetry: runs[0].reportedTelemetry,
  reportedFirstTokenLatencyMs: stats(runs.map(run => run.reportedTelemetry.firstTokenLatencyMs)),
  reportedQueueWaitMs: stats(runs.map(run => run.reportedTelemetry.queueWaitMs)),
});

const result = {
  generatedAt: new Date().toISOString(),
  appRoot: targetRoot,
  git: gitInfo(targetRoot),
  host: {
    platform: process.platform, arch: process.arch, node: process.version,
    kernel: process.platform === 'darwin' ? 'macOS' : process.platform,
  },
  options,
  sessionTitle: {
    short: summarizeTitles(titleShort),
    long: summarizeTitles(titleLong),
  },
  agentLoop: {
    light: summarizeTurns(light),
    standard: summarizeTurns(standard),
  },
  queue: {
    queueDelayMs: options.queueDelayMs,
    firstTokenExternalMs: stats(queued.map(run => run.firstTokenExternalMs)),
    reportedFirstTokenLatencyMs: stats(queued.map(run => run.reportedTelemetry.firstTokenLatencyMs)),
    reportedQueueWaitMs: stats(queued.map(run => run.reportedTelemetry.queueWaitMs)),
    totalElapsedExternalMs: stats(queued.map(run => run.totalElapsedExternalMs)),
  },
  codexIdle: {
    childAliveAfterIdle: codexIdle.map(run => run.childAliveAfterIdle),
    childRssAfterTurnKiB: stats(codexIdle.map(run => run.childRssAfterTurnKiB)),
    childRssAfterIdleKiB: stats(codexIdle.map(run => run.childRssAfterIdleKiB)),
    childIdleCpuPercent: stats(codexIdle.map(run => run.childIdleCpuPercent)),
    parentIdleCpuPercent: stats(codexIdle.map(run => run.parentIdleCpuPercent)),
    idleTimeoutMs: options.idleTimeoutMs,
    idleWindowMs: options.idleWindowMs,
  },
  runs: { titleShort, titleLong, light, standard, queued, codexIdle },
  aggregation,
};

if (options.json) console.log(JSON.stringify(result, null, 2));
else {
  const line = (label, value) => process.stdout.write(`${label}: ${JSON.stringify(value)}\n`);
  line('appRoot', result.appRoot);
  line('git', result.git);
  line('sessionTitle.short', result.sessionTitle.short);
  line('sessionTitle.long', result.sessionTitle.long);
  line('agentLoop.light', result.agentLoop.light);
  line('agentLoop.standard', result.agentLoop.standard);
  line('queue', result.queue);
  line('codexIdle', result.codexIdle);
}
