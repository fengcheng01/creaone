import assert from "node:assert/strict";
import test from "node:test";
import {
  migrateDraftSessionReasoning,
  parseStoredReasoningMap,
  readStoredSessionReasoning,
  resolveComposerReasoningState,
  writeStoredSessionReasoning
} from "../src/utils/reasoning.ts";

test("按会话与 Agent 记忆思考等级，并兼容旧版单层存储格式", () => {
  const legacy = parseStoredReasoningMap(JSON.stringify({ "s-1": "high", "s-2": "invalid" }));
  assert.equal(readStoredSessionReasoning(legacy, "s-1", "codex"), "high");
  assert.equal(readStoredSessionReasoning(legacy, "s-2", "codex"), "auto");

  let map = writeStoredSessionReasoning({}, "s-1", "codex", "high");
  map = writeStoredSessionReasoning(map, "s-1", "opencode", "low");
  map = writeStoredSessionReasoning(map, "s-2", "codex", "medium");
  assert.equal(readStoredSessionReasoning(map, "s-1", "codex"), "high");
  assert.equal(readStoredSessionReasoning(map, "s-1", "opencode"), "low");
  assert.equal(readStoredSessionReasoning(map, "s-2", "codex"), "medium");
  assert.equal(readStoredSessionReasoning(map, "s-3", "codex"), "auto");

  const migrated = migrateDraftSessionReasoning(
    writeStoredSessionReasoning({}, "__new_session__", "pi", "low"),
    "s-created"
  );
  assert.equal(readStoredSessionReasoning(migrated, "s-created", "pi"), "low");
  assert.equal(readStoredSessionReasoning(migrated, "__new_session__", "pi"), "auto");
});

test("切换不兼容模型或 Agent 时隐藏或回落 auto，切回原 Agent 可恢复合法档位", () => {
  let map = writeStoredSessionReasoning({}, "s-1", "codex", "high");

  // 切到不支持思考等级的 OpenCode：界面隐藏且有效值为 auto
  const opencodeState = resolveComposerReasoningState({
    harnessId: "opencode",
    modelSource: "creaone",
    modelId: "mimo-v2.6-pro",
    sharedProtocol: "openai-chat-completions",
    sharedUpstreamProtocol: "openai-chat-completions",
    requestedLevel: readStoredSessionReasoning(map, "s-1", "opencode")
  });
  assert.equal(opencodeState.visible, false);
  assert.deepEqual(opencodeState.supportedLevels, []);
  assert.equal(opencodeState.effectiveLevel, "auto");

  // 切回原 Agent（Codex 支持 high）：恢复记忆的 high
  const codexState = resolveComposerReasoningState({
    harnessId: "codex",
    modelSource: "creaone",
    modelId: "gpt-5.4",
    sharedProtocol: "openai-responses",
    sharedUpstreamProtocol: "openai-responses",
    requestedLevel: readStoredSessionReasoning(map, "s-1", "codex")
  });
  assert.equal(codexState.visible, true);
  assert.deepEqual(codexState.supportedLevels, ["low", "medium", "high"]);
  assert.equal(codexState.effectiveLevel, "high");

  // 同一 Agent 切到不支持的模型（如内置 openai-compatible 或 gpt-4o）：立即重置为 auto 并隐藏
  map = writeStoredSessionReasoning(map, "s-1", "creaone-native", "high");
  const incompatible = resolveComposerReasoningState({
    harnessId: "creaone-native",
    modelSource: "native",
    modelId: "deepseek-r1",
    providerApiType: "openai-compatible",
    requestedLevel: readStoredSessionReasoning(map, "s-1", "creaone-native")
  });
  assert.equal(incompatible.visible, false);
  assert.equal(incompatible.effectiveLevel, "auto");

  const gpt4oState = resolveComposerReasoningState({
    harnessId: "creaone-native",
    modelSource: "native",
    modelId: "gpt-4o",
    providerApiType: "openai",
    requestedLevel: readStoredSessionReasoning(map, "s-1", "creaone-native")
  });
  assert.equal(gpt4oState.visible, false);
  assert.deepEqual(gpt4oState.supportedLevels, []);
  assert.equal(gpt4oState.effectiveLevel, "auto");

  // Codex Responses 共享下 gpt-5-pro 仅开放 high；gpt-4o 隐藏
  const codexPro = resolveComposerReasoningState({
    harnessId: "codex",
    modelSource: "creaone",
    modelId: "gpt-5-pro",
    sharedProtocol: "openai-responses",
    sharedUpstreamProtocol: "openai-responses",
    requestedLevel: "medium"
  });
  assert.equal(codexPro.visible, true);
  assert.deepEqual(codexPro.supportedLevels, ["high"]);
  assert.equal(codexPro.effectiveLevel, "auto");
});

test("OpenAI Compatible 按模型显式配置开放档位，未配置或未声明档位回落 auto", () => {
  const configured = resolveComposerReasoningState({
    harnessId: "creaone-native",
    modelSource: "native",
    modelId: "magpie-reasoner",
    providerApiType: "openai-compatible",
    configuredReasoningLevels: ["low", "high"],
    requestedLevel: "high"
  });
  assert.equal(configured.visible, true);
  assert.deepEqual(configured.supportedLevels, ["low", "high"]);
  assert.equal(configured.effectiveLevel, "high");

  const unsupported = resolveComposerReasoningState({
    harnessId: "creaone-native",
    modelSource: "native",
    modelId: "magpie-reasoner",
    providerApiType: "openai-compatible",
    configuredReasoningLevels: ["low", "high"],
    requestedLevel: "medium"
  });
  assert.equal(unsupported.effectiveLevel, "auto");

  const unconfigured = resolveComposerReasoningState({
    harnessId: "creaone-native",
    modelSource: "native",
    modelId: "magpie-default",
    providerApiType: "openai-compatible",
    requestedLevel: "high"
  });
  assert.equal(unconfigured.visible, false);
  assert.deepEqual(unconfigured.supportedLevels, []);
  assert.equal(unconfigured.effectiveLevel, "auto");
});
