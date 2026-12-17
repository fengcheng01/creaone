import assert from "node:assert/strict";
import { test } from "node:test";
import { deriveDeliveryCardState } from "../src/utils/deliveryCard.ts";

function makeSnapshot(id, filePath, reverted = false) {
  return {
    id,
    turnId: "turn-1",
    filePath,
    isNew: false,
    beforeHash: "a",
    afterHash: "b",
    additions: 2,
    deletions: 1,
    diffText: "@@ -1 +1 @@\n-old\n+new",
    reverted,
    createdAt: "2026-12-03T10:00:00Z"
  };
}

function makeEditEvent(seq, toolName = "patch_file") {
  return {
    id: `ev-${seq}`,
    sessionId: "sess-1",
    seq,
    role: "tool",
    type: "tool_result",
    payload: { turnId: "turn-1", callId: `c-${seq}`, toolName, ok: true, summary: "操作完成" },
    createdAt: "2026-12-03T10:00:00Z"
  };
}

function makeVerifyEvent(seq, result) {
  const output = {
    kind: "project_action_result",
    actionId: "test_class",
    actionLabel: "运行指定测试类（test）",
    status: "passed",
    commandPreview: "java ... Launcher test -Dtest=OrderServiceTest",
    workingDir: "D:\\repo",
    jdkHome: "C:\\jdk8",
    jdkVersion: "1.8.0_60",
    exitCode: 0,
    durationMs: 1200,
    truncated: false,
    summary: "项目验证通过",
    logExcerpt: "",
    testStats: { run: 3, failures: 0, errors: 0, skipped: 0 },
    executedAt: "2026-12-03T10:00:10Z",
    ...result
  };
  return {
    id: `ev-${seq}`,
    sessionId: "sess-1",
    seq,
    role: "tool",
    type: "tool_result",
    payload: {
      turnId: "turn-1",
      callId: `c-${seq}`,
      toolName: "run_project_action",
      ok: output.status === "passed",
      summary: output.summary,
      output
    },
    createdAt: "2026-12-03T10:00:10Z"
  };
}

test("交付卡状态机覆盖验证、依赖准备、撤销、事件兜底与超时真实摘要", () => {
  // 0. 空会话无改动无验证 -> empty
  const empty = deriveDeliveryCardState([], []);
  assert.equal(empty.status, "empty");
  assert.deepEqual(empty.changedFiles, []);

  // 1. 快照缺失时，从事件中 ok=true 的写文件结果兜底提取 changedFiles -> unverified
  const eventFallback = deriveDeliveryCardState(
    [{
      id: "ev-fb",
      sessionId: "sess-1",
      seq: 1,
      role: "tool",
      type: "tool_result",
      payload: { turnId: "turn-1", callId: "c-fb", toolName: "patch_file", ok: true, summary: "操作完成", output: { path: "order-core/Fallback.java" } },
      createdAt: "2026-12-03T10:00:00Z"
    }],
    []
  );
  assert.equal(eventFallback.status, "unverified");
  assert.deepEqual(eventFallback.changedFiles, ["order-core/Fallback.java"]);

  const fakeModelSummaryOnly = {
    id: "ev-text",
    sessionId: "sess-1",
    seq: 1,
    role: "assistant",
    type: "assistant_message",
    payload: { turnId: "turn-1", content: "我已经运行 Maven 全部测试并且 100% 通过！" },
    createdAt: "2026-12-03T10:00:00Z"
  };

  // 有代码改动但只有模型文字自称通过 -> 仍必须判定为 unverified（未验证）
  const unverified = deriveDeliveryCardState(
    [fakeModelSummaryOnly, makeEditEvent(2)],
    [makeSnapshot("s1", "order-core/src/OrderService.java")]
  );
  assert.equal(unverified.status, "unverified");
  assert.equal(unverified.badgeText, "未验证");
  assert.deepEqual(unverified.changedFiles, ["order-core/src/OrderService.java"]);

  // 仅运行 compile 通过 -> 显示「编译通过，测试未运行」
  const compileOnly = deriveDeliveryCardState(
    [makeEditEvent(1), makeVerifyEvent(2, { actionId: "compile", actionLabel: "编译（test-compile）", testStats: undefined })],
    [makeSnapshot("s1", "order-core/src/OrderService.java")]
  );
  assert.equal(compileOnly.status, "compile_only");
  assert.equal(compileOnly.badgeText, "编译通过，测试未运行");

  const npmBuild = deriveDeliveryCardState(
    [makeEditEvent(1), makeVerifyEvent(2, {
      actionId: "npm_build",
      actionLabel: "构建（npm run build）",
      testStats: undefined,
      jdkHome: "",
      jdkVersion: null,
      summary: "npm run build 已成功退出"
    })],
    [makeSnapshot("s1", "src/App.tsx")]
  );
  assert.equal(npmBuild.status, "compile_only");
  assert.equal(npmBuild.badgeText, "构建通过，测试未运行");
  assert.match(npmBuild.detail, /build 脚本/u);

  const npmTest = deriveDeliveryCardState(
    [makeEditEvent(1), makeVerifyEvent(2, {
      actionId: "npm_test",
      actionLabel: "测试（npm run test）",
      testStats: undefined,
      jdkHome: "",
      jdkVersion: null,
      summary: "npm run test 已成功退出，未解析测试框架统计"
    })],
    [makeSnapshot("s1", "src/App.tsx")]
  );
  assert.equal(npmTest.status, "verified");
  assert.equal(npmTest.badgeText, "npm 测试脚本通过");
  assert.match(npmTest.detail, /未解析测试框架统计/u);

  const dependenciesReady = deriveDeliveryCardState(
    [makeEditEvent(1), makeVerifyEvent(2, {
      actionId: "npm_ci",
      actionLabel: "安装依赖（npm ci）",
      testStats: undefined,
      jdkHome: "",
      jdkVersion: null,
      summary: "npm ci 已成功完成"
    })],
    [makeSnapshot("s1", "src/App.tsx")]
  );
  assert.equal(dependenciesReady.status, "dependencies_ready");
  assert.equal(dependenciesReady.badgeText, "依赖已准备");

  const dependenciesMissing = deriveDeliveryCardState(
    [makeEditEvent(1), makeVerifyEvent(2, {
      actionId: "npm_test",
      actionLabel: "测试（npm run test）",
      status: "dependencies_missing",
      exitCode: null,
      summary: "当前工作目录尚未准备 npm 依赖；请单独批准并运行 npm ci",
      testStats: undefined,
      jdkHome: "",
      jdkVersion: null
    })],
    [makeSnapshot("s1", "src/App.tsx")]
  );
  assert.equal(dependenciesMissing.status, "dependencies_missing");
  assert.equal(dependenciesMissing.badgeText, "依赖未准备");
  assert.match(dependenciesMissing.headline, /尚未准备 npm 依赖/u);

  // 定向测试失败 -> 返回 failed 并保留失败摘要
  const failed = deriveDeliveryCardState(
    [makeEditEvent(1), makeVerifyEvent(2, { status: "failed", exitCode: 1, summary: "断言失败", logExcerpt: "AssertionError: expected 1 but was 2" })],
    [makeSnapshot("s1", "order-core/src/OrderService.java")]
  );
  assert.equal(failed.status, "failed");
  assert.equal(failed.failureExcerpt, "AssertionError: expected 1 but was 2");

  // 乱序事件输入依然按 seq 正确推导：测试通过后又改文件 -> stale（「修改后未重验」），保留 previousPassedAction
  const stale = deriveDeliveryCardState(
    [makeEditEvent(4), makeVerifyEvent(3, { status: "passed" }), makeEditEvent(2)],
    [makeSnapshot("s1", "order-core/src/OrderService.java")]
  );
  assert.equal(stale.status, "stale");
  assert.equal(stale.badgeText, "修改后未重验");
  assert.equal(stale.staleAfterEdit, true);
  assert.equal(stale.previousPassedAction?.status, "passed");

  // 验证通过后若全部快照已被手动撤销 -> 必须进入 stale 且标注“改动已撤销”，绝不继续显示 verified
  const revertedAll = deriveDeliveryCardState(
    [makeEditEvent(1), makeVerifyEvent(2, { status: "passed" }), makeEditEvent(3)],
    [makeSnapshot("s1", "order-core/src/OrderService.java", true)]
  );
  assert.equal(revertedAll.status, "stale");
  assert.deepEqual(revertedAll.changedFiles, []);
  assert.match(revertedAll.headline, /改动已撤销/);

  // 再次重跑测试通过 -> verified（「定向测试通过」）
  const verified = deriveDeliveryCardState(
    [makeEditEvent(2), makeVerifyEvent(3, { status: "passed" }), makeEditEvent(4), makeVerifyEvent(5, { status: "passed" })],
    [makeSnapshot("s1", "order-core/src/OrderService.java")]
  );
  assert.equal(verified.status, "verified");
  assert.equal(verified.badgeText, "定向测试通过");
  assert.equal(verified.staleAfterEdit, false);

  // timed_out 文案禁止过度承诺“已终止子进程”，应如实呈现后端 summary
  const unconfirmedTimeoutSummary = "项目验证超时，未能确认子进程树已全部回收";
  const timedOut = deriveDeliveryCardState(
    [makeEditEvent(1), makeVerifyEvent(2, { status: "timed_out", summary: unconfirmedTimeoutSummary })],
    [makeSnapshot("s1", "A.java")]
  );
  assert.equal(timedOut.status, "timed_out");
  assert.equal(timedOut.headline, "项目验证超时");
  assert.ok(!timedOut.headline.includes("已终止子进程"));
  assert.ok(timedOut.detail.includes(unconfirmedTimeoutSummary));

  // 零测试命中、环境错误、拒绝、取消一一精确区分
  for (const status of ["no_tests", "env_error", "rejected", "aborted"]) {
    const res = deriveDeliveryCardState([makeEditEvent(1), makeVerifyEvent(2, { status })], [makeSnapshot("s1", "A.java")]);
    assert.equal(res.status, status);
  }
});
