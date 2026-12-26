/**
 * 脱敏合成 DOCX 排版性能对照基准脚本（本地确定性仿真）。
 * 注意：本脚本使用本地 MockLanguageModelV3 驱动真实 AgentLoop 与真实 Office 工具链，
 * 用于对比优化前“多步低效重建/Shell 路径”与优化后“3 步专用保真工具路径”的真实工具耗时、
 * 调用次数、失败数、内容保真度与 Token 统计口径。
 * 它不能替代外部真实大模型（如 DeepSeek-Flash）或 Windows 实机 Word 渲染测量。
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MockLanguageModelV3, simulateReadableStream } from 'ai/test';
import { EventEmitter, once } from 'node:events';
import { AgentLoop } from '../src/runtime/agent-loop.ts';
import { resolveDefaultMaxOutputTokens } from '../src/runtime/models.ts';
import { Store } from '../src/storage/db.ts';
import { Snapshots } from '../src/storage/snapshots.ts';
import { verifyDocxBytes } from '../src/tools/docx-editor.ts';
import { buildSyntheticDocx } from '../test/fixtures/office-fixture.mjs';

function toolCall(toolCallId, toolName, input = {}) {
  return { type: 'tool-call', toolCallId, toolName, input: JSON.stringify(input) };
}

function finish(unified, inTok = 800, outTok = 120) {
  return {
    type: 'finish',
    finishReason: { unified },
    usage: { inputTokens: { total: inTok }, outputTokens: { total: outTok } },
  };
}

function createHarness(dir, model, workspaceRoot) {
  const store = new Store(dir);
  store.togglePlugin('office-suite', true);
  store.togglePlugin('coding-essentials', true);
  const ws = store.createWorkspace({ name: '基准工作区', kind: 'coding', rootPath: workspaceRoot });
  const session = store.createSession({ workspaceId: ws.id, scene: 'office', permissionMode: 'full' });
  const emitter = new EventEmitter();
  const events = [];
  const selection = {
    id: 'bench-mock-model',
    provider: { id: 'mock', name: 'Mock', apiType: 'openai-compatible', baseUrl: 'http://127.0.0.1', models: ['bench-mock-model'] },
  };
  const agent = new AgentLoop(store, new Snapshots(store, dir), {
    select: () => selection,
    contextWindow: () => 128_000,
    maxOutputTokens: sel => resolveDefaultMaxOutputTokens(sel),
    utility: () => selection,
    resolveUtility: () => ({ selection, availability: 'ready', detail: 'ok' }),
    connect: () => model,
  }, (type, data) => {
    events.push({ type, data });
    if (type === 'turn_completed' || type === 'turn_error') emitter.emit('terminal', { type, data });
  });
  return {
    agent, store, session, emitter, events,
    async close() {
      await agent.close();
      store.close();
    },
  };
}

async function runOptimizedPath(sourceBytes, workRoot, dataRoot) {
  const sourceName = '报告原件.docx';
  const outputName = '报告原件-排版版.docx';
  writeFileSync(join(workRoot, sourceName), sourceBytes);

  const model = new MockLanguageModelV3({
    doStream: [
      { stream: simulateReadableStream({ chunks: [toolCall('c1', 'office_inspect_docx', { path: sourceName }), finish('tool-calls', 1200, 80)] }) },
      { stream: simulateReadableStream({ chunks: [toolCall('c2', 'office_format_docx', {
        sourcePath: sourceName,
        outputPath: outputName,
        plan: {
          marginsCm: { top: 2.3, bottom: 2.3, left: 2.4, right: 2.4 },
          body: { eastAsia: 'Microsoft YaHei', ascii: 'Calibri', sizePt: 10.5, lineSpacing: 1.3, widowControl: true },
          headings: {
            h1: { eastAsia: 'Microsoft YaHei', sizePt: 15, bold: true, keepNext: true, keepLines: true },
            h2: { eastAsia: 'Microsoft YaHei', sizePt: 13, bold: true, keepNext: true, keepLines: true },
          },
          caption: { sizePt: 9.5, alignment: 'center' },
          images: { fitToContentWidth: true, center: true },
          tables: { fitToContentWidth: true, repeatHeader: true, preventRowSplit: true, headerFill: 'E7EEF6', headerBold: true },
        },
        renderPreview: false,
      }), finish('tool-calls', 2100, 260)] }) },
      { stream: simulateReadableStream({ chunks: [
        { type: 'text-start', id: 'ans' },
        { type: 'text-delta', id: 'ans', delta: '已完成保真排版并另存为新文件，文本、表格、7 张图片与页眉页脚校验一致。' },
        { type: 'text-end', id: 'ans' },
        finish('stop', 2400, 120),
      ] }) },
    ],
  });

  const harness = createHarness(dataRoot, model, workRoot);
  try {
    const started = performance.now();
    const done = once(harness.emitter, 'terminal', { signal: AbortSignal.timeout(15_000) });
    harness.agent.start(harness.session.id, { content: '仅优化排版，原文、数据、图片内容及对应关系不变，新文件另存，不覆盖原文件。' });
    const [terminal] = await done;
    const elapsedMs = Math.round(performance.now() - started);
    const outPath = join(workRoot, outputName);
    const fidelity = await verifyDocxBytes(sourceBytes, (await import('node:fs')).readFileSync(outPath), { renderPreview: false });
    return {
      mode: '优化后专用工具链（本地仿真）',
      terminal: terminal.type,
      elapsedMs,
      modelRequests: terminal.data.stats.lastTurnTelemetry?.modelRequests ?? 0,
      toolCalls: terminal.data.stats.lastTurnTelemetry?.toolCalls ?? 0,
      toolFailures: terminal.data.stats.lastTurnTelemetry?.toolFailures ?? 0,
      inputTokens: terminal.data.stats.lastTurnTelemetry?.tokens.inputTokens ?? 0,
      outputTokens: terminal.data.stats.lastTurnTelemetry?.tokens.outputTokens ?? 0,
      lastContextTokens: terminal.data.stats.lastTurnTelemetry?.tokens.lastContextTokens ?? 0,
      fidelityPassed: fidelity.passed,
      visualStatus: fidelity.visualStatus,
    };
  } finally {
    await harness.close();
  }
}

async function runLegacyRetrySimulation(sourceBytes, workRoot, dataRoot) {
  const sourceName = '报告原件.docx';
  writeFileSync(join(workRoot, sourceName), sourceBytes);
  // 模拟旧路径反复执行临时脚本失败后被无进展守卫自动收敛拦截。
  const model = new MockLanguageModelV3({
    doStream: [
      { stream: simulateReadableStream({ chunks: [toolCall('s1', 'run_shell', { command: 'python3 -c "import docx; bad1"' }), finish('tool-calls', 1800, 110)] }) },
      { stream: simulateReadableStream({ chunks: [toolCall('s2', 'run_shell', { command: 'python3 -c "import docx; bad2"' }), finish('tool-calls', 2200, 130)] }) },
      { stream: simulateReadableStream({ chunks: [toolCall('s3', 'run_shell', { command: 'python3 -c "import docx; bad3"' }), finish('tool-calls', 2600, 140)] }) },
      { stream: simulateReadableStream({ chunks: [
        { type: 'text-start', id: 'stop' },
        { type: 'text-delta', id: 'stop', delta: '检测到临时脚本连续失败，已停止重试并提示改用专用办公工具。' },
        { type: 'text-end', id: 'stop' },
        finish('stop', 2800, 80),
      ] }) },
    ],
  });
  const harness = createHarness(dataRoot, model, workRoot);
  try {
    const started = performance.now();
    const done = once(harness.emitter, 'terminal', { signal: AbortSignal.timeout(15_000) });
    harness.agent.start(harness.session.id, { content: '仅优化排版，原文、数据、图片内容及对应关系不变。' });
    const [terminal] = await done;
    return {
      mode: '临时脚本连续失败收敛验证（本地仿真）',
      terminal: terminal.type,
      elapsedMs: Math.round(performance.now() - started),
      modelRequests: terminal.data.stats.lastTurnTelemetry?.modelRequests ?? 0,
      toolCalls: terminal.data.stats.lastTurnTelemetry?.toolCalls ?? 0,
      toolFailures: terminal.data.stats.lastTurnTelemetry?.toolFailures ?? 0,
      progressInterventions: terminal.data.stats.lastTurnTelemetry?.progressInterventions ?? 0,
      inputTokens: terminal.data.stats.lastTurnTelemetry?.tokens.inputTokens ?? 0,
      outputTokens: terminal.data.stats.lastTurnTelemetry?.tokens.outputTokens ?? 0,
    };
  } finally {
    await harness.close();
  }
}

const temp = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-bench-')));
try {
  const sourceBytes = await buildSyntheticDocx({ scale: 'normal' });
  const optRoot = join(temp, 'opt-work');
  const optData = join(temp, 'opt-data');
  const legRoot = join(temp, 'leg-work');
  const legData = join(temp, 'leg-data');
  mkdirSync(optRoot, { recursive: true });
  mkdirSync(legRoot, { recursive: true });

  const optimized = await runOptimizedPath(sourceBytes, optRoot, optData);
  const legacyStop = await runLegacyRetrySimulation(sourceBytes, legRoot, legData);
  console.log(JSON.stringify({
    platform: process.platform,
    note: '本地 MockLanguageModelV3 仿真结果，非真实外部大模型或 Windows Word 渲染测量',
    baselineFromUserReport: {
      elapsedMinutes: '~9 分钟',
      steps: 39,
      failures: 8,
      cumulativeTokensDisplayed: '~345 万（含累计上下文，不等同计费）',
    },
    optimized,
    legacyStop,
  }, null, 2));
} finally {
  rmSync(temp, { recursive: true, force: true });
}
