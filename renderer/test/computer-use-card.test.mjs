/**
 * 用轻量 React Hooks 运行时直接挂载真实 ComputerUseCard 组件，
 * 验证高级视觉权限三项可见标签、独立开关更新、能力名称分组、权限探测状态、
 * 系统设置返回安全重启与活跃租约禁止重启、Windows 隔离及窄窗 CSS 约束。
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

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
const runtime = () => globalThis.__computerUseCardHooks;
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
export const CircleAlert = Icon;
export const ExternalLink = Icon;
export const MonitorSmartphone = Icon;
export const RefreshCw = Icon;
export const ShieldCheck = Icon;
`;

const SELECT_MOCK = `
import { jsx } from "react/jsx-runtime";
export const Select = Object.assign(
  ({ children, ...props }) => jsx("select", { ...props, children }),
  { Option: ({ children, ...props }) => jsx("option", { ...props, children }) },
);
`;

const SWITCH_MOCK = `
import { jsx } from "react/jsx-runtime";
export const Switch = ({ checked, label, disabled, className, onClick, ...props }) =>
  jsx("button", {
    ...props,
    type: "button",
    role: "switch",
    "aria-checked": checked,
    "aria-label": label,
    disabled,
    className: ["u433-sw", checked ? "is-on" : "", className ?? ""].filter(Boolean).join(" "),
    onClick,
  });
`;

const VIRTUAL_MODULES = {
  react: HOOKS_MODULE,
  "react/jsx-runtime": JSX_MODULE,
  "lucide-react": ICONS_MODULE,
  "../../api/client": "export const apiClient = new Proxy({}, { get: (_t, prop) => globalThis.__computerUseCardApi[prop] });",
  "../ui/Select": SELECT_MOCK,
  "../ui/Switch": SWITCH_MOCK,
};

async function loadCardComponent(t) {
  const dir = mkdtempSync(join(tmpdir(), "creaone-cu-card-test-"));
  const outfile = join(dir, "ComputerUseCard.mjs");
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  await esbuild.build({
    entryPoints: [fileURLToPath(new URL("../src/components/settings/ComputerUseCard.tsx", import.meta.url))],
    outfile,
    bundle: true,
    format: "esm",
    platform: "node",
    jsx: "automatic",
    plugins: [{
      name: "computer-use-card-mocks",
      setup(build) {
        build.onResolve({ filter: /.*/ }, args => {
          if (args.path in VIRTUAL_MODULES) return { path: args.path, namespace: "cu-mock" };
          if (args.path.endsWith(".css")) return { path: args.path, namespace: "cu-empty" };
          return null;
        });
        build.onLoad({ filter: /.*/, namespace: "cu-mock" }, args => ({
          contents: VIRTUAL_MODULES[args.path], loader: "js",
        }));
        build.onLoad({ filter: /.*/, namespace: "cu-empty" }, () => ({ contents: "", loader: "js" }));
      },
    }],
  });
  return (await import(pathToFileURL(outfile).href)).ComputerUseCard;
}

function expand(node) {
  if (!node || typeof node !== "object") return node;
  if (Array.isArray(node)) return node.map(expand);
  if (typeof node.type === "function") {
    return expand(node.type(node.props ?? {}));
  }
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

async function waitFor(predicate, label) {
  for (let i = 0; i < 300; i += 1) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.fail(`等待超时：${label}`);
}

function installDomGlobals(t, { openResult = { opened: true } } = {}) {
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const listeners = new Map();
  const openedPanes = [];
  let windowStateListener = null;

  globalThis.window = {
    addEventListener(type, fn) {
      const set = listeners.get(type) ?? new Set();
      set.add(fn);
      listeners.set(type, set);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    dispatchEvent(event) {
      for (const fn of [...(listeners.get(event?.type) ?? [])]) fn(event);
      return true;
    },
    creaoneHost: {
      async openDesktopPermissionSettings(pane) {
        openedPanes.push(pane);
        return openResult;
      },
      onWorkbenchWindowState(listener) {
        windowStateListener = listener;
        return () => { windowStateListener = null; };
      },
    },
  };
  globalThis.document = {
    visibilityState: "visible",
    addEventListener(type, fn) {
      const set = listeners.get(`doc:${type}`) ?? new Set();
      set.add(fn);
      listeners.set(`doc:${type}`, set);
    },
    removeEventListener(type, fn) {
      listeners.get(`doc:${type}`)?.delete(fn);
    },
  };

  const cleanup = () => {
    listeners.clear();
    if (prevWindow === undefined) delete globalThis.window;
    else globalThis.window = prevWindow;
    if (prevDocument === undefined) delete globalThis.document;
    else globalThis.document = prevDocument;
  };

  return {
    openedPanes,
    cleanup,
    emitFocus: () => globalThis.window.dispatchEvent({ type: "focus" }),
    emitWindowVisible: () => windowStateListener?.({ state: "visible" }),
  };
}

function makeView(overrides = {}) {
  const baseHost = {
    available: true,
    helperVersion: "0.1.0",
    protocolVersion: 1,
    arch: "arm64",
    running: false,
    driverGeneration: 0,
    permissions: { accessibility: true, screenRecording: false, inputObservation: false },
    signing: {
      mode: "adhoc",
      appIdentifier: "com.creaone.workbench",
      helperIdentifier: "com.creaone.workbench.desktop-helper",
      teamId: null,
      stableAcrossUpdates: false,
    },
  };
  return {
    config: {
      enabled: true,
      stagePolicy: "adaptive",
      stage: "m3",
      visionModel: null,
      sessionImageProjection: false,
      externalImageProjection: true,
      visionServiceAllowed: false,
      ...(overrides.config ?? {}),
    },
    platform: overrides.platform ?? "darwin",
    host: overrides.host === undefined ? baseHost : overrides.host,
    lease: overrides.lease ?? null,
    quarantined: overrides.quarantined ?? false,
    activeBindingCount: overrides.activeBindingCount ?? 0,
    telemetry: { categories: [] },
    tools: overrides.tools ?? ["desktop_observe", "desktop_act", "desktop_screenshot"],
    helperLog: [],
  };
}

test("真实 ComputerUseCard：移除 M1/M2/M3 下拉，高级视觉权限展示三个可见标签，开关独立更新且保留已有配置", async t => {
  const ComputerUseCard = await loadCardComponent(t);
  const dom = installDomGlobals(t);
  const runtime = createHookRuntime();
  globalThis.__computerUseCardHooks = runtime;
  let state = makeView();
  const patches = [];
  globalThis.__computerUseCardApi = {
    async getComputerUse() { return structuredClone(state); },
    async getUtilityModelState() {
      return {
        candidates: [
          {
            target: { providerId: "openai", modelId: "gpt-4.1-mini" },
            providerName: "OpenAI",
            kind: "provider",
            context: { tokens: 128000, source: "builtin" },
          },
          {
            target: { providerId: "anthropic", modelId: "claude-sonnet-4", connectionId: "conn-1" },
            providerName: "Anthropic",
            connectionName: "共享连接",
            kind: "shared",
            context: { tokens: 200000, source: "builtin" },
          },
        ],
      };
    },
    async patchComputerUse(patch) {
      patches.push(patch);
      state = { ...state, config: { ...state.config, ...patch } };
      return structuredClone(state);
    },
    async refreshComputerUsePermissions() {
      return {
        view: structuredClone(state),
        permissions: state.host.permissions,
        restarted: false,
        restartNeeded: false,
        restartBlockedReason: null,
        restartTarget: null,
        probeStatus: "ok",
        probeError: null,
      };
    },
    async runComputerUseDiagnostics() { throw new Error("unused"); },
    async stopComputerUse() { return {}; },
    async clearComputerUseGrants() { return structuredClone(state); },
    async acknowledgeComputerUseQuarantine() { return { acknowledged: true }; },
  };
  t.after(() => {
    runtime.unmount();
    dom.cleanup();
    delete globalThis.__computerUseCardHooks;
    delete globalThis.__computerUseCardApi;
  });

  runtime.mount(ComputerUseCard, {});
  await waitFor(() => textContent(expand(runtime.tree)).includes("高级视觉权限"), "渲染 M3 高级视觉权限");
  const root = expand(runtime.tree);

  // 确认视觉模型下拉选项统一为「模型名 · 厂商名」顺序。
  const optionTexts = findAll(root, node => node.type === "option").map(node => textContent(node));
  assert.ok(optionTexts.includes("gpt-4.1-mini · OpenAI"), "视觉模型选项应模型名在前");
  assert.ok(optionTexts.includes("claude-sonnet-4 · Anthropic（共享连接）"), "共享模型选项应模型名在前并带连接名");

  // 确认高级视觉权限三个可见标签与统一设置行结构完整，且保留已保存的 externalImageProjection=true。
  const toggleRows = findAll(root, node => node.props?.className === "computer-use-toggle-row");
  assert.equal(toggleRows.length, 3);
  const titles = toggleRows.map(row => textContent(findAll(row, n => n.props?.className === "computer-use-toggle-title")[0]));
  assert.deepEqual(titles, [
    "会话模型读取截图",
    "外部 Agent 接收截图",
    "视觉定位模型服务接收截图",
  ]);
  const descriptions = toggleRows.map(row => textContent(findAll(row, n => n.props?.className === "computer-use-toggle-desc")[0]));
  assert.match(descriptions[0], /当前会话模型服务/u);
  assert.match(descriptions[1], /外部 Agent.*对话历史|外部日志/u);
  assert.match(descriptions[2], /手动指定的视觉定位覆盖模型/u);

  const switches = toggleRows.map(row => findAll(row, n => n.props?.role === "switch")[0]);
  assert.equal(switches[0].props["aria-checked"], false);
  assert.equal(switches[1].props["aria-checked"], true, "应保留已保存的用户选择");
  assert.equal(switches[2].props["aria-checked"], false);

  // 依次单独切换第一项和第三项，验证每次 patch 仅包含自身字段且互不覆盖。
  switches[0].props.onClick();
  await waitFor(() => {
    if (patches.length !== 1 || !state.config.sessionImageProjection) return false;
    const sw = findAll(expand(runtime.tree), node => node.props?.className === "computer-use-toggle-row")
      .map(row => findAll(row, n => n.props?.role === "switch")[0]);
    return sw[0]?.props?.["aria-checked"] === true && sw[2]?.props?.disabled === false;
  }, "开启会话模型读取截图并等待可继续操作");
  assert.deepEqual(patches[0], { sessionImageProjection: true });
  assert.equal(state.config.externalImageProjection, true);
  assert.equal(state.config.visionServiceAllowed, false);

  const nextSwitches = findAll(expand(runtime.tree), node => node.props?.className === "computer-use-toggle-row")
    .map(row => findAll(row, n => n.props?.role === "switch")[0]);
  nextSwitches[2].props.onClick();
  await waitFor(() => patches.length === 2 && state.config.visionServiceAllowed === true, "开启视觉定位模型服务接收截图");
  assert.deepEqual(patches[1], { visionServiceAllowed: true });
  assert.equal(state.config.sessionImageProjection, true);
  assert.equal(state.config.externalImageProjection, true);

  // 常规区域不再暴露 M1/M2/M3 开放能力下拉，技术信息归入高级诊断。
  const stageSelect = findAll(expand(runtime.tree), node => node.props?.["aria-label"] === "电脑操作开放能力")[0];
  assert.equal(stageSelect, undefined, "设置页不应再渲染 M1/M2/M3 开放能力下拉");
  const diagNode = findAll(expand(runtime.tree), node => String(node.props?.className).includes("computer-use-diagnostics"))[0];
  assert.ok(diagNode, "应提供高级诊断折叠区");
  assert.match(textContent(diagNode), /调度策略：统一自适应/u);
  assert.match(textContent(diagNode), /desktop_observe/u);
});

test("真实 ComputerUseCard：Mac 辅助功能未授权时顶部状态显示待授权而非绿色已就绪；探测失败显示检测失败", async t => {
  const ComputerUseCard = await loadCardComponent(t);
  const dom = installDomGlobals(t);
  const runtime = createHookRuntime();
  globalThis.__computerUseCardHooks = runtime;
  const state = makeView({
    host: {
      available: true,
      helperVersion: "0.1.0",
      protocolVersion: 1,
      arch: "arm64",
      running: false,
      driverGeneration: 0,
      permissions: { accessibility: false, screenRecording: false, inputObservation: false },
      signing: { mode: "adhoc", appIdentifier: "com.creaone.workbench", helperIdentifier: "com.creaone.workbench.desktop-helper", teamId: null, stableAcrossUpdates: false },
    },
    tools: ["desktop_observe", "desktop_act"],
  });
  let resolveProbe = null;
  let probeCall = 0;
  globalThis.__computerUseCardApi = {
    async getComputerUse() { return structuredClone(state); },
    async getUtilityModelState() { return { candidates: [] }; },
    async refreshComputerUsePermissions() {
      probeCall += 1;
      if (probeCall === 1) {
        return await new Promise(resolve => {
          resolveProbe = () => resolve({
            view: structuredClone(state),
            permissions: state.host.permissions,
            restarted: false,
            restartNeeded: false,
            restartBlockedReason: null,
            restartTarget: null,
            probeStatus: "ok",
            probeError: null,
          });
        });
      }
      return {
        view: structuredClone({
          ...state,
          host: { ...state.host, permissions: { accessibility: null, screenRecording: null, inputObservation: null } },
        }),
        permissions: { accessibility: null, screenRecording: null, inputObservation: null },
        restarted: false,
        restartNeeded: false,
        restartBlockedReason: null,
        restartTarget: null,
        probeStatus: "failed",
        probeError: "helper 响应超时",
      };
    },
    async patchComputerUse(patch) { return { ...state, config: { ...state.config, ...patch } }; },
    async runComputerUseDiagnostics() { throw new Error("unused"); },
    async stopComputerUse() { return {}; },
    async clearComputerUseGrants() { return state; },
    async acknowledgeComputerUseQuarantine() { return { acknowledged: true }; },
  };
  t.after(() => {
    runtime.unmount();
    dom.cleanup();
    delete globalThis.__computerUseCardHooks;
    delete globalThis.__computerUseCardApi;
  });

  runtime.mount(ComputerUseCard, {});
  await waitFor(() => typeof resolveProbe === "function", "进入设置页自动发起权限探测");
  const checkingRoot = expand(runtime.tree);
  assert.match(textContent(checkingRoot), /检测中…/u, "探测期间应显示检测中状态");
  const checkingBadge = findAll(checkingRoot, node => String(node.props?.className ?? "").includes("idea-state-"))[0];
  assert.equal(textContent(checkingBadge), "已启用");
  assert.doesNotMatch(checkingBadge.props.className, /idea-state-ok/u, "检测中不得显示绿色状态");

  resolveProbe();
  await waitFor(() => textContent(expand(runtime.tree)).includes("待授权"), "Mac 辅助功能未授权应显示待授权");
  const deniedRoot = expand(runtime.tree);
  const deniedBadge = findAll(deniedRoot, node => String(node.props?.className ?? "").includes("idea-state-"))[0];
  assert.equal(textContent(deniedBadge), "待授权");
  assert.match(deniedBadge.props.className, /idea-state-warn/u);
  assert.doesNotMatch(deniedBadge.props.className, /idea-state-ok/u, "辅助功能未授权绝不得显示绿色");

  const recheckBtn = findAll(deniedRoot, node => node.type === "button" && textContent(node).includes("重新检测权限"))[0];
  assert.ok(recheckBtn);
  recheckBtn.props.onClick();
  await waitFor(() => textContent(expand(runtime.tree)).includes("检测系统权限失败"), "探测失败状态渲染");
  const failedRoot = expand(runtime.tree);
  const failedBadge = findAll(failedRoot, node => String(node.props?.className ?? "").includes("idea-state-"))[0];
  assert.equal(textContent(failedBadge), "检测失败");
  assert.match(failedBadge.props.className, /idea-state-error/u);
  const failedText = textContent(failedRoot);
  assert.match(failedText, /helper 响应超时/u);
  const statusLabels = findAll(failedRoot, node => String(node.props?.className ?? "").includes("computer-use-perm-status"))
    .map(node => textContent(node));
  assert.deepEqual(statusLabels, ["检测失败", "检测失败", "检测失败"], "探测失败后全部权限行都应显示检测失败而非已授权");
});

test("真实 ComputerUseCard：系统设置返回时空闲安全重启 helper，活跃租约期间严格禁止重启", async t => {
  const ComputerUseCard = await loadCardComponent(t);
  const dom = installDomGlobals(t);
  const runtime = createHookRuntime();
  globalThis.__computerUseCardHooks = runtime;
  const refreshCalls = [];
  let state = makeView({
    config: { stage: "m1" },
    host: {
      available: true,
      helperVersion: "0.1.0",
      protocolVersion: 1,
      arch: "arm64",
      running: true,
      driverGeneration: 1,
      permissions: { accessibility: false, screenRecording: false, inputObservation: false },
      signing: { mode: "adhoc", appIdentifier: "com.creaone.workbench", helperIdentifier: "com.creaone.workbench.desktop-helper", teamId: null, stableAcrossUpdates: false },
    },
  });
  globalThis.__computerUseCardApi = {
    async getComputerUse() { return structuredClone(state); },
    async getUtilityModelState() { return { candidates: [] }; },
    async refreshComputerUsePermissions(options) {
      refreshCalls.push(options);
      return {
        view: structuredClone(state),
        permissions: state.host.permissions,
        restarted: Boolean(options?.restartHelper && !state.lease),
        restartNeeded: Boolean(state.lease),
        restartBlockedReason: state.lease ? "lease_active" : null,
        restartTarget: "helper",
        probeStatus: "ok",
        probeError: null,
      };
    },
    async patchComputerUse(patch) { return { ...state, config: { ...state.config, ...patch } }; },
    async runComputerUseDiagnostics() { throw new Error("unused"); },
    async stopComputerUse() { return {}; },
    async clearComputerUseGrants() { return state; },
    async acknowledgeComputerUseQuarantine() { return { acknowledged: true }; },
  };
  t.after(() => {
    runtime.unmount();
    dom.cleanup();
    delete globalThis.__computerUseCardHooks;
    delete globalThis.__computerUseCardApi;
  });

  runtime.mount(ComputerUseCard, {});
  await waitFor(() => refreshCalls.length === 1 && findAll(expand(runtime.tree), node => node.type === "button" && textContent(node).includes("前往系统设置")).length > 0, "首次挂载自动探测权限");
  assert.equal(refreshCalls[0].restartHelper, false);

  // 点击前往系统设置并模拟返回焦点（此时无活跃租约，应安全重启 helper）。
  const goBtn = findAll(expand(runtime.tree), node => node.type === "button" && textContent(node).includes("前往系统设置"))[0];
  assert.ok(goBtn, "macOS 未授权行应展示前往系统设置入口");
  await goBtn.props.onClick();
  assert.deepEqual(dom.openedPanes, ["accessibility"]);

  dom.emitFocus();
  await waitFor(() => refreshCalls.length === 2, "空闲返回焦点应刷新并重启 helper");
  // 等待微任务刷新完 probeChecking=false 且「重新检测权限」按钮恢复可点状态。
  await new Promise(resolve => setTimeout(resolve, 20));
  await waitFor(() => {
    const btn = findAll(expand(runtime.tree), node => node.type === "button" && textContent(node).includes("重新检测权限"))[0];
    return Boolean(btn && !btn.props.disabled);
  }, "空闲返回焦点刷新完成");
  assert.equal(refreshCalls[1].restartHelper, true);

  // 模拟当前已有活跃租约并同步到组件状态（例如重新检测时后端返回 lease）。
  state = {
    ...state,
    lease: {
      sessionId: "s-1",
      sessionTitle: "测试会话",
      appName: "Notes",
      title: "文稿",
      since: "2026-12-27T00:00:00.000Z",
      phase: "dispatching",
    },
  };
  const recheckBtn = findAll(expand(runtime.tree), node => node.type === "button" && textContent(node).includes("重新检测权限"))[0];
  assert.ok(recheckBtn, "应存在重新检测权限按钮");
  recheckBtn.props.onClick();
  await waitFor(() => refreshCalls.length === 3 && textContent(expand(runtime.tree)).includes("使用中"), "活跃租约状态同步至组件");
  assert.equal(refreshCalls[2].restartHelper, false);

  const goBtnAgain = findAll(expand(runtime.tree), node => node.type === "button" && textContent(node).includes("前往系统设置"))[0];
  assert.ok(goBtnAgain, "活跃租约期间仍应保留前往系统设置入口");
  await goBtnAgain.props.onClick();
  // 等待 1200ms 节流窗口过后通过 workbench visible 事件再次触发。
  await new Promise(resolve => setTimeout(resolve, 1250));
  dom.emitWindowVisible();
  await waitFor(() => refreshCalls.length === 4, "活跃租约期间返回焦点应仅探测而不重启");
  assert.equal(refreshCalls[3].restartHelper, false, "活跃租约期间严格禁止重启 helper");
});

test("真实 ComputerUseCard：Windows 平台不显示 macOS 专属系统设置入口与重启引导", async t => {
  const ComputerUseCard = await loadCardComponent(t);
  const dom = installDomGlobals(t);
  const runtime = createHookRuntime();
  globalThis.__computerUseCardHooks = runtime;
  const state = makeView({
    platform: "win32",
    config: { stage: "m1" },
    host: {
      available: true,
      helperVersion: "0.1.0",
      protocolVersion: 1,
      arch: "x64",
      running: false,
      driverGeneration: 0,
      permissions: { accessibility: false, screenRecording: false, inputObservation: false },
    },
  });
  globalThis.__computerUseCardApi = {
    async getComputerUse() { return structuredClone(state); },
    async getUtilityModelState() { return { candidates: [] }; },
    async refreshComputerUsePermissions() {
      return {
        view: structuredClone(state),
        permissions: state.host.permissions,
        restarted: false,
        restartNeeded: false,
        restartBlockedReason: null,
        restartTarget: null,
        probeStatus: "ok",
        probeError: null,
      };
    },
    async patchComputerUse(patch) { return { ...state, config: { ...state.config, ...patch } }; },
    async runComputerUseDiagnostics() { throw new Error("unused"); },
    async stopComputerUse() { return {}; },
    async clearComputerUseGrants() { return state; },
    async acknowledgeComputerUseQuarantine() { return { acknowledged: true }; },
  };
  t.after(() => {
    runtime.unmount();
    dom.cleanup();
    delete globalThis.__computerUseCardHooks;
    delete globalThis.__computerUseCardApi;
  });

  runtime.mount(ComputerUseCard, {});
  await waitFor(() => textContent(expand(runtime.tree)).includes("辅助功能"), "Windows 渲染权限列表");
  const text = textContent(expand(runtime.tree));
  assert.doesNotMatch(text, /前往系统设置/u);
  assert.doesNotMatch(text, /creaone-desktop-helper/u);
  assert.doesNotMatch(text, /重启 helper 并重新检测/u);
});

test("真实 ComputerUseCard：视觉能力未知时展示快捷测试按钮，实测支持后自动刷新为可用；支持状态无需手动选择", async t => {
  const ComputerUseCard = await loadCardComponent(t);
  const dom = installDomGlobals(t);
  const runtime = createHookRuntime();
  globalThis.__computerUseCardHooks = runtime;
  let visionMode = "unknown";
  let testVisionCalls = 0;
  const makeVisionView = () => ({
    ...makeView(),
    visionStatus: visionMode === "unknown"
      ? {
        available: false,
        source: "none",
        support: "unknown",
        capabilitySource: "unknown",
        locateModel: null,
        sessionModel: { providerId: "p-custom", providerName: "自定义网关", modelId: "mystery-v1", support: "unknown", source: "unknown" },
        utilityModel: null,
        requiresDestinationConfirm: true,
        testTarget: { providerId: "p-custom", providerName: "自定义网关", modelId: "mystery-v1" },
        remediation: "可点击「测试图片能力」用合成测试图验证当前模型。",
        summary: "暂无法确认当前模型「mystery-v1 · 自定义网关」的图片能力；普通语义操作可直接使用。",
      }
      : {
        available: true,
        source: "session",
        support: "supported",
        capabilitySource: "verified",
        locateModel: { providerId: "p-custom", providerName: "自定义网关", modelId: "mystery-v1" },
        sessionModel: { providerId: "p-custom", providerName: "自定义网关", modelId: "mystery-v1", support: "supported", source: "verified" },
        utilityModel: null,
        requiresDestinationConfirm: true,
        testTarget: null,
        remediation: null,
        summary: "视觉能力可用：mystery-v1 · 自定义网关（实测已验证，已自动匹配当前会话模型）",
      },
  });
  globalThis.__computerUseCardApi = {
    async getComputerUse() { return makeVisionView(); },
    async getUtilityModelState() { return { candidates: [] }; },
    async refreshComputerUsePermissions() {
      return {
        view: makeVisionView(),
        permissions: { accessibility: true, screenRecording: false, inputObservation: false },
        restarted: false,
        restartNeeded: false,
        restartBlockedReason: null,
        restartTarget: null,
        probeStatus: "ok",
        probeError: null,
      };
    },
    async testModelVision(providerId, modelId) {
      testVisionCalls += 1;
      assert.equal(providerId, "p-custom");
      assert.equal(modelId, "mystery-v1");
      visionMode = "supported";
      return {
        target: { kind: "provider", id: providerId, protocol: "openai-chat-completions", modelId, endpoint: "https://gw.example.com/v1" },
        status: "supported",
        support: "supported",
        persisted: true,
        message: "合成测试图识别全部正确",
        latencyMs: 95,
        checkedAt: "2026-12-27T12:00:00.000Z",
        challenge: { expectedColor: "blue", expectedShape: "circle", expectedNumber: "42", matchedColor: true, matchedShape: true, matchedNumber: true },
      };
    },
    async patchComputerUse(patch) { return { ...makeVisionView(), config: { ...makeVisionView().config, ...patch } }; },
    async runComputerUseDiagnostics() { throw new Error("unused"); },
    async stopComputerUse() { return {}; },
    async clearComputerUseGrants() { return makeVisionView(); },
    async acknowledgeComputerUseQuarantine() { return { acknowledged: true }; },
  };
  t.after(() => {
    runtime.unmount();
    dom.cleanup();
    delete globalThis.__computerUseCardHooks;
    delete globalThis.__computerUseCardApi;
  });

  runtime.mount(ComputerUseCard, {});
  await waitFor(() => textContent(expand(runtime.tree)).includes("测试图片能力"), "渲染未知视觉能力快捷测试按钮");
  const root = expand(runtime.tree);
  assert.match(textContent(root), /可能消耗少量 Token/u);
  const testBtn = findAll(root, node => node.type === "button" && textContent(node).includes("测试图片能力"))[0];
  assert.ok(testBtn);
  testBtn.props.onClick();
  await waitFor(() => testVisionCalls === 1 && textContent(expand(runtime.tree)).includes("视觉能力可用"), "检测通过后自动更新为可用状态");
  const afterRoot = expand(runtime.tree);
  assert.equal(findAll(afterRoot, node => node.type === "button" && textContent(node).includes("测试图片能力")).length, 0, "确认支持后不再显示多余快捷测试按钮");
  assert.match(textContent(afterRoot), /支持图片/u);
});

test("窄窗与统一设置行 CSS 约束存在且不回退", () => {
  const css = readFileSync(new URL("../src/styles/app.css", import.meta.url), "utf8");
  assert.match(css, /\.computer-use-toggle-row\s*\{[^}]*display:\s*flex;[^}]*justify-content:\s*space-between;/u);
  assert.match(css, /\.computer-use-toggle-main\s*\{[^}]*min-width:\s*0;[^}]*flex:\s*1 1 auto;/u);
  assert.match(css, /\.computer-use-toggle-row > \.u433-sw\s*\{[^}]*flex:\s*none;/u);
  assert.match(css, /@media \(max-width:\s*720px\)\s*\{[\s\S]*\.computer-use-perm-row\s*\{[\s\S]*flex-direction:\s*column;/u);
});

test("R13 真实 ComputerUseCard：首次读取失败显示状态未知与原位重试，重试只读不发 patch，卸载忽略晚到响应", async t => {
  const ComputerUseCard = await loadCardComponent(t);
  const dom = installDomGlobals(t);
  const runtime = createHookRuntime();
  globalThis.__computerUseCardHooks = runtime;
  let getCalls = 0;
  let patchCalls = 0;
  let shouldFail = true;
  const loadedState = makeView({
    config: { enabled: true },
    host: {
      available: true, helperVersion: "0.1.0", protocolVersion: 1, arch: "arm64",
      running: false, driverGeneration: 0,
      permissions: { accessibility: true, screenRecording: true, inputObservation: true },
    },
  });
  globalThis.__computerUseCardApi = {
    async getComputerUse() {
      getCalls += 1;
      if (shouldFail) throw new Error("连接中断");
      return structuredClone(loadedState);
    },
    async getUtilityModelState() { return { candidates: [] }; },
    async patchComputerUse() {
      patchCalls += 1;
      throw new Error("只读重试绝不应调用 patchComputerUse");
    },
    async refreshComputerUsePermissions() {
      return {
        view: structuredClone(loadedState),
        permissions: loadedState.host.permissions,
        restarted: false, restartNeeded: false, restartBlockedReason: null,
        restartTarget: null, probeStatus: "ok", probeError: null,
      };
    },
    async runComputerUseDiagnostics() { throw new Error("unused"); },
    async stopComputerUse() { return {}; },
    async clearComputerUseGrants() { return structuredClone(loadedState); },
    async acknowledgeComputerUseQuarantine() { return { acknowledged: true }; },
  };
  t.after(() => {
    runtime.unmount();
    dom.cleanup();
    delete globalThis.__computerUseCardHooks;
    delete globalThis.__computerUseCardApi;
  });

  runtime.mount(ComputerUseCard, {});
  await waitFor(() => textContent(expand(runtime.tree)).includes("状态未知"), "首次失败显示状态未知");
  const errorRoot = expand(runtime.tree);
  assert.match(textContent(errorRoot), /暂时无法读取设置。当前配置未变更。/u);
  const sw = findAll(errorRoot, node => node.props?.role === "switch")[0];
  assert.equal(sw.props.disabled, true);
  assert.equal(sw.props["aria-label"], "电脑操作状态未知");

  // 恢复接口后点击「重新读取」，只读恢复真实开启状态
  shouldFail = false;
  const retryBtn = findAll(errorRoot, node => node.type === "button" && textContent(node).includes("重新读取"))[0];
  assert.ok(retryBtn, "首次读取失败必须保留重新读取按钮");
  retryBtn.props.onClick();
  await waitFor(() => {
    const root = expand(runtime.tree);
    const nextSw = findAll(root, node => node.props?.role === "switch")[0];
    return nextSw?.props?.disabled === false && nextSw?.props?.["aria-checked"] === true;
  }, "重试成功后恢复真实开启状态");
  assert.equal(getCalls, 2);
  assert.equal(patchCalls, 0, "重新读取只能发只读请求");
});
