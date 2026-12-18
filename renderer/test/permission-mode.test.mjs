/**
 * 前端三档权限模式安全不变量与审批控制纯逻辑单测
 */

import test from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_PERMISSION_MODE_OPTIONS,
  FORCE_CONFIRM_GUARDRAILS,
  HARD_DENY_GUARDRAILS,
  PERMISSION_MODE_OPTIONS,
  canAllowSessionForApproval,
  normalizeDefaultPermissionMode,
  normalizePermissionMode,
  resolveNewSessionPermissionMode,
  resolvePermissionModeMeta,
  resolveSessionGrantLabel
} from "../src/utils/permissions.ts";
import { DEFAULT_AGENT_CONFIG } from "../src/types/contract.ts";

test("DEFAULT_AGENT_CONFIG 安全回退，显式保存的完整访问可以成为新会话默认", () => {
  assert.equal(DEFAULT_AGENT_CONFIG.defaultPermissionMode, "standard");
  assert.equal("maxModelSteps" in DEFAULT_AGENT_CONFIG, false);

  assert.equal(normalizeDefaultPermissionMode("standard"), "standard");
  assert.equal(normalizeDefaultPermissionMode("workspace"), "workspace");
  assert.equal(normalizeDefaultPermissionMode("full"), "full");
  assert.equal(normalizeDefaultPermissionMode("invalid"), "standard");
  assert.equal(normalizeDefaultPermissionMode(undefined), "standard");

  assert.deepEqual(
    DEFAULT_PERMISSION_MODE_OPTIONS.map((item) => item.id),
    ["standard", "workspace", "full"]
  );
  assert.deepEqual(
    PERMISSION_MODE_OPTIONS.map((item) => item.id),
    ["standard", "workspace", "full"]
  );
  assert.ok(HARD_DENY_GUARDRAILS.length >= 2);
  assert.ok(FORCE_CONFIRM_GUARDRAILS.length >= 4);
});

test("normalizePermissionMode 与 resolvePermissionModeMeta 准确映射三档模式", () => {
  assert.equal(normalizePermissionMode("standard"), "standard");
  assert.equal(normalizePermissionMode("workspace"), "workspace");
  assert.equal(normalizePermissionMode("full"), "full");
  assert.equal(normalizePermissionMode("unknown"), "standard");

  const fullMeta = resolvePermissionModeMeta("full");
  assert.equal(fullMeta.id, "full");
  assert.equal(fullMeta.shortLabel, "完整访问");

  const fallbackMeta = resolvePermissionModeMeta(null);
  assert.equal(fallbackMeta.id, "standard");
});

test("canAllowSessionForApproval 仅在非禁限 L2 审批时允许会话放行", () => {
  assert.equal(canAllowSessionForApproval({ riskLevel: "L2" }), true);
  assert.equal(canAllowSessionForApproval({ riskLevel: "L2", allowSession: true }), true);
  assert.equal(canAllowSessionForApproval({ riskLevel: "L2", allowSession: false }), false);
  assert.equal(canAllowSessionForApproval({ riskLevel: "L3" }), false);
  assert.equal(canAllowSessionForApproval({ riskLevel: "L3", allowSession: true }), false);
  assert.equal(canAllowSessionForApproval({ riskLevel: "L3", allowSession: false }), false);

  assert.equal(resolveSessionGrantLabel({}), "本会话项目放行");
  assert.equal(resolveSessionGrantLabel({ sessionGrantLabel: "  本会话放行该目录  " }), "本会话放行该目录");
});

test("resolveNewSessionPermissionMode 仅在无活动会话时继承草稿权限，有会话时防跨会话传染", () => {
  assert.equal(
    resolveNewSessionPermissionMode({
      activeSessionId: null,
      activePermissionMode: "full"
    }),
    "full"
  );
  assert.equal(
    resolveNewSessionPermissionMode({
      activeSessionId: "sess-1",
      activePermissionMode: "full"
    }),
    undefined
  );
  assert.equal(
    resolveNewSessionPermissionMode({
      activeSessionId: "sess-1",
      activePermissionMode: "standard",
      explicitPermissionMode: "workspace"
    }),
    "workspace"
  );
});
