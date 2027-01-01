/**
 * 用轻量 React Hooks 运行时直接挂载真实 MemoryTab 组件，
 * 验证点击「编辑」不会因按钮节点复用误触保存并弹出「记忆内容已更新」，
 * 仅在修改并提交编辑表单后才调用 updateMemory 并提示更新。
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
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

  const render = () => {
    cursor = 0;
    tree = component(props);
  };

  return {
    get tree() { return tree; },
    mount(Component, initialProps = {}) {
      component = Component;
      props = initialProps;
      render();
      return this;
    },
    rerender() {
      render();
    },
    useState(initial) {
      const index = cursor++;
      if (!(index in slots)) slots[index] = { value: typeof initial === "function" ? initial() : initial };
      const slot = slots[index];
      const setState = next => {
        const value = typeof next === "function" ? next(slot.value) : next;
        if (Object.is(value, slot.value)) return;
        slot.value = value;
        render();
      };
      return [slot.value, setState];
    },
    useRef(initial) {
      const index = cursor++;
      if (!(index in slots)) slots[index] = { current: initial };
      return slots[index];
    },
    useEffect() {},
  };
}

const HOOKS_MODULE = `
const runtime = () => globalThis.__memoryTabHooks;
export const useState = (...args) => runtime().useState(...args);
export const useRef = (...args) => runtime().useRef(...args);
export const useEffect = (...args) => runtime().useEffect(...args);
export default { useState, useRef, useEffect };
`;

const JSX_MODULE = `
export const Fragment = Symbol("Fragment");
export const jsx = (type, props, key) => ({
  type,
  props: key === undefined ? props : { ...props, __key: key },
});
export const jsxs = jsx;
`;

const SELECT_MOCK = `
import { jsx } from "react/jsx-runtime";
export const Select = Object.assign(
  ({ children, ...props }) => jsx("select", { ...props, children }),
  { Option: ({ children, ...props }) => jsx("option", { ...props, children }) },
);
`;

const VIRTUAL_MODULES = {
  react: HOOKS_MODULE,
  "react/jsx-runtime": JSX_MODULE,
  "../ui/Select": SELECT_MOCK,
  "../../stores/workbench": "export const useWorkbench = () => globalThis.__memoryTabWorkbench;",
  "../../hooks/useUnsavedChangesGuard": `
    export const useUnsavedChangesGuard = (dirty, label) => {
      globalThis.__memoryTabGuardState = { dirty, label };
      return async () => {
        if (!globalThis.__memoryTabGuardState?.dirty) return true;
        globalThis.__memoryTabLeavePrompts += 1;
        return globalThis.__memoryTabLeaveDecision;
      };
    };
  `,
};

async function loadMemoryTab(t) {
  const dir = mkdtempSync(join(tmpdir(), "creaone-memory-tab-test-"));
  const outfile = join(dir, "MemoryTab.mjs");
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  await esbuild.build({
    entryPoints: [fileURLToPath(new URL("../src/components/settings/MemoryTab.tsx", import.meta.url))],
    outfile,
    bundle: true,
    format: "esm",
    platform: "node",
    jsx: "automatic",
    plugins: [{
      name: "memory-tab-mocks",
      setup(build) {
        build.onResolve({ filter: /.*/ }, args => {
          if (args.path in VIRTUAL_MODULES) return { path: args.path, namespace: "mem-mock" };
          return null;
        });
        build.onLoad({ filter: /.*/, namespace: "mem-mock" }, args => ({
          contents: VIRTUAL_MODULES[args.path], loader: "js",
        }));
      },
    }],
  });
  return (await import(pathToFileURL(outfile).href)).MemoryTab;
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

test("真实 MemoryTab：编辑与保存按钮使用互异 key，点击编辑进入编辑框且不误触发更新", async t => {
  const MemoryTab = await loadMemoryTab(t);
  const runtime = createHookRuntime();
  globalThis.__memoryTabHooks = runtime;

  const updates = [];
  const toasts = [];
  const memory = {
    id: "mem-1",
    scope: "user",
    title: "初始标题",
    content: "初始记忆内容",
    pinned: false,
    enabled: true,
    createdAt: "2026-12-27T00:00:00.000Z",
    updatedAt: "2026-12-27T00:00:00.000Z",
  };
  globalThis.__memoryTabWorkbench = {
    activeWorkspace: { id: "ws-1", name: "测试工作空间" },
    memories: [memory],
    async createMemory() { return true; },
    async updateMemory(id, patch) {
      updates.push({ id, patch });
      return true;
    },
    async deleteMemory() { return true; },
    pushToast(message, tone = "info") {
      toasts.push({ message, tone });
    },
  };
  globalThis.__memoryTabLeavePrompts = 0;
  globalThis.__memoryTabLeaveDecision = true;
  t.after(() => {
    delete globalThis.__memoryTabHooks;
    delete globalThis.__memoryTabWorkbench;
    delete globalThis.__memoryTabGuardState;
  });

  runtime.mount(MemoryTab);

  // 点击「编辑」进入编辑态。
  const editButton = findAll(runtime.tree, node => node.type === "button" && textContent(node) === "编辑")[0];
  assert.ok(editButton, "查看态应渲染编辑按钮");
  assert.equal(editButton.props.__key, "start-edit");
  editButton.props.onClick();

  assert.equal(updates.length, 0, "点击编辑不得立即调用 updateMemory");
  assert.equal(toasts.length, 0, "点击编辑不得提示记忆内容已更新");

  const saveButton = findAll(runtime.tree, node => node.type === "button" && textContent(node) === "保存")[0];
  assert.ok(saveButton, "编辑态应渲染保存按钮");
  assert.equal(saveButton.props.__key, "save-edit");
  assert.notEqual(saveButton.props.__key, editButton.props.__key, "编辑与保存按钮必须拥有互异 key 以防 DOM 复用触发默认提交");

  const formId = "memory-edit-form-mem-1";
  assert.equal(saveButton.props.form, formId);
  const titleInput = findAll(runtime.tree, node => node.type === "input" && node.props?.["aria-label"] === "记忆标题")[0];
  const contentArea = findAll(runtime.tree, node => node.type === "textarea")[0];
  const editForm = findAll(runtime.tree, node => node.type === "form" && node.props?.id === formId)[0];
  assert.ok(titleInput && contentArea && editForm, "编辑态应完整显示标题输入框、内容文本域与唯一 ID 表单");
  assert.equal(titleInput.props.form, formId);
  assert.equal(titleInput.props.value, "初始标题");
  assert.equal(contentArea.props.value, "初始记忆内容");
  assert.equal(globalThis.__memoryTabGuardState.dirty, false, "仅打开编辑不应被判定为有未保存修改");

  // 未改动时点击「取消」直接退出编辑态，不询问也不调用 updateMemory。
  const cancelButton = findAll(runtime.tree, node => node.type === "button" && textContent(node) === "取消")[0];
  assert.ok(cancelButton);
  cancelButton.props.onClick();
  await Promise.resolve();
  assert.equal(updates.length, 0);
  assert.equal(globalThis.__memoryTabLeavePrompts, 0, "未改动表单离开不应弹出放弃确认");
  assert.equal(findAll(runtime.tree, node => node.type === "textarea").length, 0, "取消后应退出编辑态");

  // 再次进入编辑态，修改后判定为未保存；拒绝离开必须保留输入与编辑态。
  const editButtonAgain = findAll(runtime.tree, node => node.type === "button" && textContent(node) === "编辑")[0];
  editButtonAgain.props.onClick();
  const nextTitle = findAll(runtime.tree, node => node.type === "input" && node.props?.["aria-label"] === "记忆标题")[0];
  const nextContent = findAll(runtime.tree, node => node.type === "textarea")[0];
  nextTitle.props.onChange({ target: { value: "更新后的标题" } });
  nextContent.props.onChange({ target: { value: "更新后的内容" } });
  assert.equal(globalThis.__memoryTabGuardState.dirty, true, "编辑内容后应提示未保存");
  globalThis.__memoryTabLeaveDecision = false;
  const modifiedCancel = findAll(runtime.tree, node => node.type === "button" && textContent(node) === "取消")[0];
  modifiedCancel.props.onClick();
  await Promise.resolve();
  assert.equal(globalThis.__memoryTabLeavePrompts, 1);
  assert.equal(findAll(runtime.tree, node => node.type === "textarea").length, 1, "继续编辑应保留表单");
  assert.equal(findAll(runtime.tree, node => node.type === "textarea")[0].props.value, "更新后的内容");

  // 确认放弃后退出，不写入本地记忆；随后重新进入并显式保存。
  globalThis.__memoryTabLeaveDecision = true;
  modifiedCancel.props.onClick();
  await Promise.resolve();
  assert.equal(globalThis.__memoryTabLeavePrompts, 2);
  assert.equal(findAll(runtime.tree, node => node.type === "textarea").length, 0);
  assert.equal(updates.length, 0);

  const editButtonForSave = findAll(runtime.tree, node => node.type === "button" && textContent(node) === "编辑")[0];
  editButtonForSave.props.onClick();
  const titleForSave = findAll(runtime.tree, node => node.type === "input" && node.props?.["aria-label"] === "记忆标题")[0];
  const contentForSave = findAll(runtime.tree, node => node.type === "textarea")[0];
  titleForSave.props.onChange({ target: { value: "更新后的标题" } });
  contentForSave.props.onChange({ target: { value: "更新后的内容" } });
  const nextForm = findAll(runtime.tree, node => node.type === "form" && node.props?.id === formId)[0];
  await nextForm.props.onSubmit({ preventDefault() {} });

  assert.deepEqual(updates, [
    { id: "mem-1", patch: { title: "更新后的标题", content: "更新后的内容" } },
  ]);
  assert.deepEqual(toasts, [{ message: "记忆内容已更新", tone: "info" }]);
  assert.equal(findAll(runtime.tree, node => node.type === "textarea").length, 0, "保存成功后应退出编辑态");
});
