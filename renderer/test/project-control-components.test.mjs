/**
 * 用轻量 hooks 运行时直接执行真实 ProjectTasksPane / BotsPage 组件，
 * 验证全局 SSE 订阅生命周期、重连刷新和已加载分页保留。
 */

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createRequire } from "node:module";
import test from "node:test";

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
      if (!(index in slots)) slots[index] = { current: initial };
      return slots[index];
    },
    useCallback(fn, deps) {
      const index = cursor++;
      const slot = slots[index];
      if (!slot || !sameDeps(slot.deps, deps)) {
        slots[index] = { deps, value: fn };
        return fn;
      }
      return slot.value;
    },
    useMemo(factory, deps) {
      const index = cursor++;
      const slot = slots[index];
      if (!slot || !sameDeps(slot.deps, deps)) {
        slots[index] = { deps, value: factory() };
      }
      return slots[index].value;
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
const runtime = () => globalThis.__projectControlHooks;
export const useState = (...args) => runtime().useState(...args);
export const useRef = (...args) => runtime().useRef(...args);
export const useCallback = (...args) => runtime().useCallback(...args);
export const useMemo = (...args) => runtime().useMemo(...args);
export const useEffect = (...args) => runtime().useEffect(...args);
export const useLayoutEffect = useEffect;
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
export const AlertTriangle = Icon;
export const Archive = Icon;
export const ArrowDown = Icon;
export const ArrowUp = Icon;
export const Bot = Icon;
export const Check = Icon;
export const CheckCircle2 = Icon;
export const ChevronDown = Icon;
export const ChevronRight = Icon;
export const CircleDashed = Icon;
export const Clock3 = Icon;
export const Copy = Icon;
export const Download = Icon;
export const History = Icon;
export const PanelLeft = Icon;
export const PanelRight = Icon;
export const Pause = Icon;
export const Pencil = Icon;
export const Play = Icon;
export const Plus = Icon;
export const RefreshCw = Icon;
export const RotateCcw = Icon;
export const Search = Icon;
export const Send = Icon;
export const Settings2 = Icon;
export const ShieldCheck = Icon;
export const Square = Icon;
export const Trash2 = Icon;
export const User = Icon;
export const Users = Icon;
export const X = Icon;
`;

const VIRTUAL_MODULES = {
  react: HOOKS_MODULE,
  "react/jsx-runtime": JSX_MODULE,
  "lucide-react": ICONS_MODULE,
  "../api/client": "export const apiClient = globalThis.__projectControlApi;",
  "../stores/workbench": "export const useWorkbench = () => globalThis.__projectControlWorkbench;",
  "../utils/taskFocus": "export const peekTaskFocus = () => null; export const clearTaskFocus = () => {};",
  "../utils/botFocus": "export const peekBotFocus = () => null; export const peekBotFocusTab = () => null; export const clearBotFocus = () => {}; export const rememberBotFocus = () => {};",
  "../utils/chatUi": "export const copyTextToClipboard = async () => true;",
  "../utils/appDialog": "export const confirmAction = async () => true; export const chooseOption = async () => 'keep';",
  "../utils/schedulePreview": "export const nextScheduleDuePreview = () => '预览'; export const resolveScheduleNextDuePreview = () => ({ nextDueAt: null, preserved: false });",
  "../styles/project-control.css": "",
  "../styles/bot-roundtable.css": "",
};

async function bundleComponent(t, filename) {
  const dir = mkdtempSync(join(tmpdir(), "creaone-component-test-"));
  const outfile = join(dir, `${filename}.mjs`);
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  await esbuild.build({
    entryPoints: [fileURLToPath(new URL(`../src/components/${filename}.tsx`, import.meta.url))],
    outfile,
    bundle: true,
    format: "esm",
    platform: "node",
    jsx: "automatic",
    plugins: [{
      name: "project-control-component-mocks",
      setup(build) {
        build.onResolve({ filter: /.*/ }, args => {
          if (args.path in VIRTUAL_MODULES) return { path: args.path, namespace: "pc-mock" };
          if (args.path.endsWith(".css")) return { path: args.path, namespace: "pc-empty" };
          return null;
        });
        build.onLoad({ filter: /.*/, namespace: "pc-mock" }, args => ({
          contents: VIRTUAL_MODULES[args.path], loader: "js",
        }));
        build.onLoad({ filter: /.*/, namespace: "pc-empty" }, () => ({ contents: "", loader: "js" }));
      },
    }],
  });
  return import(pathToFileURL(outfile).href);
}

async function waitFor(predicate, label) {
  for (let attempt = 0; attempt < 400; attempt += 1) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.fail(`等待超时：${label}`);
}

function findElement(node, predicate) {
  if (!node || typeof node !== "object") return null;
  if (Array.isArray(node)) {
    for (const item of node) {
      const found = findElement(item, predicate);
      if (found) return found;
    }
    return null;
  }
  if (predicate(node)) return node;
  return findElement(node.props?.children, predicate);
}

function textContent(node) {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textContent).join("");
  if (!node || typeof node !== "object") return "";
  return textContent(node.props?.children);
}

function arrayState(runtime, predicate) {
  return runtime.slots.map(slot => slot?.value).find(value => Array.isArray(value) && predicate(value));
}

function makeTask(index, title = `任务 ${index}`) {
  return {
    id: `task-${index}`, workspaceId: "ws", title, description: "", status: "todo", priority: "normal",
    revision: 1, assigneeKind: "none", assigneeId: null, assigneeName: null,
    acceptanceCriteria: [], labels: [], sourceKind: "manual", sourceRef: "", createdAt: "2026-12-20T00:00:00.000Z",
    updatedAt: `2026-12-20T00:00:${String(index % 60).padStart(2, "0")}.000Z`, runs: [], events: [],
  };
}

function installWindow(t) {
  const previous = globalThis.window;
  const listeners = new Map();
  const intervals = new Set();
  globalThis.window = {
    innerWidth: 1280,
    setTimeout: (...args) => setTimeout(...args),
    clearTimeout: (...args) => clearTimeout(...args),
    setInterval: (...args) => {
      const id = setInterval(...args);
      intervals.add(id);
      return id;
    },
    clearInterval: id => {
      intervals.delete(id);
      clearInterval(id);
    },
    addEventListener: (type, fn) => {
      const set = listeners.get(type) ?? new Set();
      set.add(fn);
      listeners.set(type, set);
    },
    removeEventListener: (type, fn) => {
      listeners.get(type)?.delete(fn);
    },
    dispatchEvent: event => {
      for (const fn of [...(listeners.get(event?.type) ?? [])]) fn(event);
      return true;
    },
  };
  t.after(() => {
    for (const id of intervals) clearInterval(id);
    intervals.clear();
    listeners.clear();
    if (previous === undefined) delete globalThis.window;
    else globalThis.window = previous;
  });
}

test("真实 ProjectTasksPane：首次建连不重复刷新，SSE 事件与重连保留第 2、3 页", async t => {
  const runtime = createHookRuntime();
  globalThis.__projectControlHooks = runtime;
  const pages = new Map([
    ["p1", Array.from({ length: 30 }, (_, index) => makeTask(index + 1))],
    ["p2", Array.from({ length: 30 }, (_, index) => makeTask(index + 31))],
    ["p3", Array.from({ length: 30 }, (_, index) => makeTask(index + 61))],
  ]);
  const fetchCalls = [];
  let handlers = null;
  let subscribeCount = 0;
  let liveVersion = 0;
  globalThis.__projectControlWorkbench = {
    workspaces: [], activeWorkspace: null, selectSession: async () => {}, setMainView: () => {}, pushToast: () => {},
  };
  globalThis.__projectControlApi = {
    async projectTasks(args) {
      fetchCalls.push(args.before ?? "first");
      const withVersion = items => liveVersion === 0
        ? items : items.map(item => ({ ...item, title: `${item.title} · live${liveVersion}` }));
      if (!args.before) return { items: withVersion(pages.get("p1")), total: 90, nextBefore: "p2" };
      if (args.before === "p2") return { items: withVersion(pages.get("p2")), total: 90, nextBefore: "p3" };
      return { items: withVersion(pages.get("p3")), total: 90 };
    },
    async projectTask(id) {
      return [...pages.values()].flat().find(task => task.id === id);
    },
    async bots() { return []; },
    subscribeSessionStream(_sessionId, next) {
      subscribeCount += 1;
      handlers = next;
      return () => {};
    },
  };
  t.after(() => {
    runtime.unmount();
    delete globalThis.__projectControlHooks;
    delete globalThis.__projectControlApi;
    delete globalThis.__projectControlWorkbench;
  });
  installWindow(t);

  const mod = await bundleComponent(t, "ProjectTasksPane");
  runtime.mount(mod.ProjectTasksPane, {});
  assert.ok(handlers, "组件挂载后应建立全局 SSE 订阅");
  handlers.onOpen();
  await waitFor(() => arrayState(runtime, value => value.length === 30 && value[0]?.id === "task-1"), "首页加载");
  assert.equal(fetchCalls.filter(value => value === "first").length, 1, "首次 onOpen 不得重复拉取首页");

  for (const expected of [60, 90]) {
    const button = findElement(runtime.tree, node => node.props?.className === "pc-load-more");
    assert.ok(button, "应渲染加载更多按钮");
    button.props.onClick();
    await waitFor(() => arrayState(runtime, value => value.length === expected && value[0]?.id === "task-1"), `加载到 ${expected} 条`);
  }
  assert.equal(arrayState(runtime, value => value.length === 90)?.[0]?.id, "task-1");
  assert.equal(subscribeCount, 1, "分页和选择变化不得重建 SSE 订阅");

  fetchCalls.length = 0;
  liveVersion = 1;
  handlers.onProjectControlUpdated({ entity: "task", action: "updated", id: "task-1" });
  await waitFor(() => fetchCalls.includes("p3"), "SSE 刷新重走已加载分页");
  await waitFor(() => arrayState(runtime, value => value.length === 90
    && value[89]?.title.endsWith("· live1")), "SSE 刷新后保持 90 条");
  const afterEvent = arrayState(runtime, value => value.length === 90);
  assert.equal(afterEvent.length, 90,
    "真实 SSE 事件刷新不能清空已加载的第 2、3 页");
  assert.equal(afterEvent[60].id, "task-61", "第 3 页任务仍在列表中");

  fetchCalls.length = 0;
  liveVersion = 2;
  handlers.onReconnect();
  handlers.onOpen();
  await waitFor(() => fetchCalls.includes("p3"), "重连成功兜底刷新");
  assert.deepEqual(fetchCalls.slice(0, 3), ["first", "p2", "p3"]);
  await waitFor(() => arrayState(runtime, value => value.length === 90
    && value[89]?.title.endsWith("· live2")), "重连刷新保留 90 条");
  assert.equal(arrayState(runtime, value => value.length === 90).length, 90,
    "重连刷新同样不得清空分页");
  assert.equal(subscribeCount, 1, "重连不得导致组件重复订阅");
});

test("真实 BotsPage：SSE 订阅只建立一次，首次建连不重复加载，重连成功刷新一次", async t => {
  const runtime = createHookRuntime();
  globalThis.__projectControlHooks = runtime;
  let handlers = null;
  let subscribeCount = 0;
  let botLoads = 0;
  const stableWorkbench = {
    workspaces: [], sessions: [], selectSession: async () => {}, setMainView: () => {}, pushToast: () => {},
  };
  globalThis.__projectControlWorkbench = stableWorkbench;
  globalThis.__projectControlApi = {
    async bots() { botLoads += 1; return []; },
    subscribeSessionStream(_sessionId, next) {
      subscribeCount += 1;
      handlers = next;
      return () => {};
    },
  };
  t.after(() => {
    runtime.unmount();
    delete globalThis.__projectControlHooks;
    delete globalThis.__projectControlApi;
    delete globalThis.__projectControlWorkbench;
  });
  installWindow(t);

  const mod = await bundleComponent(t, "BotsPage");
  runtime.mount(mod.BotsPage, {});
  assert.ok(handlers);
  handlers.onOpen();
  await waitFor(() => botLoads === 1, "Bot 首页加载");
  await new Promise(resolve => setTimeout(resolve, 200));
  assert.equal(botLoads, 1, "首次 onOpen 不得重复加载 Bot 列表");

  handlers.onProjectControlUpdated({ entity: "bot", action: "updated", id: "bot-1" });
  await waitFor(() => botLoads === 2, "真实 SSE 事件触发列表刷新");
  handlers.onReconnect();
  handlers.onOpen();
  await waitFor(() => botLoads === 3, "重连成功触发兜底刷新");
  assert.equal(subscribeCount, 1, "列表刷新不得重建 SSE 订阅");
});

test("真实 BotsPage：切换 Bot 关闭记忆弹窗，旧 Bot 的保存回调不污染当前列表", async t => {
  const runtime = createHookRuntime();
  globalThis.__projectControlHooks = runtime;
  const timestamp = "2026-12-23T00:00:00.000Z";
  const makeBot = (id, name) => ({
    id, name, avatar: "", purpose: "", workspaceId: "ws", workspaceName: "工作空间",
    preferredHarnessId: "creaone-native", providerId: "", modelId: "", modelSource: "default",
    reasoning: "auto", skillIds: [], collaborationMode: "single", allowedHarnesses: ["creaone-native"],
    maxConcurrency: 1, permissionCap: "read_only", autoCreateTaskCards: false, toolPolicyId: "",
    enabled: true, revision: 1, scheduleState: "none", activeRunCount: 0, createdAt: timestamp, updatedAt: timestamp,
  });
  const bots = [makeBot("bot-a", "Bot A"), makeBot("bot-b", "Bot B")];
  const memoryB = {
    id: "memory-b", botId: "bot-b", workspaceId: "ws", kind: "rule", title: "Bot B 已有记忆",
    content: "保留当前 Bot 状态", verified: false, enabled: true, pinned: false, obsolete: false,
    createdAt: timestamp, updatedAt: timestamp,
  };
  globalThis.__projectControlWorkbench = {
    workspaces: [], sessions: [], selectSession: async () => {}, setMainView: () => {}, pushToast: () => {},
  };
  globalThis.__projectControlApi = {
    async bots() { return bots; },
    async botSchedules() { return []; },
    async botMemories(botId) { return botId === "bot-b" ? [memoryB] : []; },
    async botMemorySuggestions() { return []; },
    async botUsage() { return null; },
    async executionRuns() { return { items: [], total: 0 }; },
    async botMemoryBudget() {
      return {
        totalBudget: 12288, totalUsed: 0, headerBytes: 0,
        buckets: {
          user: { used: 0, cap: 3072 }, project: { used: 0, cap: 3584 },
          botRule: { used: 0, cap: 2048 }, botExperience: { used: 0, cap: 3584 },
        },
      };
    },
    subscribeSessionStream() { return () => {}; },
  };
  t.after(() => {
    runtime.unmount();
    delete globalThis.__projectControlHooks;
    delete globalThis.__projectControlApi;
    delete globalThis.__projectControlWorkbench;
  });
  installWindow(t);

  const mod = await bundleComponent(t, "BotsPage");
  runtime.mount(mod.BotsPage, {});
  await waitFor(() => textContent(runtime.tree).includes("Bot A"), "Bot 列表加载并选中首个 Bot");

  const newMemory = findElement(runtime.tree, node =>
    node.type === "button" && textContent(node).includes("新建记忆"));
  assert.ok(newMemory, "应渲染新建记忆入口");
  newMemory.props.onClick();
  await waitFor(() => findElement(runtime.tree, node =>
    typeof node.type === "function" && node.type.name === "MemoryEditor"), "打开新建记忆弹窗");

  const editor = findElement(runtime.tree, node =>
    typeof node.type === "function" && node.type.name === "MemoryEditor");
  assert.equal(editor.props.bot.id, "bot-a");
  assert.equal(editor.props.__key, "bot-a:new", "编辑对象变化必须更换弹窗实例，避免复用旧草稿");
  const staleOnSaved = editor.props.onSaved;

  const botB = findElement(runtime.tree, node =>
    node.type === "button" && String(node.props?.className).includes("bot-row")
      && textContent(node).includes("Bot B"));
  assert.ok(botB, "应渲染 Bot B 切换项");
  botB.props.onClick();
  await waitFor(() => !findElement(runtime.tree, node =>
    typeof node.type === "function" && node.type.name === "MemoryEditor"), "切换 Bot 后关闭记忆弹窗");

  staleOnSaved({
    id: "memory-a-stale", botId: "bot-a", workspaceId: "ws", kind: "rule", title: "Bot A 迟到的记忆",
    content: "不能写入 Bot B", verified: false, enabled: true, pinned: false, obsolete: false,
    createdAt: timestamp, updatedAt: timestamp,
  });
  await new Promise(resolve => setTimeout(resolve, 20));
  const rendered = textContent(runtime.tree);
  assert.ok(rendered.includes("Bot B 已有记忆"), "Bot B 的正向状态应保持不变");
  assert.equal(rendered.includes("Bot A 迟到的记忆"), false,
    "Bot A 的旧保存回调不得写入当前 Bot B 的本地记忆列表");
});

test("真实 BotRoundtableView：切换圆桌时旧请求不覆盖当前详情、草稿与 @ 成员按圆桌隔离且支持逐字流式展示", async t => {
  const runtime = createHookRuntime();
  globalThis.__projectControlHooks = runtime;
  const timestamp = "2026-12-27T00:00:00.000Z";
  const makeUsage = () => ({
    callsUsed: 0, inFlightCalls: 1, callBudget: 12, discussionCallLimit: 11, synthesisCallReserve: 1,
    knownInputTokens: 0, knownOutputTokens: 0, knownTotalTokens: 0, hasUnknownUsage: false,
    tokenBudget: null, synthesisTokenReserve: 8000, totalDurationMs: 0,
  });
  const makeMember = (botId, botName) => ({
    roundtableId: "rt", botId, botName, botAvatar: botName.slice(0, 1), botPurpose: "",
    preferredHarnessId: "codex", providerId: "", modelId: "gpt-5.4", role: "member",
    memberSessionId: `sess-${botId}`, externalSessionId: null, isolatedStateDir: null,
    joinedAt: timestamp, removedAt: null, totalDurationMs: 0, totalInputTokens: 0, totalOutputTokens: 0,
  });
  const makeSummary = (id, title) => ({
    id, workspaceId: "ws", workspaceName: "工作空间", title, mode: "deep", plannedRounds: 2,
    hostBotId: "bot-a", fallbackProviderId: "", fallbackModelId: "", status: "proposing",
    archivedAt: null, maxConcurrency: 2, memberTimeoutMs: 60000, tokenBudget: null,
    synthesisTokenReserve: 8000, callBudget: 12, synthesisCallReserve: 1, goalTaskId: null,
    latestArtifactId: null, revision: 1, createdAt: timestamp, updatedAt: timestamp,
    members: [makeMember("bot-a", "架构师"), makeMember("bot-b", "审查官")],
    roundCount: 1, latestArtifactVersion: null, usage: makeUsage(),
  });
  const detailA = {
    ...makeSummary("rt-a", "圆桌 A 架构讨论"),
    rounds: [{
      id: "rnd-a", roundtableId: "rt-a", roundIndex: 1, kind: "full", stage: "proposing",
      pausedFromStage: null, reviewPass: 0, plannedReviewPasses: 1, hostBotId: "bot-a",
      userPrompt: "圆桌 A 的问题", targetBotId: null, confirmedDecisions: [], disputeDigest: [],
      revision: 1, startedAt: timestamp, finishedAt: null, durationMs: 0,
      turns: [{
        id: "trn-a1", roundtableId: "rt-a", roundId: "rnd-a", botId: "bot-a", botName: "架构师", botAvatar: "架",
        memberSessionId: "sess-bot-a", stage: "proposing", reviewPass: 0, attempt: 1,
        idempotencyKey: "k-a1", status: "succeeded", executionMode: "deep_harness",
        harnessId: "codex", providerId: "", modelId: "gpt-5.4", externalSessionId: "ext-a1",
        sessionTurnId: "st-a1", contentMarkdown: "圆桌 A 的正文内容", summaryText: "A 摘要",
        errorMessage: null, inputTokens: 100, outputTokens: 50, durationMs: 500,
        startedAt: timestamp, finishedAt: timestamp,
      }],
    }],
    artifacts: [],
  };
  const detailB = {
    ...makeSummary("rt-b", "圆桌 B 安全评审"),
    rounds: [{
      id: "rnd-b", roundtableId: "rt-b", roundIndex: 1, kind: "full", stage: "proposing",
      pausedFromStage: null, reviewPass: 0, plannedReviewPasses: 1, hostBotId: "bot-a",
      userPrompt: "圆桌 B 的问题", targetBotId: null, confirmedDecisions: [], disputeDigest: [],
      revision: 1, startedAt: timestamp, finishedAt: null, durationMs: 0,
      turns: [{
        id: "trn-b1", roundtableId: "rt-b", roundId: "rnd-b", botId: "bot-a", botName: "架构师", botAvatar: "架",
        memberSessionId: "sess-bot-a", stage: "proposing", reviewPass: 0, attempt: 1,
        idempotencyKey: "k-b1", status: "running", executionMode: "deep_harness",
        harnessId: "codex", providerId: "", modelId: "gpt-5.4", externalSessionId: null,
        sessionTurnId: "st-b1", contentMarkdown: "", summaryText: "",
        errorMessage: null, inputTokens: null, outputTokens: null, durationMs: 0,
        startedAt: timestamp, finishedAt: null,
      }],
    }],
    artifacts: [],
  };

  let resolveSlowA;
  let fetchACount = 0;
  globalThis.__projectControlWorkbench = {
    workspaces: [{ id: "ws", name: "工作空间", kind: "coding" }],
    activeWorkspace: { id: "ws", name: "工作空间", kind: "coding" },
    harnesses: [],
    pushToast: () => {},
  };
  globalThis.__projectControlApi = {
    async botRoundtables() { return [makeSummary("rt-a", "圆桌 A 架构讨论"), makeSummary("rt-b", "圆桌 B 安全评审")]; },
    async botRoundtable(id) {
      if (id === "rt-a") {
        fetchACount += 1;
        if (fetchACount >= 2) {
          return await new Promise(resolve => { resolveSlowA = () => resolve(detailA); });
        }
        return detailA;
      }
      return detailB;
    },
  };
  t.after(() => {
    runtime.unmount();
    delete globalThis.__projectControlHooks;
    delete globalThis.__projectControlApi;
    delete globalThis.__projectControlWorkbench;
  });
  installWindow(t);

  const mod = await bundleComponent(t, "BotRoundtableView");
  runtime.mount(mod.BotRoundtableView, { bots: [] });
  await waitFor(() => textContent(runtime.tree).includes("圆桌 A 的问题"), "初始加载圆桌 A");

  // 在圆桌 A 输入专属草稿
  const textareaA = findElement(runtime.tree, node => node.type === "textarea");
  assert.ok(textareaA, "应渲染输入区");
  textareaA.props.onChange({ target: { value: "只属于圆桌 A 的草稿" } });
  await waitFor(() => findElement(runtime.tree, node => node.type === "textarea")?.props?.value === "只属于圆桌 A 的草稿",
    "圆桌 A 草稿已写入");

  // 触发一次慢速刷新圆桌 A，然后在它返回前立即切换到圆桌 B
  window.dispatchEvent(new CustomEvent("creaone:project-control-updated", { detail: { entity: "roundtable", roundtableId: "rt-a" } }));
  await waitFor(() => typeof resolveSlowA === "function", "已发出慢速圆桌 A 刷新请求");

  const btnB = findElement(runtime.tree, node =>
    node.type === "button" && String(node.props?.className).includes("rt-list-item")
      && textContent(node).includes("圆桌 B 安全评审"));
  assert.ok(btnB, "应渲染圆桌 B 列表项");
  btnB.props.onClick();
  await waitFor(() => textContent(runtime.tree).includes("圆桌 B 的问题"), "切换到圆桌 B 成功");

  // 此时圆桌 A 的迟到响应返回，绝不能覆盖当前圆桌 B 的详情
  resolveSlowA();
  await new Promise(r => setTimeout(r, 30));
  assert.ok(textContent(runtime.tree).includes("圆桌 B 的问题"), "迟到的圆桌 A 请求不得覆盖当前圆桌 B");
  assert.equal(textContent(runtime.tree).includes("圆桌 A 的问题"), false, "圆桌 A 内容不得串入圆桌 B");

  // 验证草稿严格按圆桌隔离：圆桌 B 输入框应为空，输入 B 草稿后切回 A 仍保留 A 草稿
  const textareaB = findElement(runtime.tree, node => node.type === "textarea");
  assert.equal(textareaB.props.value, "", "圆桌 B 不应复用圆桌 A 的草稿");
  textareaB.props.onChange({ target: { value: "圆桌 B 专属草稿" } });

  // 验证 P2-4：运行中的 turn 收到 roundtable_turn_delta 立即逐字流式展示（传入 RoundtableMarkdown 的 content）
  window.dispatchEvent(new CustomEvent("creaone:roundtable-turn-delta", {
    detail: {
      roundtableId: "rt-b", roundId: "rnd-b", turnId: "trn-b1", botId: "bot-a",
      stage: "proposing", delta: "正在流式生成的安全评审正文", content: "正在流式生成的安全评审正文",
      done: false, at: timestamp,
    },
  }));
  await waitFor(() => Boolean(findElement(runtime.tree, node =>
    String(node.props?.content ?? "").includes("正在流式生成的安全评审正文"))),
    "运行中卡片应实时展示流式正文而非等待完成");
  assert.ok(textContent(runtime.tree).includes("正在流式输出"), "应显示流式输出状态指示");

  // 切回圆桌 A（后续 fetch 立即返回），验证 A 的独立草稿完整保留
  fetchACount = 0;
  const btnA = findElement(runtime.tree, node =>
    node.type === "button" && String(node.props?.className).includes("rt-list-item")
      && textContent(node).includes("圆桌 A 架构讨论"));
  btnA.props.onClick();
  await waitFor(() => textContent(runtime.tree).includes("圆桌 A 的问题"), "切回圆桌 A");
  assert.equal(findElement(runtime.tree, node => node.type === "textarea")?.props?.value,
    "只属于圆桌 A 的草稿", "切回圆桌 A 后应完整保留其专属草稿");
});

test("R01 真实 ProjectTasksPane：切换到 B 后详情失败或慢响应时绝不能停止 A，重试后仅操作 B", async t => {
  const runtime = createHookRuntime();
  t.after(() => {
    runtime.unmount();
    delete globalThis.__projectControlHooks;
    delete globalThis.__projectControlApi;
    delete globalThis.__projectControlWorkbench;
  });
  installWindow(t);
  globalThis.__projectControlHooks = runtime;
  const cancelCalls = [];
  const taskA = {
    id: "task-a", workspaceId: "ws-1", workspaceName: "财务空间", title: "核对报表",
    description: "A 的描述", priority: "normal", dueAt: null, status: "in_progress",
    assigneeKind: "agent", assigneeId: "creaone-native", assigneeName: "内置 Agent",
    activeRunId: "run-a", linkedSessionId: null, acceptanceCriteria: [],
    sourceKind: "manual", sourceRef: "", parentId: null, dedupeKey: null,
    hasWaivers: false, revision: 1, archivedAt: null,
    createdAt: "2026-12-27T01:00:00.000Z", updatedAt: "2026-12-27T02:00:00.000Z",
    runs: [], events: [],
  };
  const taskB = {
    ...taskA, id: "task-b", title: "检查导出", description: "B 的描述", activeRunId: "run-b",
    updatedAt: "2026-12-27T01:59:00.000Z",
  };
  let failB = true;
  globalThis.__projectControlWorkbench = {
    workspaces: [{ id: "ws-1", name: "财务空间" }],
    activeWorkspace: { id: "ws-1", name: "财务空间" },
    sessions: [],
    setMainView() {},
    pushToast() {},
  };
  globalThis.__projectControlApi = {
    async projectTasks() { return { items: [taskA, taskB], total: 2 }; },
    async projectTask(id) {
      if (id === "task-b") {
        if (failB) throw new Error("读取 B 失败");
        return taskB;
      }
      return taskA;
    },
    async bots() { return []; },
    async cancelProjectTask(id) {
      cancelCalls.push(id);
      return { ...(id === "task-b" ? taskB : taskA), status: "cancelled", activeRunId: null };
    },
    subscribeSessionStream() { return () => {}; },
  };

  const mod = await bundleComponent(t, "ProjectTasksPane");
  runtime.mount(mod.ProjectTasksPane, {});
  await waitFor(() => textContent(runtime.tree).includes("A 的描述"), "初始加载任务 A 详情");

  // 切换到任务 B，B 详情失败：右侧必须显示 B 标题与重试入口，且停止按钮禁用不可点。
  const rowB = findElement(runtime.tree, node =>
    node.type === "button" && String(node.props?.className ?? "").includes("pc-task-row")
      && textContent(node).includes("检查导出"));
  assert.ok(rowB, "应渲染任务 B 行");
  rowB.props.onClick();
  await waitFor(() => textContent(runtime.tree).includes("暂时无法读取「检查导出」"), "显示 B 失败与重试");
  const stopBtnDisabled = findElement(runtime.tree, node =>
    node.type === "button" && textContent(node).includes("停止"));
  assert.equal(stopBtnDisabled?.props?.disabled, true, "B 未就绪时停止按钮必须禁用");
  stopBtnDisabled?.props?.onClick?.();
  assert.deepEqual(cancelCalls, [], "B 失败期间绝不得对 A 发起任何停止请求");

  // 允许 B 重试成功，点击「重新加载详情」后再停止，目标必须是 task-b
  failB = false;
  const retryBtn = findElement(runtime.tree, node =>
    node.type === "button" && textContent(node).includes("重新加载详情"));
  assert.ok(retryBtn, "应提供重新加载详情按钮");
  retryBtn.props.onClick();
  await waitFor(() => {
    const btn = findElement(runtime.tree, node =>
      node.type === "button" && textContent(node).includes("停止"));
    return Boolean(btn && btn.props.disabled === false);
  }, "B 详情重试成功并恢复可操作");
  const stopBtnEnabled = findElement(runtime.tree, node =>
    node.type === "button" && textContent(node).includes("停止"));
  assert.equal(stopBtnEnabled?.props?.disabled, false);
  stopBtnEnabled.props.onClick();
  await waitFor(() => cancelCalls.length === 1, "停止请求发出");
  assert.deepEqual(cancelCalls, ["task-b"], "停止请求必须指向 task-b");
});

test("R08 真实 BotsPage：切换 Bot 后用量失败与迟到运行回执均不得串到新 Bot 页面", async t => {
  const runtime = createHookRuntime();
  t.after(() => {
    runtime.unmount();
    delete globalThis.__projectControlHooks;
    delete globalThis.__projectControlApi;
    delete globalThis.__projectControlWorkbench;
  });
  installWindow(t);
  globalThis.__projectControlHooks = runtime;
  const botA = {
    id: "bot-a", kind: "project", name: "日报助手", avatar: "", purpose: "日报",
    workspaceId: "ws-1", workspaceName: "默认空间", authorizedWorkspaceIds: [],
    preferredHarnessId: "creaone-native", providerId: "", modelId: "", modelSource: "default",
    reasoning: "auto", skillIds: [], collaborationMode: "auto", allowedHarnesses: ["creaone-native"],
    maxConcurrency: 1, permissionCap: "read_only", autoCreateTaskCards: false, toolPolicyId: "",
    timezone: "Asia/Shanghai", budgetExceededAction: "block_new", enabled: true, revision: 1,
    scheduleState: "enabled", activeRunCount: 0,
    createdAt: "2026-12-27T00:00:00.000Z", updatedAt: "2026-12-27T00:00:00.000Z",
  };
  const botB = { ...botA, id: "bot-b", name: "发布检查", purpose: "检查发布" };
  const schedA = {
    id: "sched-a", botId: "bot-a", jobKind: "weekly_report", enabled: true, prompt: "日报",
    template: "", targetRef: "", fetchBeforeRun: false, workspaceId: "ws-1",
    deliveryMode: "run_record", originSessionId: null, notifyPolicy: "always",
    timezone: "Asia/Shanghai", catchUpPolicy: "latest",
    normalizedRule: { scheduleType: "daily", time: "09:00" },
    nextDueAt: "2026-12-28T01:00:00.000Z", lastSuccessfulCursor: null, cursorGeneration: 0,
    revision: 1, createdAt: "2026-12-27T00:00:00.000Z", updatedAt: "2026-12-27T00:00:00.000Z",
  };
  let resolveRunA;
  let failUsageB = true;
  const serverRuns = { "bot-a": [], "bot-b": [] };
  globalThis.__projectControlWorkbench = {
    workspaces: [{ id: "ws-1", name: "默认空间" }],
    sessions: [],
    activeSession: null,
    pushToast() {},
  };
  globalThis.__projectControlApi = {
    async bots() { return [botA, botB]; },
    async botSchedules(id) { return id === "bot-a" ? [schedA] : []; },
    async botMemories() { return []; },
    async botMemorySuggestions() { return []; },
    async botMemoryBudget() { return null; },
    async executionRuns(query) { return { items: serverRuns[query?.botId] ?? [] }; },
    async botUsage(id) {
      if (id === "bot-a") {
        return {
          botId: "bot-a", day: "2026-12-27", timezone: "Asia/Shanghai",
          calls: 78, inputTokens: 100, outputTokens: 50, durationMs: 75_000,
          cost: { amountUsd: null, status: "unknown", unknownRecords: 0 },
          budgets: {
            tokens: { used: 150, limit: null, exceeded: false },
            calls: { used: 78, limit: null, exceeded: false },
            durationMs: { used: 75_000, limit: null, exceeded: false },
            costUsd: { used: null, limit: null, exceeded: null },
          },
          exceeded: false, action: "block_new",
        };
      }
      if (failUsageB) throw new Error("用量服务暂不可用");
      return {
        botId: "bot-b", day: "2026-12-27", timezone: "Asia/Shanghai",
        calls: 6, inputTokens: 10, outputTokens: 5, durationMs: 12_000,
        cost: { amountUsd: null, status: "unknown", unknownRecords: 0 },
        budgets: {
          tokens: { used: 15, limit: null, exceeded: false },
          calls: { used: 6, limit: null, exceeded: false },
          durationMs: { used: 12_000, limit: null, exceeded: false },
          costUsd: { used: null, limit: null, exceeded: null },
        },
        exceeded: false, action: "block_new",
      };
    },
    runBotScheduleNow() {
      return new Promise(resolve => { resolveRunA = resolve; });
    },
    subscribeSessionStream() { return () => {}; },
  };

  const mod = await bundleComponent(t, "BotsPage");
  runtime.mount(mod.BotsPage, {});
  await waitFor(() => textContent(runtime.tree).includes("78 次"), "初始显示 Bot A 用量");

  // 点击 A 的「立即运行」，响应挂起
  const runNowBtn = findElement(runtime.tree, node =>
    node.type === "button" && textContent(node).includes("立即运行"));
  assert.ok(runNowBtn);
  runNowBtn.props.onClick();
  await waitFor(() => typeof resolveRunA === "function", "A 的立即运行请求已发出");

  // 切换到 B（用量请求失败）
  const rowB = findElement(runtime.tree, node =>
    node.type === "button" && String(node.props?.className ?? "").includes("bot-row")
      && textContent(node).includes("发布检查"));
  assert.ok(rowB);
  rowB.props.onClick();
  await waitFor(() => textContent(runtime.tree).includes("暂时无法读取「发布检查」的用量"), "B 显示独立用量失败提示");
  assert.equal(textContent(runtime.tree).includes("78 次"), false, "B 页面绝不能残留 A 的用量");

  // 放行 A 的运行回执，B 的运行列表绝不能出现 A 的记录
  const lateRunA = {
    id: "run-a-late", botId: "bot-a", taskId: null, scheduleId: "sched-a",
    jobKind: "weekly_report", status: "running", reason: "A 的执行",
    createdAt: "2026-12-27T02:24:00.000Z", updatedAt: "2026-12-27T02:24:00.000Z",
    evidenceRefs: [],
  };
  serverRuns["bot-a"].push(lateRunA);
  resolveRunA(lateRunA);
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(textContent(runtime.tree).includes("A 的执行"), false, "B 页面绝不能混入 A 的迟到执行记录");

  // 单独重试 B 用量
  failUsageB = false;
  const retryUsage = findElement(runtime.tree, node =>
    node.type === "button" && textContent(node).includes("重新读取用量"));
  retryUsage.props.onClick();
  await waitFor(() => textContent(runtime.tree).includes("6 次"), "B 重试成功显示自己的用量");

  // 切回 A，应看到 A 的迟到运行记录恰好落位在 A
  const rowA = findElement(runtime.tree, node =>
    node.type === "button" && String(node.props?.className ?? "").includes("bot-row")
      && textContent(node).includes("日报助手"));
  rowA.props.onClick();
  await waitFor(() => textContent(runtime.tree).includes("A 的执行"), "A 保留了自己的迟到运行记录");
});

test("F01 真实 ProjectTasksPane：改写条件文本后旧验收证据自动失效，不提交到新条件", async t => {
  const runtime = createHookRuntime();
  t.after(() => {
    runtime.unmount();
    delete globalThis.__projectControlHooks;
    delete globalThis.__projectControlApi;
    delete globalThis.__projectControlWorkbench;
  });
  installWindow(t);
  globalThis.__projectControlHooks = runtime;
  const toasts = [];
  const acceptCalls = [];
  let serverTask = {
    id: "task-f01", workspaceId: "ws-1", workspaceName: "默认空间", title: "验收防串",
    description: "", priority: "normal", dueAt: null, status: "pending_acceptance",
    assigneeKind: "agent", assigneeId: "creaone-native", assigneeName: "内置 Agent",
    activeRunId: null, linkedSessionId: null,
    acceptanceCriteria: [
      { id: "c1", text: "导出 CSV 列名完整", required: true, status: "unverified", evidenceRefs: [] },
    ],
    sourceKind: "manual", sourceRef: "", parentId: null, dedupeKey: null,
    hasWaivers: false, revision: 1, archivedAt: null,
    createdAt: "2026-12-28T01:00:00.000Z", updatedAt: "2026-12-28T01:00:00.000Z",
    runs: [], events: [],
  };
  globalThis.__projectControlWorkbench = {
    workspaces: [{ id: "ws-1", name: "默认空间" }],
    activeWorkspace: { id: "ws-1", name: "默认空间" },
    sessions: [],
    setMainView() {},
    pushToast(msg, kind) { toasts.push({ msg, kind }); },
  };
  globalThis.__projectControlApi = {
    async projectTasks() { return { items: [serverTask], total: 1 }; },
    async projectTask() { return serverTask; },
    async bots() { return []; },
    async acceptProjectTask(_id, payload) {
      acceptCalls.push(payload);
      return { ...serverTask, status: "done", revision: serverTask.revision + 1 };
    },
    subscribeSessionStream() { return () => {}; },
  };

  const mod = await bundleComponent(t, "ProjectTasksPane");
  runtime.mount(mod.ProjectTasksPane, {});
  await waitFor(() => textContent(runtime.tree).includes("导出 CSV 列名完整"), "加载待验收任务");

  // 勾选 c1 实测通过并填写旧证据
  const verifyBtn = findElement(runtime.tree, node =>
    node.type === "button" && textContent(node) === "实测通过");
  assert.ok(verifyBtn);
  verifyBtn.props.onClick();
  await waitFor(() => Boolean(findElement(runtime.tree, node =>
    node.type === "input" && node.props?.["aria-label"] === "导出 CSV 列名完整 的证据引用")), "渲染证据输入框");
  const evidenceInput = findElement(runtime.tree, node =>
    node.type === "input" && node.props?.["aria-label"] === "导出 CSV 列名完整 的证据引用");
  evidenceInput.props.onChange({ target: { value: "test:old-csv" } });
  await new Promise(resolve => setTimeout(resolve, 20));

  // 模拟服务端把 c1 文本改写为新条件（修订号升到 2），通过编辑回调触发对账
  const updatedTask = {
    ...serverTask,
    revision: 2,
    acceptanceCriteria: [
      { id: "c1", text: "导出 PDF 支持水印", required: true, status: "unverified", evidenceRefs: [] },
    ],
  };
  serverTask = updatedTask;
  const editBtn = findElement(runtime.tree, node =>
    node.type === "button" && textContent(node).includes("编辑"));
  editBtn.props.onClick();
  await waitFor(() => findElement(runtime.tree, node =>
    typeof node.type === "function" && node.type.name === "EditTaskDialog"), "打开编辑弹窗");
  const editDialog = findElement(runtime.tree, node =>
    typeof node.type === "function" && node.type.name === "EditTaskDialog");
  editDialog.props.onSaved(updatedTask);
  await waitFor(() => textContent(runtime.tree).includes("导出 PDF 支持水印"), "显示新验收条件");

  // 点击确认完成，绝不得把旧证据 test:old-csv 提交给新条件
  const confirmBtn = findElement(runtime.tree, node =>
    node.type === "button" && textContent(node).includes("确认完成"));
  assert.ok(confirmBtn);
  confirmBtn.props.onClick();
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.deepEqual(acceptCalls, [], "改写条件后旧草稿失效，不得自动提交旧证据");
  assert.ok(toasts.some(item => item.msg.includes("已清除") || item.msg.includes("未验证")), "应明确提示用户重新核对");
});

test("F04 真实 ProjectTasksPane：跨页跳转到不在首屏的任务 Z 时不回退 A，找不到显示返回任务列表", async t => {
  const runtime = createHookRuntime();
  t.after(() => {
    runtime.unmount();
    delete globalThis.__projectControlHooks;
    delete globalThis.__projectControlApi;
    delete globalThis.__projectControlWorkbench;
  });
  installWindow(t);
  globalThis.__projectControlHooks = runtime;
  const taskA = {
    ...makeTask(1, "首屏任务 A"), id: "task-a", workspaceId: "ws-1", status: "in_progress", activeRunId: "run-a",
  };
  const taskZ = {
    ...makeTask(99, "第二页任务 Z"), id: "task-z", workspaceId: "ws-1", status: "todo", description: "Z 专属详情",
  };
  globalThis.__projectControlWorkbench = {
    workspaces: [{ id: "ws-1", name: "默认空间" }],
    activeWorkspace: { id: "ws-1", name: "默认空间" },
    sessions: [],
    setMainView() {},
    pushToast() {},
  };
  globalThis.__projectControlApi = {
    async projectTasks() { return { items: [taskA], total: 2, nextBefore: "cursor-2" }; },
    async projectTask(id) {
      if (id === "task-z") return taskZ;
      if (id === "task-a") return taskA;
      throw new Error("任务不存在");
    },
    async bots() { return []; },
    subscribeSessionStream() { return () => {}; },
  };

  const mod = await bundleComponent(t, "ProjectTasksPane");
  runtime.mount(mod.ProjectTasksPane, {});
  await waitFor(() => textContent(runtime.tree).includes("首屏任务 A"), "首屏加载完成");

  // 派发跳转到不在首屏的 task-z
  window.dispatchEvent(new CustomEvent("creaone:focus-task", { detail: { taskId: "task-z" } }));
  await waitFor(() => textContent(runtime.tree).includes("Z 专属详情"), "按编号定位展示 task-z 详情");
  assert.ok(textContent(runtime.tree).includes("已按编号定位"), "应显式标注已按编号定位");
  const stopBtn = findElement(runtime.tree, node =>
    node.type === "button" && textContent(node).includes("停止"));
  assert.equal(stopBtn, null, "不得误显示或开放首屏任务 A 的停止按钮");

  // 派发跳转到不存在的任务，应显示返回任务列表按钮而非回退 A
  window.dispatchEvent(new CustomEvent("creaone:focus-task", { detail: { taskId: "task-missing" } }));
  await waitFor(() => textContent(runtime.tree).includes("无法定位任务卡"), "找不到时显示无法定位提示");
  const backBtn = findElement(runtime.tree, node =>
    node.type === "button" && textContent(node) === "返回任务列表");
  assert.ok(backBtn, "应提供返回任务列表按钮");
  backBtn.props.onClick();
  await waitFor(() => textContent(runtime.tree).includes("首屏任务 A"), "点击返回任务列表后回到首屏");

  // 交互观察项：定位到第二页 Z 后主动搜索，自动退出按编号定位并切回搜索结果 A
  window.dispatchEvent(new CustomEvent("creaone:focus-task", { detail: { taskId: "task-z" } }));
  await waitFor(() => textContent(runtime.tree).includes("已按编号定位"), "重新按编号定位 task-z");
  const searchInput = findElement(runtime.tree, node =>
    node.type === "input" && node.props?.["aria-label"] === "搜索任务卡");
  assert.ok(searchInput, "应渲染任务搜索框");
  searchInput.props.onChange({ target: { value: "首屏任务 A" } });
  await waitFor(() => !textContent(runtime.tree).includes("已按编号定位"), "主动搜索后退出按编号定位");
  await waitFor(() => textContent(runtime.tree).includes("首屏任务 A"), "详情回到搜索结果 A");
});
