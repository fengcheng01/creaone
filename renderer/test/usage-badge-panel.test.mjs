/**
 * 挂载真实 UsageBadge 组件与 usagePanel 视图模型，验证：
 * 1. 顶部累计区严格读取任务账本权威字段，绝不用本轮用量冒充任务累计；
 * 2. 缓存未知 / 真实 0% / 部分可观测严格区分，费用未知明确提示原因且绝不显示虚假 $0；
 * 3. 三个核心预算细进度条直接消费 used / limits / remaining，预警/暂停态与恢复操作反馈准确；
 * 4. 阶段与尝试明细、本轮用量与来源默认收起，主对话+续发+返工口径一致；
 * 5. usage.css 满足 dialog[open]、单一滚动区、窄窗容器查询与减少动态效果规范。
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  buildUsagePanelViewModel,
  formatCompactDuration,
  formatCompactNumber,
} from "../src/utils/usagePanel.ts";
import { setGlobalCostDisplayContext } from "../src/utils/costFormat.ts";

const require = createRequire(new URL("../package.json", import.meta.url));
const esbuild = require("esbuild");

function createHookRuntime() {
  const slots = [];
  let cursor = 0;
  let component = null;
  let props = null;
  let tree = null;
  let pendingEffects = [];
  let scheduled = false;

  const render = () => {
    cursor = 0;
    pendingEffects = [];
    tree = component(props);
    for (const entry of pendingEffects) {
      entry.slot.cleanup?.();
      const cleanup = entry.fn();
      entry.slot.cleanup = typeof cleanup === "function" ? cleanup : undefined;
    }
  };
  const scheduleRender = () => {
    if (scheduled) return;
    scheduled = true;
    queueMicrotask(() => {
      scheduled = false;
      render();
    });
  };
  const sameDeps = (left, right) => left && right && left.length === right.length
    && left.every((value, index) => Object.is(value, right[index]));

  const runtime = {
    slots,
    get tree() { return tree; },
    mount(Component, initialProps) {
      component = Component;
      props = initialProps;
      render();
      return runtime;
    },
    rerender(nextProps) {
      if (nextProps !== undefined) props = nextProps;
      render();
    },
    unmount() {
      for (const slot of slots) slot?.cleanup?.();
    },
    useState(initial) {
      const index = cursor++;
      if (!(index in slots)) slots[index] = { value: typeof initial === "function" ? initial() : initial };
      const slot = slots[index];
      const setState = next => {
        const value = typeof next === "function" ? next(slot.value) : next;
        if (Object.is(value, slot.value)) return;
        slot.value = value;
        scheduleRender();
      };
      return [slot.value, setState];
    },
    useRef(initial) {
      const index = cursor++;
      if (!(index in slots)) {
        slots[index] = {
          current: initial,
        };
      }
      return slots[index];
    },
    useContext(ctx) {
      return globalThis.__usageBadgeContexts.get(ctx.id) ?? ctx.defaultValue;
    },
    useEffect(fn, deps) {
      const index = cursor++;
      const slot = slots[index];
      if (!slot || !sameDeps(slot.deps, deps)) {
        const next = slot ?? {};
        next.deps = deps;
        slots[index] = next;
        pendingEffects.push({ slot: next, fn });
      }
    },
  };
  return runtime;
}

const HOOKS_MODULE = `
const runtime = () => globalThis.__usageBadgeHooks;
export const useState = (...args) => runtime().useState(...args);
export const useRef = (...args) => runtime().useRef(...args);
export const useContext = (...args) => runtime().useContext(...args);
export const useEffect = (...args) => runtime().useEffect(...args);
export const createContext = (defaultValue) => ({ id: Symbol("ctx"), defaultValue });
`;

const JSX_MODULE = `
export const Fragment = Symbol("Fragment");
export const jsx = (type, props, key) => ({
  type,
  props: key === undefined ? props : { ...props, __key: key },
});
export const jsxs = jsx;
`;

const ICONS_MODULE = `
const Icon = () => null;
export const AlertCircle = Icon;
export const AlertTriangle = Icon;
export const Check = Icon;
export const ChevronRight = Icon;
export const Download = Icon;
export const Gauge = Icon;
export const Info = Icon;
export const PlusCircle = Icon;
export const X = Icon;
`;

const API_MOCK = `
export const apiClient = new Proxy({}, { get: (_t, prop) => globalThis.__usageBadgeApi[prop] });
`;

const USAGE_STORE_MOCK = `
import { createContext } from "react";
export const UsageContext = createContext(new Map());
export const UsageActionsContext = createContext({
  patchBudgetSnapshot: (...args) => globalThis.__usageBadgeActions?.patchBudgetSnapshot?.(...args),
  refreshSessionUsage: (...args) => globalThis.__usageBadgeActions?.refreshSessionUsage?.(...args),
});
globalThis.__usageBadgeRefs = { UsageContext, UsageActionsContext };
`;

const COST_HOOK_MOCK = `
export const useCostDisplay = () => globalThis.__usageBadgeCostDisplay ?? { displayCurrency: "USD", rates: [] };
`;

async function loadUsageBadge(t) {
  const dir = mkdtempSync(join(tmpdir(), "creaone-usage-badge-test-"));
  const outfile = join(dir, "UsageBadge.mjs");
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  await esbuild.build({
    entryPoints: [fileURLToPath(new URL("../src/components/UsageBadge.tsx", import.meta.url))],
    outfile,
    bundle: true,
    format: "esm",
    platform: "node",
    jsx: "automatic",
    plugins: [{
      name: "usage-badge-mocks",
      setup(build) {
        build.onResolve({ filter: /.*/ }, args => {
          if (args.path === "react") return { path: "react", namespace: "ub-mock" };
          if (args.path === "react/jsx-runtime") return { path: "jsx", namespace: "ub-mock" };
          if (args.path === "lucide-react") return { path: "icons", namespace: "ub-mock" };
          if (args.path === "../api/client") return { path: "api", namespace: "ub-mock" };
          if (args.path === "../stores/usage") return { path: "usage-store", namespace: "ub-mock" };
          if (args.path === "../hooks/useCostDisplay") return { path: "cost-hook", namespace: "ub-mock" };
          if (args.path.endsWith(".css")) return { path: args.path, namespace: "ub-empty" };
          return null;
        });
        build.onLoad({ filter: /.*/, namespace: "ub-mock" }, args => {
          const table = {
            react: HOOKS_MODULE,
            jsx: JSX_MODULE,
            icons: ICONS_MODULE,
            api: API_MOCK,
            "usage-store": USAGE_STORE_MOCK,
            "cost-hook": COST_HOOK_MOCK,
          };
          return { contents: table[args.path], loader: "js" };
        });
        build.onLoad({ filter: /.*/, namespace: "ub-empty" }, () => ({ contents: "", loader: "js" }));
      },
    }],
  });
  return await import(pathToFileURL(outfile).href);
}

function expand(node) {
  if (!node || typeof node !== "object") return node;
  if (Array.isArray(node)) return node.map(expand);
  if (typeof node.type === "function") return expand(node.type(node.props ?? {}));
  const children = node.props?.children;
  if (children === undefined) return node;
  return { ...node, props: { ...node.props, children: expand(children) } };
}

function findAll(node, predicate, out = []) {
  if (!node || typeof node !== "object") return out;
  if (Array.isArray(node)) {
    for (const item of node) findAll(item, predicate, out);
    return out;
  }
  if (predicate(node)) out.push(node);
  findAll(node.props?.children, predicate, out);
  return out;
}

function textContent(node) {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textContent).join("");
  if (!node || typeof node !== "object") return "";
  return textContent(node.props?.children);
}

async function flushMicrotasks() {
  for (let i = 0; i < 6; i += 1) {
    await new Promise(resolve => setImmediate(resolve));
  }
}

function buildMultiPhaseRow() {
  return {
    sessionId: "s-multi",
    turnId: "t-followup",
    receivedAt: Date.now(),
    calls: 1,
    inputTokens: 622_677,
    outputTokens: 755,
    partialCalls: 0,
    sources: {
      external: { calls: 1, inputTokens: 622_677, outputTokens: 755, partialCalls: 0 },
    },
    elapsedMs: 382_000,
    running: false,
    waiting: false,
    tokenLimit: 0,
    timeLimitMs: 0,
    tokenIncrement: 0,
    timeIncrementMs: 0,
    revision: 12,
    logicalTaskId: "chat:multi-1",
    agentExecutions: 3,
    generationRequests: 54,
    cacheReadTokens: 5_631_936,
    cacheCreationTokens: 0,
    uncachedInputTokens: 343_346,
    cacheHitRate: 97.5,
    usageCompleteness: "complete",
    knownCostUsd: null,
    costStatus: "unknown",
    budget: {
      logicalTaskId: "chat:multi-1",
      status: "ok",
      controlMode: "advisory_stream",
      hardCostGuaranteed: false,
      budgetGuardKind: "advisory_stream",
      limits: {
        maxGenerationRequests: null,
        maxTotalInputTokens: 12_000_000,
        maxUncachedInputTokens: 2_500_000,
        warningRatio: 0.75,
      },
      used: {
        agentExecutions: 3,
        generationRequests: 54,
        totalInputTokens: 5_975_282,
        reportedInputTokens: 5_775_282,
        uncachedInputTokens: 343_346,
        cacheReadTokens: 5_631_936,
        cacheCreationTokens: 0,
        cacheCoverage: "partial",
        cacheHitRate: 97.5,
        outputTokens: 4_855,
        knownCostUsd: null,
        costStatus: "unknown",
        usageCompleteness: "complete",
      },
      remaining: {
        generationRequests: null,
        totalInputTokens: 6_024_718,
        uncachedInputTokens: 2_156_654,
        costUsd: null,
      },
      warningDimensions: [],
      increaseHistory: [],
      updatedAt: "2026-12-30T02:00:00.000Z",
    },
    breakdowns: [
      {
        key: "main||1|claude|group/qwenwork[1m]",
        phase: "main",
        modelId: "group/qwenwork[1m]",
        agentExecutions: 1,
        generationRequests: 48,
        inputTokens: 5_152_605,
        reportedInputTokens: 5_152_605,
        uncachedInputTokens: 140_445,
        cacheReadTokens: 5_012_160,
        cacheCreationTokens: 0,
        outputTokens: 3_600,
        cacheCoverage: "complete",
        cacheHitRate: 97.3,
        knownCostUsd: null,
        costStatus: "unknown",
        usageCompleteness: "complete",
        controlMode: "advisory_stream",
      },
      {
        key: "followup||1|claude|group/qwenwork[1m]",
        phase: "followup",
        modelId: "group/qwenwork[1m]",
        agentExecutions: 1,
        generationRequests: 4,
        inputTokens: 622_677,
        reportedInputTokens: 622_677,
        uncachedInputTokens: 2_901,
        cacheReadTokens: 619_776,
        cacheCreationTokens: 0,
        outputTokens: 755,
        cacheCoverage: "complete",
        cacheHitRate: 99.5,
        knownCostUsd: null,
        costStatus: "unknown",
        usageCompleteness: "complete",
        controlMode: "advisory_stream",
      },
      {
        key: "fixing||2|claude|provider/very-long-model-name-for-narrow-window-test[1m]",
        phase: "fixing",
        attempt: 2,
        modelId: "provider/very-long-model-name-for-narrow-window-test[1m]",
        agentExecutions: 1,
        generationRequests: 2,
        inputTokens: 200_000,
        reportedInputTokens: 0,
        uncachedInputTokens: 200_000,
        cacheReadTokens: 0,
        cacheCreationTokens: 0,
        outputTokens: 500,
        cacheCoverage: "unknown",
        cacheHitRate: null,
        knownCostUsd: null,
        costStatus: "unknown",
        usageCompleteness: "complete",
        controlMode: "advisory_stream",
      },
    ],
  };
}

test("usagePanel 纯函数：紧凑格式化与口径边界（未上报 vs 真实 0%、未知费用 vs 部分估算）", () => {
  assert.equal(formatCompactNumber(999), "999");
  assert.equal(formatCompactNumber(143_346), "143.3K");
  assert.equal(formatCompactNumber(2_500_000), "2.5M");
  assert.equal(formatCompactNumber(5_775_282), "5.78M");
  assert.equal(formatCompactNumber(12_000_000), "12M");
  assert.equal(formatCompactDuration(850), "<1s");
  assert.equal(formatCompactDuration(382_000), "6m 22s");
  assert.equal(formatCompactDuration(3_720_000), "1h 2m");

  const multi = buildMultiPhaseRow();
  const vm = buildUsagePanelViewModel(multi, { elapsedMs: 382_000 });
  assert.equal(vm.scope, "task_ledger");
  assert.equal(vm.summary.inputTokens, 5_975_282, "顶部累计必须读取账本总输入，而不是本轮 622,677");
  assert.equal(vm.summary.outputTokens, 4_855);
  assert.equal(vm.summary.totalTokens, 5_980_137);
  assert.equal(vm.currentTurn.totalTokens, 623_432, "本轮区保持当前轮 623,432");
  assert.equal(vm.summary.cache.partial, true);
  assert.equal(vm.summary.cost.primaryText, "未知");
  assert.equal(vm.summary.cost.isUnknown, true);
  assert.match(vm.summary.cost.tooltip, /暂无可用单价/u);
  assert.equal(vm.budgetBars.length, 0, "已彻底移除 Token 与请求次数进度条，未设费用预算时不展示任何进度条");
  assert.equal(vm.limitsConfigured, false);
  assert.equal(vm.controlModeBadge?.text, "仅统计");

  // 验证显式设置费用预算时仅渲染 cost_usd 进度条
  const costBudgetRow = structuredClone(multi);
  costBudgetRow.budget.limitsConfigured = true;
  costBudgetRow.budget.limits.maxCostUsd = 10;
  costBudgetRow.budget.used.costStatus = "exact";
  costBudgetRow.budget.used.knownCostUsd = 2;
  costBudgetRow.budget.remaining.costUsd = 8;
  const costBudgetVm = buildUsagePanelViewModel(costBudgetRow, { elapsedMs: 382_000 });
  assert.equal(costBudgetVm.budgetBars.length, 1);
  assert.equal(costBudgetVm.budgetBars[0].dimension, "cost_usd");
  assert.equal(costBudgetVm.budgetBars[0].status, "normal");
  assert.ok(costBudgetVm.riskNotices.some(n => n.text.includes("原生直连")));

  // 验证真实 0% 缓存命中与未上报缓存严格区分
  const zeroCacheRow = structuredClone(multi);
  zeroCacheRow.budget.used.cacheCoverage = "complete";
  zeroCacheRow.budget.used.cacheHitRate = 0;
  zeroCacheRow.budget.used.cacheReadTokens = 0;
  const zeroVm = buildUsagePanelViewModel(zeroCacheRow, { elapsedMs: 10_000 });
  assert.equal(zeroVm.summary.cache.display, "0.0%");
  assert.match(zeroVm.summary.cache.tooltip, /实报 0%/u);

  // 验证历史冻结汇率与 USD/CNY 展示
  const usdRow = structuredClone(multi);
  usdRow.budget.used.costStatus = "exact";
  usdRow.budget.used.knownCostUsd = 1;
  usdRow.budget.used.costSummary = {
    byCurrency: {
      USD: {
        currency: "USD", total: 1, inputCost: 1, outputCost: 0, cacheReadCost: 0, cacheWriteCost: 0,
        knownRequests: 1, partialRequests: 0, freeRequests: 0, subscriptionReferenceRequests: 0,
        sources: ["provider_quote"], hasEstimated: false, hasSubscriptionReference: false, incomplete: false,
      },
    },
    unknownRequests: 0, partialRequests: 0, hasEstimated: false, hasSubscriptionReference: false, status: "exact",
    convertedEstimate: {
      currency: "CNY", total: 7, estimated: true, rateBasis: "historical_snapshot",
      ratesUsed: [{ from: "USD", to: "CNY", rate: 7, updatedAt: "2026-12-30T00:00:00Z", source: "manual" }],
    },
  };
  setGlobalCostDisplayContext({ displayCurrency: "CNY", rates: [{ from: "USD", to: "CNY", rate: 8, updatedAt: "2026-12-31T00:00:00Z", source: "live" }] });
  const cnyVm = buildUsagePanelViewModel(usdRow, {
    elapsedMs: 10_000,
    costDisplay: { displayCurrency: "CNY", rates: [{ from: "USD", to: "CNY", rate: 8, updatedAt: "2026-12-31T00:00:00Z", source: "live" }] },
  });
  assert.equal(cnyVm.summary.cost.primaryText, "≈¥7.00");
  assert.match(cnyVm.summary.cost.tooltip, /历史冻结汇率/u);

  // 验证参考汇率（current_reference / mixed）明确提示非纯历史冻结
  const refRow = structuredClone(usdRow);
  refRow.budget.used.costSummary.convertedEstimate.rateBasis = "current_reference";
  refRow.budget.used.costSummary.convertedEstimate.total = 8;
  const refVm = buildUsagePanelViewModel(refRow, {
    elapsedMs: 10_000,
    costDisplay: { displayCurrency: "CNY", rates: [{ from: "USD", to: "CNY", rate: 8, updatedAt: "2026-12-31T00:00:00Z", source: "live" }] },
  });
  assert.match(refVm.summary.cost.rawText, /参考汇率/u);
  assert.match(refVm.summary.cost.tooltip, /非历史冻结汇率/u);
  assert.equal(refVm.summary.durationLabel, "本轮执行耗时");
  setGlobalCostDisplayContext({ displayCurrency: "USD", rates: [] });
});

test("真实 UsageBadge 组件：累计与本轮分离、默认收起、暂停恢复与底部操作反馈", async t => {
  const { UsageBadge } = await loadUsageBadge(t);
  const { UsageContext, UsageActionsContext } = globalThis.__usageBadgeRefs;
  const hooks = createHookRuntime();
  globalThis.__usageBadgeHooks = hooks;

  const row = buildMultiPhaseRow();
  globalThis.__usageBadgeContexts = new Map([
    [UsageContext.id, new Map([[row.turnId, row]])],
    [UsageActionsContext.id, {
      patchBudgetSnapshot(id, snap) {
        patchedSnapshots.push({ id, snap });
      },
      refreshSessionUsage: async () => {},
    }],
  ]);
  const patchedSnapshots = [];
  const apiCalls = [];
  let shouldFailExport = false;
  globalThis.__usageBadgeApi = {
    increaseTaskBudget: async (id, delta) => {
      apiCalls.push({ method: "increaseTaskBudget", id, delta });
      return {
        ...row.budget,
        status: "ok",
        limitsConfigured: true,
        pauseDimension: undefined,
        pauseReason: undefined,
        limits: {
          maxGenerationRequests: null,
          maxTotalInputTokens: null,
          maxUncachedInputTokens: null,
          maxCostUsd: (row.budget.limits.maxCostUsd ?? 2) + delta.addedCostUsd,
        },
        remaining: {
          generationRequests: null,
          totalInputTokens: null,
          uncachedInputTokens: null,
          costUsd: delta.addedCostUsd,
        },
        updatedAt: "2026-12-30T03:00:00.000Z",
      };
    },
    startNewSessionTask: async sid => {
      apiCalls.push({ method: "startNewSessionTask", sid });
      return { ok: true, sessionId: sid, previousLogicalTaskId: row.logicalTaskId };
    },
    exportTaskBudgetDiagnostics: async id => {
      apiCalls.push({ method: "exportTaskBudgetDiagnostics", id });
      if (shouldFailExport) throw new Error("网络异常，导出失败");
      return { logicalTaskId: id, notice: "ok" };
    },
  };

  hooks.mount(UsageBadge, { turnId: row.turnId });
  t.after(() => hooks.unmount());

  // 1. 触发按钮展示累计口径 5.98M tok，并点击打开弹窗
  const triggerBtn = findAll(expand(hooks.tree), n => n.type === "button" && n.props?.["aria-haspopup"] === "dialog")[0];
  assert.ok(triggerBtn);
  assert.match(textContent(triggerBtn), /5\.98M tok/u);
  assert.match(triggerBtn.props.title, /任务累计：输入 5,975,282.*本轮 623,432/u);

  triggerBtn.props.onClick();
  await flushMicrotasks();

  let tree = expand(hooks.tree);
  const cumulative = findAll(tree, n => n.props?.["data-testid"] === "usage-cumulative-summary")[0];
  const cumText = textContent(cumulative);
  assert.match(cumText, /5\.98M/u, "累计区显示权威输入 5.98M");
  assert.match(cumText, /97\.5%/u, "累计区显示缓存命中率 97.5%");
  assert.match(cumText, /部分/u, "部分可观测缓存带明确标注");
  assert.match(cumText, /未知/u, "未知费用显示未知");
  assert.match(cumText, /本轮耗时/u, "累计区耗时明确标为本轮耗时");
  assert.match(cumText, /API 54 次/u, "顶部仅显示已发生的 API 请求次数");
  assert.doesNotMatch(cumText, /54\s*\/\s*80|剩\s*26/u, "不再显示固定请求次数上限或剩余次数");
  assert.doesNotMatch(cumText, /\$0/u, "绝不显示虚假 $0");
  assert.doesNotMatch(cumText, /623,432/u, "累计区不得混入本轮总 Token");

  // 两个明细区默认收起
  const detailsEls = findAll(tree, n => n.type === "details");
  assert.equal(detailsEls.length, 2);
  assert.ok(detailsEls.every(el => !el.props.open), "阶段明细和本轮来源默认收起");
  assert.match(textContent(detailsEls[0]), /3 个阶段/u);
  assert.match(textContent(detailsEls[0]), /未上报/u, "返工阶段未上报缓存显示未上报");
  assert.match(textContent(detailsEls[1]), /623,432/u, "本轮区展示本轮总 Token");
  assert.match(textContent(detailsEls[1]), /以下仅统计当前单轮用量/u);

  // 开启新任务成功 -> 低调绿色反馈
  const newTaskBtn = findAll(tree, n => n.type === "button" && textContent(n).includes("开启新任务"))[0];
  newTaskBtn.props.onClick();
  await flushMicrotasks();
  tree = expand(hooks.tree);
  let feedback = findAll(tree, n => String(n.props?.className ?? "").includes("usage-feedback"))[0];
  assert.ok(feedback?.props.className.includes("is-success"));
  assert.match(textContent(feedback), /新任务边界已建立/u);

  // 导出诊断失败 -> 红色错误反馈
  shouldFailExport = true;
  const exportBtn = findAll(tree, n => n.type === "button" && textContent(n).includes("导出脱敏诊断"))[0];
  exportBtn.props.onClick();
  await flushMicrotasks();
  tree = expand(hooks.tree);
  feedback = findAll(tree, n => String(n.props?.className ?? "").includes("usage-feedback"))[0];
  assert.ok(feedback?.props.className.includes("is-error"));
  assert.match(textContent(feedback), /导出失败/u);

  // 切换到费用预算暂停态并点击「追加费用预算并准备继续」 -> 立即刷新恢复
  const pausedRow = structuredClone(row);
  pausedRow.budget.status = "paused";
  pausedRow.budget.limitsConfigured = true;
  pausedRow.budget.limits.maxCostUsd = 2;
  pausedRow.budget.used.knownCostUsd = 2.1;
  pausedRow.budget.used.costStatus = "exact";
  pausedRow.budget.pauseDimension = "cost_usd";
  pausedRow.budget.pauseReason = "已达到用户设置的费用预算上限";
  pausedRow.budget.remaining.costUsd = 0;
  globalThis.__usageBadgeContexts.set(UsageContext.id, new Map([[row.turnId, pausedRow]]));
  hooks.rerender({ turnId: row.turnId });
  await flushMicrotasks();

  tree = expand(hooks.tree);
  assert.match(textContent(tree), /已达到用户设置的费用预算上限/u);
  const incBtn = findAll(tree, n => n.type === "button" && textContent(n).includes("追加费用预算并准备继续"))[0];
  assert.ok(incBtn, "费用预算暂停态必须展示追加费用预算按钮");
  incBtn.props.onClick();
  await flushMicrotasks();

  tree = expand(hooks.tree);
  assert.equal(patchedSnapshots.length, 1, "应通知 UsageActionsContext 更新预算快照");
  const incCall = apiCalls.find(c => c.method === "increaseTaskBudget");
  assert.ok(incCall);
  assert.equal("addedRequests" in incCall.delta, false, "追加预算不再发送 addedRequests");
  assert.equal("addedInputTokens" in incCall.delta, false, "追加预算不再发送 addedInputTokens");
  assert.equal("addedUncachedInputTokens" in incCall.delta, false, "追加预算不再发送 addedUncachedInputTokens");
  assert.equal(incCall.delta.addedCostUsd, 5, "追加预算仅发送正数 addedCostUsd");
  assert.equal(findAll(tree, n => n.type === "button" && textContent(n).includes("追加费用预算并准备继续")).length, 0, "恢复后应隐藏暂停按钮");
  feedback = findAll(tree, n => String(n.props?.className ?? "").includes("usage-feedback"))[0];
  assert.ok(feedback?.props.className.includes("is-success"));
  assert.match(textContent(feedback), /已追加费用预算额度/u);
});

test("usage.css 静态规范校验：dialog[open]、单一滚动区、窄窗容器查询与减少动态效果", () => {
  const css = readFileSync(new URL("../src/styles/usage.css", import.meta.url), "utf8");
  const dialogBlock = css.match(/\.usage-dialog\s*\{([^}]*)\}/u)?.[1] ?? "";
  assert.doesNotMatch(dialogBlock, /display\s*:\s*flex/u, "裸 .usage-dialog 严禁设置 display: flex");
  assert.match(css, /\.usage-dialog\[open\]\s*\{[^}]*display\s*:\s*flex/u);
  assert.match(css, /container-type\s*:\s*inline-size/u);
  assert.match(css, /@container\s*\(max-width:\s*360px\)/u);
  assert.match(css, /font-variant-numeric\s*:\s*tabular-nums/u);
  assert.match(css, /text-overflow\s*:\s*ellipsis/u);
  assert.match(css, /data-reduced-motion="on"/u);
  assert.match(css, /prefers-reduced-motion:\s*reduce/u);
  const detailsBodyBlock = css.match(/\.usage-details-body\s*\{([^}]*)\}/u)?.[1] ?? "";
  assert.doesNotMatch(detailsBodyBlock, /overflow-y\s*:\s*(auto|scroll)/u, "details 内禁止再开垂直滚动以免出现双滚动条");
  const scrollMatches = css.match(/overflow-y\s*:\s*auto/gu) ?? [];
  assert.equal(scrollMatches.length, 1, "弹窗内只允许一个垂直滚动容器");
  // 禁止在 usage.css 里硬编码脱离主题的色值（仅允许 backdrop 使用半透明遮罩）
  const withoutBackdrop = css.replace(/\.usage-dialog::backdrop\s*\{[^}]*\}/gu, "");
  assert.doesNotMatch(withoutBackdrop, /#[0-9a-fA-F]{3,8}\b/u, "usage.css 应全部复用 tokens.css 语义变量");
});
