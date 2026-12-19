/** 按需加载工具组的选项、勾选与提交载荷单元测试 */

import test from "node:test";
import assert from "node:assert/strict";
import {
  onDemandToolGroupOptions,
  requestedToolGroups,
  toggleToolGroup,
  toolGroupLabels
} from "../src/utils/toolGroups.ts";

test("只列出已安装且没有加载错误的工具组，全局已启用的照常标注", () => {
  const options = onDemandToolGroupOptions([
    { id: "coding-essentials", enabled: true, status: "ready" },
    { id: "office-suite", enabled: true, status: "ready" },
    { id: "work-browser", enabled: false, status: "disabled" },
    { id: "review-triage-kit", enabled: true, status: "error" }
  ]);
  assert.deepEqual(options, [
    { id: "work-browser", label: "工作浏览器", enabled: false },
    { id: "office-suite", label: "办公套件", enabled: true }
  ]);
  // 没有安装任何工具组时没有可选项。
  assert.deepEqual(onDemandToolGroupOptions([{ id: "coding-essentials", enabled: true, status: "ready" }]), []);
  // 标签覆盖运行时契约里的每个工具组。
  assert.deepEqual(Object.keys(toolGroupLabels).sort(), ["office-suite", "review-triage-kit", "work-browser"]);
});

test("勾选只针对尚未全局启用的工具组，提交时不带已启用的", () => {
  const options = [
    { id: "work-browser", enabled: false },
    { id: "office-suite", enabled: true }
  ];
  assert.deepEqual(toggleToolGroup([], "work-browser", options), ["work-browser"]);
  assert.deepEqual(toggleToolGroup(["work-browser"], "work-browser", options), []);
  // 全局已启用的不必重复加载。
  assert.deepEqual(toggleToolGroup(["work-browser"], "office-suite", options), ["work-browser"]);
  assert.equal(requestedToolGroups([], options), undefined);
  assert.deepEqual(requestedToolGroups(["work-browser", "office-suite"], options), ["work-browser"]);
});
