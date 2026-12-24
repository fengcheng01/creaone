import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  extractDraftFileMentions,
  sanitizePreviousAssistantText,
  validatePolishedOutput,
} from "../../common/prompt-polish.ts";
import {
  buildPolishRequestPayload,
  computeAttachmentsHash,
  computeQuotesHash,
  computeToolGroupsHash,
  extractAttachmentBasenames,
  extractPreviousTurnContext,
  isPlainUndoKeyEvent,
  isPolishSnapshotMatching,
  parseFallbackCandidate,
} from "../src/hooks/useComposerPolish.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
const chatStage = readFileSync(join(root, "src/components/ChatStage.tsx"), "utf8");
const polishCss = readFileSync(join(root, "src/styles/prompt-polish.css"), "utf8");
const mainTsx = readFileSync(join(root, "src/main.tsx"), "utf8");

test("跨端字面量抽取与上轮助手回复清洗", () => {
  const draft = "帮我看下 @src/runtime/models.ts 跟 ChatStage.tsx:1446-1460，顺便别碰 user@example.com";
  const mentions = extractDraftFileMentions(draft);
  assert.ok(mentions.includes("src/runtime/models.ts"));
  assert.ok(mentions.includes("ChatStage.tsx"));
  assert.ok(!mentions.includes("example.com"));

  const cleaned = sanitizePreviousAssistantText(
    "<think>秘密思考</think><analysis>内部步骤</analysis><details>折叠日志</details>\n\n正文第一段\n\n\n正文第二段"
  );
  assert.equal(cleaned, "正文第一段\n\n正文第二段");

  // 仅分析不实施场景：完整保留字面量且原样返回
  const analyzePrompt = "请仅分析 `src/runtime/models.ts` 的并发限制，不修改任何文件。";
  assert.deepEqual(validatePolishedOutput(analyzePrompt, analyzePrompt), {
    ok: true,
    unchanged: true,
    text: analyzePrompt,
  });
});

test("快照绑定与并发失配检测：任一字段变化均丢弃过期响应", () => {
  const base = {
    sessionId: "s1",
    workspaceId: "w1",
    draftKey: "s1",
    draftVersion: 3,
    originalDraft: "原始草稿",
    harnessId: "creaone-native",
    modelKey: "native:p1:gpt-5",
    attachmentsHash: computeAttachmentsHash([{ id: "a1", name: "bug.png" }]),
    quotesHash: computeQuotesHash([{ id: "q1", text: "引用内容" }]),
    skillId: "coding-checklist",
    toolGroupsHash: computeToolGroupsHash(["browser", "office"]),
  };

  assert.equal(isPolishSnapshotMatching(base, { ...base }), true);
  assert.equal(isPolishSnapshotMatching(base, { ...base, sessionId: "s2" }), false);
  assert.equal(isPolishSnapshotMatching(base, { ...base, workspaceId: "w2" }), false);
  assert.equal(isPolishSnapshotMatching(base, { ...base, draftVersion: 4 }), false);
  assert.equal(isPolishSnapshotMatching(base, { ...base, originalDraft: "已编辑" }), false);
  assert.equal(isPolishSnapshotMatching(base, { ...base, harnessId: "codex" }), false);
  assert.equal(isPolishSnapshotMatching(base, { ...base, modelKey: "native:p1:o3-mini" }), false);
  assert.equal(isPolishSnapshotMatching(base, { ...base, attachmentsHash: "none" }), false);
  assert.equal(isPolishSnapshotMatching(base, { ...base, quotesHash: "none" }), false);
  assert.equal(isPolishSnapshotMatching(base, { ...base, skillId: null }), false);
  assert.equal(isPolishSnapshotMatching(base, { ...base, toolGroupsHash: "office" }), false);
});

test("请求载荷组装：仅传附件 basename、剔除系统切换事件、支持回退候选解析", () => {
  const basenames = extractAttachmentBasenames([
    { name: "/Users/demo/Desktop/error.log" },
    { name: "C:\\tmp\\shot.png" },
    { name: "bad\nname.txt" },
  ]);
  assert.deepEqual(basenames, ["error.log", "shot.png"]);

  const prev = extractPreviousTurnContext([
    { role: "user", content: "第一轮问题" },
    { role: "system", content: "系统通知", type: "system" },
    { role: "assistant", content: "<think>内部</think>第一轮回答" },
  ]);
  assert.deepEqual(prev, { user: "第一轮问题", assistant: "第一轮回答" });

  const payload = buildPolishRequestPayload({
    draft: "请看下 @src/runtime/models.ts 的问题",
    sessionId: "sess-1",
    workspaceId: "ws-1",
    activeHarness: "codex",
    externalProviderId: "conn-1",
    externalModelId: "gpt-5",
    externalModelSource: "creaone",
    confirmSessionFallback: true,
    attachments: [{ name: "/path/to/bug.png" }],
    chatEntries: [{ role: "user", content: "上轮提问" }],
  });
  assert.equal(payload.harnessId, "codex");
  assert.equal(payload.modelSource, "creaone");
  assert.equal(payload.confirmSessionFallback, true);
  assert.deepEqual(payload.attachments, ["bug.png"]);
  assert.deepEqual(payload.files, ["src/runtime/models.ts"]);

  assert.deepEqual(
    parseFallbackCandidate({ candidate: { providerId: "p1", providerName: "OpenAI", modelId: "gpt-5" } }),
    { providerId: "p1", providerName: "OpenAI", modelId: "gpt-5" },
  );
  assert.equal(parseFallbackCandidate({ candidate: { modelId: "missing" } }), null);
});

test("Ctrl/Cmd+Z 撤销键判断（跳过 Shift/Alt 与 IME 组合态）", () => {
  assert.equal(isPlainUndoKeyEvent({ key: "z", metaKey: true, ctrlKey: false, shiftKey: false, altKey: false, isComposing: false }), true);
  assert.equal(isPlainUndoKeyEvent({ key: "Z", metaKey: false, ctrlKey: true, shiftKey: false, altKey: false, isComposing: false }), true);
  assert.equal(isPlainUndoKeyEvent({ key: "z", metaKey: true, ctrlKey: false, shiftKey: true, altKey: false, isComposing: false }), false);
  assert.equal(isPlainUndoKeyEvent({ key: "z", metaKey: false, ctrlKey: true, shiftKey: false, altKey: true, isComposing: false }), false);
  assert.equal(isPlainUndoKeyEvent({ key: "z", metaKey: true, ctrlKey: false, shiftKey: false, altKey: false, isComposing: true }), false);
});

test("ChatStage 与独立样式表契约：0px 高度变化、无障碍与减弱动态效果降级", () => {
  assert.ok(mainTsx.includes('./styles/prompt-polish.css'), "main.tsx 必须引入 prompt-polish.css");
  assert.ok(chatStage.includes("useComposerPolish"), "ChatStage 必须接入 useComposerPolish");
  assert.ok(chatStage.includes("polish-popover-host"), "ChatStage 必须挂载外部右上角浮动提示容器");
  assert.ok(chatStage.includes("polish-shimmer-overlay"), "ChatStage 必须包含不遮挡输入的扫光层");
  assert.ok(chatStage.includes("aria-busy={polish.mode === \"busy\"}"), "润色按钮必须提供 aria-busy");
  assert.ok(chatStage.includes("onCompositionStart={polish.onCompositionStart}"), "必须监听 IME compositionstart");
  assert.ok(chatStage.includes("onKeyDownCapture={polish.onTextareaKeyDownCapture}"), "必须在捕获阶段支持 Ctrl/Cmd+Z 撤销");

  assert.match(polishCss, /\.polish-btn\s*\{[^}]*width:\s*30px;[^}]*height:\s*30px;/su);
  assert.match(polishCss, /\.polish-popover-host\s*\{[^}]*position:\s*absolute;[^}]*bottom:\s*calc\(100% \+ 8px\);/su);
  assert.match(polishCss, /\.polish-shimmer-overlay\s*\{[^}]*pointer-events:\s*none;/su);
  assert.match(polishCss, /@media\s*\(prefers-reduced-motion:\s*reduce\)/u);
});
