import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  detectObviousDraftCredentials,
  extractDraftFileMentions,
  sanitizePreviousAssistantText,
  shouldIncludeProjectContext,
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
  shouldRestoreComposerFocus,
  toConfirmedFallback,
} from "../src/hooks/useComposerPolish.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
const chatStage = readFileSync(join(root, "src/components/ChatStage.tsx"), "utf8");
const polishCss = readFileSync(join(root, "src/styles/prompt-polish.css"), "utf8");
const mainTsx = readFileSync(join(root, "src/main.tsx"), "utf8");
const modelsTab = readFileSync(join(root, "src/components/settings/ModelsSecurityTab.tsx"), "utf8");

test("跨端字面量抽取、按需项目上下文、凭据检测与上轮回复清洗", () => {
  const draft = "帮我看下 @src/runtime/models.ts 跟 ChatStage.tsx:1446-1460，顺便别碰 user@example.com";
  const mentions = extractDraftFileMentions(draft);
  assert.ok(mentions.includes("src/runtime/models.ts"));
  assert.ok(mentions.includes("ChatStage.tsx"));
  assert.ok(!mentions.includes("example.com"));

  assert.equal(shouldIncludeProjectContext("帮我写一段英文邮件，语气礼貌一点", []), false);
  assert.equal(shouldIncludeProjectContext("排查下 src/runtime/models.ts 的超时逻辑", []), true);

  assert.ok(detectObviousDraftCredentials("测试密钥 sk-proj1234567890abcdefghij"));
  assert.equal(detectObviousDraftCredentials("使用 process.env.API_KEY 注入凭据"), null);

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

  // 字面量边界与操作意图回归
  assert.equal(validatePolishedOutput("超时 45s", "超时 145s").ok, false);
  assert.equal(validatePolishedOutput("版本 v1.2.10", "版本 v1.2.100").ok, false);
  assert.equal(validatePolishedOutput("超时45s后重试", "超时60s后重试").ok, false);
  assert.equal(
    validatePolishedOutput("检查 C:\\Program Files\\CreaOne\\app.exe", "检查 C:\\Program Files\\Other\\app.exe").ok,
    false,
  );
  assert.equal(validatePolishedOutput("仅审查，不要修改代码。", "审查并修复问题。").ok, false);
  assert.equal(
    validatePolishedOutput(
      "Improve button spacing and alignment in the modal.",
      "Improve button spacing and alignment in the modal, and commit the changes.",
    ).ok,
    false,
  );
  assert.equal(
    validatePolishedOutput(
      "Improve button spacing and alignment in the modal.",
      "Improve button spacing and alignment in the modal, and publish a new release.",
    ).ok,
    false,
  );
  assert.equal(validatePolishedOutput("仅审查，给出修复建议", "审查并修复问题").ok, false);
  assert.equal(validatePolishedOutput("仅审查，给出修复建议", "仅审查，并修复问题").ok, false);
  const suggestToFix = validatePolishedOutput("Review the logic and suggest a fix.", "Review the logic and fix it.");
  assert.ok(suggestToFix.ok === false || suggestToFix.requiresConfirmation === true);
  assert.equal(validatePolishedOutput("禁止提交和推送", "禁止推送").ok, false);
  assert.equal(validatePolishedOutput("检查代码，不要修改文件", "请检查代码。").ok, false);
  const safeReview = validatePolishedOutput("仅审查，给出修复建议", "请仅进行代码审查并给出修复建议，不要修改代码。");
  assert.equal(safeReview.ok, true);
  assert.equal(safeReview.requiresConfirmation, true);
  // 普通润色继续直接替换（不触发对比确认）
  const normalPolish = validatePolishedOutput("把按钮间距调得更舒服一点", "请优化按钮间距，使布局更协调。");
  assert.equal(normalPolish.ok, true);
  assert.equal(normalPolish.requiresConfirmation, undefined);
  const confirmRisk = validatePolishedOutput("帮我看看超时逻辑有没有问题", "请检查超时逻辑并修复潜在问题。");
  assert.equal(confirmRisk.ok, true);
  assert.equal(confirmRisk.requiresConfirmation, true);
  const vagueRisk = validatePolishedOutput("整理弹窗说明文案", "整理弹窗说明文案并准备 release。");
  assert.equal(vagueRisk.ok, true);
  assert.equal(vagueRisk.requiresConfirmation, true);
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

test("绑定型回退确认解析、请求载荷组装与附件 basename 清洗", () => {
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

  // 缺少 connectionRevision 或 confirmationKey 时拒收旧格式候选
  assert.equal(parseFallbackCandidate({ candidate: { providerId: "p1", providerName: "OpenAI", modelId: "gpt-5" } }), null);
  const candidate = parseFallbackCandidate({
    candidate: {
      providerId: "p1",
      providerName: "OpenAI",
      modelId: "gpt-5",
      connectionId: "automatic:codex:p1",
      connectionRevision: "rev-abc",
      confirmationKey: "key-xyz",
    },
  });
  assert.ok(candidate);
  const confirmedFallback = toConfirmedFallback(candidate);

  const payload = buildPolishRequestPayload({
    draft: "请看下 @src/runtime/models.ts 的问题",
    sessionId: "sess-1",
    workspaceId: "ws-1",
    activeHarness: "codex",
    externalProviderId: "automatic:codex:p1",
    externalModelId: "gpt-5",
    externalModelSource: "creaone",
    confirmedFallback,
    attachments: [{ name: "/path/to/bug.png" }],
    chatEntries: [{ role: "user", content: "上轮提问" }],
  });
  assert.equal(payload.harnessId, "codex");
  assert.equal(payload.modelSource, "creaone");
  assert.deepEqual(payload.confirmedFallback, confirmedFallback);
  assert.deepEqual(payload.attachments, ["bug.png"]);
  assert.deepEqual(payload.files, ["src/runtime/models.ts"]);
});

test("焦点保护：用户已切到其他控件时不强行抢回输入框焦点", () => {
  const body = { contains: () => false };
  const textarea = { contains: () => false };
  const otherInput = { contains: () => false };
  const polishBtn = { contains: () => false };
  const wrap = { contains: (node) => node === polishBtn };

  assert.equal(shouldRestoreComposerFocus(body, body, textarea, [wrap]), true);
  assert.equal(shouldRestoreComposerFocus(textarea, body, textarea, [wrap]), true);
  assert.equal(shouldRestoreComposerFocus(polishBtn, body, textarea, [wrap]), true);
  assert.equal(shouldRestoreComposerFocus(otherInput, body, textarea, [wrap]), false);
});

test("Ctrl/Cmd+Z 撤销键判断（跳过 Shift/Alt 与 IME 组合态）", () => {
  assert.equal(isPlainUndoKeyEvent({ key: "z", metaKey: true, ctrlKey: false, shiftKey: false, altKey: false, isComposing: false }), true);
  assert.equal(isPlainUndoKeyEvent({ key: "Z", metaKey: false, ctrlKey: true, shiftKey: false, altKey: false, isComposing: false }), true);
  assert.equal(isPlainUndoKeyEvent({ key: "z", metaKey: true, ctrlKey: false, shiftKey: true, altKey: false, isComposing: false }), false);
  assert.equal(isPlainUndoKeyEvent({ key: "z", metaKey: false, ctrlKey: true, shiftKey: false, altKey: true, isComposing: false }), false);
  assert.equal(isPlainUndoKeyEvent({ key: "z", metaKey: true, ctrlKey: false, shiftKey: false, altKey: false, isComposing: true }), false);
});

test("ChatStage 与克制样式表契约：去扫光与降透明、保留旋转细环与 320/360/500px 窄容器", () => {
  assert.ok(mainTsx.includes("./styles/prompt-polish.css"), "main.tsx 必须引入 prompt-polish.css");
  assert.ok(chatStage.includes("useComposerPolish"), "ChatStage 必须接入 useComposerPolish");
  assert.ok(chatStage.includes("polish-compare-popover"), "ChatStage 必须包含语义扩大风险对比确认卡片");
  assert.ok(chatStage.includes("polish-popover-host"), "ChatStage 必须挂载外部右上角浮动提示容器");
  assert.ok(!chatStage.includes("polish-shimmer-overlay"), "已按评审要求移除输入区扫光层 DOM");
  assert.ok(chatStage.includes("aria-busy={polish.mode === \"busy\"}"), "润色按钮必须提供 aria-busy");
  assert.ok(chatStage.includes("onCompositionStart={polish.onCompositionStart}"), "必须监听 IME compositionstart");
  assert.ok(chatStage.includes("onKeyDownCapture={polish.onTextareaKeyDownCapture}"), "必须在捕获阶段支持 Ctrl/Cmd+Z 撤销");
  assert.ok(modelsTab.includes("全局辅助模型"), "模型服务顶部必须提供唯一的全局辅助模型配置区");
  assert.ok(!modelsTab.includes("handleToggleUtilityModel"), "供应商卡片不得保留旧的辅助模型快捷切换入口");
  assert.ok(!modelsTab.includes("设为辅助小模型"), "供应商卡片不得保留容易误解的旧按钮");
  assert.ok(modelsTab.includes("提示词润色"), "全局辅助模型说明文案必须包含提示词润色");

  assert.ok(!polishCss.includes("polish-shimmer-overlay"), "样式表不得再包含输入区扫光规则");
  assert.ok(!polishCss.includes("opacity: 0.78"), "润色中不得降低输入区文字透明度");
  assert.match(polishCss, /\.polish-btn\s*\{[^}]*width:\s*30px;[^}]*height:\s*30px;/su);
  assert.match(polishCss, /\.polish-popover-host\s*\{[^}]*position:\s*absolute;[^}]*bottom:\s*calc\(100% \+ 8px\);/su);
  assert.match(polishCss, /@container composer \(max-width:\s*500px\)/u);
  assert.match(polishCss, /@container composer \(max-width:\s*360px\)/u);
  assert.match(polishCss, /@container composer \(max-width:\s*320px\)/u);
  assert.match(polishCss, /@media\s*\(prefers-reduced-motion:\s*reduce\)/u);
});
