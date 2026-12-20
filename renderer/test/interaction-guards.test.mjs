import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  registerDagStudioLeaveHandler,
  requestLeaveDagStudio,
} from "../src/utils/dagStudioNavigation.ts";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");

test("自由流程离开守卫支持注册、触发回调、注销且兼容 StrictMode 双挂载", () => {
  assert.equal(requestLeaveDagStudio(), false);

  const calls = [];
  const afterClose = () => calls.push("after-first");
  const unregisterFirst = registerDagStudioLeaveHandler((cb) => {
    calls.push("first");
    cb?.();
  });

  assert.equal(requestLeaveDagStudio(afterClose), true);
  assert.deepEqual(calls, ["first", "after-first"]);

  // 后注册覆盖前者；旧 cleanup 不应误清最新 handler
  const unregisterSecond = registerDagStudioLeaveHandler((cb) => {
    calls.push("second");
    cb?.();
  });
  unregisterFirst();
  assert.equal(requestLeaveDagStudio(() => calls.push("after-second")), true);
  assert.deepEqual(calls, ["first", "after-first", "second", "after-second"]);

  unregisterSecond();
  assert.equal(requestLeaveDagStudio(), false);
});

test("重试与继续生成走独立发送入口，不读取也不清空当前草稿", () => {
  const typesSource = read("../src/stores/workbenchTypes.ts");
  const workbenchSource = read("../src/stores/workbench.tsx");
  const chatStageSource = read("../src/components/ChatStage.tsx");

  assert.match(typesSource, /sendMessage:[\s\S]*isolated\?: boolean;/);
  assert.match(workbenchSource, /const isolated = Boolean\(options\?\.isolated\);/);
  assert.match(
    workbenchSource,
    /const currentDrafts = isolated\s*\?\s*EMPTY_ATTACHMENTS\s*:\s*\[\.\.\.\(attachmentDraftsRef\.current\[initialDraftKey\] \?\? EMPTY_ATTACHMENTS\)\];/
  );
  assert.match(workbenchSource, /if \(!isolated && trimmedContent && currentDrafts\.length === 0\)/);
  assert.match(workbenchSource, /const skillObj = isolated \? undefined : skills\.find/);
  assert.match(workbenchSource, /const toolGroups = isolated \? undefined : requestedToolGroups/);
  assert.match(workbenchSource, /if \(!isolated\) \{\s*commitAttachmentDrafts\(/);
  assert.match(workbenchSource, /if \(!isolated\) \{\s*setPendingToolGroups\(\[\]\);/);
  assert.match(workbenchSource, /if \(!isolated && currentDrafts\.length > 0\) \{\s*addAttachmentsForKey\(/);

  assert.match(
    chatStageSource,
    /continueStepsRef\.current = \(\) => \{[\s\S]*sendMessage\("请继续执行上面尚未完成的剩余步骤，并在完成后汇总最终结果。", \{ isolated: true \}\);/
  );
  assert.match(
    chatStageSource,
    /retryReplyRef\.current = \(entryId: string\) => \{[\s\S]*sendMessage\(prompt, \{ isolated: true \}\);/
  );
});

test("仅最新中断轮与步数上限轮展示通用继续按钮", () => {
  const cardsSource = read("../src/components/chat/ChatMessageCards.tsx");
  const stepLimitBlock = cardsSource.match(/\{entry\.stepLimitReached && !entry\.isStreaming && \([\s\S]*?\n\s*\)\}/);
  const abortedBlock = cardsSource.match(/\{entry\.finishReason === "aborted" && !entry\.isStreaming && \([\s\S]*?\n\s*\)\}/);

  assert.ok(stepLimitBlock, "应存在步数上限提示块");
  assert.ok(abortedBlock, "应存在中断提示块");
  assert.match(stepLimitBlock[0], /\{isLatest && \([\s\S]*继续执行剩余步骤/);
  assert.match(abortedBlock[0], /\{isLatest && \([\s\S]*继续生成/);
});

test("顶栏三段视图使用稳定 data-view 选择器并复用自由流程离开守卫", () => {
  const titleBarSource = read("../src/components/TitleBar.tsx");
  const dagOverlaySource = read("../src/components/studio/DagStudioOverlay.tsx");
  const verifyScript = read("../../scripts/verify-studio-ui.mjs");
  const appCss = read("../src/styles/app.css");

  assert.match(titleBarSource, /data-view="chat"/);
  assert.match(titleBarSource, /data-view="orchestrator"/);
  assert.match(titleBarSource, /data-view="dag"/);
  assert.doesNotMatch(titleBarSource, /DagStudioOverlay/);
  assert.match(titleBarSource, /requestLeaveDagStudio\(leaveToChat\)/);
  assert.match(titleBarSource, /requestLeaveDagStudio\(\(\) => openOrchestratorStudio\(\)\)/);

  assert.match(dagOverlaySource, /registerDagStudioLeaveHandler\(/);
  assert.match(dagOverlaySource, /isCloseDestination\(pending\)/);
  assert.match(dagOverlaySource, /"graphId" in destination/);

  assert.doesNotMatch(verifyScript, /\.titlebar-flow-entry/);
  assert.doesNotMatch(verifyScript, /\.titlebar-view-tab:last-child/);
  assert.match(verifyScript, /\[data-view="orchestrator"\]/);
  assert.match(verifyScript, /\[data-view="dag"\]/);
  assert.doesNotMatch(appCss, /\.titlebar-flow-entry/);
});
