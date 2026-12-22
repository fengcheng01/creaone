/**
 * 普通聊天「自主协同」三态开关、按会话记忆与引擎池配置的纯逻辑单元测试
 */

import test from "node:test";
import assert from "node:assert/strict";
import {
  COLLABORATION_MODE_STORAGE_KEY,
  DEFAULT_AUTONOMOUS_COLLABORATION_CONFIG,
  MAX_AUTONOMOUS_HARNESSES,
  describeAutonomousPool,
  harnessCanWriteWorker,
  isCollaborationMode,
  normalizeAutonomousConfig,
  readCollaborationModes,
  rememberCollaborationMode,
  resolveCollaborationModeMeta,
  resolveComposerCollaborationMode,
  toggleEnabledHarness
} from "../src/utils/collaborationMode.ts";

function createStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => { map.set(key, String(value)); },
    removeItem: (key) => { map.delete(key); }
  };
}

function harness(id, overrides = {}) {
  return {
    id,
    name: id,
    available: true,
    authenticated: true,
    version: null,
    executablePath: null,
    configuredPath: "",
    defaultModel: "",
    reason: null,
    models: [],
    capabilities: {},
    checkedAt: "",
    ...overrides
  };
}

test("三态开关按会话记忆最近一次选择，损坏或非法记录按空处理", () => {
  const storage = createStorage({ [COLLABORATION_MODE_STORAGE_KEY]: "{not json" });
  assert.deepEqual(readCollaborationModes(storage), {});
  assert.deepEqual(readCollaborationModes(createStorage({ [COLLABORATION_MODE_STORAGE_KEY]: '["single"]' })), {});
  assert.deepEqual(readCollaborationModes(createStorage({ [COLLABORATION_MODE_STORAGE_KEY]: '{"a":"single","b":"turbo","":"parallel"}' })),
    { a: "single" });

  rememberCollaborationMode(storage, "sess-1", "parallel");
  rememberCollaborationMode(storage, "sess-2", "single");
  assert.deepEqual(readCollaborationModes(storage), { "sess-1": "parallel", "sess-2": "single" });
  // 传 undefined 表示清除记忆，回到跟随设置默认值
  rememberCollaborationMode(storage, "sess-1", undefined);
  assert.deepEqual(readCollaborationModes(storage), { "sess-2": "single" });
  assert.equal(isCollaborationMode("auto"), true);
  assert.equal(isCollaborationMode("turbo"), false);
  // 存储不可用时静默失败，不影响本次发送
  const broken = { getItem() { throw new Error("quota"); }, setItem() { throw new Error("quota"); }, removeItem() {} };
  assert.deepEqual(readCollaborationModes(broken), {});
  assert.doesNotThrow(() => rememberCollaborationMode(broken, "sess-3", "single"));
});

test("输入框生效模式：会话记住的选择优先，其次设置默认，最后回到自动", () => {
  assert.equal(resolveComposerCollaborationMode(undefined, "single"), "single");
  assert.equal(resolveComposerCollaborationMode("parallel", "single"), "parallel");
  assert.equal(resolveComposerCollaborationMode(undefined, undefined), "auto");
  assert.equal(resolveCollaborationModeMeta("parallel").label, "优先并行");
  assert.equal(resolveCollaborationModeMeta("parallel").shortLabel, "并行");
  assert.equal(resolveCollaborationModeMeta(undefined).id, "auto");
  // 单 Agent 的说明如实标注第三方引擎原生子代理的边界
  assert.match(resolveCollaborationModeMeta("single").description, /第三方引擎内部自带能力受引擎本身限制/u);
});

test("配置规范化：非法字段按默认值兜底，手动引擎列表去空、去重外的脏值并截断", () => {
  assert.deepEqual(normalizeAutonomousConfig(null), DEFAULT_AUTONOMOUS_COLLABORATION_CONFIG);
  assert.deepEqual(normalizeAutonomousConfig(undefined), DEFAULT_AUTONOMOUS_COLLABORATION_CONFIG);
  assert.deepEqual(
    normalizeAutonomousConfig({
      defaultMode: "turbo", harnessPolicy: "manual", enabledHarnesses: ["a", "", 3, "b"],
      maxConcurrency: 9, preferWorktreeForWrites: false
    }),
    { defaultMode: "auto", harnessPolicy: "manual", enabledHarnesses: ["a", "b"], maxConcurrency: 4, preferWorktreeForWrites: false }
  );
  assert.equal(normalizeAutonomousConfig({ maxConcurrency: 2.5 }).maxConcurrency, 4);
  assert.equal(normalizeAutonomousConfig({ maxConcurrency: 0 }).maxConcurrency, 4);
  assert.equal(normalizeAutonomousConfig({ maxConcurrency: 1 }).maxConcurrency, 1);
  assert.equal(
    normalizeAutonomousConfig({ enabledHarnesses: Array.from({ length: MAX_AUTONOMOUS_HARNESSES + 5 }, (_, i) => `h${i}`) }).enabledHarnesses.length,
    MAX_AUTONOMOUS_HARNESSES
  );
});

test("手动引擎池允许全部取消勾选，达到上限后忽略新增", () => {
  let enabled = [];
  enabled = toggleEnabledHarness(enabled, "codex", true);
  enabled = toggleEnabledHarness(enabled, "claude-code", true);
  assert.deepEqual(enabled, ["codex", "claude-code"]);
  // 重复勾选不重复添加
  enabled = toggleEnabledHarness(enabled, "codex", true);
  assert.deepEqual(enabled, ["codex", "claude-code"]);
  // 全部取消后为空，绝不反向启用全部引擎
  enabled = toggleEnabledHarness(enabled, "codex", false);
  enabled = toggleEnabledHarness(enabled, "claude-code", false);
  assert.deepEqual(enabled, []);
  const full = Array.from({ length: MAX_AUTONOMOUS_HARNESSES }, (_, i) => `h${i}`);
  assert.deepEqual(toggleEnabledHarness(full, "extra", true), full);
});

test("引擎池说明如实反映空选与未就绪，空列表意味着降级为单 Agent", () => {
  const harnesses = [harness("codex"), harness("claude-code", { authenticated: false }), harness("omp", { available: false })];
  assert.deepEqual(describeAutonomousPool({ harnessPolicy: "manual", enabledHarnesses: [] }, harnesses),
    { text: "未选择任何引擎，自主协同将自动降级为单 Agent", empty: true });
  assert.deepEqual(describeAutonomousPool({ harnessPolicy: "manual", enabledHarnesses: ["claude-code", "omp"] }, harnesses),
    { text: "已选 2 个引擎，但当前都未就绪，将降级为单 Agent", empty: true });
  assert.deepEqual(describeAutonomousPool({ harnessPolicy: "manual", enabledHarnesses: ["codex", "omp"] }, harnesses),
    { text: "手动选择 2 个引擎，其中 1 个已就绪", empty: false });
  assert.deepEqual(describeAutonomousPool({ harnessPolicy: "auto_all", enabledHarnesses: [] }, harnesses),
    { text: "自动使用全部已就绪引擎，当前 1 个可用", empty: false });
  assert.equal(describeAutonomousPool({ harnessPolicy: "auto_all", enabledHarnesses: [] }, []).empty, true);
});

test("写入型 Worker 资格：绕过审批或声明不承担写入的引擎只能做只读", () => {
  assert.equal(harnessCanWriteWorker(harness("codex")), true);
  assert.equal(harnessCanWriteWorker(harness("x", { capabilities: { writesBypassApproval: true } })), false);
  assert.equal(harnessCanWriteWorker(harness("x", { capabilities: { supportsWriteWorker: false } })), false);
  assert.equal(harnessCanWriteWorker(undefined), false);
});
