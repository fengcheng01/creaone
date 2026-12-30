/**
 * 覆盖 v4 四触点输入舱与双栏引擎/模型选择器的关键回归测试：
 * 1. 「+」菜单打开「斜杠命令与技能」不丢失已有草稿；
 * 2. 双栏引擎列表左栏不使用绝对定位旧类名，防止脱离布局被裁剪；
 * 3. 预览其他 Agent 模型时隔离当前 Agent 的思考等级；
 * 4. 引擎与模型切换原子化：失败保留旧状态，异步跨会话不污染目标会话。
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  commitEngineModelSelection,
  formatComposerModelLabel,
  formatComposerModelParts,
  nextInputAfterSlashBack,
  nextInputAfterSlashPick,
  resolveAtomicHarnessSwitchPayload,
  resolveSlashMenuState
} from "../src/utils/harnessModelSelection.ts";
import { computeEngineBarLayout } from "../src/utils/modelPopoverLayout.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
const chatStage = readFileSync(join(root, "src/components/ChatStage.tsx"), "utf8");
const modelPopover = readFileSync(join(root, "src/components/ComposerModelPopover.tsx"), "utf8");
const workbench = readFileSync(join(root, "src/stores/workbench.tsx"), "utf8");
const css = readFileSync(join(root, "src/styles/app.css"), "utf8");

test("从 + 菜单打开斜杠命令与技能保留已有草稿（含 / 开头多行与返回命令），仅在用户输入单行斜杠命令时清理", () => {
  const manualWithDraft = resolveSlashMenuState({
    inputText: "帮我排查登录超时",
    slashDismissed: false,
    slashManualOpen: true,
    slashSubView: null
  });
  assert.equal(manualWithDraft.source, "manual");
  assert.equal(manualWithDraft.visible, true);
  assert.equal(manualWithDraft.triggeredByInput, false);
  assert.equal(manualWithDraft.inSkillSubView, false);
  assert.equal(manualWithDraft.commandQuery, "");
  assert.equal(nextInputAfterSlashPick("帮我排查登录超时", manualWithDraft.source), "帮我排查登录超时");
  assert.equal(nextInputAfterSlashBack("帮我排查登录超时", manualWithDraft.source), "帮我排查登录超时");

  // 以 "/" 开头的多行草稿通过 + 手动打开菜单、进入 Skill 子菜单、返回命令或选中 Skill 均不得清空或改写
  const multilineDraft = "/api/v1/login\n排查为什么 502";
  const manualMultiline = resolveSlashMenuState({
    inputText: multilineDraft,
    slashDismissed: false,
    slashManualOpen: true,
    slashSubView: "skill"
  });
  assert.equal(manualMultiline.source, "manual");
  assert.equal(manualMultiline.visible, true);
  assert.equal(manualMultiline.inSkillSubView, true);
  assert.equal(nextInputAfterSlashBack(multilineDraft, manualMultiline.source), multilineDraft);
  assert.equal(nextInputAfterSlashPick(multilineDraft, manualMultiline.source), multilineDraft);

  const typedSlash = resolveSlashMenuState({
    inputText: "/skill review",
    slashDismissed: false,
    slashManualOpen: false,
    slashSubView: null
  });
  assert.equal(typedSlash.source, "input");
  assert.equal(typedSlash.visible, true);
  assert.equal(typedSlash.triggeredByInput, true);
  assert.equal(typedSlash.inSkillSubView, true);
  assert.equal(typedSlash.skillQuery, "review");
  assert.equal(nextInputAfterSlashBack("/skill review", typedSlash.source), "/");
  assert.equal(nextInputAfterSlashPick("/skill review", typedSlash.source), "");

  // ChatStage 中「斜杠命令与技能」按钮不得调用 handleInputChange("/") 覆盖草稿
  const btnIndex = chatStage.indexOf("斜杠命令与技能");
  assert.ok(btnIndex > 0);
  const btnSlice = chatStage.slice(Math.max(0, btnIndex - 420), btnIndex);
  assert.match(btnSlice, /setSlashManualOpen\(true\)/u);
  assert.doesNotMatch(btnSlice, /handleInputChange\(\s*["']\/["']\s*\)/u);

  // 「← 返回命令」按钮必须按触发来源处理，不得无条件 setInputText("/")
  const backIdx = chatStage.indexOf("slash-back-btn");
  assert.ok(backIdx > 0);
  const backSlice = chatStage.slice(backIdx, backIdx + 360);
  assert.match(backSlice, /nextInputAfterSlashBack\(inputText,\s*slashMenuState\.source\)/u);
  assert.doesNotMatch(backSlice, /setInputText\(\s*["']\/["']\s*\)/u);
});

test("双栏引擎列表不使用旧绝对定位类名，且拆分至独立弹层组件", () => {
  assert.match(chatStage, /<ComposerModelPopover\b/u);
  assert.match(modelPopover, /data-testid="dual-em-left"/u);
  assert.doesNotMatch(modelPopover, /dual-em-left[^"]*composer-harness-popover/u);
  const leftStart = css.indexOf(".dual-em-left {");
  assert.ok(leftStart >= 0, "缺少 .dual-em-left 规则");
  const leftBody = css.slice(leftStart, css.indexOf("}", leftStart));
  assert.match(leftBody, /position:\s*static/u);
  assert.match(leftBody, /flex:\s*0 0 184px/u);
});

test("双栏选择器仅在浏览当前激活 Agent 时展示思考等级设置，且运行策略浮层不包含思考等级", () => {
  assert.match(
    modelPopover,
    /browsingHarnessId === activeHarness && supportedReasoningLevels\.length > 0/u
  );
  const policyIdx = chatStage.indexOf("composer-perm-popover policy-hub");
  assert.ok(policyIdx >= 0, "缺少运行策略浮层");
  const policyEnd = chatStage.indexOf("设置默认权限与查看护栏", policyIdx);
  const policySlice = chatStage.slice(policyIdx, policyEnd);
  assert.doesNotMatch(policySlice, /思考等级/u, "运行策略/权限浮层不应混入思考等级");
});

test("resolveAtomicHarnessSwitchPayload 正确组装默认、共享、原生与内置四种切换载荷", () => {
  assert.deepEqual(
    resolveAtomicHarnessSwitchPayload({
      harnessId: "codex",
      options: { modelSource: "default" },
      defaultFollowNative: true
    }),
    { harnessId: "codex", modelSource: "default" }
  );

  assert.deepEqual(
    resolveAtomicHarnessSwitchPayload({
      harnessId: "claude-code",
      modelId: "qwen3-coder",
      options: { providerId: "conn-1", modelSource: "creaone" },
      defaultFollowNative: true
    }),
    { harnessId: "claude-code", modelId: "qwen3-coder", providerId: "conn-1", modelSource: "creaone" }
  );

  assert.deepEqual(
    resolveAtomicHarnessSwitchPayload({
      harnessId: "codex",
      modelId: "gpt-5.3-codex",
      options: { modelSource: "native" },
      defaultFollowNative: true
    }),
    { harnessId: "codex", modelId: "gpt-5.3-codex", modelSource: "native" }
  );

  assert.deepEqual(
    resolveAtomicHarnessSwitchPayload({
      harnessId: "creaone-native",
      modelId: "gpt-4.1",
      options: { providerId: "prov-1", nativeModelKey: "prov-1::gpt-4.1" },
      defaultFollowNative: false
    }),
    { harnessId: "creaone-native", modelId: "gpt-4.1", providerId: "prov-1" }
  );
});

test("commitEngineModelSelection：失败不写模型，异步切走会话不污染目标会话", async () => {
  // 1. 跨引擎切换失败时不得写入本地模型
  let localApplied = 0;
  let activeSid = "s1";
  const failed = await commitEngineModelSelection({
    targetHarnessId: "codex",
    currentHarnessId: "claude-code",
    originSessionId: "s1",
    getActiveSessionId: () => activeSid,
    switchSessionHarness: async () => false,
    applyLocalModel: () => { localApplied += 1; }
  });
  assert.equal(failed, false);
  assert.equal(localApplied, 0);

  // 2. 异步切换期间用户切到另一个会话时，不执行当前态回调
  let committed = 0;
  const stale = await commitEngineModelSelection({
    targetHarnessId: "codex",
    currentHarnessId: "claude-code",
    originSessionId: "s1",
    getActiveSessionId: () => activeSid,
    switchSessionHarness: async () => {
      activeSid = "s2";
      return true;
    },
    applyLocalModel: () => { localApplied += 1; },
    onCommitted: () => { committed += 1; }
  });
  assert.equal(stale, false);
  assert.equal(localApplied, 0);
  assert.equal(committed, 0);

  // 3. 仍在原会话且切换成功时返回 true
  activeSid = "s1";
  const ok = await commitEngineModelSelection({
    targetHarnessId: "codex",
    currentHarnessId: "claude-code",
    originSessionId: "s1",
    getActiveSessionId: () => activeSid,
    switchSessionHarness: async () => true,
    applyLocalModel: () => { localApplied += 1; },
    onCommitted: () => { committed += 1; }
  });
  assert.equal(ok, true);
  assert.equal(localApplied, 0);
  assert.equal(committed, 1);

  // 4. 同引擎直接应用本地模型
  const same = await commitEngineModelSelection({
    targetHarnessId: "codex",
    currentHarnessId: "codex",
    originSessionId: "s1",
    getActiveSessionId: () => activeSid,
    switchSessionHarness: async () => {
      throw new Error("同引擎不应触发跨引擎切换");
    },
    applyLocalModel: () => { localApplied += 1; }
  });
  assert.equal(same, true);
  assert.equal(localApplied, 1);
});

test("workbench 与 ChatStage 不再存在切换失败仍写入模型或跨会话覆写路径", () => {
  assert.match(workbench, /if \(activeSessionIdRef\.current !== originSessionId\)/u);
  assert.doesNotMatch(chatStage, /await\s+switchSessionHarness\([^)]*\);\s*setSelectedHarnessModelId/su);
  assert.doesNotMatch(chatStage, /switchSessionHarness\([^)]*\)\.then\(\(\)\s*=>\s*setSelectedModelKey/su);
});


test("输入框优先显示模型名，连接和供应商名称置后，悬停展示完整信息", () => {
  assert.equal(formatComposerModelLabel("DeepSeek-Flash", "MiniMax (国内 · Anthropic)"), "DeepSeek-Flash · MiniMax (国内 · Anthropic)");
  assert.equal(formatComposerModelLabel("gpt-4.1", "OpenAI"), "gpt-4.1 · OpenAI");
  assert.equal(formatComposerModelLabel("默认模型"), "默认模型");

  const shared = formatComposerModelParts({
    engineLabel: "Claude Code",
    model: "DeepSeek-Flash",
    modelId: "deepseek-flash",
    provider: "MiniMax",
    connection: "MiniMax (国内 · Anthropic)",
  });
  assert.equal(shared.modelText, "DeepSeek-Flash");
  assert.equal(shared.providerText, "MiniMax (国内 · Anthropic)");
  assert.equal(shared.fullLabel, "DeepSeek-Flash · MiniMax (国内 · Anthropic)");
  assert.ok(shared.tooltipLines.some(line => line.includes("MiniMax (国内 · Anthropic)")));
  assert.ok(shared.tooltipLines.some(line => line.includes("厂商：MiniMax")));

  const magpie = formatComposerModelParts({
    engineLabel: "CreaOne",
    model: "Balanced · routing group",
    modelId: "group/balanced",
    provider: "Magpie",
    isRoutingGroup: true,
    isMagpie: true,
  });
  assert.equal(magpie.modelText, "Balanced · routing group");
  assert.equal(magpie.providerText, "Magpie");
  assert.ok(magpie.tooltipLines.some(line => line.includes("Magpie 路由组")));

  const native = formatComposerModelParts({
    engineLabel: "Codex",
    model: "gpt-5.4",
    modelId: "gpt-5.4",
  });
  assert.equal(native.modelText, "gpt-5.4");
  assert.equal(native.providerText, undefined);

  assert.match(chatStage, /formatComposerModelParts\(/u);
  assert.match(chatStage, /className="model-trigger-model"/u);
  // 轻量化改造：对话框模型触发器仅展示模型名（与图标/必要推理档位），不再拼装连接后缀
  assert.doesNotMatch(chatStage, /className="model-trigger-provider"/u);
  assert.doesNotMatch(chatStage, /\$\{selectedSharedConnection\.name\} · \$\{selectedHarnessModelId\}/u);
});

test("引擎栏布局按实际可用宽度自适应：选中引擎始终可见，溢出项收进更多菜单", () => {
  const items = [
    { id: "creaone-native", width: 62 },
    { id: "codex", width: 58 },
    { id: "claude-code", width: 82 },
    { id: "antigravity", width: 86 },
    { id: "opencode", width: 76 },
  ];
  const wide = computeEngineBarLayout({
    availableWidth: 500,
    items,
    selectedId: "claude-code",
    moreWidth: 56,
  });
  assert.deepEqual(wide.visibleIds, items.map((item) => item.id));
  assert.deepEqual(wide.overflowIds, []);
  assert.equal(wide.showMore, false);

  const narrow = computeEngineBarLayout({
    availableWidth: 220,
    items,
    selectedId: "antigravity",
    moreWidth: 56,
  });
  assert.ok(narrow.showMore, "宽度不足时必须出现更多按钮");
  assert.ok(narrow.visibleIds.includes("antigravity"), "当前选中引擎必须始终可见");
  assert.deepEqual(narrow.overflowIds, items.map((item) => item.id).filter((id) => !narrow.visibleIds.includes(id)));
  assert.ok(narrow.overflowIds.length > 0);

  // 窗口极窄到只能容纳当前选中引擎时，它仍可见，其余全部进入更多菜单。
  const tight = computeEngineBarLayout({
    availableWidth: 90,
    items,
    selectedId: "opencode",
    moreWidth: 56,
  });
  assert.deepEqual(tight.visibleIds, ["opencode"]);
  assert.deepEqual(tight.overflowIds, ["creaone-native", "codex", "claude-code", "antigravity"]);
  assert.equal(tight.showMore, true);

  // 选中最后一项且刚好放下全部时，不出现更多按钮。
  const exact = computeEngineBarLayout({
    availableWidth: 62 + 58 + 82 + 86 + 76 + 4 * 4,
    items,
    selectedId: "opencode",
    moreWidth: 56,
  });
  assert.equal(exact.visibleIds.length, items.length);
  assert.equal(exact.showMore, false);
});

test("引擎栏不再依赖隐藏横向滚动，溢出使用键盘可操作的更多菜单并恢复焦点", () => {
  const cssSlim = readFileSync(join(root, "src/styles/workbench-slim.css"), "utf8");
  const enginesStart = cssSlim.indexOf(".slim-mp-engines {");
  const enginesBody = cssSlim.slice(enginesStart, cssSlim.indexOf("}", enginesStart));
  assert.doesNotMatch(enginesBody, /overflow-x:\s*auto/u);
  assert.match(cssSlim, /\.slim-mp-engine-menu-item:focus-visible/u);
  assert.match(cssSlim, /@media \(prefers-reduced-motion: reduce\)/u);

  assert.match(modelPopover, /computeEngineBarLayout/u);
  assert.match(modelPopover, /slim-mp-engine-measure/u);
  assert.match(modelPopover, /aria-haspopup="menu"/u);
  assert.match(modelPopover, /role="menuitemradio"/u);
  assert.match(modelPopover, /moreTriggerRef\.current\?\.focus\(\)/u);
  assert.match(modelPopover, /event\.key === "Escape" && overflowOpen/u);
  assert.match(modelPopover, /event\.key === "ArrowDown"/u);
});
