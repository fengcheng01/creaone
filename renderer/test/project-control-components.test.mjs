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
  "../utils/schedulePreview": "export const nextScheduleDuePreview = () => '预览';",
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
  globalThis.window = {
    setTimeout: (...args) => setTimeout(...args),
    clearTimeout: (...args) => clearTimeout(...args),
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => true,
  };
  t.after(() => {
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
