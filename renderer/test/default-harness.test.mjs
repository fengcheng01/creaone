import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_AGENT_CONFIG } from "../src/types/contract.ts";
import {
  normalizeDefaultHarnessId,
  resolveDefaultHarnessId
} from "../src/utils/harness.ts";

const harness = (id, available, authenticated = available) => ({
  id,
  name: id,
  kind: id === "creaone-native" ? "builtin" : "acp",
  available,
  authenticated,
  version: null,
  executablePath: null,
  configuredPath: "",
  defaultModel: "",
  reason: null,
  models: [],
  capabilities: {
    canBeMaster: true,
    canInjectMcp: false,
    supportsResume: true,
    supportsApprovals: true,
    supportsStreaming: true,
    supportsOfficeAndBrowser: false,
    supportsSteering: false
  },
  checkedAt: ""
});

test("新会话默认 Agent 未指定时优先使用可用外部 Agent，而不是固定内置", () => {
  assert.equal(DEFAULT_AGENT_CONFIG.defaultHarnessId, "");
  assert.equal(normalizeDefaultHarnessId("  codex  "), "codex");
  assert.equal(normalizeDefaultHarnessId(null), "");
  assert.equal(resolveDefaultHarnessId("", [
    harness("creaone-native", true),
    harness("claude-code", true),
    harness("codex", true)
  ]), "claude-code");
  assert.equal(resolveDefaultHarnessId("", [harness("creaone-native", true)]), "creaone-native");
});

test("用户明确选择的默认 Agent 可用时生效，不可用时回退可用外部 Agent或内置", () => {
  const list = [
    harness("creaone-native", true),
    harness("claude-code", false),
    harness("codex", true),
    harness("qoder", false, false)
  ];
  assert.equal(resolveDefaultHarnessId("claude-code", list), "codex");
  assert.equal(resolveDefaultHarnessId("qoder", list), "codex");
  assert.equal(resolveDefaultHarnessId("codex", list), "codex");
  assert.equal(resolveDefaultHarnessId("creaone-native", list), "creaone-native");
  assert.equal(resolveDefaultHarnessId("missing", [harness("creaone-native", true)]), "creaone-native");
});
