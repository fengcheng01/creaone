import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  effectiveExternalImportWorkspace, externalImportPreviewCurrent, externalSessionSourceKey
} from "../src/utils/externalSessionImport.ts";

const source = (externalId) => ({
  harnessId: "codex",
  profileKey: "a".repeat(32),
  externalId,
});

test("切换来源后旧预览和迟到响应都不能提交", () => {
  const selected = externalSessionSourceKey(source("B"));
  const previewA = { ...source("A") };
  const previewB = { ...source("B") };
  assert.notEqual(externalSessionSourceKey(source("A")), selected);
  assert.equal(externalImportPreviewCurrent(selected, previewA, false), false);
  assert.equal(externalImportPreviewCurrent(selected, previewB, true), false);
  assert.equal(externalImportPreviewCurrent(selected, previewB, false), true);

  const dialog = readFileSync(new URL("../src/components/ExternalSessionImportDialog.tsx", import.meta.url), "utf8");
  assert.match(dialog, /selectedSourceRef\.current = sourceKey;[\s\S]{0,120}setPreview\(null\)/u);
  assert.match(dialog, /selectedSourceRef\.current !== sourceKey/u);
});

test("续接模式提交匹配工作区，切回历史模式保留原选择", () => {
  const history = { workspaceId: "manual-B", createWorkspace: false };
  assert.deepEqual(effectiveExternalImportWorkspace(
    "history", { matchedWorkspaceId: "matched-A" }, history
  ), { workspaceId: "manual-B", createWorkspace: false, matched: false });
  assert.deepEqual(effectiveExternalImportWorkspace(
    "resume", { matchedWorkspaceId: "matched-A" }, history
  ), { workspaceId: "matched-A", createWorkspace: false, matched: true });
  assert.deepEqual(effectiveExternalImportWorkspace(
    "history", { matchedWorkspaceId: "matched-A" }, { workspaceId: "", createWorkspace: true }
  ), { workspaceId: "", createWorkspace: true, matched: false });
});

test("等待引擎刷新时切换会话，不会把 A 的乐观消息追加到 B", () => {
  const workbench = readFileSync(new URL("../src/stores/workbench.tsx", import.meta.url), "utf8");
  assert.match(
    workbench,
    /if \(!options\?\.queue && activeSessionIdRef\.current === targetSessionId\) setChatEntries/u,
  );
});

test("导入窗口的可选提示不会挤掉内容区或底栏按钮", () => {
  const css = readFileSync(new URL("../src/styles/app.css", import.meta.url), "utf8");
  assert.match(css, /\.external-import-shell\s*\{[\s\S]*?display:\s*flex;[\s\S]*?flex-direction:\s*column;/u);
  assert.match(css, /\.external-import-body\s*\{[\s\S]*?flex:\s*1 1 0;[\s\S]*?min-height:\s*0;/u);
  assert.match(css, /\.external-import-footer\s*\{[\s\S]*?flex:\s*0 0 auto;/u);
});
