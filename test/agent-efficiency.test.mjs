import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { EventEmitter, once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { MockLanguageModelV3, simulateReadableStream } from 'ai/test';
import { AgentLoop } from '../src/runtime/agent-loop.ts';
import { classifyTaskProfile, detectOfficeIntent } from '../src/runtime/execution-policy.ts';
import { resolveDefaultMaxOutputTokens } from '../src/runtime/models.ts';
import { cacheableStaticFileReadTools, classifyToolOutcome, isTempScriptInvocation, TurnProgressGuard, TurnReadCache } from '../src/runtime/progress-guard.ts';
import { extractReasoningTokens, TurnDiagnosticsMeter } from '../src/runtime/telemetry.ts';
import { Store } from '../src/storage/db.ts';
import { Snapshots } from '../src/storage/snapshots.ts';
import { removePathWhenReleased } from '../src/platform/process.ts';
import { buildSyntheticDocx } from './fixtures/office-fixture.mjs';

test('自适应任务策略正确划分轻/标/复三档与办公 5 类子意图', () => {
  assert.equal(detectOfficeIntent('仅优化排版，原文和图片内容不变', ['report.docx']), 'format_only');
  assert.equal(detectOfficeIntent('请帮我给这份报告润色去 AI 味', ['report.docx']), 'polish');
  assert.equal(detectOfficeIntent('分析这个表格的季度汇总与趋势', ['data.xlsx']), 'data_analysis');
  assert.equal(detectOfficeIntent('基于已有模板制作季度汇报 PPT'), 'template');
  assert.equal(detectOfficeIntent('新建一份项目总结报告 Word 文档'), 'create');

  const light = classifyTaskProfile({ scene: 'office', userText: '仅优化这份 Word 文档排版，不改文字', attachmentNames: ['a.docx'] });
  assert.equal(light.tier, 'light');
  assert.equal(light.officeIntent, 'format_only');
  assert.equal(light.preferDirectExecution, true);
  assert.equal(light.discourageMultiAgent, true);

  const standard = classifyTaskProfile({ scene: 'coding', userText: '给设置页新增一个字段校验并在保存后提示用户' });
  assert.equal(standard.tier, 'standard');

  const complex = classifyTaskProfile({ scene: 'coding', userText: '重构整个跨平台并发调度与数据库写入架构并完成全量迁移与性能压测' });
  assert.equal(complex.tier, 'complex');
  assert.equal(complex.preferDirectExecution, false);
});

test('结果分类与无进展守卫：重复不可恢复失败立即停止，临时脚本反复失败收敛', () => {
  assert.equal(classifyToolOutcome({ toolName: 'read_file', input: {}, ok: false, code: 40301, summary: '用户拒绝了该操作' }).category, 'permission_denied');
  assert.equal(classifyToolOutcome({ toolName: 'office_format_docx', input: {}, ok: false, code: 40001, summary: '参数格式无效' }).category, 'param_error');
  assert.equal(classifyToolOutcome({ toolName: 'run_shell', input: { command: 'python a.py' }, ok: false, summary: '命令执行超时', timedOut: true }).category, 'uncertain_write');
  assert.equal(isTempScriptInvocation('run_shell', { command: 'python3 -c "print(1)"' }), true);
  assert.equal(isTempScriptInvocation('write_file', { path: 'tmp_fix.py', content: '' }), true);
  assert.equal(isTempScriptInvocation('office_format_docx', { sourcePath: 'a.docx', outputPath: 'b.docx' }), false);

  const guard = new TurnProgressGuard();
  const deny1 = guard.record({ toolName: 'office_format_docx', input: { outputPath: 'out.docx' }, ok: false, code: 40301, summary: '用户拒绝' });
  assert.equal(deny1.action, 'continue');
  const deny2 = guard.record({ toolName: 'office_format_docx', input: { outputPath: 'out.docx' }, ok: false, code: 40301, summary: '用户拒绝' });
  assert.equal(deny2.action, 'stop');

  const scriptGuard = new TurnProgressGuard();
  assert.equal(scriptGuard.record({ toolName: 'run_shell', input: { command: 'python3 -c "bad1"' }, ok: false, summary: 'SyntaxError', scene: 'office' }).action, 'continue');
  const n = scriptGuard.record({ toolName: 'run_shell', input: { command: 'python3 -c "bad2"' }, ok: false, summary: 'ImportError', scene: 'office' });
  assert.equal(n.action, 'nudge');
  assert.match(n.reason, /office_/u);
  const s = scriptGuard.record({ toolName: 'write_file', input: { path: 'try3.py' }, ok: false, summary: 'Failed', scene: 'office' });
  assert.equal(s.action, 'stop');
});

test('不确定写操作拦截盲目重试，只读检查后解除拦截', () => {
  const guard = new TurnProgressGuard();
  const uncertain = guard.record({
    toolName: 'office_format_docx', input: { outputPath: 'out.docx' }, ok: false,
    summary: '写入超时，结果未知', uncertainWrite: true,
  });
  assert.equal(uncertain.action, 'nudge');
  const blocked = guard.checkBeforeExecute('office_format_docx', { outputPath: 'out.docx' });
  assert.ok(blocked && /结果不确定/u.test(blocked));

  // 先执行只读检查，确认真实状态后才允许再次写入
  guard.record({ toolName: 'office_inspect_docx', input: { path: 'out.docx' }, ok: true, summary: '操作完成' });
  assert.equal(guard.checkBeforeExecute('office_format_docx', { outputPath: 'out.docx' }), undefined);
});

test('同轮只读缓存复用未变化的大结果，文件改动或写操作后立即失效', t => {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-read-cache-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'doc.txt');
  writeFileSync(file, 'A'.repeat(3_000));

  const cache = new TurnReadCache(1_000);
  assert.equal(cache.lookup('read_file', { path: 'doc.txt' }, file).hit, false);
  cache.store('read_file', { path: 'doc.txt' }, 'A'.repeat(3_000), '读取完成', file);
  const hit = cache.lookup('read_file', { path: 'doc.txt' }, file);
  assert.equal(hit.hit, true);
  assert.match(hit.message, /已复用本轮只读结果/u);

  cache.invalidate(file);
  assert.equal(cache.lookup('read_file', { path: 'doc.txt' }, file).hit, false);
});

test('TurnDiagnosticsMeter 按互斥墙钟阶段计量并行操作和人工等待', () => {
  assert.equal(extractReasoningTokens({ outputTokenDetails: {} }, undefined), undefined);
  assert.equal(extractReasoningTokens({ outputTokenDetails: { reasoningTokens: 42 } }, undefined), 42);

  const meter = new TurnDiagnosticsMeter('light', 'format_only', 1_000);
  meter.begin('setupMs', 1000)(1050);
  const model = meter.beginModelRequest(false, 1050);
  const first = meter.beginTool('desktop_act', false, 1200);
  const parallel = meter.beginTool('desktop_read', false, 1210);
  meter.begin('approvalWaitMs', 1220)(1520);
  parallel.finish(true, 1540);
  first.finish(true, 1620);
  meter.beginTool('desktop_wait', false, 1620).finish(true, 1700);
  model(1800);
  meter.beginModelRequest(true, 1800)(2000);
  meter.recordStepTokens({ inputTokens: 800, cachedInputTokens: 500, outputTokens: 200 });
  const summary = meter.snapshot({
    now: 2_000,
    progressInterventions: 0,
    lastContextTokens: 1_000,
    model: { ttftMs: 250, decodeMs: 400 },
    firstOutputAt: 1_500,
  });
  assert.equal(summary.taskTier, 'light');
  assert.equal(summary.officeIntent, 'format_only');
  assert.equal(summary.queueWaitMs, 0);
  assert.equal(summary.firstTokenLatencyMs, 500);
  assert.equal(summary.totalElapsedMs, 1_000);
  assert.equal(summary.setupMs, 50);
  assert.equal(summary.approvalWaitMs, 300);
  assert.equal(summary.toolDurationMs, 120);
  assert.equal(summary.modelRequestMs, 250);
  assert.equal(summary.retryMs, 200);
  assert.equal(summary.unclassifiedMs, 0);
  assert.equal(summary.setupMs + summary.modelRequestMs + summary.retryMs + summary.toolDurationMs +
    summary.approvalWaitMs + summary.validationMs + summary.unclassifiedMs, summary.totalElapsedMs);
  assert.equal(summary.validationMs, 80);
  assert.equal(summary.modelRequests, 2);
  assert.equal(summary.toolCalls, 3);
  assert.equal(summary.toolFailures, 0);
  assert.equal(summary.retries, 1);
  assert.equal(summary.tokens.reasoningTokens, null);
  assert.equal(summary.tokens.cachedInputTokens, 500);
  assert.equal(summary.tokens.lastContextTokens, 1_000);
});

test('TurnDiagnosticsMeter 保留排队与准备分项且验证耗时不会再次计入工具', () => {
  const meter = new TurnDiagnosticsMeter('light', 'format_only', 1_000);
  meter.recordQueueWait(200);
  meter.recordProviderWait(70);
  meter.recordSetup(50);
  meter.recordSkillMatch(12);
  meter.recordMemoryQuery(18);
  meter.recordToolBuild(22);
  meter.recordContextAssembly(40);
  meter.recordModelRequest();
  meter.recordTool(120, true, false);
  meter.recordTool(80, true, true);
  meter.recordApprovalWait(300);
  meter.recordRetry();
  meter.recordStepTokens({ inputTokens: 800, cachedInputTokens: 500, outputTokens: 200 });
  const summary = meter.snapshot({
    now: 2_000,
    progressInterventions: 0,
    lastContextTokens: 1_000,
    model: { ttftMs: 250, decodeMs: 400 },
    firstOutputAt: 1_500,
  });
  assert.equal(summary.queueWaitMs, 200);
  assert.equal(summary.providerWaitMs, 70);
  assert.equal(summary.firstTokenLatencyMs, 700);
  assert.equal(summary.totalElapsedMs, 1_200);
  assert.equal(summary.setupMs, 50);
  assert.equal(summary.skillMatchMs, 12);
  assert.equal(summary.memoryQueryMs, 18);
  assert.equal(summary.toolBuildMs, 22);
  assert.equal(summary.contextAssemblyMs, 40);
  assert.equal(summary.approvalWaitMs, 300);
  assert.equal(summary.toolDurationMs, 120);
  assert.equal(summary.validationMs, 80);
  assert.equal(summary.unclassifiedMs, 380);
  assert.equal((summary.queueWaitMs ?? 0) + summary.providerWaitMs + summary.setupMs + summary.approvalWaitMs +
    summary.toolDurationMs + summary.validationMs + summary.unclassifiedMs, summary.totalElapsedMs);
  assert.equal(summary.modelRequests, 1);
  assert.equal(summary.modelRequestsReported, true);
  assert.equal(summary.toolCalls, 2);
  assert.equal(summary.toolFailures, 0);
  assert.equal(summary.retries, 1);
});

test('轻量任务不暴露会启动额外 Agent 的工具，标准任务保留既有编排能力', { timeout: 15_000 }, async t => {
  const exposedTools = [];
  const model = new MockLanguageModelV3({
    doStream: async options => {
      exposedTools.push((options.tools ?? []).map(tool => tool.name ?? tool.function?.name).filter(Boolean));
      return { stream: simulateReadableStream({ chunks: [
        { type: 'text-start', id: 'light' }, { type: 'text-delta', id: 'light', delta: '完成' },
        { type: 'text-end', id: 'light' }, finishChunk('stop'),
      ] }) };
    },
  });
  const { agent, store, session, emitter } = setupAgent(t, model, 'full', 'office');
  const unavailable = async () => { throw new Error('本用例不执行派单工具'); };
  const orchestration = turnId => ({
    engine: {
      listAgents: unavailable, dispatchTask: unavailable, waitTasks: unavailable,
      getTaskOutput: unavailable, cancelTask: unavailable, readSessionHistory: unavailable,
      unfinishedTaskCount: () => 0,
    },
    context: {
      sessionId: session.id, turnId, masterHarness: 'creaone-native', depth: 0,
      signal: new AbortController().signal, collaborationMode: 'parallel',
    },
  });

  const first = once(emitter, 'terminal', { signal: AbortSignal.timeout(10_000) });
  agent.start(session.id, { content: '仅优化排版，不改文字' }, { orchestration: orchestration('light') });
  assert.equal((await first)[0].type, 'turn_completed');

  const standardSession = store.createSession({
    workspaceId: session.workspaceId, scene: 'office', permissionMode: 'full',
  });
  const second = once(emitter, 'terminal', { signal: AbortSignal.timeout(10_000) });
  agent.start(standardSession.id, { content: '给设置页新增一个字段校验并在保存后提示用户' },
    { orchestration: orchestration('standard') });
  assert.equal((await second)[0].type, 'turn_completed');

  assert.ok(!exposedTools[0].includes('spawn_subagent'));
  assert.ok(!exposedTools[0].includes('orchestrator_dispatch_task'));
  assert.ok(exposedTools[0].includes('read_session_history'));
  assert.ok(exposedTools[1].includes('spawn_subagent'));
  assert.ok(exposedTools[1].includes('orchestrator_dispatch_task'));
});

function toolCallChunk(toolCallId, toolName, input = {}) {
  return { type: 'tool-call', toolCallId, toolName, input: JSON.stringify(input) };
}

function finishChunk(unified, inputTokens = 400, outputTokens = 80) {
  return {
    type: 'finish',
    finishReason: { unified },
    usage: { inputTokens: { total: inputTokens }, outputTokens: { total: outputTokens, reasoning: 0 } },
  };
}

async function waitForPromiseWithTimeout(promise, milliseconds, message) {
  let timer;
  try {
    await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), milliseconds);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function setupAgent(t, model, permissionMode = 'full', scene = 'office', removeTurnTempDir) {
  const temp = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-eff-e2e-')));
  const dataDir = join(temp, 'data');
  const root = join(temp, 'workspace');
  mkdirSync(root, { recursive: true });
  const store = new Store(dataDir);
  store.togglePlugin('office-suite', true);
  store.togglePlugin('coding-essentials', true);
  const ws = store.createWorkspace({ name: '效率端到端', kind: 'coding', rootPath: root });
  const session = store.createSession({ workspaceId: ws.id, scene, permissionMode });
  const events = [];
  const emitter = new EventEmitter();
  const selection = {
    id: 'mock-model',
    provider: { id: 'mock', name: 'Mock', apiType: 'openai-compatible', baseUrl: 'http://127.0.0.1', models: ['mock-model'] },
  };
  const agent = new AgentLoop(store, new Snapshots(store, dataDir), {
    select: () => selection,
    contextWindow: () => 128_000,
    maxOutputTokens: sel => resolveDefaultMaxOutputTokens(sel),
    utility: () => selection,
    resolveUtility: () => ({ selection, availability: 'ready', detail: 'ok' }),
    connect: () => model,
  }, (type, data) => {
    events.push({ type, data });
    emitter.emit(type, data);
    if (type === 'turn_completed' || type === 'turn_error') emitter.emit('terminal', { type, data });
  }, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, removeTurnTempDir);
  t.after(async () => {
    for (const { type, data } of events.slice()) {
      if (type === 'approval_required' && !events.some(ev =>
        ev.type === 'approval_resolved' && ev.data.approvalId === data.approvalId)) {
        agent.gate.resolve(data.approvalId, 'reject');
      }
    }
    await agent.close();
    store.close();
    rmSync(temp, { recursive: true, force: true });
  });
  return { agent, store, session, root, events, emitter };
}

test('端到端 AgentLoop：临时脚本连续失败 3 次自动触发收敛且推理 Token 保持 null', { timeout: 15_000 }, async t => {
  const model = new MockLanguageModelV3({
    doStream: [
      { stream: simulateReadableStream({ chunks: [toolCallChunk('s1', 'run_shell', { command: 'node -e "process.exit(11)"' }), finishChunk('tool-calls')] }) },
      { stream: simulateReadableStream({ chunks: [toolCallChunk('s2', 'run_shell', { command: 'node -e "process.exit(12)"' }), finishChunk('tool-calls')] }) },
      { stream: simulateReadableStream({ chunks: [toolCallChunk('s3', 'run_shell', { command: 'node -e "process.exit(13)"' }), finishChunk('tool-calls')] }) },
      { stream: simulateReadableStream({ chunks: [
        { type: 'text-start', id: 'ans' },
        { type: 'text-delta', id: 'ans', delta: '检测到临时脚本连续失败，已停止重试。' },
        { type: 'text-end', id: 'ans' },
        finishChunk('stop'),
      ] }) },
    ],
  });
  const { agent, session, events, emitter } = setupAgent(t, model, 'full', 'office');
  const done = once(emitter, 'terminal', { signal: AbortSignal.timeout(10_000) });
  agent.start(session.id, { content: '仅优化这份 Word 文档排版' });
  const [terminal] = await done;
  assert.equal(terminal.type, 'turn_completed');
  assert.deepEqual(
    events.filter(event => event.type === 'tool_result').map(event => [
      event.data.callId,
      event.data.ok,
      event.data.output?.exitCode,
      event.data.output?.timedOut,
    ]),
    [['s1', false, 11, false], ['s2', false, 12, false], ['s3', false, 13, false]],
  );
  assert.equal(terminal.data.stats.lastTurnTelemetry.toolFailures, 3);
  assert.ok(terminal.data.stats.lastTurnTelemetry.progressInterventions >= 2);
  assert.equal(terminal.data.stats.lastTurnTelemetry.tokens.reasoningTokens, null);
  assert.equal(model.doStreamCalls.length, 4);
});

test('端到端 AgentLoop：office_format_docx 触发 L2 审批、保留原件并生成快照；只读模式移除写工具', { timeout: 15_000 }, async t => {
  const origBytes = await buildSyntheticDocx({ scale: 'normal' });
  const sourceName = '测试原件.docx';
  const outName = '测试原件-排版版.docx';
  const model = new MockLanguageModelV3({
    doStream: [
      { stream: simulateReadableStream({ chunks: [
        toolCallChunk('fmt-1', 'office_format_docx', {
          sourcePath: sourceName,
          outputPath: outName,
          plan: { body: { lineSpacing: 1.3 }, images: { fitToContentWidth: true, center: true } },
          renderPreview: false,
        }),
        finishChunk('tool-calls'),
      ] }) },
      { stream: simulateReadableStream({ chunks: [
        { type: 'text-start', id: 'ans' },
        { type: 'text-delta', id: 'ans', delta: '排版完成。' },
        { type: 'text-end', id: 'ans' },
        finishChunk('stop'),
      ] }) },
      // 第二轮：read_only 模式下尝试调用 office_format_docx 应被视为不可用工具。
      { stream: simulateReadableStream({ chunks: [
        toolCallChunk('ro-1', 'office_format_docx', {
          sourcePath: sourceName,
          outputPath: '只读不应生成.docx',
          plan: { body: { lineSpacing: 1.3 } },
        }),
        finishChunk('tool-calls'),
      ] }) },
      { stream: simulateReadableStream({ chunks: [
        { type: 'text-start', id: 'ans2' },
        { type: 'text-delta', id: 'ans2', delta: '只读模式已拦截写工具。' },
        { type: 'text-end', id: 'ans2' },
        finishChunk('stop'),
      ] }) },
    ],
  });
  const { agent, session, root, events, emitter } = setupAgent(t, model, 'standard', 'office');
  writeFileSync(join(root, sourceName), origBytes);

  let approvedEvent;
  emitter.on('approval_required', data => {
    approvedEvent = data;
    assert.equal(data.toolName, 'office_format_docx');
    assert.equal(data.riskLevel, 'L2');
    assert.equal(existsSync(join(root, outName)), false, '审批前不得写入输出文件');
    agent.gate.resolve(data.approvalId, 'allow_once');
  });

  const firstDone = once(emitter, 'terminal', { signal: AbortSignal.timeout(10_000) });
  agent.start(session.id, { content: '仅优化排版，另存新文件' });
  const [t1] = await firstDone;
  assert.equal(t1.type, 'turn_completed');
  assert.ok(approvedEvent, 'standard 模式下必须触发 L2 审批');
  assert.ok(existsSync(join(root, outName)));
  assert.deepEqual(readFileSync(join(root, sourceName)), origBytes, '原文件必须保持不变');
  assert.ok(events.some(ev => ev.type === 'snapshot_created' && ev.data.snapshot.filePath === outName));
  await agent.waitForTurn(session.id);

  const roDone = once(emitter, 'terminal', { signal: AbortSignal.timeout(10_000) });
  agent.start(session.id, { content: '尝试在只读模式下改文档' }, { permissionCap: 'read_only' });
  const [t2] = await roDone;
  assert.equal(t2.type, 'turn_completed');
  assert.equal(existsSync(join(root, '只读不应生成.docx')), false, '只读保护不得写入文件');
  const roCall = model.doStreamCalls.at(-2);
  assert.equal(roCall.tools?.some(tool => tool.name === 'office_format_docx') ?? false, false);
});

test('P1-1 动态观察工具绝不命中 TurnReadCache；静态文件修改后立即失效', t => {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-cache-whitelist-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'static.txt');
  writeFileSync(file, 'S'.repeat(3_000));

  for (const dynamicTool of ['desktop_observe', 'desktop_read', 'browser_observe', 'browser_read', 'list_dir', 'search_text', 'office_verify_docx']) {
    assert.equal(cacheableStaticFileReadTools.has(dynamicTool), false, `${dynamicTool} 不得加入静态缓存白名单`);
  }

  const cache = new TurnReadCache(1_000);
  const bigPayload = { state: 'window-v1', text: 'X'.repeat(5_000) };
  for (const dynamicTool of ['desktop_observe', 'browser_observe', 'desktop_read']) {
    cache.store(dynamicTool, { windowBindingId: 'win-1' }, bigPayload, '观察成功', file);
    assert.equal(cache.lookup(dynamicTool, { windowBindingId: 'win-1' }, file).hit, false, `${dynamicTool} 不得返回旧缓存`);
  }

  // 静态文件白名单且无路径时同样不缓存
  cache.store('read_file', { path: 'static.txt' }, bigPayload, '读取成功', undefined);
  assert.equal(cache.lookup('read_file', { path: 'static.txt' }, undefined).hit, false);

  // 真实静态文件未变时命中缓存；修改文件后 mtime/size 变化必须立即失效
  cache.store('read_file', { path: 'static.txt' }, bigPayload, '读取成功', file);
  assert.equal(cache.lookup('read_file', { path: 'static.txt' }, file).hit, true);
  writeFileSync(file, 'M'.repeat(3_500));
  assert.equal(cache.lookup('read_file', { path: 'static.txt' }, file).hit, false);
});

test('P1-2 连续读取同一文件不同分页或观察到新内容绝不被误判无进展', () => {
  const guard = new TurnProgressGuard();
  for (let page = 0; page < 20; page++) {
    const startLine = page * 100 + 1;
    const endLine = startLine + 99;
    const res = guard.record({
      toolName: 'read_file',
      input: { path: 'large.log', startLine, endLine },
      ok: true,
      summary: '操作完成',
      output: `page-${page}-content`,
    });
    assert.equal(res.action, 'continue', `第 ${page + 1} 页读取不应被误停`);
  }

  // 相同参数的实时观察只要返回新内容，同样视为有效进展
  for (let i = 0; i < 15; i++) {
    const res = guard.record({
      toolName: 'desktop_observe',
      input: { windowBindingId: 'win-1' },
      ok: true,
      summary: '操作完成',
      output: { observationId: `obs-${i}`, elements: [`btn-${i}`] },
    });
    assert.equal(res.action, 'continue', `第 ${i + 1} 次新观察不应被误停`);
  }

  // 仅当同一完整参数 + 同一写版本 + 完全相同的输出反复出现 >= 12 次才触发停止
  let stopped = false;
  for (let i = 0; i < 13; i++) {
    const res = guard.record({
      toolName: 'read_file',
      input: { path: 'same.txt', startLine: 1, endLine: 20 },
      ok: true,
      summary: '操作完成',
      output: 'identical-body',
    });
    if (res.action === 'stop') stopped = true;
  }
  assert.equal(stopped, true);
});

test('P2-2 审批等待与工具执行耗时拆分；中断与失败轮次均保存 lastTurnTelemetry', { timeout: 15_000 }, async t => {
  const origBytes = await buildSyntheticDocx({ scale: 'normal' });
  const sourceName = 'timing.docx';
  const outName = 'timing-out.docx';
  const model = new MockLanguageModelV3({
    doStream: [
      { stream: simulateReadableStream({ chunks: [
        toolCallChunk('t-fmt', 'office_format_docx', {
          sourcePath: sourceName, outputPath: outName,
          plan: { body: { lineSpacing: 1.25 } }, renderPreview: false,
        }),
        finishChunk('tool-calls'),
      ] }) },
      { stream: simulateReadableStream({ chunks: [
        { type: 'text-start', id: 'a1' }, { type: 'text-delta', id: 'a1', delta: '完成' },
        { type: 'text-end', id: 'a1' }, finishChunk('stop'),
      ] }) },
      // 第二轮：模拟上游模型直接报错（turn_error）
      { stream: simulateReadableStream({ chunks: [{ type: 'error', error: { statusCode: 500, message: 'boom' } }] }) },
    ],
  });
  const { agent, store, session, root, emitter } = setupAgent(t, model, 'standard', 'office');
  writeFileSync(join(root, sourceName), origBytes);

  emitter.on('approval_required', data => {
    setTimeout(() => agent.gate.resolve(data.approvalId, 'allow_once'), 100);
  });

  const done1 = once(emitter, 'terminal', { signal: AbortSignal.timeout(10_000) });
  agent.start(session.id, { content: '仅优化排版' });
  const [t1] = await done1;
  assert.equal(t1.type, 'turn_completed');
  const tel1 = t1.data.stats.lastTurnTelemetry;
  assert.ok(tel1.approvalWaitMs >= 70, `审批等待应被独立记录（实际 ${tel1.approvalWaitMs}ms）`);
  assert.ok(tel1.toolDurationMs < tel1.totalElapsedMs, '工具纯耗时不应包含审批等待');
  await agent.waitForTurn(session.id);

  // 触发 turn_error
  const done2 = once(emitter, 'terminal', { signal: AbortSignal.timeout(10_000) });
  agent.start(session.id, { content: '触发模型异常' });
  const [t2] = await done2;
  assert.equal(t2.type, 'turn_error');
  const savedAfterError = store.session(session.id).stats.lastTurnTelemetry;
  assert.ok(savedAfterError, 'turn_error 轮次也必须持久化 lastTurnTelemetry');
  assert.ok(savedAfterError.modelRequests >= 1);
});

test('P2-3 run_shell 使用任务隔离临时目录并在轮次结束后自动清理', { timeout: 15_000 }, async t => {
  const cmd = process.platform === 'win32'
    ? 'Write-Output $env:TMP'
    : 'printf "%s" "$TMPDIR" && echo "ok" > "$TMPDIR/scratch.tmp"';
  const model = new MockLanguageModelV3({
    doStream: [
      { stream: simulateReadableStream({ chunks: [toolCallChunk('sh-tmp', 'run_shell', { command: cmd }), finishChunk('tool-calls')] }) },
      { stream: simulateReadableStream({ chunks: [
        { type: 'text-start', id: 'a' }, { type: 'text-delta', id: 'a', delta: '完成' },
        { type: 'text-end', id: 'a' }, finishChunk('stop'),
      ] }) },
    ],
  });
  const { agent, session, events, emitter } = setupAgent(t, model, 'full', 'coding');
  const done = once(emitter, 'terminal', { signal: AbortSignal.timeout(10_000) });
  agent.start(session.id, { content: '检查临时目录' });
  const [terminal] = await done;
  assert.equal(terminal.type, 'turn_completed');
  await agent.waitForTurn(session.id);
  await agent.waitForTurnTempDirectoryCleanups();
  const shRes = events.find(ev => ev.type === 'tool_result' && ev.data.callId === 'sh-tmp');
  const reportedDir = String(shRes?.data?.output?.stdout ?? '').trim();
  assert.match(reportedDir, /creaone-turn-/u, `TMPDIR 应指向任务隔离目录，实际：${reportedDir}`);
  assert.equal(existsSync(reportedDir), false, '轮次结束后隔离临时目录必须被自动清理');
});

test('轮次终态不等待临时目录清理，下一轮可立即开始且关闭时仍等待清理完成', { timeout: 15_000 }, async t => {
  const cleanupStarted = Promise.withResolvers();
  const releaseCleanup = Promise.withResolvers();
  t.after(() => releaseCleanup.resolve());
  const cleanedDirs = [];
  const model = new MockLanguageModelV3({
    doStream: [
      { stream: simulateReadableStream({ chunks: [
        toolCallChunk('cleanup-1', 'run_shell', { command: 'echo cleanup-ok' }),
        finishChunk('tool-calls'),
      ] }) },
      { stream: simulateReadableStream({ chunks: [
        { type: 'text-start', id: 'a1' }, { type: 'text-delta', id: 'a1', delta: '第一轮完成' },
        { type: 'text-end', id: 'a1' }, finishChunk('stop'),
      ] }) },
      { stream: simulateReadableStream({ chunks: [
        { type: 'text-start', id: 'a2' }, { type: 'text-delta', id: 'a2', delta: '第二轮完成' },
        { type: 'text-end', id: 'a2' }, finishChunk('stop'),
      ] }) },
    ],
  });
  const { agent, store, session, emitter } = setupAgent(t, model, 'full', 'coding', async path => {
    cleanedDirs.push(path);
    cleanupStarted.resolve(path);
    await releaseCleanup.promise;
    await removePathWhenReleased(path);
  });
  store.updateSession(session.id, { title: '固定标题' });

  const firstDone = once(emitter, 'terminal', { signal: AbortSignal.timeout(10_000) });
  agent.start(session.id, { content: '检查临时目录' });
  const [first] = await firstDone;
  assert.equal(first.type, 'turn_completed');
  await cleanupStarted.promise;
  await waitForPromiseWithTimeout(agent.waitForTurn(session.id), 1_000, '临时目录清理不得阻塞轮次完成');
  assert.equal(agent.isActive(session.id), false);
  assert.equal(cleanedDirs.length, 1);
  assert.equal(existsSync(cleanedDirs[0]), true, '测试场景应保持后台清理尚未完成');

  const secondDone = once(emitter, 'terminal', { signal: AbortSignal.timeout(10_000) });
  agent.start(session.id, { content: '立即开始下一轮' });
  const [second] = await secondDone;
  assert.equal(second.type, 'turn_completed');
  await waitForPromiseWithTimeout(agent.waitForTurn(session.id), 1_000, '下一轮终态不得被旧清理阻塞');

  let closed = false;
  const closing = agent.close().then(() => {
    closed = true;
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(closed, false, '关闭必须等待后台临时目录清理完成');
  releaseCleanup.resolve();
  await waitForPromiseWithTimeout(closing, 5_000, '临时目录清理释放后关闭应及时完成');
  assert.equal(closed, true);
  assert.equal(existsSync(cleanedDirs[0]), false);
});

test('TurnProgressGuard：忽略易变观察元字段识别无进展空转，且拒权后第 1 次立即收敛', () => {
  const guard = new TurnProgressGuard();
  const baseInput = { windowBindingId: 'wb-1' };
  const obs = (id, rev, ts) => ({
    toolName: 'desktop_observe',
    input: baseInput,
    ok: true,
    summary: '操作完成',
    output: {
      windowBindingId: 'wb-1',
      observationId: id,
      revision: rev,
      capturedAt: ts,
      elements: [{ elementId: 'e1', role: 'button', name: '确定', actions: ['click'], enabled: true }],
    },
  });
  assert.equal(guard.record(obs('obs-1', 1, '2026-12-28T06:00:01Z')).action, 'continue');
  assert.equal(guard.record(obs('obs-2', 2, '2026-12-28T06:00:02Z')).action, 'continue');
  const third = guard.record(obs('obs-3', 3, '2026-12-28T06:00:03Z'));
  assert.equal(third.action, 'nudge');
  const fourth = guard.record(obs('obs-4', 4, '2026-12-28T06:00:04Z'));
  assert.equal(fourth.action, 'stop');

  const deniedGuard = new TurnProgressGuard();
  const denied = deniedGuard.record({
    toolName: 'desktop_act',
    input: { windowBindingId: 'wb-1', action: { actionId: 'a1', kind: 'click', elementId: 'e1' } },
    ok: false,
    summary: '动作未发出：approval_denied',
    failureReason: 'approval_denied',
  });
  assert.equal(denied.action, 'stop');
});
