/**
 * 用轻量 hooks 运行时直接执行真实 ProjectTasksPane / PersonalAssistantPage 组件，
 * 验证全局 SSE 订阅生命周期、重连刷新和已加载分页保留。
 */

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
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
  let unmounted = false;

  const render = () => {
    if (unmounted) return;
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
    if (unmounted || scheduled) return;
    scheduled = true;
    queueMicrotask(() => {
      scheduled = false;
      if (unmounted) return;
      render();
    });
  };
  const sameDeps = (left, right) => left && right && left.length === right.length
    && left.every((value, index) => Object.is(value, right[index]));

  const runtime = {
    slots,
    get tree() { return tree; },
    mount(Component, initialProps) {
      unmounted = false;
      component = Component;
      props = initialProps;
      render();
      return runtime;
    },
    unmount() {
      unmounted = true;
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
export const useId = () => "test-uid";
export const memo = (fn) => fn;
export default { useState, useRef, useCallback, useMemo, useEffect, useLayoutEffect, useId, memo };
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
export const Cpu = Icon;
export const Download = Icon;
export const ExternalLink = Icon;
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
  "../utils/taskFocus": "export const peekTaskFocus = () => null; export const clearTaskFocus = () => {}; export const rememberTaskFocus = () => {};",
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

test("真实 AssistantChatHeader（A04）：基于运行中/下一轮双态显示、真实模型下拉（无自由文本）与恢复默认", async t => {
  const runtime = createHookRuntime();
  globalThis.__projectControlHooks = runtime;
  let clearedSessionId = null;
  let updatedProfilePatch = null;
  let switchCalls = [];
  let profile = {
    id: "default", name: "小一", avatar: "", stylePrompt: "",
    defaultHarnessId: "creaone-native", defaultProviderId: "prov-a", defaultModelId: "model-a",
    defaultModelSource: "native", defaultReasoning: "auto", permissionCap: "standard",
    authorizedWorkspaceIds: ["ws-a"], timezone: "Asia/Shanghai",
    dailyTokenBudget: 100000, dailyCallBudget: 50, dailyDurationMsBudget: null, dailyCostBudgetUsd: null,
    budgetExceededAction: "pause_proactive", proactiveDailyCap: 10, memoryUpkeepDailyCap: 2,
    ambientMemoryEnabled: true, proactiveEnabled: true, memoryUpkeepEnabled: false,
    lastMemoryUpkeepAt: null, nextMemoryUpkeepAt: null, revision: 2,
    createdAt: "2026-12-28T00:00:00.000Z", updatedAt: "2026-12-28T00:00:00.000Z",
  };
  let topic = {
    sessionId: "topic-home", topicKind: "home", title: "主对话", workspaceId: null,
    overrideEngine: { harnessId: "creaone-native", providerId: "prov-a", modelId: "model-a", modelSource: "native" },
    queuedEngine: { harnessId: "claude-code", providerId: "conn-shared", modelId: "sonnet-shared", modelSource: "creaone" },
    runningEngine: { turnId: "turn-live-1", harnessId: "creaone-native", providerId: "prov-a", modelId: "model-a", modelSource: "native" },
    lastExecutedEngine: { harnessId: "creaone-native", providerId: "prov-a", modelId: "model-a", modelSource: "native" },
    nextEngine: { harnessId: "claude-code", providerId: "conn-shared", modelId: "sonnet-shared", modelSource: "creaone" },
    createdAt: "2026-12-28T00:00:00.000Z", updatedAt: "2026-12-28T00:00:00.000Z",
  };
  const mockConnections = [
    {
      id: "conn-shared",
      name: "团队共享网关",
      providerName: "Anthropic",
      automatic: false,
      protocol: "anthropic",
      supportedHarnesses: ["claude-code"],
      models: ["sonnet-shared"],
    },
  ];
  globalThis.__projectControlWorkbench = {
    workspaces: [
      { id: "ws-a", name: "Alpha", kind: "coding" },
      { id: "ws-b", name: "Beta", kind: "coding" },
    ],
    harnesses: [
      { id: "creaone-native", name: "CreaOne 内置", models: [] },
      { id: "claude-code", name: "Claude Code", models: [{ id: "native-opus", label: "Opus" }] },
    ],
    models: [
      { id: "prov-a", name: "供应商A", models: ["model-a"] },
      { id: "prov-b", name: "供应商B", models: ["model-b"] },
    ],
    agentModelConnections: mockConnections,
    setMainView() {}, toggleRightPanel() {}, rightCollapsed: false, pushToast() {},
  };
  globalThis.__projectControlApi = {
    async assistantProfile() { return profile; },
    async assistantTopics() { return [topic]; },
    async listAgentModelConnections() { return mockConnections; },
    async switchAssistantEngine(sid, scope, spec) {
      switchCalls.push({ sid, scope, spec });
      topic = { ...topic, queuedEngine: spec, nextEngine: spec };
      return { topic };
    },
    async clearAssistantTopicEngine(sid) {
      clearedSessionId = sid;
      topic = {
        ...topic,
        overrideEngine: null,
        queuedEngine: null,
        runningEngine: null,
        nextEngine: { harnessId: "creaone-native", providerId: "prov-a", modelId: "model-a", modelSource: "native" },
      };
      return topic;
    },
    async updateAssistantProfile(patch) {
      updatedProfilePatch = patch;
      profile = { ...profile, ...patch, revision: profile.revision + 1 };
      return profile;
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

  const mod = await bundleComponent(t, "AssistantChatOverlay");
  runtime.mount(mod.AssistantChatHeader, { sessionId: "topic-home", topicKind: "home", sessionTitle: "日常协作" });
  await waitFor(() => textContent(runtime.tree).includes("运行中：") && textContent(runtime.tree).includes("下一轮："), "同时展示真实运行中与下一轮底座");
  assert.ok(textContent(runtime.tree).includes("运行中：model-a · 供应商A（内置）"));
  assert.ok(textContent(runtime.tree).includes("下一轮：sonnet-shared · 团队共享网关 → Claude Code"));

  // 打开底座切换浮层：不得存在自由文本模型 <input>，必须通过真实 <select> 选择并提交真实 providerId。
  const engineBtn = findElement(runtime.tree, node => node.type === "button" && node.props?.["aria-label"] === "切换助手底座");
  engineBtn.props.onClick();
  await waitFor(() => textContent(runtime.tree).includes("切换执行底座"), "展开底座浮层");
  const freeTextInput = findElement(runtime.tree, node => node.type === "input");
  assert.equal(freeTextInput, null, "底座切换浮层严禁保留自由文本模型输入框");
  const modelSelect = findElement(runtime.tree, node => node.type === "select" && node.props?.["aria-label"] === "选择模型");
  assert.ok(modelSelect, "必须提供真实模型下拉框");
  modelSelect.props.onChange({ target: { value: "claude-code::creaone::conn-shared::sonnet-shared" } });
  await new Promise(resolve => setTimeout(resolve, 10));
  const applyBtn = findElement(runtime.tree, node => node.type === "button" && textContent(node).includes("应用切换"));
  applyBtn.props.onClick();
  await waitFor(() => switchCalls.length === 1 && !textContent(runtime.tree).includes("切换执行底座"), "提交真实共享连接底座");
  assert.deepEqual(switchCalls[0].spec, {
    harnessId: "claude-code",
    providerId: "conn-shared",
    modelId: "sonnet-shared",
    modelSource: "creaone",
  });

  // 点击授权胶囊，展开后勾选 ws-b 并保存。
  const authBtn = findElement(runtime.tree, node => node.type === "button" && node.props?.["aria-label"] === "调整授权范围");
  assert.ok(authBtn);
  authBtn.props.onClick();
  await waitFor(() => textContent(runtime.tree).includes("授权范围与权限上限"), "展开授权浮层");
  const betaCheckbox = findElement(runtime.tree, node => node.type === "input" && node.props?.type === "checkbox" && !node.props?.checked);
  assert.ok(betaCheckbox);
  betaCheckbox.props.onChange();
  await new Promise(resolve => setTimeout(resolve, 10));
  const saveAuthBtn = findElement(runtime.tree, node => node.type === "button" && textContent(node).includes("保存授权"));
  saveAuthBtn.props.onClick();
  await waitFor(() => Boolean(updatedProfilePatch) && !textContent(runtime.tree).includes("授权范围与权限上限"), "提交保存授权并关闭浮层");
  assert.deepEqual(updatedProfilePatch.authorizedWorkspaceIds, ["ws-a", "ws-b"]);

  // 等 saving 状态释放后点击「恢复默认」清除临时覆盖与待生效切换。
  await waitFor(() => {
    const btn = findElement(runtime.tree, node => node.type === "button" && textContent(node).includes("恢复默认"));
    return Boolean(btn && !btn.props?.disabled);
  }, "恢复默认按钮可点击");
  const resetBtn = findElement(runtime.tree, node => node.type === "button" && textContent(node).includes("恢复默认"));
  assert.ok(resetBtn, "存在临时或待生效底座时必须显示恢复默认按钮");
  resetBtn.props.onClick();
  await waitFor(() => clearedSessionId === "topic-home" && !textContent(runtime.tree).includes("运行中："), "恢复助手默认底座");
});

test("assistantRouting 纯工具：助手话题剥离旧 composer 字段、普通项目原样保留、共享连接不生成空厂商项", async t => {
  const dir = mkdtempSync(join(tmpdir(), "creaone-pa-route-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const outfile = join(dir, "assistantRouting.mjs");
  const entry = join(fileURLToPath(new URL("../src/utils/", import.meta.url)), "assistantRouting.ts");
  await esbuild.build({ entryPoints: [entry], bundle: true, format: "esm", platform: "browser", outfile });
  const mod = await import(pathToFileURL(outfile).href);

  const rawPayload = {
    content: "hello",
    scene: "default",
    harnessId: "claude-code",
    providerId: "old-prov",
    modelId: "old-model",
    modelSource: "creaone",
  };
  const sanitized = mod.sanitizeOutgoingEngineFields(true, rawPayload);
  assert.equal("harnessId" in sanitized, false);
  assert.equal("providerId" in sanitized, false);
  assert.equal("modelId" in sanitized, false);
  assert.equal("modelSource" in sanitized, false);
  assert.equal(sanitized.content, "hello");
  assert.equal(sanitized.scene, "default");

  const normalPayload = mod.sanitizeOutgoingEngineFields(false, rawPayload);
  assert.deepEqual(normalPayload, rawPayload);

  const choices = mod.buildAssistantModelChoices({
    harnessId: "claude-code",
    harnesses: [{ id: "claude-code", name: "Claude Code", models: [{ id: "opus", label: "Opus" }] }],
    connections: [
      { id: "", name: "空ID连接", providerName: "Bad", supportedHarnesses: ["claude-code"], models: ["x"] },
      { id: "conn-1", name: "有效连接", providerName: "Anthropic", supportedHarnesses: ["claude-code"], models: ["sonnet-4"] },
      { id: "conn-other", name: "不兼容连接", providerName: "Other", supportedHarnesses: ["codex"], models: ["gpt-x"] },
    ],
  });
  assert.ok(choices.every(item => item.spec.modelSource !== "creaone" || Boolean(item.spec.providerId)));
  assert.ok(choices.some(item => item.spec.providerId === "conn-1" && item.spec.modelId === "sonnet-4"));
  assert.ok(!choices.some(item => item.spec.providerId === "conn-other"));
  assert.ok(choices.some(item => item.spec.modelSource === "native" && item.spec.modelId === "opus"));
});

test("P1-03 竞态与导航：AssistantTopicInlineCards A 慢 B 快丢弃迟到响应，侧栏优先调用 openAssistantSpace", async t => {
  const runtime = createHookRuntime();
  globalThis.__projectControlHooks = runtime;
  let resolveSlowA;
  const openedSpaces = [];
  globalThis.__projectControlWorkbench = {
    workspaces: [{ id: "ws-a", name: "Alpha", kind: "coding" }],
    activeSession: { id: "topic-a" },
    runtimeStatus: "online",
    selectSession: async () => {},
    setMainView() {},
    openAssistantSpace: (tab) => openedSpaces.push(tab),
    pushToast() {},
  };
  globalThis.__projectControlApi = {
    async assistantProfile() { return { id: "default", name: "小一", authorizedWorkspaceIds: ["ws-a"], permissionCap: "standard", revision: 1 }; },
    async assistantDrafts(topicId) {
      if (topicId === "topic-a") {
        await new Promise(resolve => { resolveSlowA = resolve; });
        return [{
          id: "d-old-a", topicId: "topic-a", draftKind: "project_task", title: "来自A的旧草案", summary: "A",
          payload: {}, status: "pending", revision: 1, idempotencyKey: "ka", workspaceId: "ws-a",
          resultEntityKind: null, resultEntityId: null, executionRunId: null, outboxId: null,
          expiresAt: "2026-12-29T00:00:00.000Z", createdAt: "2026-12-28T00:00:00.000Z", resolvedAt: null,
        }];
      }
      return [{
        id: "d-new-b", topicId: "topic-b", draftKind: "project_task", title: "来自B的新草案", summary: "B",
        payload: {}, status: "pending", revision: 1, idempotencyKey: "kb", workspaceId: "ws-a",
        resultEntityKind: null, resultEntityId: null, executionRunId: null, outboxId: null,
        expiresAt: "2026-12-29T00:00:00.000Z", createdAt: "2026-12-28T00:00:00.000Z", resolvedAt: null,
      }];
    },
    async assistantTopics() { return []; },
    async assistantWatches() { return []; },
    subscribeSessionStream() { return () => {}; },
  };
  t.after(() => {
    runtime.unmount();
    delete globalThis.__projectControlHooks;
    delete globalThis.__projectControlApi;
    delete globalThis.__projectControlWorkbench;
  });
  installWindow(t);

  const mod = await bundleComponent(t, "AssistantChatOverlay");
  runtime.mount(mod.AssistantTopicInlineCards, { sessionId: "topic-a" });
  runtime.mount(mod.AssistantTopicInlineCards, { sessionId: "topic-b" });
  await waitFor(() => textContent(runtime.tree).includes("来自B的新草案"), "先渲染 B 草案");
  resolveSlowA?.();
  await new Promise(resolve => setTimeout(resolve, 25));
  assert.ok(!textContent(runtime.tree).includes("来自A的旧草案"), "A 迟到响应不得覆盖 B 卡片");

  const sideMod = await bundleComponent(t, "AssistantSidebarSection");
  const sideRuntime = createHookRuntime();
  globalThis.__projectControlHooks = sideRuntime;
  sideRuntime.mount(sideMod.AssistantSidebarSection, {});
  const botBtn = findElement(sideRuntime.tree, node => node.type === "button" && node.props?.className === "pa-sidebar-identity");
  botBtn.props.onClick();
  sideRuntime.unmount();
  assert.deepEqual(openedSpaces, ["topics"], "侧栏唯一入口应通过工作台导航状态打开助手主页");
});

test("P1-08 & P1-09 PersonalAssistantPage：清空项目禁用确认禁回退、成本 step=0.01 与记忆搜索不重建 SSE", async t => {
  const runtime = createHookRuntime();
  globalThis.__projectControlHooks = runtime;
  let sseSubCount = 0;
  let memoryListCalls = 0;
  globalThis.__projectControlWorkbench = {
    workspaces: [{ id: "ws-a", name: "Alpha", kind: "coding" }],
    harnesses: [{ id: "creaone-native", name: "内置", models: [] }],
    models: [],
    agentModelConnections: [],
    assistantActiveTab: "drafts",
    setAssistantActiveTab(next) { globalThis.__projectControlWorkbench.assistantActiveTab = next; },
    selectSession: async () => {},
    setMainView() {},
    pushToast() {},
  };
  globalThis.__projectControlApi = {
    async assistantProfile() {
      return {
        id: "default", name: "小一", avatar: "", stylePrompt: "",
        defaultHarnessId: "creaone-native", defaultProviderId: "", defaultModelId: "",
        defaultModelSource: "default", defaultReasoning: "auto", permissionCap: "standard",
        authorizedWorkspaceIds: ["ws-a"], timezone: "Asia/Shanghai",
        dailyTokenBudget: 200000, dailyCallBudget: 120, dailyDurationMsBudget: 3600000, dailyCostBudgetUsd: 2.0,
        budgetExceededAction: "pause_proactive", proactiveDailyCap: 24, memoryUpkeepDailyCap: 2,
        ambientMemoryEnabled: true, proactiveEnabled: false, memoryUpkeepEnabled: false,
        lastMemoryUpkeepAt: null, nextMemoryUpkeepAt: null, revision: 3,
        createdAt: "2026-12-28T00:00:00.000Z", updatedAt: "2026-12-28T00:00:00.000Z",
      };
    },
    async assistantUsage() {
      return {
        day: "2026-12-28", timezone: "Asia/Shanghai", inputTokens: 0, outputTokens: 0, totalTokens: 0,
        calls: 0, durationMs: 0, costUsd: null, knownCostUsd: 1.5, costIncomplete: true,
        proactiveRuns: 0, memoryUpkeepRuns: 0, exceeded: false, proactiveCapExceeded: false, memoryUpkeepCapExceeded: false, reasons: [],
      };
    },
    async assistantTopics() { return []; },
    async assistantMemories() { memoryListCalls += 1; return []; },
    async assistantWatches() { return []; },
    async assistantDrafts() {
      return [{
        id: "d-clear-1", topicId: "home", originMessageId: null, workspaceId: "ws-a",
        draftKind: "project_task", title: "测试清空项目", summary: "s", payload: {},
        status: "pending", revision: 1, idempotencyKey: "k-clr",
        resultEntityKind: null, resultEntityId: null, executionRunId: null, outboxId: null,
        expiresAt: "2026-12-29T00:00:00.000Z", createdAt: "2026-12-28T00:00:00.000Z", resolvedAt: null,
      }];
    },
    subscribeSessionStream() { sseSubCount += 1; return () => {}; },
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
  await waitFor(() => textContent(runtime.tree).includes("测试清空项目"), "渲染活动页草案");
  assert.ok(textContent(runtime.tree).includes("已知成本：≥ $1.50（部分未知）"), "不完整成本应诚实显示下界");

  // 清空项目选择器后，确认按钮必须禁用（不会回退原 workspaceId）。
  const sel = findElement(runtime.tree, node => node.type === "select" && node.props?.["aria-label"] === "选择目标项目");
  sel.props.onChange({ target: { value: "" } });
  await waitFor(() => {
    const btn = findElement(runtime.tree, node => node.type === "button" && textContent(node).includes("确认并执行"));
    return Boolean(btn?.props?.disabled);
  }, "清空项目后确认按钮必须禁用");

  // 打开设置弹窗：确认不再渲染已退役的每日成本/时长/主动次数上限与超限策略控件。
  const settingsBtn = findElement(runtime.tree, node => node.type === "button" && textContent(node).includes("助手设置"));
  settingsBtn.props.onClick();
  await waitFor(() => Boolean(findElement(runtime.tree, node => typeof node.type === "function" && node.type.name === "AssistantSettingsDialog")), "打开设置弹窗");
  const dialogEl = findElement(runtime.tree, node => typeof node.type === "function" && node.type.name === "AssistantSettingsDialog");
  const dialogRuntime = createHookRuntime();
  globalThis.__projectControlHooks = dialogRuntime;
  dialogRuntime.mount(dialogEl.type, dialogEl.props);
  assert.equal(findElement(dialogRuntime.tree, node => node.type === "input" && node.props?.min === 0.01), null, "不应再渲染每日成本上限输入框");
  assert.ok(!textContent(dialogRuntime.tree).includes("超限处理策略"), "不应再渲染超限处理策略");
  assert.ok(!textContent(dialogRuntime.tree).includes("仅在预算充足时"), "不应再包含旧预算提示文案");
  assert.ok(textContent(dialogRuntime.tree).includes("启用定期整理记忆"), "应保留独立的记忆整理开关");
  dialogRuntime.unmount();
  globalThis.__projectControlHooks = runtime;

  // 搜索记忆不应重建 SSE 订阅。
  assert.equal(sseSubCount, 1);
  assert.equal(memoryListCalls, 1);
});

test("真实 AssistantTopicInlineCards（A08）：对话内未选项目拦确认、选项目确认后展示结果卡并支持停止/撤销", async t => {
  const runtime = createHookRuntime();
  globalThis.__projectControlHooks = runtime;
  const toasts = [];
  const confirmCalls = [];
  const cancelCalls = [];
  const watchPatches = [];
  let drafts = [{
    id: "draft-inline-1", topicId: "topic-home", originMessageId: null, workspaceId: null,
    draftKind: "project_task", title: "修复路径编码", summary: "请选择目标已授权项目",
    payload: {}, status: "pending", revision: 1, idempotencyKey: "k-inline-1",
    resultEntityKind: null, resultEntityId: null, executionRunId: null, outboxId: null,
    expiresAt: "2026-12-29T00:00:00.000Z", createdAt: "2026-12-28T00:00:00.000Z", resolvedAt: null,
  }];
  let tasks = {};
  let watches = [{
    id: "w-inline-1", kind: "periodic", title: "每日站会提醒", prompt: "开会",
    workspaceId: "ws-a", originTopicId: "topic-home",
    rule: { scheduleType: "daily", time: "09:00" }, timezone: "Asia/Shanghai",
    stopPolicy: "manual", watchCondition: { reminderOnly: true }, checkMode: "lightweight_probe",
    notifyPolicy: "always", catchUpPolicy: "latest", enabled: true, nextDueAt: null,
    cursorGeneration: 0, lastResult: null, idempotencyKey: "w-k-1", revision: 1,
    createdAt: "2026-12-28T00:00:00.000Z", updatedAt: "2026-12-28T00:00:00.000Z",
  }];
  globalThis.__projectControlWorkbench = {
    workspaces: [
      { id: "ws-a", name: "Alpha", kind: "coding" },
      { id: "ws-b", name: "Beta", kind: "coding" },
    ],
    selectSession: async () => {},
    setMainView() {},
    pushToast(msg, level) { toasts.push({ msg, level }); },
  };
  globalThis.__projectControlApi = {
    async assistantProfile() {
      return { id: "default", name: "小一", authorizedWorkspaceIds: ["ws-a", "ws-b"], permissionCap: "standard", revision: 1 };
    },
    async assistantDrafts() { return drafts; },
    async assistantWatches() { return watches; },
    async projectTask(id) { return tasks[id]; },
    async confirmAssistantDraft(id, payload) {
      confirmCalls.push({ id, payload });
      drafts = [{
        ...drafts[0], status: "confirmed", workspaceId: payload.workspaceId,
        resultEntityKind: "project_task", resultEntityId: "task-created-1", revision: 2,
      }];
      tasks["task-created-1"] = {
        id: "task-created-1", workspaceId: payload.workspaceId, workspaceName: "Beta",
        title: "修复路径编码", status: "in_progress", linkedSessionId: "exec-session-9", revision: 2,
      };
      return { draft: drafts[0], duplicate: false, taskId: "task-created-1" };
    },
    async cancelProjectTask(id, rev, reason) {
      cancelCalls.push({ id, rev, reason });
      tasks[id] = { ...tasks[id], status: "cancelled", revision: rev + 1 };
      return tasks[id];
    },
    async updateAssistantWatch(id, patch) {
      watchPatches.push({ id, patch });
      watches = watches.map(w => w.id === id ? { ...w, ...patch, revision: w.revision + 1 } : w);
      return watches[0];
    },
    async deleteAssistantWatch() { watches = []; return { id: "w-inline-1" }; },
    subscribeSessionStream() { return () => {}; },
  };
  t.after(() => {
    runtime.unmount();
    delete globalThis.__projectControlHooks;
    delete globalThis.__projectControlApi;
    delete globalThis.__projectControlWorkbench;
  });
  installWindow(t);

  const mod = await bundleComponent(t, "AssistantChatOverlay");
  runtime.mount(mod.AssistantTopicInlineCards, { sessionId: "topic-home" });
  await waitFor(() => textContent(runtime.tree).includes("修复路径编码"), "渲染待确认草案卡");

  // 未选项目直接点确认 -> 必须拦截并提示，不发请求。
  const confirmBtn = findElement(runtime.tree, node => node.type === "button" && textContent(node).includes("确认并执行"));
  assert.ok(confirmBtn);
  confirmBtn.props.onClick();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(confirmCalls.length, 0, "未选目标项目不得提交确认");
  assert.ok(toasts.some(item => item.msg.includes("显式选定目标项目")));

  // 选择 Beta 后确认 -> 渲染结果卡（进行中 + 停止/撤销 + 打开执行会话）。
  const wsSelect = findElement(runtime.tree, node => node.type === "select" && node.props?.["aria-label"] === "选择目标项目");
  assert.ok(wsSelect);
  wsSelect.props.onChange({ target: { value: "ws-b" } });
  await new Promise(resolve => setTimeout(resolve, 10));
  const confirmBtn2 = findElement(runtime.tree, node => node.type === "button" && textContent(node).includes("确认并执行"));
  confirmBtn2.props.onClick();
  await waitFor(() => textContent(runtime.tree).includes("停止/撤销") && textContent(runtime.tree).includes("打开执行会话"), "显示结果与停止/撤销卡");
  assert.equal(confirmCalls[0].payload.workspaceId, "ws-b");

  // 点击停止/撤销。
  const stopBtn = findElement(runtime.tree, node => node.type === "button" && textContent(node).includes("停止/撤销"));
  stopBtn.props.onClick();
  await waitFor(() => cancelCalls.length === 1 && textContent(runtime.tree).includes("已取消"), "停止/撤销任务");
  assert.equal(cancelCalls[0].id, "task-created-1");

  // 点击守望暂停。
  const pauseWatchBtn = findElement(runtime.tree, node => node.type === "button" && textContent(node).includes("暂停"));
  pauseWatchBtn.props.onClick();
  await waitFor(() => watchPatches.length === 1 && watchPatches[0].patch.enabled === false, "暂停提醒/守望");
});

test("真实 AssistantSidebarSection（A10）：单行 Bot 入口，话题及四个功能 tab 保留在主页", async t => {
  const runtime = createHookRuntime();
  globalThis.__projectControlHooks = runtime;
  const views = [];
  const switchedTabs = [];
  let profileCalls = 0;
  let hiddenDataCalls = 0;
  const onTabEvent = (e) => switchedTabs.push(e.detail?.tab);
  installWindow(t);
  window.addEventListener("creaone:assistant-tab", onTabEvent);
  t.after(() => {
    globalThis.window?.removeEventListener("creaone:assistant-tab", onTabEvent);
    runtime.unmount();
    delete globalThis.__projectControlHooks;
    delete globalThis.__projectControlApi;
    delete globalThis.__projectControlWorkbench;
  });
  globalThis.__projectControlWorkbench = {
    mainView: "chat",
    setMainView: (view) => { views.push(view); },
  };
  globalThis.__projectControlApi = {
    async assistantProfile() { profileCalls++; return { id: "default", name: "研发助手" }; },
    async assistantTopics() { hiddenDataCalls++; return []; },
    async assistantDrafts() { hiddenDataCalls++; return []; },
    subscribeSessionStream() { return () => {}; },
  };
  const mod = await bundleComponent(t, "AssistantSidebarSection");
  runtime.mount(mod.AssistantSidebarSection, {});
  await waitFor(() => textContent(runtime.tree).includes("研发助手"), "渲染用户自定义助手名称");
  assert.equal(textContent(runtime.tree), "研发助手", "左侧仅显示名称，不重复显示功能入口、话题与副标题");
  assert.ok(profileCalls > 0);
  assert.equal(hiddenDataCalls, 0, "侧栏不再额外读取话题和待确认草案");
  const botBtn = findElement(runtime.tree, node => node.type === "button" && node.props?.className === "pa-sidebar-identity");
  assert.equal(botBtn.props["aria-current"], undefined);
  botBtn.props.onClick();
  assert.equal(views.at(-1), "assistant");
  assert.equal(switchedTabs.at(-1), "topics");
  globalThis.__projectControlWorkbench.mainView = "assistant";
  runtime.mount(mod.AssistantSidebarSection, {});
  assert.equal(findElement(runtime.tree, node => node.type === "button" && node.props?.className === "pa-sidebar-identity").props["aria-current"], "page");
});

test("R09：守望时区格式化（上海/夏令时切换）与四态徽标（运行中/全局已暂停/已暂停/已结束）", async t => {
  const dir = mkdtempSync(join(tmpdir(), "creaone-pa-watch-fmt-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const outfile = join(dir, "assistantWatchFormat.mjs");
  const entry = join(fileURLToPath(new URL("../src/utils/", import.meta.url)), "assistantWatchFormat.ts");
  await esbuild.build({ entryPoints: [entry], bundle: true, format: "esm", platform: "browser", outfile });
  const mod = await import(pathToFileURL(outfile).href);

  // 上海时区 01:00 UTC => 09:00 (Asia/Shanghai)
  assert.equal(mod.formatWatchNextDue("2026-12-29T01:00:00.000Z", "Asia/Shanghai"), "2026-12-29 09:00 (Asia/Shanghai)");
  // 纽约冬令时 (-05:00) 与夏令时 (-04:00)
  assert.equal(mod.formatWatchNextDue("2026-01-15T14:00:00.000Z", "America/New_York"), "2026-01-15 09:00 (America/New_York)");
  assert.equal(mod.formatWatchNextDue("2026-07-15T13:00:00.000Z", "America/New_York"), "2026-07-15 09:00 (America/New_York)");
  // 非法时区安全回退 UTC
  assert.equal(mod.formatWatchNextDue("2026-12-29T01:00:00.000Z", "Invalid/Zone"), "2026-12-29 01:00 (UTC)");

  const baseWatch = {
    enabled: true, stopPolicy: "manual", rule: { scheduleType: "daily", time: "09:00" },
    watchCondition: {}, cursorGeneration: 0, lastResult: null,
  };
  assert.equal(mod.resolveWatchStatusLabel(baseWatch, true), "运行中");
  assert.equal(mod.resolveWatchStatusLabel(baseWatch, false), "全局已暂停");
  assert.equal(mod.resolveWatchStatusLabel({ ...baseWatch, enabled: false }, true), "已暂停");
  assert.equal(
    mod.resolveWatchStatusLabel({ ...baseWatch, enabled: false, stopPolicy: "once_on_trigger", cursorGeneration: 1 }, true),
    "已结束",
  );
  assert.equal(
    mod.resolveWatchStatusLabel({
      ...baseWatch, enabled: false, stopPolicy: "until_at",
      watchCondition: { untilAt: "2026-12-28T10:00:00.000Z" },
    }, true, Date.parse("2026-12-28T12:00:00.000Z")),
    "已结束",
  );
  // T09：once_on_trigger 仅建立基线（有 lastResult、无 outboxId、cursorGeneration=0）后手动暂停必须显示「已暂停」。
  assert.equal(
    mod.resolveWatchStatusLabel({
      ...baseWatch,
      enabled: false,
      stopPolicy: "once_on_trigger",
      cursorGeneration: 0,
      lastResult: { at: "2026-12-28T12:00:00.000Z", summary: "已建立文件修改时间基线" },
    }, true),
    "已暂停",
  );
});

test("T05：连续多条通知与流式回答中途通知刷新后各自独立，证据与任务入口互不串扰且同 ID 去重", async t => {
  const dir = mkdtempSync(join(tmpdir(), "creaone-pa-harness-meta-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const outfile = join(dir, "harness.mjs");
  const entry = join(fileURLToPath(new URL("../src/utils/", import.meta.url)), "harness.ts");
  await esbuild.build({ entryPoints: [entry], bundle: true, format: "esm", platform: "browser", outfile });
  const mod = await import(pathToFileURL(outfile).href);

  const entries = mod.projectEventsToChatEntries([
    {
      id: "notify-1",
      sessionId: "topic-home",
      seq: 1,
      role: "assistant",
      type: "assistant_message",
      createdAt: "2026-12-28T12:00:00.000Z",
      payload: {
        content: "**项目A构建告警**",
        watchId: "watch-a",
        taskId: "task-a",
        runId: "run-a",
        workspaceId: "ws-a",
        evidence: { project: "A", exitCode: 1 },
      },
    },
    {
      id: "notify-2",
      sessionId: "topic-home",
      seq: 2,
      role: "assistant",
      type: "assistant_message",
      createdAt: "2026-12-28T12:00:01.000Z",
      payload: {
        content: "**项目B发布完成**",
        watchId: "watch-b",
        taskId: "task-b",
        runId: "run-b",
        workspaceId: "ws-b",
        evidence: { project: "B", tag: "v2.0" },
      },
    },
    // 同 ID 重放必须去重。
    {
      id: "notify-2",
      sessionId: "topic-home",
      seq: 3,
      role: "assistant",
      type: "assistant_message",
      createdAt: "2026-12-28T12:00:01.000Z",
      payload: {
        content: "**项目B发布完成**",
        watchId: "watch-b",
        taskId: "task-b",
        runId: "run-b",
        workspaceId: "ws-b",
        evidence: { project: "B", tag: "v2.0" },
      },
    },
    // 流式回答中途插入通知：通知独立成卡，普通分片仍正常合并。
    {
      id: "ts-1", sessionId: "topic-home", seq: 4, role: "system", type: "turn_started",
      createdAt: "2026-12-28T12:00:02.000Z", payload: { turnId: "t-stream" },
    },
    {
      id: "notify-3",
      sessionId: "topic-home",
      seq: 5,
      role: "assistant",
      type: "assistant_message",
      createdAt: "2026-12-28T12:00:03.000Z",
      payload: { content: "**中途通知**", watchId: "watch-c", workspaceId: "ws-a" },
    },
    {
      id: "td-1", sessionId: "topic-home", seq: 6, role: "assistant", type: "text_delta",
      createdAt: "2026-12-28T12:00:04.000Z", payload: { turnId: "t-stream", delta: "模型回答" },
    },
    {
      id: "td-2", sessionId: "topic-home", seq: 7, role: "assistant", type: "text_delta",
      createdAt: "2026-12-28T12:00:05.000Z", payload: { turnId: "t-stream", delta: "前半+后半" },
    },
  ]);

  assert.equal(entries.length, 4, "两条独立通知 + 中途通知 + 一条完整合并的流式回答");
  assert.equal(entries[0].id, "notify-1");
  assert.equal(entries[0].content, "**项目A构建告警**");
  assert.equal(entries[0].assistantMeta?.taskId, "task-a");
  assert.equal(entries[0].assistantMeta?.workspaceId, "ws-a");
  assert.deepEqual(entries[0].assistantMeta?.evidence, { project: "A", exitCode: 1 });

  assert.equal(entries[1].id, "notify-2");
  assert.equal(entries[1].content, "**项目B发布完成**");
  assert.equal(entries[1].assistantMeta?.taskId, "task-b");
  assert.equal(entries[1].assistantMeta?.workspaceId, "ws-b");
  assert.deepEqual(entries[1].assistantMeta?.evidence, { project: "B", tag: "v2.0" });

  const streamEntry = entries.find(item => item.turnId === "t-stream");
  assert.ok(streamEntry);
  assert.equal(streamEntry.content, "模型回答前半+后半");
  assert.equal(entries.find(item => item.id === "notify-3")?.content, "**中途通知**");
});

test("T09：PersonalAssistantPage 活动页按真实关联任务状态显示徽标，读取失败显示状态未知", async t => {
  const runtime = createHookRuntime();
  globalThis.__projectControlHooks = runtime;
  globalThis.__projectControlWorkbench = {
    workspaces: [{ id: "ws-a", name: "Alpha", kind: "coding" }],
    harnesses: [{ id: "creaone-native", name: "CreaOne 内置", models: [] }],
    models: [],
    agentModelConnections: [],
    assistantActiveTab: "drafts",
    selectSession: async () => {},
    setMainView() {},
    pushToast() {},
  };
  const taskFixtures = {
    "task-todo": { id: "task-todo", status: "todo" },
    "task-failed": { id: "task-failed", status: "failed" },
  };
  globalThis.__projectControlApi = {
    async assistantProfile() {
      return {
        id: "default", name: "小一", avatar: "", stylePrompt: "",
        defaultHarnessId: "creaone-native", defaultProviderId: "", defaultModelId: "", defaultModelSource: "default",
        defaultReasoning: "auto", permissionCap: "standard", authorizedWorkspaceIds: ["ws-a"], timezone: "Asia/Shanghai",
        dailyTokenBudget: null, dailyCallBudget: null, dailyDurationMsBudget: null, dailyCostBudgetUsd: null,
        budgetExceededAction: "pause_proactive", proactiveDailyCap: 24, memoryUpkeepDailyCap: 2,
        ambientMemoryEnabled: true, proactiveEnabled: true, memoryUpkeepEnabled: false,
        lastMemoryUpkeepAt: null, nextMemoryUpkeepAt: null, revision: 1,
        createdAt: "2026-12-28T00:00:00.000Z", updatedAt: "2026-12-28T00:00:00.000Z",
      };
    },
    async assistantUsage() {
      return {
        day: "2026-12-28", timezone: "Asia/Shanghai", inputTokens: 0, outputTokens: 0, totalTokens: 0,
        calls: 0, durationMs: 0, costUsd: 0, knownCostUsd: 0, costIncomplete: false,
        proactiveRuns: 0, memoryUpkeepRuns: 0, exceeded: false, proactiveCapExceeded: false, memoryUpkeepCapExceeded: false, reasons: [],
      };
    },
    async assistantTopics() { return []; },
    async assistantMemories() { return []; },
    async assistantWatches() { return []; },
    async assistantDrafts() {
      return [
        {
          id: "d-todo", topicId: "h", originMessageId: null, workspaceId: "ws-a", draftKind: "project_task",
          title: "手动待办任务", summary: "s", payload: {}, status: "confirmed", revision: 2,
          idempotencyKey: "k1", resultEntityKind: "project_task", resultEntityId: "task-todo",
          executionRunId: null, outboxId: null, expiresAt: "2026-12-29T00:00:00.000Z",
          createdAt: "2026-12-28T00:00:00.000Z", resolvedAt: "2026-12-28T00:01:00.000Z",
        },
        {
          id: "d-failed", topicId: "h", originMessageId: null, workspaceId: "ws-a", draftKind: "project_task",
          title: "已失败自动任务", summary: "s", payload: {}, status: "confirmed", revision: 2,
          idempotencyKey: "k2", resultEntityKind: "project_task", resultEntityId: "task-failed",
          executionRunId: "r-2", outboxId: "o-2", expiresAt: "2026-12-29T00:00:00.000Z",
          createdAt: "2026-12-28T00:00:00.000Z", resolvedAt: "2026-12-28T00:01:00.000Z",
        },
        {
          id: "d-missing", topicId: "h", originMessageId: null, workspaceId: "ws-a", draftKind: "project_task",
          title: "读取失败任务", summary: "s", payload: {}, status: "confirmed", revision: 2,
          idempotencyKey: "k3", resultEntityKind: "project_task", resultEntityId: "task-missing",
          executionRunId: "r-3", outboxId: "o-3", expiresAt: "2026-12-29T00:00:00.000Z",
          createdAt: "2026-12-28T00:00:00.000Z", resolvedAt: "2026-12-28T00:01:00.000Z",
        },
      ];
    },
    async projectTask(id) {
      if (taskFixtures[id]) return taskFixtures[id];
      throw new Error("not found");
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

  const mod = await bundleComponent(t, "PersonalAssistantPage");
  runtime.mount(mod.PersonalAssistantPage, {});
  await waitFor(() => {
    const txt = textContent(runtime.tree);
    return txt.includes("手动待办任务") && txt.includes("执行失败") && txt.includes("状态未知");
  }, "展示真实任务状态与读取失败未知态");
  const txt = textContent(runtime.tree);
  assert.ok(txt.includes("待办 · v2"));
  assert.ok(txt.includes("执行失败 · v2"));
  assert.ok(txt.includes("状态未知 · v2"));
  assert.ok(!txt.includes("已排队/执行"), "不再使用 outboxId 推断任务状态");
});

test("F07：PersonalAssistantPage 订阅项目任务事件按 ID 刷新、防反序回滚且并发受控", async t => {
  const runtime = createHookRuntime();
  globalThis.__projectControlHooks = runtime;
  globalThis.__projectControlWorkbench = {
    workspaces: [{ id: "ws-a", name: "Alpha", kind: "coding" }],
    harnesses: [{ id: "creaone-native", name: "CreaOne 内置", models: [] }],
    models: [],
    agentModelConnections: [],
    assistantActiveTab: "drafts",
    selectSession: async () => {},
    setMainView() {},
    pushToast() {},
  };

  let sseHandlers = null;
  let inFlight = 0;
  let maxInFlight = 0;
  let taskStatusCalls = 0;
  const resolvers = [];
  const drafts30 = Array.from({ length: 30 }, (_, idx) => ({
    id: `d-${idx}`, topicId: "h", originMessageId: null, workspaceId: "ws-a", draftKind: "project_task",
    title: `任务${idx}`, summary: "s", payload: {}, status: "confirmed", revision: 1,
    idempotencyKey: `k-${idx}`, resultEntityKind: "project_task", resultEntityId: `task-${idx}`,
    executionRunId: null, outboxId: null, expiresAt: "2026-12-29T00:00:00.000Z",
    createdAt: "2026-12-28T00:00:00.000Z", resolvedAt: "2026-12-28T00:01:00.000Z",
  }));
  let releaseRace = false;

  globalThis.__projectControlApi = {
    async assistantProfile() {
      return {
        id: "default", name: "小一", avatar: "", stylePrompt: "",
        defaultHarnessId: "creaone-native", defaultProviderId: "", defaultModelId: "", defaultModelSource: "default",
        defaultReasoning: "auto", permissionCap: "standard", authorizedWorkspaceIds: ["ws-a"], timezone: "Asia/Shanghai",
        dailyTokenBudget: null, dailyCallBudget: null, dailyDurationMsBudget: null, dailyCostBudgetUsd: null,
        budgetExceededAction: "pause_proactive", proactiveDailyCap: 24, memoryUpkeepDailyCap: 2,
        ambientMemoryEnabled: true, proactiveEnabled: true, memoryUpkeepEnabled: false,
        lastMemoryUpkeepAt: null, nextMemoryUpkeepAt: null, revision: 1,
        createdAt: "2026-12-28T00:00:00.000Z", updatedAt: "2026-12-28T00:00:00.000Z",
      };
    },
    async assistantUsage() {
      return {
        day: "2026-12-28", timezone: "Asia/Shanghai", inputTokens: 0, outputTokens: 0, totalTokens: 0,
        calls: 0, durationMs: 0, costUsd: 0, knownCostUsd: 0, costIncomplete: false,
        proactiveRuns: 0, memoryUpkeepRuns: 0, exceeded: false, proactiveCapExceeded: false, memoryUpkeepCapExceeded: false, reasons: [],
      };
    },
    async assistantTopics() { return []; },
    async assistantMemories() { return []; },
    async assistantWatches() { return []; },
    async assistantDrafts() { return drafts30; },
    async projectTask(id) {
      taskStatusCalls += 1;
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      try {
        if (id === "task-0" && releaseRace) {
          return await new Promise((resolve) => { resolvers.push(resolve); });
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
        return { id, status: id === "task-0" ? "todo" : "done" };
      } finally {
        inFlight -= 1;
      }
    },
    subscribeSessionStream(_sid, handlers) {
      sseHandlers = handlers;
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
  await waitFor(() => textContent(runtime.tree).includes("待办 · v1"), "首屏加载完成");
  assert.ok(taskStatusCalls <= 24, `首屏关联任务拉取条数应受限于 24，实际 ${taskStatusCalls}`);
  assert.ok(maxInFlight <= 4, `并发任务详情请求不得超过 4，实际 ${maxInFlight}`);

  // G07：先让 task-0 真正进入在飞状态，再触发第 2 次事件，验证同 ID 在飞去重并在结束后自动补发获取最新状态。
  releaseRace = true;
  sseHandlers.onProjectControlUpdated({ entity: "task", action: "status_changed", id: "task-0", taskId: "task-0" });
  await waitFor(() => resolvers.length === 1, "第 1 次刷新进入在飞状态");
  sseHandlers.onProjectControlUpdated({ entity: "task", action: "status_changed", id: "task-0", taskId: "task-0" });
  await new Promise((resolve) => setTimeout(resolve, 15));
  assert.equal(resolvers.length, 1, "在飞期间重复事件不得并发重发");
  resolvers[0]({ id: "task-0", status: "in_progress" });
  await waitFor(() => resolvers.length === 2, "在飞结束后自动补发第 2 次请求获取最新状态");
  resolvers[1]({ id: "task-0", status: "done" });
  const task0CardText = () => {
    const card = findElement(
      runtime.tree,
      node => node.type === "div" && textContent(node).includes("任务 ID：task-0") && !textContent(node).includes("任务 ID：task-1"),
    );
    return card ? textContent(card) : "";
  };
  await waitFor(() => task0CardText().includes("已完成 · v1"), "task-0 最终状态收敛为已完成");
  assert.ok(!task0CardText().includes("执行中 · v1"), "task-0 不得停留在旧的执行中状态");
});

test("G07：全页与单任务版本隔离不吞新草案、30 条分页加载更多、30 并发峰值<=4、刷新失败显过期提示", async t => {
  const runtime = createHookRuntime();
  globalThis.__projectControlHooks = runtime;
  globalThis.__projectControlWorkbench = {
    workspaces: [{ id: "ws-a", name: "Alpha", kind: "coding" }],
    harnesses: [{ id: "creaone-native", name: "CreaOne 内置", models: [] }],
    models: [],
    agentModelConnections: [],
    assistantActiveTab: "drafts",
    selectSession: async () => {},
    setMainView() {},
    pushToast() {},
  };

  let sseHandlers = null;
  let inFlight = 0;
  let maxInFlight = 0;
  let draftListCalls = 0;
  let releaseDrafts = null;
  let failTask0 = false;
  const makeConfirmedDraft = (idx) => ({
    id: `g07-d-${idx}`, topicId: "h", originMessageId: null, workspaceId: "ws-a", draftKind: "project_task",
    title: `G07任务${idx}`, summary: "s", payload: {}, status: "confirmed", revision: 1,
    idempotencyKey: `g07-k-${idx}`, resultEntityKind: "project_task", resultEntityId: `g07-task-${idx}`,
    executionRunId: null, outboxId: null, expiresAt: "2026-12-29T00:00:00.000Z",
    createdAt: "2026-12-28T00:00:00.000Z", resolvedAt: "2026-12-28T00:01:00.000Z",
  });
  const drafts30 = Array.from({ length: 30 }, (_, idx) => makeConfirmedDraft(idx));

  globalThis.__projectControlApi = {
    async assistantProfile() {
      return {
        id: "default", name: "小一", avatar: "", stylePrompt: "",
        defaultHarnessId: "creaone-native", defaultProviderId: "", defaultModelId: "", defaultModelSource: "default",
        defaultReasoning: "auto", permissionCap: "standard", authorizedWorkspaceIds: ["ws-a"], timezone: "Asia/Shanghai",
        dailyTokenBudget: null, dailyCallBudget: null, dailyDurationMsBudget: null, dailyCostBudgetUsd: null,
        budgetExceededAction: "pause_proactive", proactiveDailyCap: 24, memoryUpkeepDailyCap: 2,
        ambientMemoryEnabled: true, proactiveEnabled: true, memoryUpkeepEnabled: false,
        lastMemoryUpkeepAt: null, nextMemoryUpkeepAt: null, revision: 1,
        createdAt: "2026-12-28T00:00:00.000Z", updatedAt: "2026-12-28T00:00:00.000Z",
      };
    },
    async assistantUsage() {
      return {
        day: "2026-12-28", timezone: "Asia/Shanghai", inputTokens: 0, outputTokens: 0, totalTokens: 0,
        calls: 0, durationMs: 0, costUsd: 0, knownCostUsd: 0, costIncomplete: false,
        proactiveRuns: 0, memoryUpkeepRuns: 0, exceeded: false, proactiveCapExceeded: false, memoryUpkeepCapExceeded: false, reasons: [],
      };
    },
    async assistantTopics() { return []; },
    async assistantMemories() { return []; },
    async assistantWatches() { return []; },
    async assistantDrafts() {
      draftListCalls += 1;
      if (draftListCalls === 1) return drafts30;
      return await new Promise((resolve) => { releaseDrafts = resolve; });
    },
    async projectTask(id) {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      try {
        await new Promise((resolve) => setTimeout(resolve, 12));
        if (id === "g07-task-0" && failTask0) throw new Error("network down");
        return { id, status: "done" };
      } finally {
        inFlight -= 1;
      }
    },
    subscribeSessionStream(_sid, handlers) {
      sseHandlers = handlers;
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
  await waitFor(() => textContent(runtime.tree).includes("加载更多（剩余 6 条）"), "首屏渲染 24 条并显示加载更多");
  assert.ok(!textContent(runtime.tree).includes("G07任务29"), "第 30 条应待展开加载");

  // 触发 30 个任务事件并发到达，队列并发峰值必须严格 <= 4。
  for (let i = 0; i < 30; i += 1) {
    sseHandlers.onProjectControlUpdated({ entity: "task", action: "status_changed", id: `g07-task-${i}`, taskId: `g07-task-${i}` });
  }
  await waitFor(() => inFlight === 0, "批量事件处理完成");
  assert.ok(maxInFlight <= 4, `30 事件并发峰值必须 <= 4，实际 ${maxInFlight}`);

  // 挂起一次含新草案的全页刷新，期间送入单任务更新，全页结果返回后新草案仍必须出现。
  sseHandlers.onAssistantUpdated({});
  await waitFor(() => Boolean(releaseDrafts), "全页刷新已挂起");
  sseHandlers.onProjectControlUpdated({ entity: "task", action: "status_changed", id: "g07-task-1", taskId: "g07-task-1" });
  releaseDrafts([
    ...drafts30,
    {
      id: "g07-new-pending", topicId: "h", originMessageId: null, workspaceId: "ws-a", draftKind: "project_task",
      title: "交错期间的新草案", summary: "new", payload: {}, status: "pending", revision: 1,
      idempotencyKey: "g07-new-k", resultEntityKind: null, resultEntityId: null,
      executionRunId: null, outboxId: null, expiresAt: "2026-12-29T00:00:00.000Z",
      createdAt: "2026-12-28T00:02:00.000Z", resolvedAt: null,
    },
  ]);
  await waitFor(() => textContent(runtime.tree).includes("交错期间的新草案"), "单任务更新不得吞掉挂起的全页新草案");

  // 点击加载更多，渲染剩余 6 条。
  const moreBtn = findElement(runtime.tree, node => node.type === "button" && textContent(node).includes("加载更多（剩余 6 条）"));
  moreBtn.props.onClick();
  await waitFor(() => textContent(runtime.tree).includes("G07任务29"), "点击加载更多后显示第 30 条");

  // 已加载的任务后续刷新失败，必须显式标注“刷新失败，可能过期”。
  failTask0 = true;
  sseHandlers.onProjectControlUpdated({ entity: "task", action: "status_changed", id: "g07-task-0", taskId: "g07-task-0" });
  await waitFor(() => textContent(runtime.tree).includes("已完成（刷新失败，可能过期）"), "刷新失败时须标注状态可能过期");
});

test("G02：AssistantChatOverlay 优先打开活跃运行的新会话而非旧 linkedSessionId", async t => {
  const runtime = createHookRuntime();
  globalThis.__projectControlHooks = runtime;
  const openedSessions = [];
  globalThis.__projectControlWorkbench = {
    workspaces: [{ id: "ws-a", name: "Alpha", kind: "coding" }],
    selectSession: async (id) => { openedSessions.push(id); },
    setMainView() {},
    pushToast() {},
  };
  globalThis.__projectControlApi = {
    async assistantProfile() {
      return { id: "default", name: "小一", authorizedWorkspaceIds: ["ws-a"], permissionCap: "standard", revision: 1 };
    },
    async assistantDrafts() {
      return [{
        id: "g02-d-1", topicId: "topic-home", originMessageId: null, workspaceId: "ws-a",
        draftKind: "project_task", title: "G02 跳转任务", summary: "s", payload: {},
        status: "confirmed", revision: 2, idempotencyKey: "g02-k-1",
        resultEntityKind: "project_task", resultEntityId: "g02-task-1",
        executionRunId: "g02-run-new", outboxId: null,
        expiresAt: "2026-12-29T00:00:00.000Z", createdAt: "2026-12-28T00:00:00.000Z", resolvedAt: "2026-12-28T00:01:00.000Z",
      }];
    },
    async assistantWatches() { return []; },
    async projectTask() {
      return {
        id: "g02-task-1", workspaceId: "ws-a", workspaceName: "Alpha", title: "G02 跳转任务",
        status: "in_progress", activeRunId: "g02-run-new", linkedSessionId: "old-session-1", revision: 3,
        runs: [
          { id: "g02-run-new", sessionId: "new-session-2", status: "running" },
          { id: "g02-run-old", sessionId: "old-session-1", status: "cancelled" },
        ],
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

  const mod = await bundleComponent(t, "AssistantChatOverlay");
  runtime.mount(mod.AssistantTopicInlineCards, { sessionId: "topic-home" });
  await waitFor(() => textContent(runtime.tree).includes("打开执行会话"), "渲染打开执行会话按钮");
  const openBtn = findElement(runtime.tree, node => node.type === "button" && textContent(node).includes("打开执行会话"));
  openBtn.props.onClick();
  assert.deepEqual(openedSessions, ["new-session-2"], "必须优先打开当前活跃运行的新会话");
});

test("H09：PersonalAssistantPage 记忆搜索结果不被挂起的旧全页刷新覆盖，其他面板仍正常更新", async t => {
  const runtime = createHookRuntime();
  globalThis.__projectControlHooks = runtime;
  globalThis.__projectControlWorkbench = {
    workspaces: [{ id: "ws-a", name: "Alpha", kind: "coding" }],
    harnesses: [{ id: "creaone-native", name: "CreaOne 内置", models: [] }],
    models: [],
    agentModelConnections: [],
    assistantActiveTab: "memory",
    setAssistantActiveTab(next) { globalThis.__projectControlWorkbench.assistantActiveTab = next; },
    selectSession: async () => {},
    setMainView() {},
    pushToast() {},
  };

  let sseHandlers = null;
  let releaseStaleMemories = null;
  let releaseStaleDrafts = null;
  let memCallCount = 0;

  globalThis.__projectControlApi = {
    async assistantProfile() {
      return {
        id: "default", name: "我的 Bot", avatar: "", stylePrompt: "",
        defaultHarnessId: "creaone-native", defaultProviderId: "", defaultModelId: "", defaultModelSource: "default",
        defaultReasoning: "auto", permissionCap: "standard", authorizedWorkspaceIds: ["ws-a"], timezone: "Asia/Shanghai",
        dailyTokenBudget: null, dailyCallBudget: null, dailyDurationMsBudget: null, dailyCostBudgetUsd: null,
        budgetExceededAction: "pause_proactive", proactiveDailyCap: 24, memoryUpkeepDailyCap: 2,
        ambientMemoryEnabled: true, proactiveEnabled: true, memoryUpkeepEnabled: false,
        lastMemoryUpkeepAt: null, nextMemoryUpkeepAt: null, revision: 1,
        createdAt: "2026-12-28T00:00:00.000Z", updatedAt: "2026-12-28T00:00:00.000Z",
      };
    },
    async assistantUsage() {
      return {
        day: "2026-12-28", timezone: "Asia/Shanghai", inputTokens: 0, outputTokens: 0, totalTokens: 0,
        calls: 0, durationMs: 0, costUsd: 0, knownCostUsd: 0, costIncomplete: false,
        proactiveRuns: 0, memoryUpkeepRuns: 0, exceeded: false, proactiveCapExceeded: false, memoryUpkeepCapExceeded: false, reasons: [],
      };
    },
    async assistantTopics() { return []; },
    async assistantWatches() { return []; },
    async assistantDrafts() {
      if (releaseStaleDrafts === "arm") {
        return await new Promise((resolve) => { releaseStaleDrafts = resolve; });
      }
      return [];
    },
    async assistantMemories(params) {
      memCallCount += 1;
      if (params?.q === "ABC") {
        return [{
          id: "m-abc", kind: "rule", scope: "personal", title: "筛选命中ABC", content: "ABC content",
          pinned: false, confidence: 1, revision: 1, createdAt: "2026-12-28T00:00:00.000Z", updatedAt: "2026-12-28T00:00:00.000Z",
        }];
      }
      if (memCallCount === 2) {
        return await new Promise((resolve) => { releaseStaleMemories = resolve; });
      }
      return [{
        id: "m-all", kind: "rule", scope: "personal", title: "未筛选全部记忆", content: "all content",
        pinned: false, confidence: 1, revision: 1, createdAt: "2026-12-28T00:00:00.000Z", updatedAt: "2026-12-28T00:00:00.000Z",
      }];
    },
    subscribeSessionStream(_sid, handlers) {
      sseHandlers = handlers;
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
  await waitFor(() => textContent(runtime.tree).includes("未筛选全部记忆"), "首屏渲染全部记忆");

  // 触发一次全页刷新并挂起其空查询记忆结果和草案列表。
  releaseStaleDrafts = "arm";
  sseHandlers.onAssistantUpdated({});
  await waitFor(() => typeof releaseStaleMemories === "function" && typeof releaseStaleDrafts === "function", "挂起旧全页刷新");

  // 期间用户输入 ABC 搜索并先返回筛选结果。
  const input = findElement(runtime.tree, node => node.type === "input" && node.props?.placeholder?.includes("搜索"));
  assert.ok(input, "应渲染记忆搜索输入框");
  input.props.onChange({ target: { value: "ABC" } });
  await waitFor(() => textContent(runtime.tree).includes("筛选命中ABC"), "ABC 搜索结果先渲染");

  // 放行旧的空查询全页刷新：记忆列表必须保持 ABC 结果，同时其他面板（草案角标）正常更新。
  releaseStaleMemories([{
    id: "m-stale", kind: "rule", scope: "personal", title: "旧全页未筛选结果", content: "stale",
    pinned: false, confidence: 1, revision: 1, createdAt: "2026-12-28T00:00:00.000Z", updatedAt: "2026-12-28T00:00:00.000Z",
  }]);
  releaseStaleDrafts([{
    id: "d-fresh", topicId: "h", originMessageId: null, workspaceId: "ws-a", draftKind: "project_task",
    title: "新到达草案", summary: "s", payload: {}, status: "pending", revision: 1, idempotencyKey: "k-h09",
    resultEntityKind: null, resultEntityId: null, executionRunId: null, outboxId: null,
    expiresAt: "2026-12-29T00:00:00.000Z", createdAt: "2026-12-28T00:00:00.000Z", resolvedAt: null,
  }]);
  await waitFor(() => textContent(runtime.tree).includes("活动与待确认 (1)"), "其他面板正常更新");
  assert.ok(textContent(runtime.tree).includes("筛选命中ABC"), "记忆列表不得被旧空查询覆盖");
  assert.ok(!textContent(runtime.tree).includes("旧全页未筛选结果"), "旧全页未筛选记忆不得回写覆盖");
});

test("I09：全页刷新中其他接口失败不丢弃成功的记忆搜索结果，清空搜索与重连保持一致", async (t) => {
  const runtime = createHookRuntime();
  let sseHandlers;
  let releaseAbcSearch;
  let failUsage = false;
  let memCalls = 0;

  globalThis.__projectControlHooks = runtime;
  globalThis.__projectControlWorkbench = {
    workspaces: [{ id: "ws-a", name: "Alpha", kind: "coding" }],
    harnesses: [{ id: "creaone-native", name: "CreaOne 内置", models: [] }],
    models: [],
    agentModelConnections: [],
    assistantActiveTab: "memory",
    setAssistantActiveTab(next) { globalThis.__projectControlWorkbench.assistantActiveTab = next; },
    selectSession: async () => {},
    setMainView() {},
    pushToast() {},
  };
  globalThis.__projectControlApi = {
    assistantProfile: async () => ({
      id: "default", name: "我的 Bot", avatar: "", stylePrompt: "",
      defaultHarnessId: "creaone-native", defaultProviderId: "", defaultModelId: "", defaultModelSource: "default",
      defaultReasoning: "auto", permissionCap: "standard", authorizedWorkspaceIds: ["ws-a"], timezone: "Asia/Shanghai",
      dailyTokenBudget: null, dailyCallBudget: null, dailyDurationMsBudget: null, dailyCostBudgetUsd: null,
      budgetExceededAction: "pause_proactive", proactiveDailyCap: 24, memoryUpkeepDailyCap: 2,
      ambientMemoryEnabled: true, proactiveEnabled: true, memoryUpkeepEnabled: false,
      lastMemoryUpkeepAt: null, nextMemoryUpkeepAt: null, revision: 1,
      createdAt: "2026-12-28T00:00:00.000Z", updatedAt: "2026-12-28T00:00:00.000Z",
    }),
    assistantUsage: async () => {
      if (failUsage) throw new Error("模拟用量接口临时失败");
      return {
        day: "2026-12-28", timezone: "Asia/Shanghai", inputTokens: 0, outputTokens: 0, totalTokens: 0,
        calls: 0, durationMs: 0, costUsd: 0, knownCostUsd: 0, costIncomplete: false,
        proactiveRuns: 0, memoryUpkeepRuns: 0, exceeded: false, proactiveCapExceeded: false, memoryUpkeepCapExceeded: false, reasons: [],
      };
    },
    assistantTopics: async () => [],
    assistantWatches: async () => [],
    assistantDrafts: async () => [],
    assistantMemories: async (params) => {
      memCalls += 1;
      if (params?.q === "ABC" && memCalls === 2) {
        return await new Promise((resolve) => {
          releaseAbcSearch = () => resolve([{
            id: "m-abc-1", kind: "rule", scope: "personal", title: "筛选命中ABC", content: "abc content",
            pinned: false, confidence: 1, revision: 1, createdAt: "2026-12-28T00:00:00.000Z", updatedAt: "2026-12-28T00:00:00.000Z",
          }]);
        });
      }
      if (params?.q === "ABC") {
        return [{
          id: "m-abc-2", kind: "rule", scope: "personal", title: "筛选命中ABC", content: "abc content",
          pinned: false, confidence: 1, revision: 1, createdAt: "2026-12-28T00:00:00.000Z", updatedAt: "2026-12-28T00:00:00.000Z",
        }];
      }
      return [{
        id: "m-all", kind: "rule", scope: "personal", title: "未筛选全部记忆", content: "all content",
        pinned: false, confidence: 1, revision: 1, createdAt: "2026-12-28T00:00:00.000Z", updatedAt: "2026-12-28T00:00:00.000Z",
      }];
    },
    subscribeSessionStream(_sid, handlers) {
      sseHandlers = handlers;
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
  await waitFor(() => textContent(runtime.tree).includes("未筛选全部记忆"), "首屏渲染全部记忆");

  // 挂起 ABC 搜索，期间触发同词全页刷新且仅让 assistantUsage 失败。
  const input = findElement(runtime.tree, node => node.type === "input" && node.props?.placeholder?.includes("搜索"));
  assert.ok(input);
  input.props.onChange({ target: { value: "ABC" } });
  await waitFor(() => typeof releaseAbcSearch === "function", "ABC 独立搜索已发出并挂起");
  failUsage = true;
  sseHandlers.onAssistantUpdated({});
  await waitFor(() => textContent(runtime.tree).includes("筛选命中ABC"), "用量失败不得丢弃成功的 ABC 记忆结果");
  releaseAbcSearch();
  await waitFor(() => textContent(runtime.tree).includes("筛选命中ABC"), "记忆列表保持筛选命中ABC");

  // 清空搜索并重连后恢复全部记忆。
  const latestInput = findElement(runtime.tree, node => node.type === "input" && node.props?.placeholder?.includes("搜索"));
  latestInput.props.onChange({ target: { value: "" } });
  await waitFor(() => textContent(runtime.tree).includes("未筛选全部记忆"), "清空搜索后恢复全部记忆");
  failUsage = false;
  sseHandlers.onAssistantUpdated({});
  await waitFor(() => textContent(runtime.tree).includes("未筛选全部记忆"), "重连后列表仍匹配当前空查询");
});

test("个人 Bot 轻量化回归：默认回退名统一为「我的 Bot」、加载失败可重试、无缺失样式类与未定义令牌", async t => {
  const runtime = createHookRuntime();
  globalThis.__projectControlHooks = runtime;
  let shouldFail = true;
  let attempts = 0;
  globalThis.__projectControlWorkbench = {
    workspaces: [{ id: "ws-a", name: "Alpha", kind: "coding" }],
    harnesses: [{ id: "creaone-native", name: "CreaOne 内置", models: [] }],
    models: [],
    agentModelConnections: [],
    activeSession: null,
    runtimeStatus: "online",
    selectSession: async () => {},
    setMainView() {},
    toggleRightPanel() {},
    rightCollapsed: false,
    pushToast() {},
  };
  globalThis.__projectControlApi = {
    async assistantProfile() {
      attempts += 1;
      if (shouldFail) throw new Error("网络断开");
      return {
        id: "default", name: "我的 Bot", avatar: "", stylePrompt: "简洁协作",
        defaultHarnessId: "creaone-native", defaultProviderId: "", defaultModelId: "", defaultModelSource: "default",
        defaultReasoning: "auto", permissionCap: "standard", authorizedWorkspaceIds: [], timezone: "Asia/Shanghai",
        dailyTokenBudget: null, dailyCallBudget: null, dailyDurationMsBudget: null, dailyCostBudgetUsd: null,
        budgetExceededAction: "pause_proactive", proactiveDailyCap: 24, memoryUpkeepDailyCap: 2,
        ambientMemoryEnabled: true, proactiveEnabled: false, memoryUpkeepEnabled: false,
        lastMemoryUpkeepAt: null, nextMemoryUpkeepAt: null, revision: 1,
        createdAt: "2026-12-28T00:00:00.000Z", updatedAt: "2026-12-28T00:00:00.000Z",
      };
    },
    async assistantUsage() {
      if (shouldFail) throw new Error("网络断开");
      return {
        day: "2026-12-28", timezone: "Asia/Shanghai", inputTokens: 0, outputTokens: 0, totalTokens: 0,
        calls: 0, durationMs: 0, costUsd: 0, knownCostUsd: 0, costIncomplete: false,
        proactiveRuns: 0, memoryUpkeepRuns: 0, exceeded: false, proactiveCapExceeded: false, memoryUpkeepCapExceeded: false, reasons: [],
      };
    },
    async assistantTopics() { return []; },
    async assistantMemories() { return []; },
    async assistantWatches() { return []; },
    async assistantDrafts() { return []; },
    subscribeSessionStream() { return () => {}; },
  };
  t.after(() => {
    runtime.unmount();
    delete globalThis.__projectControlHooks;
    delete globalThis.__projectControlApi;
    delete globalThis.__projectControlWorkbench;
  });
  installWindow(t);

  // 1. 首屏加载失败展示错误与重试按钮，点击重试后恢复。
  const pageMod = await bundleComponent(t, "PersonalAssistantPage");
  runtime.mount(pageMod.PersonalAssistantPage, {});
  await waitFor(() => textContent(runtime.tree).includes("读取个人助手失败"), "展示加载失败提示");
  assert.ok(textContent(runtime.tree).includes("我的 Bot"), "加载失败态回退名仍应为我的 Bot");
  const retryBtn = findElement(runtime.tree, node => node.type === "button" && textContent(node).includes("重试"));
  assert.ok(retryBtn, "加载失败必须提供重试按钮");
  shouldFail = false;
  retryBtn.props.onClick();
  await waitFor(() => attempts >= 2 && textContent(runtime.tree).includes("简洁协作"), "点击重试后恢复正常加载");

  // 2. 侧栏与对话顶栏未就绪时统一回退为「我的 Bot」。
  shouldFail = true;
  const sideMod = await bundleComponent(t, "AssistantSidebarSection");
  const sideRt = createHookRuntime();
  globalThis.__projectControlHooks = sideRt;
  sideRt.mount(sideMod.AssistantSidebarSection, {});
  assert.ok(textContent(sideRt.tree).includes("我的 Bot"));
  assert.ok(!textContent(sideRt.tree).includes("小一"));
  sideRt.unmount();

  const chatMod = await bundleComponent(t, "AssistantChatOverlay");
  const chatRt = createHookRuntime();
  globalThis.__projectControlHooks = chatRt;
  chatRt.mount(chatMod.AssistantChatHeader, { sessionId: "topic-home", topicKind: "home", sessionTitle: "日常" });
  assert.ok(textContent(chatRt.tree).includes("我的 Bot"));
  assert.ok(!textContent(chatRt.tree).includes("小一"));
  chatRt.unmount();

  // 3. 源码红线检查：main.tsx 全局导入 project-control.css，PersonalAssistantPage 无缺失类/未定义变量/硬编码数字字号。
  const read = path => readFileSync(new URL(path, import.meta.url), "utf8");
  const mainSrc = read("../src/main.tsx");
  assert.match(mainSrc, /import\s+"\.\/*styles\/project-control\.css"/u, "main.tsx 必须全局加载 project-control.css");
  const pageSrc = read("../src/components/PersonalAssistantPage.tsx");
  for (const banned of ["bots-mode-switch", "pc-dialog", "pc-form-grid", "btn-primary", "btn-secondary", "var(--danger", "var(--border,"]) {
    assert.ok(!pageSrc.includes(banned), `PersonalAssistantPage 不得再使用缺失类或未定义变量：${banned}`);
  }
  assert.doesNotMatch(pageSrc, /\bfontSize\s*:\s*["']?\d/u, "PersonalAssistantPage 不得硬编码数字 fontSize");
  assert.ok(!pageSrc.includes("小一"), "PersonalAssistantPage 不得再硬编码旧默认名小一");

  const pcCss = read("../src/styles/project-control.css");
  assert.match(pcCss, /\.pa-chat-controls\s*\{[^}]*position:\s*relative/u, "浮层必须以控制组为定位基准");
  assert.match(pcCss, /\.pa-popover-anchor\s*\{[^}]*position:\s*static/u, "胶囊锚点不得截断浮层定位基准");
  const narrowBlock = pcCss.match(/@media \(max-width: 980px\)\s*\{(?:(?!\n\})[\s\S])*\.pa-inline-popover\s*\{([^}]*)\}/u)?.[0] ?? "";
  assert.match(narrowBlock, /\.pa-chat-controls\s*\{[^}]*justify-content:\s*flex-end/u, "窄窗必须右对齐助手控制区");
  assert.match(narrowBlock, /\.pa-inline-popover\s*\{[^}]*right:\s*0/u, "窄窗浮层必须右对齐锚点，避免超出视口右侧");
  assert.match(narrowBlock, /\.pa-inline-popover\s*\{[^}]*left:\s*auto/u, "窄窗浮层不得再向左展开溢出");
  assert.doesNotMatch(narrowBlock, /\.pa-inline-popover\s*\{[^}]*left:\s*0/u, "窄窗浮层不得再向左展开溢出");
});
