import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  connectionCheckTarget,
  isModelCheckReport,
  modelCheckKey,
  modelCheckSummary,
  modelCheckViews,
  providerCheckTarget,
  recordModelCheck
} from "../src/utils/modelCheck.ts";
// 渲染层与运行时必须对同一个地址算出同一个身份，否则界面上的结果会“消失”。
import { endpointLabel } from "../../src/runtime/model-check.ts";

const read = path => readFileSync(new URL(path, import.meta.url), "utf8");

const providerA = { id: "provider-a", apiType: "openai-compatible", baseUrl: "https://a.example.com/v1/?key=secret-a" };
const providerB = { id: "provider-b", apiType: "openai-compatible", baseUrl: "https://b.example.com/v1/" };
const connectionA = { id: "connection-a", protocol: "anthropic-messages", baseUrl: "https://a.example.com/v1" };
const connectionB = {
  id: "connection-b", protocol: "anthropic-messages", upstreamProtocol: "openai-chat-completions",
  baseUrl: "https://b.example.com/api/v4?key=secret-b"
};

function report(target, phases = {}, clients = [{ harness: "claude-code", status: "unverified" }]) {
  const result = { passed: { verdict: "passed", latencyMs: 12 } };
  return {
    target,
    phases: {
      reachable: result.passed,
      streaming: result.passed,
      toolCalling: { verdict: "passed", latencyMs: 30 },
      ...phases
    },
    latencyMs: 50,
    replyPreview: "pong",
    checkedAt: "2026-12-19T01:02:03.000Z",
    clients
  };
}

test("结果身份覆盖连接、协议、模型与地址：同名模型换一条连接或供应商就不是同一份结果", () => {
  const a = modelCheckKey(providerCheckTarget(providerA, "same-model"));
  const b = modelCheckKey(providerCheckTarget(providerB, "same-model"));
  assert.notEqual(a, b);
  assert.notEqual(modelCheckKey(providerCheckTarget(providerA, "same-model")), modelCheckKey(providerCheckTarget(providerA, "other")));
  assert.notEqual(
    modelCheckKey(providerCheckTarget(providerA, "m")),
    modelCheckKey(providerCheckTarget({ ...providerA, apiType: "anthropic" }, "m"))
  );
  assert.notEqual(
    modelCheckKey(providerCheckTarget(providerA, "m")),
    modelCheckKey(providerCheckTarget({ ...providerA, baseUrl: "https://c.example.com/v1/?key=secret-a" }, "m"))
  );
  // 查询串里的密钥不进入身份，也不进入界面。
  assert.equal(JSON.parse(a)[5], "https://a.example.com/v1");
  assert.equal(a.includes("secret-a"), false);
  assert.notEqual(modelCheckKey(connectionCheckTarget(connectionA, "m")), modelCheckKey(connectionCheckTarget(connectionB, "m")));
  assert.notEqual(
    modelCheckKey(connectionCheckTarget(connectionB, "m")),
    modelCheckKey(connectionCheckTarget({ ...connectionB, upstreamProtocol: "anthropic-messages" }, "m"))
  );
  // 供应商与模型连接即使指向同一地址，也分属两条不同的链路。
  assert.notEqual(a, modelCheckKey(connectionCheckTarget(connectionA, "same-model")));
});

test("渲染层与运行时对接口地址的归一化一致", () => {
  for (const url of [
    "https://user:pw@gateway.example.com/v1/?key=abc#x", "http://127.0.0.1:11434/v1", "http://[::1]:8080/v1/",
    "https://a.example.com", "not a url", "mailto:a@b.c", "HTTPS://Example.COM:443/v1"
  ]) {
    const provider = { id: "p", apiType: "openai-compatible", baseUrl: url };
    assert.equal(providerCheckTarget(provider, "m").endpoint, endpointLabel(url), url);
    assert.equal(connectionCheckTarget({ id: "c", protocol: "openai-responses", baseUrl: url }, "m").endpoint, endpointLabel(url), url);
  }
});

test("迟到的旧结果只落在它自己的身份上，不会盖到切换后的选择上；身份对不上的结果丢弃", () => {
  const keyA = modelCheckKey(providerCheckTarget(providerA, "same-model"));
  const keyB = modelCheckKey(providerCheckTarget(providerB, "same-model"));
  // 在供应商 A 上点了测试，等待期间切到同名模型的供应商 B。
  let results = {};
  const currentKey = keyB;
  assert.equal(results[currentKey], undefined);
  results = recordModelCheck(results, keyA, report(providerCheckTarget(providerA, "same-model")));
  assert.deepEqual(Object.keys(results), [keyA]);
  assert.equal(results[currentKey], undefined, "B 不能沿用 A 的结果");
  results = recordModelCheck(results, keyB, report(providerCheckTarget(providerB, "same-model"), {
    streaming: { verdict: "failed", error: { kind: "auth", message: "模型服务返回 HTTP 401：鉴权失败或无权访问，请检查密钥、权限与登录态" } },
    toolCalling: { verdict: "skipped" }
  }));
  assert.equal(modelCheckSummary(results[keyB]).passed, false);
  assert.equal(modelCheckSummary(results[keyA]).passed, true);
  // 身份与请求不一致（例如保存期间连接被改）或结构不完整：原样返回，不写入。
  const before = results;
  assert.equal(recordModelCheck(results, keyA, report(providerCheckTarget(providerB, "same-model"))), before);
  assert.equal(recordModelCheck(results, keyA, null), before);
  assert.equal(recordModelCheck(results, keyA, { ...report(providerCheckTarget(providerA, "same-model")), phases: {} }), before);
  assert.equal(recordModelCheck(results, keyA, { target: providerCheckTarget(providerA, "same-model") }), before);
});

test("摘要与面板：三个阶段分别显示，未测的阶段不显示耗时，客户端逐个标为未验证或不经这条链路", () => {
  const target = connectionCheckTarget(connectionA, "m");
  const passed = report(target, {}, [
    { harness: "claude-code", status: "unverified" }, { harness: "codex", status: "unavailable" },
    { harness: "pi", status: "unverified" }, { harness: "omp", status: "unavailable" }, { harness: "other-agent", status: "unavailable" }
  ]);
  assert.deepEqual(modelCheckSummary(passed), { passed: true });
  const views = modelCheckViews(passed);
  assert.deepEqual(views.phases.map(phase => phase.title), ["连接可达 · 通过 (12ms)", "流式有效 · 通过 (12ms)", "工具调用有效 · 通过 (30ms)"]);
  assert.deepEqual(views.phases.map(phase => phase.verdict), ["passed", "passed", "passed"]);
  assert.deepEqual(views.clients.map(client => `${client.name}·${client.label}`), [
    "Claude Code·未验证", "Codex·不经这条链路", "Pi·未验证", "Oh My Pi·不经这条链路", "other-agent·不经这条链路"
  ]);
  assert.equal(isModelCheckReport(passed), true);

  const failed = report(target, {
    streaming: { verdict: "failed", error: { kind: "rate_limited", message: "模型服务返回 HTTP 429：被限流或额度不足，请稍后重试并检查余额" } },
    toolCalling: { verdict: "skipped" }
  });
  const summary = modelCheckSummary(failed);
  assert.equal(summary.passed, false);
  assert.equal(summary.phase, "streaming");
  assert.equal(summary.result.error.kind, "rate_limited");
  const failedViews = modelCheckViews(failed);
  assert.equal(failedViews.phases[1].title, "流式有效 · 未通过");
  assert.match(failedViews.phases[1].error, /HTTP 429/u);
  assert.equal(failedViews.phases[2].title, "工具调用有效 · 未测");
  assert.equal(failedViews.phases[2].error, undefined);
});

test("测试只在用户点击后发起：不在挂载、刷新或选择变化时自动运行，并说明可能计费", () => {
  const modelsTab = read("../src/components/settings/ModelsSecurityTab.tsx");
  const sharingTab = read("../src/components/settings/AgentModelSharing.tsx");
  const panel = read("../src/components/settings/ModelCheckPanel.tsx");
  // 每个页面里发起请求的调用点各只有一处，且都在点击处理函数里。
  assert.equal(modelsTab.match(/\btestModel\(/gu)?.length, 1);
  assert.match(modelsTab, /const handleTestProvider = async[\s\S]*?await testModel\(provider\.id, modelId\)/u);
  assert.match(modelsTab, /onClick=\{\(\) => void handleTestProvider\(m, testModelId\)\}/u);
  assert.equal(sharingTab.match(/testAgentModelConnection\(/gu)?.length, 1);
  assert.match(sharingTab, /const testConnection = async[\s\S]*?await apiClient\.testAgentModelConnection\(connection\.id, modelId\)/u);
  assert.match(sharingTab, /onClick=\{\(\) => void testConnection\(selected, selection\.modelId\)\}/u);
  assert.match(sharingTab, /onClick=\{\(\) => void testConnection\(connection, testModelId\)\}/u);
  // 没有任何 effect 会发起测试；自动刷新（Magpie 状态、上下文窗口、连接列表）不触发模型请求。
  for (const source of [modelsTab, sharingTab]) {
    for (const effect of source.matchAll(/useEffect\(\(\) => \{[\s\S]*?\n  \}, \[[^\]]*\]\);/gu)) {
      assert.doesNotMatch(effect[0], /testModel\(|testAgentModelConnection\(/u);
    }
  }
  assert.match(modelsTab, /可能产生少量 API 费用；不会自动运行/u);
  assert.match(modelsTab, /disabled=\{testingKey !== null \|\| !testModelId\}/u);
  // 面板不把上游通过说成客户端通过。
  assert.match(panel, /上游链路通过不代表这些客户端已通过/u);
  assert.match(panel, /model-check-phase \$\{phase\.verdict\}/u);
});
