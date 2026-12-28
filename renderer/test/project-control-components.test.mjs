/**
 * 用轻量 hooks 运行时直接执行真实 ProjectTasksPane / PersonalAssistantPage 组件，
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
export const MessageSquare = Icon;
export const Pin = Icon;
export const Sparkles = Icon;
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
  "../utils/chatUi": "export const copyTextToClipboard = async () => true;",
  "../utils/appDialog": "export const confirmAction = async () => true; export const chooseOption = async () => 'keep';",
  "../styles/project-control.css": "",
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

test("真实 PersonalAssistantPage：初始化加载唯一助手数据、SSE 仅订阅一次，assistant_updated 与重连均触发刷新", async t => {
  const runtime = createHookRuntime();
  globalThis.__projectControlHooks = runtime;
  let handlers = null;
  let subscribeCount = 0;
  let profileLoads = 0;
  const profile = {
    id: "default",
    name: "小一",
    avatar: "",
    stylePrompt: "简洁直接",
    defaultHarnessId: "creaone-native",
    defaultModelId: "gpt-test",
    permissionCap: "standard",
    authorizedWorkspaceIds: ["ws-1"],
    ambientMemoryEnabled: true,
    proactiveEnabled: true,
    memoryUpkeepEnabled: true,
    dailyTokenBudget: 100000,
    dailyCallBudget: 50,
    dailyDurationMsBudget: 1800000,
    dailyCostBudgetUsd: 5,
    proactiveDailyCap: 10,
    budgetExceededAction: "notify",
    revision: 1,
    updatedAt: "2026-12-28T00:00:00.000Z",
  };
  globalThis.__projectControlWorkbench = {
    workspaces: [{ id: "ws-1", name: "主项目", kind: "project" }],
    selectSession: async () => {},
    setMainView: () => {},
    pushToast: () => {},
  };
  globalThis.__projectControlApi = {
    async assistantProfile() {
      profileLoads += 1;
      return { ...profile, name: profileLoads >= 2 ? "小一 · 已刷新" : "小一" };
    },
    async assistantUsage() {
      return {
        day: "2026-12-28",
        calls: 3,
        totalTokens: 1200,
        durationMs: 5000,
        costUsd: 0.02,
        proactiveRuns: 1,
        dailyTokenBudget: 100000,
        dailyCallBudget: 50,
        dailyDurationMsBudget: 1800000,
        dailyCostBudgetUsd: 5,
        proactiveDailyCap: 10,
      };
    },
    async assistantTopics() { return []; },
    async assistantMemories() { return []; },
    async assistantWatches() { return []; },
    async assistantDrafts() { return []; },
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

  const mod = await bundleComponent(t, "PersonalAssistantPage");
  runtime.mount(mod.PersonalAssistantPage, {});
  assert.ok(handlers, "挂载后应建立全局 SSE 订阅");
  assert.equal(subscribeCount, 1, "SSE 订阅只建立一次");

  handlers.onOpen();
  await waitFor(() => textContent(runtime.tree).includes("小一"), "渲染助手名称");
  assert.equal(profileLoads, 1, "首次建连 onOpen 不重复拉取");
  assert.ok(textContent(runtime.tree).includes("话题"), "应渲染话题标签页");
  assert.ok(textContent(runtime.tree).includes("记忆"), "应渲染记忆标签页");
  assert.ok(textContent(runtime.tree).includes("跟进与提醒"), "应渲染跟进与提醒标签页");
  assert.ok(textContent(runtime.tree).includes("待确认"), "应渲染待确认标签页");

  handlers.onAssistantUpdated({ entity: "profile", action: "updated" });
  await waitFor(() => profileLoads >= 2 && textContent(runtime.tree).includes("小一 · 已刷新"), "assistant_updated 触发刷新");
  assert.equal(subscribeCount, 1, "数据刷新不得重建 SSE 订阅");

  handlers.onOpen();
  await waitFor(() => profileLoads >= 3, "重连 onOpen 兜底刷新");
});
