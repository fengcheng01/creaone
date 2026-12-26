import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { pathToFileURL } from "node:url";
import { MockLanguageModelV3, simulateReadableStream } from "ai/test";

// 合成基准：用可控延迟的模拟摘要模型，对比「后台预生成摘要」开关打开/关闭时，
// 一次需要压缩上下文的轮次从发送到首字的耗时，并统计后台摘要的额外 Token 与费用。
// 该脚本不启动真实外部 CLI，只验证 CreaOne 内置运行时里的调度与压缩路径。

const options = parseArgs(process.argv.slice(2));
const targetRoot = resolve(options.appRoot);
const load = path => import(pathToFileURL(join(targetRoot, path)).href);
const { Store } = await load("src/storage/db.ts");
const { Snapshots } = await load("src/storage/snapshots.ts");
const { AgentLoop } = await load("src/runtime/agent-loop.ts");
const { ProviderRequestLimiter, resolveDefaultMaxOutputTokens } = await load("src/runtime/models.ts");

const sleep = ms => new Promise(done => setTimeout(done, ms));

function finish(unified) {
  return { type: "finish", finishReason: { unified }, usage: { inputTokens: { total: 10 }, outputTokens: { total: 5 } } };
}

function textResponse() {
  return { stream: simulateReadableStream({ chunks: [
    { type: "text-start", id: "answer" }, { type: "text-delta", id: "answer", delta: "已完成" },
    { type: "text-end", id: "answer" }, finish("stop"),
  ] }) };
}

function summaryResponse(usage) {
  return {
    content: [{ type: "text", text: "预生成摘要：已完成任务、关键结论与待办约束。" }],
    finishReason: { unified: "stop" }, usage, warnings: [],
  };
}

function seedHistory(store, session, count) {
  for (let index = 0; index < count; index++) {
    const user = index % 2 === 0;
    store.append(session.id, user ? "user" : "assistant", user ? "user_message" : "assistant_message",
      { turnId: "h" + index, content: "历史消息 " + index + "：这段对话已结束，用于触发上下文压缩。" });
  }
}

async function runOne({ enabled, summaryMs, summaryUsage }) {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), "creaone-bg-bench-")));
  const store = new Store(home);
  const session = store.createSession({ workspaceId: "personal", title: "后台摘要基准", permissionMode: "standard" });
  if (enabled) store.patchAgentConfig({ backgroundSummaryEnabled: true });
  seedHistory(store, session, 6);
  store.updateSessionStats(session.id,
    { ...store.session(session.id).stats, contextWindow: 128_000, lastContextTokens: 121_000, rounds: 3 });

  const limiter = new ProviderRequestLimiter({ total: 4, background: 3 });
  let summaryCalls = 0;
  const model = new MockLanguageModelV3({
    doGenerate: async () => { summaryCalls++; await sleep(summaryMs); return summaryResponse(summaryUsage); },
    doStream: textResponse(),
  });
  const selection = { id: model.modelId, provider: { id: "provider-a", apiType: "openai-compatible", baseUrl: "http://127.0.0.1", keyCipher: "k" } };
  const models = {
    select: () => selection,
    contextWindow: () => 128_000,
    maxOutputTokens: value => resolveDefaultMaxOutputTokens(value),
    utility: () => selection,
    connect: () => model,
    acquireRequestSlot: (providerId, kind, signal) => limiter.acquire(providerId, kind, signal),
  };
  let firstTokenMs;
  let mark;
  const done = new Promise(resolveDone => { mark = resolveDone; });
  const agent = new AgentLoop(store, new Snapshots(store, home), models, (type) => {
    if (type === "text_delta" && firstTokenMs === undefined) firstTokenMs = performance.now() - startedAt;
    if (type === "turn_completed" || type === "turn_error") mark(type);
  });
  let startedAt;
  try {
    if (enabled) await agent.backgroundSummaries.runNow(session.id, selection);
    const stats = agent.backgroundSummaries.getStats();
    if (enabled && (summaryCalls < 1 || stats.completed < 1)) {
      throw new Error("后台摘要候选路径未实际执行，拒绝输出失真基准");
    }
    startedAt = performance.now();
    agent.start(session.id, { content: "继续" });
    const terminal = await done;
    return {
      firstTokenMs: firstTokenMs ?? null,
      summaryCalls,
      terminal,
      backgroundInputTokens: stats.inputTokens,
      backgroundOutputTokens: stats.outputTokens,
    };
  } finally {
    await agent.close();
    store.close();
    rmSync(home, { recursive: true, force: true });
  }
}

function summarize(values) {
  const sorted = values.filter(v => typeof v === "number").sort((a, b) => a - b);
  if (!sorted.length) return { p50: null, p95: null };
  const pick = q => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))];
  return { p50: +pick(0.5).toFixed(1), p95: +pick(0.95).toFixed(1) };
}

async function measure(enabled) {
  const runs = [];
  for (let index = 0; index < options.iterations; index++) {
    const result = await runOne({ enabled, summaryMs: options.summaryMs, summaryUsage: options.summaryUsage });
    if (result.firstTokenMs === null) throw new Error("未观察到首字");
    runs.push(result);
  }
  const tokens = runs.at(-1);
  return {
    firstTokenMs: summarize(runs.map(r => r.firstTokenMs)),
    summaryCallsPerRun: runs[0].summaryCalls,
    backgroundInputTokens: tokens.backgroundInputTokens,
    backgroundOutputTokens: tokens.backgroundOutputTokens,
  };
}

function cost(tokens) {
  return +((tokens.input / 1e6) * options.priceInputPerM + (tokens.output / 1e6) * options.priceOutputPerM).toFixed(6);
}

async function foregroundReserveCheck() {
  const limiter = new ProviderRequestLimiter({ total: 4, background: 3 });
  const signal = new AbortController().signal;
  const held = [];
  for (let index = 0; index < 3; index++) held.push(await limiter.acquire("p", "background", signal));
  let queuedBackgroundStarted = false;
  const queued = limiter.acquire("p", "background", signal).then(release => { queuedBackgroundStarted = true; return release; });
  await Promise.resolve();
  let foregroundAcquired = false;
  const foregroundPromise = limiter.acquire("p", "foreground", signal).then(release => { foregroundAcquired = true; return release; });
  await sleep(50);
  const foregroundNotBlocked = foregroundAcquired && !queuedBackgroundStarted;
  const queuedBackgroundStartedWhileSaturated = queuedBackgroundStarted;
  const foreground = await foregroundPromise;
  foreground();
  for (const release of held) release();
  (await queued)();
  return { foregroundNotBlocked, queuedBackgroundStartedWhileSaturated };
}

const baseline = await measure(false);
const candidate = await measure(true);
const reserve = await foregroundReserveCheck();

const report = {
  environment: { platform: process.platform, arch: process.arch, node: process.version },
  methodology: {
    synthetic: true,
    summaryModelLatencyMs: options.summaryMs,
    iterations: options.iterations,
    note: "使用可控延迟的模拟摘要模型，仅验证内置运行时的调度与压缩路径，不代表真实供应商延迟。",
    priceAssumption: { inputPerMillionUsd: options.priceInputPerM, outputPerMillionUsd: options.priceOutputPerM },
  },
  baseline,
  candidate,
  latencyImprovementMs: (baseline.firstTokenMs.p50 ?? 0) - (candidate.firstTokenMs.p50 ?? 0),
  backgroundSummaryCostUsd: cost({ input: candidate.backgroundInputTokens, output: candidate.backgroundOutputTokens }),
  foregroundReserve: reserve,
};

if (options.json) {
  console.log(JSON.stringify(report, null, 2));
} else {
  console.log("后台摘要预生成基准（合成，summary latency = " + options.summaryMs + " ms，迭代 " + options.iterations + " 次）");
  console.log("场景                    首字 p50(ms)   首字 p95(ms)");
  console.log("基线（同步压缩）        " + String(baseline.firstTokenMs.p50).padEnd(14) + baseline.firstTokenMs.p95);
  console.log("候选（后台预生成）      " + String(candidate.firstTokenMs.p50).padEnd(14) + candidate.firstTokenMs.p95);
  console.log("首字 p50 提升(ms): " + report.latencyImprovementMs);
  console.log("单次后台摘要 Token: 输入 " + candidate.backgroundInputTokens + " / 输出 " + candidate.backgroundOutputTokens);
  console.log("按假设单价折算费用(USD/次): " + report.backgroundSummaryCostUsd);
  console.log("后台是否挤占前台模型名额: " + (reserve.foregroundNotBlocked ? "否（前台始终可立即启动）" : "是（需排查）"));
}

function parseArgs(argv) {
  const result = {
    appRoot: process.cwd(), iterations: 20, summaryMs: 250,
    summaryUsage: { inputTokens: { total: 12000 }, outputTokens: { total: 320 } },
    priceInputPerM: 0.6, priceOutputPerM: 2.4, json: false,
  };
  const value = (arg, index) => {
    const equals = arg.indexOf("=");
    return equals >= 0 ? arg.slice(equals + 1) : argv[index + 1];
  };
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    const name = arg.includes("=") ? arg.slice(0, arg.indexOf("=")) : arg;
    if (name === "--app-root") result.appRoot = value(arg, index);
    else if (name === "--iterations") result.iterations = Math.max(1, Number(value(arg, index)));
    else if (name === "--summary-ms") result.summaryMs = Math.max(0, Number(value(arg, index)));
    else if (name === "--price-input-per-m") result.priceInputPerM = Number(value(arg, index));
    else if (name === "--price-output-per-m") result.priceOutputPerM = Number(value(arg, index));
    else if (name === "--json") result.json = true;
    else continue;
    if (name !== "--json" && !arg.includes("=")) index++;
  }
  return result;
}
