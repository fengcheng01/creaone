import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  confirmLeaveDagStudio,
  registerDagStudioLeaveHandler,
  requestLeaveDagStudio,
} from "../src/utils/dagStudioNavigation.ts";
import { buildRetrySourceMap } from "../src/utils/chatUi.ts";
import {
  MAX_ATTACHMENTS_PER_MESSAGE,
  attachmentInputKey,
  extractRetryAttachments,
} from "../src/utils/attachments.ts";
import {
  MAX_MESSAGE_QUOTE_CHARS,
  fitComposerReplyQuote,
} from "../src/utils/messageQuote.ts";
import { TaskNavigationQueue } from "../src/utils/taskNavigation.ts";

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

test("保存草稿期间只保留最新审批通知，取消时一并清空，完成后再接受新通知", () => {
  const queue = new TaskNavigationQueue();
  const first = queue.enqueue({ id: "A", sessionId: "session-a" });
  assert.deepEqual(first, {
    requestId: 1,
    target: { id: "A", sessionId: "session-a" },
  });
  assert.equal(queue.enqueue({ id: "B", sessionId: "session-b" }), null);
  assert.equal(queue.enqueue({ id: "C", sessionId: "session-c" }), null);
  assert.equal(queue.isCurrent(first.requestId), true);
  assert.deepEqual(queue.takeLatest(), { id: "C", sessionId: "session-c" });
  assert.equal(queue.takeLatest(), null);
  assert.equal(queue.complete(first.requestId), true);
  assert.equal(queue.isCurrent(first.requestId), false);

  const second = queue.enqueue({ id: "D", sessionId: "session-d" });
  assert.equal(second.requestId, 2);
  assert.equal(queue.enqueue({ id: "E", sessionId: "session-e" }), null);
  queue.cancel(second.requestId);
  assert.equal(queue.isCurrent(second.requestId), false);
  assert.equal(queue.takeLatest(), null);
  assert.equal(queue.enqueue({ id: "F", sessionId: "session-f" }).requestId, 3);
});

test("通知跳转等待自由流程保存或放弃，取消时明确留在原图", async () => {
  let cancel;
  const unregister = registerDagStudioLeaveHandler((_afterClose, afterCancel) => {
    cancel = afterCancel;
  });
  const pending = confirmLeaveDagStudio();
  cancel?.();
  assert.equal(await pending, false);
  unregister();

  const close = registerDagStudioLeaveHandler((afterClose) => afterClose?.());
  assert.equal(await confirmLeaveDagStudio(), true);
  close();
  assert.equal(await confirmLeaveDagStudio(), true);
});

test("重试与继续生成走独立发送入口，支持恢复原附件且不读取也不清空当前草稿", () => {
  const typesSource = read("../src/stores/workbenchTypes.ts");
  const workbenchSource = read("../src/stores/workbench.tsx");
  const chatStageSource = read("../src/components/ChatStage.tsx");
  const apiClientSource = read("../src/api/client.ts");

  assert.match(typesSource, /sendMessage:[\s\S]*isolated\?: boolean;[\s\S]*attachments\?: readonly DraftAttachment\[\];/);
  assert.match(workbenchSource, /const isolated = Boolean\(options\?\.isolated\);/);
  assert.match(
    workbenchSource,
    /const currentDrafts = isolated\s*\?\s*\[\.\.\.\(options\?\.attachments \?\? EMPTY_ATTACHMENTS\)\]\s*:\s*\[\.\.\.\(attachmentDraftsRef\.current\[initialDraftKey\] \?\? EMPTY_ATTACHMENTS\)\];/
  );
  // 显式选择 Skill 时跳过自动自由编排初筛，避免只传文本、静默丢弃本轮已选技能。
  assert.match(workbenchSource, /if \(!isolated && !selectedSkillAtSend && trimmedContent && currentDrafts\.length === 0\)/);
  assert.match(workbenchSource, /!selectedSkillAtSend[\s\S]{0,400}apiClient\.checkDagTrigger\(targetSessionId, messageId, content\)/);
  assert.match(workbenchSource, /selectedSkillAtSend \? \[selectedSkillAtSend\] : undefined/);
  assert.match(workbenchSource, /skillDraftFor\(selectedSkillDraftsRef\.current, initialDraftKey\)/);
  assert.match(workbenchSource, /consumeSkillDraft\(prev, draftKey, selectedSkillAtSend\)/);
  assert.match(workbenchSource, /else if \(accepted\) \{\s*consumeSelectedSkill\(effectiveDraftKey\);/);
  assert.doesNotMatch(chatStageSource, /handlePickSlashSkill[\s\S]{0,500}switchScene\(skill\.scene\)/);
  assert.match(apiClientSource, /bind\("skill_unavailable", handlers\.onSkillUnavailable\)/);
  assert.match(workbenchSource, /formatSkillUnavailableMessage\(firstNotice\)/);
  assert.match(workbenchSource, /onSkillUnavailable: \(p\) =>/);
  assert.match(workbenchSource, /const toolGroups = isolated \? undefined : requestedToolGroups/);
  assert.match(workbenchSource, /if \(!isolated\) \{\s*commitAttachmentDrafts\(/);
  assert.match(workbenchSource, /if \(!isolated\) \{\s*setPendingToolGroups\(\[\]\);/);
  assert.match(workbenchSource, /if \(!isolated && currentDrafts\.length > 0\) \{\s*addAttachmentsForKey\(/);

  assert.match(
    chatStageSource,
    /continueStepsRef\.current = \(\) => \{[\s\S]*sendMessage\("请继续执行上面尚未完成的剩余步骤，并在完成后汇总最终结果。", \{ isolated: true \}\);/
  );
  assert.match(chatStageSource, /apiClient\.checkAttachments\(/);
  assert.match(chatStageSource, /visibleSession\.current !== sessionId \|\| isStreamingRef\.current/);
  assert.match(chatStageSource, /sendMessage\(source\.content, \{\s*isolated: true,\s*attachments: availableDrafts,\s*skillIds: source\.skillIds,/);
});

test("Skill 常驻开关接入设置界面与更新接口，默认按需加载", () => {
  const workbenchSource = read("../src/stores/workbench.tsx");
  const typesSource = read("../src/stores/workbenchTypes.ts");
  const pluginsSource = read("../src/components/settings/PluginsSkillsTab.tsx");
  assert.match(typesSource, /updateSkillAlways: \(id: string, always: boolean\) => Promise<void>/);
  assert.match(workbenchSource, /apiClient\.updateSkillState\(id, \{ always \}\)/);
  assert.match(pluginsSource, /updateSkillAlways\(sk\.id, !sk\.always\)/);
  assert.match(pluginsSource, /切换 Skill \$\{sk\.name\} 常驻状态/);
});

test("buildRetrySourceMap 按 turnId 精确匹配并兼容跨系统卡片、无 turnId 兜底及纯附件消息", () => {
  const imgId = "a".repeat(24);
  const entries = [
    {
      id: "u1",
      role: "user",
      turnId: "t1",
      content: "第一轮提问",
      toolCalls: [],
      approvals: [],
    },
    {
      id: "sys1",
      role: "system",
      content: "引擎切换",
      toolCalls: [],
      approvals: [],
    },
    {
      id: "u2",
      role: "user",
      turnId: "t2",
      content: "",
      attachments: [{ id: imgId, kind: "image", name: "a.png", mime: "image/png", size: 10 }],
      toolCalls: [],
      approvals: [],
    },
    {
      id: "a1",
      role: "assistant",
      turnId: "t1",
      content: "第一轮回复",
      toolCalls: [],
      approvals: [],
    },
    {
      id: "a2",
      role: "assistant",
      turnId: "t2",
      content: "第二轮回复",
      toolCalls: [],
      approvals: [],
    },
    {
      id: "a-no-turn",
      role: "assistant",
      content: "无 turnId 回复",
      toolCalls: [],
      approvals: [],
    },
  ];

  const map = buildRetrySourceMap(entries);
  assert.equal(map.get("a1")?.id, "u1");
  assert.equal(map.get("a2")?.id, "u2");
  assert.equal(map.get("a-no-turn")?.id, "u2");
});

test("extractRetryAttachments 区分图片、上传文件、工作区文件、旧 attachedFiles、导入消息并去重限流", () => {
  const imgId = "a".repeat(24);
  const fileId = "b".repeat(24);
  const extracted = extractRetryAttachments(
    {
      id: "u1",
      role: "user",
      content: "核对附件",
      attachments: [
        { id: imgId, kind: "image", name: "pic.png", mime: "image/png", size: 20 },
        { id: imgId, kind: "image", name: "pic.png", mime: "image/png", size: 20 },
        { id: fileId, kind: "file", name: "spec.txt", mime: "text/plain", size: 30 },
        { id: "local-ws-1", kind: "file", name: "README.md", path: "README.md", mime: "text/markdown", size: 40 },
        { id: "local-only", kind: "image", name: "lost.png", mime: "image/png", size: 10 },
      ],
      toolCalls: [],
      approvals: [],
    },
    (id) => (id === imgId ? "http://localhost/preview.png" : undefined)
  );
  assert.equal(extracted.candidates.length, 3);
  assert.equal(extracted.candidates[0].draft.previewUrl, "http://localhost/preview.png");
  assert.equal(extracted.candidates[0].key, attachmentInputKey({ kind: "image", id: imgId }));
  assert.deepEqual(extracted.candidates[1].input, { kind: "file", id: fileId });
  assert.deepEqual(extracted.candidates[2].input, { kind: "file", path: "README.md" });
  assert.deepEqual(extracted.unavailableNames, ["lost.png"]);

  // 旧 attachedFiles 兼容
  const legacy = extractRetryAttachments({
    id: "u-legacy",
    role: "user",
    content: "旧消息",
    attachedFiles: ["docs/a.md", "docs/a.md", "docs/b.md"],
    toolCalls: [],
    approvals: [],
  });
  assert.equal(legacy.candidates.length, 2);
  assert.deepEqual(legacy.unavailableNames, []);

  // 超过 12 个上限自动截断
  const overflow = extractRetryAttachments({
    id: "u-many",
    role: "user",
    content: "很多附件",
    attachedFiles: Array.from({ length: 16 }, (_, idx) => `file-${idx}.txt`),
    toolCalls: [],
    approvals: [],
  });
  assert.equal(overflow.candidates.length, MAX_ATTACHMENTS_PER_MESSAGE);

  // 导入历史消息全部标记不可用
  const imported = extractRetryAttachments({
    id: "u-imp",
    role: "user",
    imported: true,
    content: "外部历史",
    attachments: [{ id: imgId, kind: "image", name: "ext.png", mime: "image/png", size: 10 }],
    toolCalls: [],
    approvals: [],
  });
  assert.equal(imported.candidates.length, 0);
  assert.deepEqual(imported.unavailableNames, ["ext.png"]);
});

test("长回复点引用直接传原文并由统一引用逻辑安全截断（不切坏边界 emoji）", () => {
  const cardsSource = read("../src/components/chat/ChatMessageCards.tsx");
  assert.match(cardsSource, /onClick=\{\(\) => onQuoteReply\(answer\)\}/);
  assert.doesNotMatch(cardsSource, /answer\.slice\(0, 500\)/);

  const longWithBoundaryEmoji = "a".repeat(MAX_MESSAGE_QUOTE_CHARS - 1) + "😀" + "b".repeat(50);
  const fit = fitComposerReplyQuote("", [], longWithBoundaryEmoji);
  assert.equal(fit.inserted, true);
  assert.equal(fit.truncated, true);
  const lastCode = fit.text.charCodeAt(fit.text.length - 1);
  assert.equal(lastCode >= 0xd800 && lastCode <= 0xdbff, false, "截断末尾不得留下孤立 UTF-16 高位代理码元");
  assert.ok(fit.text.length <= MAX_MESSAGE_QUOTE_CHARS);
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

test("顶栏三段视图使用稳定 data-view 选择器、复用自由流程离开守卫并支持方向键切换", () => {
  const titleBarSource = read("../src/components/TitleBar.tsx");
  const taskCenterSource = read("../src/components/TaskCenter.tsx");
  const dagOverlaySource = read("../src/components/studio/DagStudioOverlay.tsx");
  const verifyScript = read("../../scripts/verify-studio-ui.mjs");
  const appCss = read("../src/styles/app.css");

  assert.match(titleBarSource, /data-view="chat"/);
  assert.match(titleBarSource, /data-view="orchestrator"/);
  assert.match(titleBarSource, /data-view="dag"/);
  assert.doesNotMatch(titleBarSource, /DagStudioOverlay/);
  assert.match(titleBarSource, /requestLeaveDagStudio\(leaveToChat\)/);
  assert.match(titleBarSource, /requestLeaveDagStudio\(\(\) => openOrchestratorStudio\(\)\)/);
  assert.match(titleBarSource, /ArrowLeft/);
  assert.match(titleBarSource, /ArrowRight/);
  assert.match(titleBarSource, /Home/);
  assert.match(titleBarSource, /End/);
  assert.match(titleBarSource, /onKeyDown=\{handleViewTabKeyDown\}/);

  assert.match(dagOverlaySource, /registerDagStudioLeaveHandler\(/);
  assert.match(dagOverlaySource, /isCloseDestination\(pending\)/);
  assert.match(dagOverlaySource, /"graphId" in destination/);
  assert.match(taskCenterSource, /confirmLeaveBeforeNavigation\(\)[\s\S]*confirmLeaveDagStudio\(\)[\s\S]*confirmLeaveStudio\(\)/);
  assert.match(taskCenterSource, /navigationRequestId = useRef\(0\)/);
  assert.match(taskCenterSource, /navigationQueue\.current\.enqueue\(target\)/);
  assert.match(taskCenterSource, /if \(next\) \{[\s\S]*navigationRequestId\.current = next\.requestId;[\s\S]*setNavigationTarget\(next\)/);
  assert.match(taskCenterSource, /const queued = queue\.takeLatest\(\);[\s\S]*await selectSession\(desired\.sessionId\)/);
  assert.match(taskCenterSource, /const isCurrent = \(\) => queue\.isCurrent\(requestId\)/);
  assert.match(taskCenterSource, /navigationRequestId: requestId/);
  assert.doesNotMatch(taskCenterSource, /let cancelled = false;[\s\S]{0,120}confirmLeaveBeforeNavigation/);
  assert.match(dagOverlaySource, /if \(pending\)[\s\S]*target\.afterCancel\?\.\(\)/);
  assert.match(dagOverlaySource, /if \(busy\)[\s\S]*savingPromiseRef\.current/);
  assert.match(dagOverlaySource, /isCloseDestination\(pending\)[\s\S]*pending\.afterCancel\?\.\(\)/);
  assert.doesNotMatch(dagOverlaySource, /deferredCloseRef/);
  assert.match(dagOverlaySource, /onCancel=\{cancelPendingNavigation\}/);

  assert.doesNotMatch(verifyScript, /\.titlebar-flow-entry/);
  assert.doesNotMatch(verifyScript, /\.titlebar-view-tab:last-child/);
  assert.match(verifyScript, /\[data-view="orchestrator"\]/);
  assert.match(verifyScript, /\[data-view="dag"\]/);
  assert.doesNotMatch(appCss, /\.titlebar-flow-entry/);
});

test("切换会话引擎不再弹右下角成功 Toast，但保留失败提示与真实生效说明", () => {
  const workbench = read("../src/stores/workbench.tsx");
  assert.doesNotMatch(workbench, /已切换会话引擎为/);
  assert.match(workbench, /切换会话引擎失败/);
});

test("切换会话引擎不清空已选 Skill 草稿，斜杠菜单支持 /motion 检索，编辑与重试重发保留 skillIds", () => {
  const workbench = read("../src/stores/workbench.tsx");
  const chatStage = read("../src/components/ChatStage.tsx");

  const switchFnMatch = workbench.match(/const switchSessionHarness = useCallback\([\s\S]*?\n  \);/);
  assert.ok(switchFnMatch, "应存在 switchSessionHarness 定义");
  assert.doesNotMatch(switchFnMatch[0], /selectedSkillDrafts|commitSelectedSkillDrafts|setSelectedSkillId/);

  assert.match(chatStage, /function filterSlashSkills\([\s\S]*?sk\.name\.toLowerCase\(\)\.includes\(q\)/);
  assert.match(chatStage, /skillIds:\s*prevEditCopy\.skillId\s*\?\s*\[prevEditCopy\.skillId\]\s*:\s*undefined/);
  assert.match(chatStage, /sendMessage\(source\.content,\s*\{\s*isolated:\s*true,\s*skillIds:\s*source\.skillIds,/);
});
