/**
 * 多 Harness 状态辅助逻辑与时间线事件投影单元测试
 */

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  applyHarnessHandoffResult,
  DEFAULT_ACP_PRESETS,
  DEFAULT_HARNESS_LIST,
  extractTurnHarnessMap,
  groupHarnessChoices,
  hasHarnessHandoffMatch,
  harnessResumeFallbackEntry,
  mergeHarnessHandoffEntries,
  projectEventsToChatEntries,
  resolveDefaultHarnessId,
  resolveHandoffModeLabel,
  resolveHarnessDisplayMeta,
  resolveHarnessEffectiveModel,
  resolveHarnessSwitchResultLabel,
  resolveSelectedHarnessModel,
  shouldShowPersonalHarnessHint,
  syncHarnessDrafts
} from "../src/utils/harness.ts";

const harnessesTab = readFileSync(new URL("../src/components/settings/HarnessesTab.tsx", import.meta.url), "utf8");
const messageCards = readFileSync(new URL("../src/components/chat/ChatMessageCards.tsx", import.meta.url), "utf8");
const chatStage = readFileSync(new URL("../src/components/ChatStage.tsx", import.meta.url), "utf8");
const apiClient = readFileSync(new URL("../src/api/client.ts", import.meta.url), "utf8");
const workbench = readFileSync(new URL("../src/stores/workbench.tsx", import.meta.url), "utf8");

test("projectEventsToChatEntries 能准确投影 turn_started.harnessId 与 harness_switched 分隔卡", () => {
  const events = [
    {
      id: "ev-1",
      sessionId: "s1",
      seq: 1,
      role: "user",
      type: "user_message",
      payload: { turnId: "t1", content: "先用内置分析一下需求" },
      createdAt: "2026-12-04T10:00:00.000Z"
    },
    {
      id: "ev-2",
      sessionId: "s1",
      seq: 2,
      role: "assistant",
      type: "turn_started",
      payload: { turnId: "t1", scene: "coding", modelId: "gpt-4o", harnessId: "creaone-native" },
      createdAt: "2026-12-04T10:00:01.000Z"
    },
    {
      id: "ev-3",
      sessionId: "s1",
      seq: 3,
      role: "assistant",
      type: "text_delta",
      payload: { turnId: "t1", delta: "已完成初步分析。" },
      createdAt: "2026-12-04T10:00:02.000Z"
    },
    {
      id: "ev-4",
      sessionId: "s1",
      seq: 4,
      role: "assistant",
      type: "turn_completed",
      payload: { turnId: "t1", finishReason: "stop" },
      createdAt: "2026-12-04T10:00:03.000Z"
    },
    {
      id: "ev-5",
      sessionId: "s1",
      seq: 5,
      role: "system",
      type: "harness_switched",
      payload: {
        sessionId: "s1",
        fromHarness: "creaone-native",
        toHarness: "claude-code",
        modelId: "claude-sonnet-4-5",
        handoffMode: "full_handoff"
      },
      createdAt: "2026-12-04T10:01:00.000Z"
    },
    {
      id: "ev-6",
      sessionId: "s1",
      seq: 6,
      role: "user",
      type: "user_message",
      payload: { turnId: "t2", content: "请修改登录组件" },
      createdAt: "2026-12-04T10:01:05.000Z"
    },
    {
      id: "ev-7",
      sessionId: "s1",
      seq: 7,
      role: "assistant",
      type: "turn_started",
      payload: { turnId: "t2", scene: "coding", modelId: "claude-sonnet-4-5", harnessId: "claude-code" },
      createdAt: "2026-12-04T10:01:06.000Z"
    },
    {
      id: "ev-8",
      sessionId: "s1",
      seq: 8,
      role: "tool",
      type: "checkpoint_created",
      payload: { sessionId: "s1", turnId: "t2", checkpoint: { id: "cp-1" } },
      createdAt: "2026-12-04T10:01:10.000Z"
    },
    {
      id: "ev-9",
      sessionId: "s1",
      seq: 9,
      role: "assistant",
      type: "text_delta",
      payload: { turnId: "t2", delta: "已更新登录组件。" },
      createdAt: "2026-12-04T10:01:11.000Z"
    },
    {
      id: "ev-10",
      sessionId: "s1",
      seq: 10,
      role: "assistant",
      type: "turn_completed",
      payload: { turnId: "t2", finishReason: "stop" },
      createdAt: "2026-12-04T10:01:12.000Z"
    }
  ];

  // 乱序传入依然按 seq 正确投影
  const entries = projectEventsToChatEntries([events[4], events[9], ...events.slice(0, 4), ...events.slice(5, 9)]);
  assert.equal(entries.length, 5);

  assert.equal(entries[0].role, "user");
  assert.equal(entries[1].role, "assistant");
  assert.equal(entries[1].harnessId, "creaone-native");
  assert.equal(entries[1].modelId, "gpt-4o");
  assert.equal(entries[1].content, "已完成初步分析。");

  assert.equal(entries[2].role, "system");
  assert.equal(entries[2].type, "harness_switched");
  assert.deepEqual(entries[2].harnessSwitch, {
    selectionEventId: "ev-5",
    fromHarness: "creaone-native",
    toHarness: "claude-code",
    modelId: "claude-sonnet-4-5",
    handoffMode: "full_handoff"
  });
  assert.equal(entries[2].content, "已选择「Claude Code」");

  assert.equal(entries[3].role, "user");
  assert.equal(entries[4].role, "assistant");
  assert.equal(entries[4].harnessId, "claude-code");
  assert.equal(entries[4].modelId, "claude-sonnet-4-5");
  assert.equal(entries[4].content, "已更新登录组件。");

  const map = extractTurnHarnessMap(events);
  assert.deepEqual(map, {
    t1: "creaone-native",
    t2: "claude-code"
  });
});

test("projectEventsToChatEntries 向后兼容不含 harnessId 的历史事件", () => {
  const legacyEvents = [
    {
      id: "e1",
      sessionId: "s1",
      seq: 1,
      role: "assistant",
      type: "turn_started",
      payload: { turnId: "legacy-t1", scene: "office", modelId: "deepseek-chat" },
      createdAt: "2026-12-01T08:00:00.000Z"
    },
    {
      id: "e2",
      sessionId: "s1",
      seq: 2,
      role: "assistant",
      type: "text_delta",
      payload: { turnId: "legacy-t1", delta: "旧版回复" },
      createdAt: "2026-12-01T08:00:01.000Z"
    }
  ];

  const entries = projectEventsToChatEntries(legacyEvents);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].harnessId, undefined);
  assert.equal(resolveHarnessDisplayMeta(entries[0].harnessId).id, "creaone-native");
});

test("同一 ACP 引擎的接收方身份变化会显示为新接收方交接", () => {
  const [entry] = projectEventsToChatEntries([
    {
      id: "receiver-changed",
      sessionId: "s1",
      seq: 1,
      role: "system",
      type: "harness_switched",
      payload: {
        sessionId: "s1",
        fromHarness: "acp-team",
        toHarness: "acp-team",
        modelId: "team-model",
        handoffMode: "full_handoff",
        receiverChanged: true
      },
      createdAt: "2026-12-16T10:00:00.000Z"
    }
  ]);
  assert.equal(entry.type, "harness_switched");
  assert.equal(entry.harnessSwitch?.receiverChanged, true);
  assert.equal(entry.harnessSwitch?.handoffMode, "full_handoff");
  assert.match(entry.content, /接收方身份已变化/u);
});

test("引擎元数据解析、模型兜底、Handoff 文案与个人空间提示判定", () => {
  const claudeMeta = resolveHarnessDisplayMeta("claude-code", DEFAULT_HARNESS_LIST);
  assert.equal(claudeMeta.shortLabel, "Claude Code");
  assert.equal(claudeMeta.badgeTone, "claude");

  const codexMeta = resolveHarnessDisplayMeta("codex", DEFAULT_HARNESS_LIST);
  assert.equal(codexMeta.shortLabel, "Codex");
  assert.equal(codexMeta.badgeTone, "codex");

  assert.equal(resolveHandoffModeLabel("resume").label, "可续接原线程");
  assert.equal(resolveHandoffModeLabel("delta_handoff").label, "可续接原线程");
  assert.equal(resolveHandoffModeLabel("full_handoff").label, "带入上下文");
  assert.equal(resolveHandoffModeLabel("none").label, "直接切换");
  assert.match(resolveHandoffModeLabel("delta_handoff").desc, /自动补齐/u);

  const mockClaude = {
    ...DEFAULT_HARNESS_LIST[1],
    available: true,
    authenticated: true,
    defaultModel: "claude-sonnet-4-5",
    models: [
      { id: "claude-haiku-4-5", label: "Haiku 4.5" },
      { id: "claude-sonnet-4-5", label: "Sonnet 4.5", isDefault: true }
    ]
  };
  assert.equal(resolveHarnessEffectiveModel(mockClaude), "claude-sonnet-4-5");
  assert.equal(resolveHarnessEffectiveModel(mockClaude, "claude-haiku-4-5"), "claude-haiku-4-5");
  assert.equal(resolveHarnessEffectiveModel(mockClaude, "missing-model"), "claude-sonnet-4-5");
  assert.equal(resolveSelectedHarnessModel(mockClaude, "creaone", {
    preferredModelId: "shared-x",
    sharedModels: ["native", "shared-x"]
  }), "shared-x");
  assert.equal(resolveSelectedHarnessModel(mockClaude, "creaone", {
    preferredModelId: "removed-shared",
    sharedModels: ["native", "shared-x"]
  }), "removed-shared");
  assert.equal(resolveSelectedHarnessModel(mockClaude, "default", {
    preferredModelId: "shared-x",
    sharedModels: ["shared-x"]
  }), "claude-sonnet-4-5");
  assert.equal(resolveSelectedHarnessModel(mockClaude, "native", {
    preferredModelId: "removed-native"
  }), "removed-native");
  assert.equal(resolveSelectedHarnessModel({ ...mockClaude, models: [], sharedModelId: "shared-default" }, "creaone", {
    sharedModels: ["shared-default", "shared-other"]
  }), "shared-default");

  // Codex、Claude Code 已接入会话 MCP 的办公与浏览器工具，个人空间不再提示切回内置。
  assert.equal(shouldShowPersonalHarnessHint("personal", "claude-code", DEFAULT_HARNESS_LIST), false);
  assert.equal(shouldShowPersonalHarnessHint("personal", "codex", DEFAULT_HARNESS_LIST), false);
  assert.equal(shouldShowPersonalHarnessHint("personal", "creaone-native", DEFAULT_HARNESS_LIST), false);
  assert.equal(shouldShowPersonalHarnessHint("coding", "claude-code", DEFAULT_HARNESS_LIST), false);
});

test("动态 acp-* 引擎元数据解析、预设列表与事件流投影", () => {
  const acpGemini = {
    id: "acp-gemini-cli",
    name: "Gemini CLI (ACP)",
    kind: "acp",
    available: true,
    authenticated: true,
    version: "0.9.1",
    executablePath: "/usr/local/bin/gemini",
    configuredPath: "",
    command: "gemini",
    args: ["--experimental-acp"],
    presetId: "gemini-cli",
    envKeys: ["GEMINI_API_KEY"],
    defaultModel: "gemini-2.5-pro",
    reason: null,
    models: [{ id: "gemini-2.5-pro", label: "Gemini 2.5 Pro", isDefault: true }],
    capabilities: {
      canBeMaster: true,
      canInjectMcp: true,
      supportsResume: true,
      supportsApprovals: true,
      supportsStreaming: true,
      supportsOfficeAndBrowser: false
    },
    checkedAt: "2026-12-04T12:00:00.000Z"
  };

  const harnesses = [...DEFAULT_HARNESS_LIST, acpGemini];

  // 已在 harnesses 中的 ACP 引擎优先读取 name 与 kind，并赋予 acp 色调
  const resolved = resolveHarnessDisplayMeta("acp-gemini-cli", harnesses);
  assert.equal(resolved.name, "Gemini CLI (ACP)");
  assert.equal(resolved.shortLabel, "Gemini CLI (ACP)");
  assert.equal(resolved.badgeTone, "acp");
  assert.equal(resolved.available, true);
  assert.equal(resolved.authenticated, true);

  // 未在列表中的历史 acp-* ID 生成可读回退名并保持 acp 色调
  const fallbackAcp = resolveHarnessDisplayMeta("acp-opencode-local", DEFAULT_HARNESS_LIST);
  assert.equal(fallbackAcp.badgeTone, "acp");
  assert.equal(fallbackAcp.name, "Opencode Local");
  assert.equal(fallbackAcp.shortLabel, "Opencode Local");

  // 透传 harnesses 列表投影切换事件与轮次徽标
  const events = [
    {
      id: "ev-sw-1",
      sessionId: "s2",
      seq: 1,
      role: "system",
      type: "harness_switched",
      payload: {
        sessionId: "s2",
        fromHarness: "creaone-native",
        toHarness: "acp-gemini-cli",
        modelId: "gemini-2.5-pro",
        handoffMode: "full_handoff"
      },
      createdAt: "2026-12-04T12:01:00.000Z"
    },
    {
      id: "ev-turn-1",
      sessionId: "s2",
      seq: 2,
      role: "assistant",
      type: "turn_started",
      payload: {
        turnId: "t-acp-1",
        scene: "coding",
        modelId: "gemini-2.5-pro",
        harnessId: "acp-gemini-cli"
      },
      createdAt: "2026-12-04T12:01:02.000Z"
    },
    {
      id: "ev-txt-1",
      sessionId: "s2",
      seq: 3,
      role: "assistant",
      type: "text_delta",
      payload: {
        turnId: "t-acp-1",
        delta: "ACP 引擎响应完成"
      },
      createdAt: "2026-12-04T12:01:03.000Z"
    }
  ];

  const entries = projectEventsToChatEntries(events, harnesses);
  assert.equal(entries.length, 2);
  assert.equal(entries[0].type, "harness_switched");
  assert.equal(entries[0].content, "已选择「Gemini CLI (ACP)」");
  assert.equal(entries[1].harnessId, "acp-gemini-cli");
  assert.equal(entries[1].content, "ACP 引擎响应完成");
  assert.deepEqual(extractTurnHarnessMap(events), { "t-acp-1": "acp-gemini-cli" });

  // 个人办公空间选择不支持办公浏览器的 ACP 引擎会触发提示，默认模型可正确回退
  assert.equal(shouldShowPersonalHarnessHint("personal", "acp-gemini-cli", harnesses), true);
  assert.equal(resolveHarnessEffectiveModel(acpGemini), "gemini-2.5-pro");

  // 本地兜底 ACP 预设完整包含内置与自定义模板
  assert.deepEqual(
    DEFAULT_ACP_PRESETS.map((p) => p.id),
    ["deepseek-harness", "opencode", "mimo-code", "antigravity", "qoder", "qoder-cn", "zcode", "gemini-cli", "omp", "custom"]
  );
  // OMP 预设使用受限参数：写入只经逐次审批的 bash。
  assert.deepEqual(DEFAULT_ACP_PRESETS.find((p) => p.id === "omp"), {
    id: "omp",
    name: "Oh My Pi (ACP)",
    description: "Oh My Pi 编程 Agent（omp acp；受限预设：写入只经命令审批，暂不承担写入型 Worker）",
    command: "omp",
    args: ["acp", "--approval-mode=always-ask", "--tools=read,grep,glob,todo,bash", "--no-extensions"],
    defaultModel: ""
  });
  // 写入不经过审批的引擎不显示为就绪，原因栏如实说明。
  assert.match(harnessesTab, /h\.capabilities\.writesBypassApproval === true/u);
  assert.match(harnessesTab, /bypassesApproval\s*\? "写入未受审批约束"/u);
  // 受限预设不是沙箱：引擎卡片如实标出暂不承担写入型 Worker，不标成「工作区内只读」。
  assert.match(harnessesTab, /supportsWriteWorker === false/u);
  assert.match(harnessesTab, /暂不承担写入型 Worker/u);
  assert.doesNotMatch(harnessesTab, /工作区内只读/u);

  // zcode 作为内置 ACP 预设接入，兜底元信息解析为 acp 色调且命名正确
  assert.equal(resolveHarnessDisplayMeta("zcode", DEFAULT_HARNESS_LIST).badgeTone, "acp");
  assert.equal(resolveHarnessDisplayMeta("zcode", DEFAULT_HARNESS_LIST).shortLabel, "ZCode");

  // OMP 是与 Pi Agent 并列的内置引擎入口：兜底列表保留卡片（未安装也显示），受限参数与写入约束如实标注。
  const ompEntry = DEFAULT_HARNESS_LIST.at(-1);
  assert.equal(ompEntry.id, "omp");
  assert.equal(ompEntry.kind, "acp");
  assert.deepEqual(ompEntry.args, ["acp", "--approval-mode=always-ask", "--tools=read,grep,glob,todo,bash", "--no-extensions"]);
  assert.equal(ompEntry.capabilities.supportsWriteWorker, false);
  assert.equal(resolveHarnessDisplayMeta("omp", DEFAULT_HARNESS_LIST).name, "Oh My Pi (ACP)");
  assert.equal(resolveHarnessDisplayMeta("omp", DEFAULT_HARNESS_LIST).badgeTone, "acp");
  // 新增 OMP 入口不抢占默认引擎：已有可用引擎保持不变，只有 OMP 可用时才会自动选它。
  const codexReady = DEFAULT_HARNESS_LIST.map((h) => h.id === "codex" ? { ...h, available: true, authenticated: true } : h);
  const ompReady = DEFAULT_HARNESS_LIST.map((h) => h.id === "omp" ? { ...h, available: true, authenticated: true } : h);
  assert.equal(resolveDefaultHarnessId("", codexReady.concat(ompReady)), "codex");
  assert.equal(resolveDefaultHarnessId("", ompReady), "omp");

  // 内置 ACP 引擎（DeepSeek Harness / OpenCode / Antigravity）在兜底列表和元信息解析中保持完整展示
  assert.equal(resolveHarnessDisplayMeta("deepseek-harness", DEFAULT_HARNESS_LIST).badgeTone, "acp");
  assert.equal(resolveHarnessDisplayMeta("deepseek-harness", DEFAULT_HARNESS_LIST).shortLabel, "DeepSeek");
  assert.equal(resolveHarnessDisplayMeta("opencode", DEFAULT_HARNESS_LIST).badgeTone, "acp");
  assert.equal(resolveHarnessDisplayMeta("opencode", DEFAULT_HARNESS_LIST).shortLabel, "OpenCode");
  assert.equal(resolveHarnessDisplayMeta("mimo-code", DEFAULT_HARNESS_LIST).badgeTone, "acp");
  assert.equal(resolveHarnessDisplayMeta("mimo-code", DEFAULT_HARNESS_LIST).shortLabel, "MiMo");
  assert.equal(resolveHarnessDisplayMeta("antigravity", DEFAULT_HARNESS_LIST).badgeTone, "acp");
  assert.equal(resolveHarnessDisplayMeta("antigravity", DEFAULT_HARNESS_LIST).shortLabel, "Antigravity");
  assert.equal(resolveHarnessDisplayMeta("qoder", DEFAULT_HARNESS_LIST).badgeTone, "acp");
  assert.equal(resolveHarnessDisplayMeta("qoder", DEFAULT_HARNESS_LIST).shortLabel, "Qoder");
  assert.equal(resolveHarnessDisplayMeta("qoder-cn", DEFAULT_HARNESS_LIST).badgeTone, "acp");
  assert.equal(resolveHarnessDisplayMeta("qoder-cn", DEFAULT_HARNESS_LIST).shortLabel, "Qoder CN");
});

test("syncHarnessDrafts 在引擎刷新或重新检测时保留用户未保存草稿，仅同步未修改字段", () => {
  const initialHarnesses = [
    ...DEFAULT_HARNESS_LIST,
    {
      id: "acp-gemini-cli",
      name: "Gemini CLI (ACP)",
      kind: "acp",
      available: true,
      authenticated: true,
      version: "0.9.0",
      executablePath: "/usr/local/bin/gemini",
      configuredPath: "",
      command: "gemini",
      args: ["--experimental-acp"],
      presetId: "gemini-cli",
      envKeys: ["GEMINI_API_KEY"],
      defaultModel: "gemini-2.5-pro",
      reason: null,
      models: [],
      capabilities: {
        canBeMaster: true,
        canInjectMcp: true,
        supportsResume: false,
        supportsApprovals: true,
        supportsStreaming: true,
        supportsOfficeAndBrowser: false
      },
      checkedAt: "2026-12-04T12:00:00.000Z"
    }
  ];

  // 初次同步初始化草稿与基线
  const init = syncHarnessDrafts(initialHarnesses, {}, {});
  assert.equal(init.drafts["acp-gemini-cli"].argsText, "--experimental-acp");

  // 模拟用户手动修改了 name、argsText 和 envText（尚未点击保存）
  const dirtyDrafts = {
    ...init.drafts,
    "acp-gemini-cli": {
      ...init.drafts["acp-gemini-cli"],
      name: "我的自定义 Gemini",
      argsText: "--experimental-acp --sandbox",
      envText: "GEMINI_API_KEY=secret-test",
      removedEnvKeys: ["OLD_KEY"]
    }
  };

  // 模拟点击“重新检测”，harnesses 列表引用刷新且服务端返回新版本及新的默认模型
  const probedHarnesses = initialHarnesses.map((h) =>
    h.id === "acp-gemini-cli"
      ? {
          ...h,
          version: "0.9.2",
          defaultModel: "gemini-2.5-flash",
          checkedAt: "2026-12-04T12:05:00.000Z"
        }
      : h
  );

  const afterProbe = syncHarnessDrafts(probedHarnesses, dirtyDrafts, init.baselines);
  // 用户已编辑字段必须完整保留，不被探测刷新覆盖
  assert.equal(afterProbe.drafts["acp-gemini-cli"].name, "我的自定义 Gemini");
  assert.equal(afterProbe.drafts["acp-gemini-cli"].argsText, "--experimental-acp --sandbox");
  assert.equal(afterProbe.drafts["acp-gemini-cli"].envText, "GEMINI_API_KEY=secret-test");
  assert.deepEqual(afterProbe.drafts["acp-gemini-cli"].removedEnvKeys, ["OLD_KEY"]);
  // 用户未编辑字段跟随最新服务端基线更新
  assert.equal(afterProbe.drafts["acp-gemini-cli"].defaultModel, "gemini-2.5-flash");
});

test("中断重启后仅收起没有结果的工具和子代理，不改写已成功的步骤", () => {
  const history = [
    ["turn_started", {}],
    ["tool_call", { callId: "one", toolName: "read_file" }],
    ["tool_result", { callId: "one", ok: true }],
    ["tool_call", { callId: "two", toolName: "write_file" }],
    ["subagent_started", { subagentId: "sub" }],
    ["turn_error", { interrupted: true, message: "上次运行中断" }]
  ].map(([type, payload], seq) => ({
    type, id: String(seq), sessionId: "session", seq, role: "system",
    payload: { turnId: "turn", ...payload }, createdAt: "2026-12-12T12:00:00Z"
  }));
  const [entry] = projectEventsToChatEntries(history, []);
  assert.equal(entry.isStreaming, false);
  assert.deepEqual(entry.toolCalls.map((tool) => tool.status), ["done", "interrupted"]);
  assert.equal(entry.subagents[0].status, "interrupted");
});

test("引擎选择器按当前会话的真实交接模式分组，区分原会话续接与首次交接", () => {
  const groups = groupHarnessChoices(DEFAULT_HARNESS_LIST, "claude-code", [
    { harnessId: "creaone-native", mode: "resume" },
    { harnessId: "codex", mode: "full_handoff" },
    { harnessId: "opencode", mode: "none" },
  ]);
  assert.deepEqual(groups.map((group) => group.key), ["current", "resumable", "handoff", "fresh"]);
  assert.deepEqual(groups[0].items.map((item) => item.id), ["claude-code"]);
  assert.deepEqual(groups[1].items.map((item) => item.id), ["creaone-native"]);
  assert.deepEqual(groups[2].items.map((item) => item.id), ["codex"]);
  assert.ok(groups[3].items.some((item) => item.id === "opencode"));
  assert.deepEqual(groups.map((group) => group.label), [
    "当前 Agent",
    "可续接原线程",
    "切换并带入上下文",
    "直接切换"
  ]);

  const fallback = groupHarnessChoices(DEFAULT_HARNESS_LIST, "claude-code", null);
  assert.deepEqual(fallback.map((group) => group.key), ["current", "all"]);
  assert.deepEqual(fallback.map((group) => group.label), ["当前 Agent", "切换 Agent"]);
});

test("续接失败与上下文不足使用不同的恢复提示，默认引擎声明实时引导能力", () => {
  assert.equal(DEFAULT_HARNESS_LIST.find(item => item.id === "creaone-native").capabilities.supportsSteering, true);
  assert.equal(DEFAULT_HARNESS_LIST.find(item => item.id === "codex").capabilities.supportsSteering, true);
  assert.equal(DEFAULT_HARNESS_LIST.find(item => item.id === "claude-code").capabilities.supportsSteering, false);
  assert.match(
    harnessResumeFallbackEntry("t1", "2026-12-15T00:00:00.000Z", "context_window").content,
    /目标模型无法容纳原线程上下文.*新线程.*精简交接上下文/u,
  );
  assert.match(
    harnessResumeFallbackEntry("t2", "2026-12-15T00:00:00.000Z", "resume_failed").content,
    /未能续接原线程.*引擎线程.*本地交接上下文/u,
  );
  assert.equal(
    harnessResumeFallbackEntry("t3", "2026-12-15T00:00:00.000Z", "context_window", "自定义恢复说明").content,
    "自定义恢复说明",
  );
});

test("Pi Agent 作为内置 RPC 引擎展示，可审批、续接和实时引导，不宣称提供 MCP", () => {
  const pi = DEFAULT_HARNESS_LIST.find(item => item.id === "pi");
  assert.equal(pi.kind, "builtin");
  assert.equal(resolveHarnessDisplayMeta("pi", DEFAULT_HARNESS_LIST).name, "Pi Agent");
  assert.equal(pi.capabilities.supportsApprovals, true);
  assert.equal(pi.capabilities.supportsResume, true);
  assert.equal(pi.capabilities.canInjectMcp, false);
  // 与适配器一致：Pi 确认启动本轮后可以受理引导，送达与否由运行时按引擎事件报告。
  assert.equal(pi.capabilities.supportsSteering, true);
  // 其他引擎保持默认关闭，不因为 Pi 开放而一并宣称支持。
  for (const id of ["claude-code", "deepseek-harness"]) {
    assert.notEqual(DEFAULT_HARNESS_LIST.find(item => item.id === id)?.capabilities.supportsSteering, true, id);
  }
});

const handoffSelection = (overrides = {}) => ({
  sessionId: "s-handoff",
  fromHarness: "claude-code",
  toHarness: "codex",
  modelId: "gpt-5",
  providerId: "provider-codex",
  handoffMode: "full_handoff",
  handoffId: "handoff-1",
  ...overrides
});

const handoffResult = (overrides = {}) => ({
  sessionId: "s-handoff",
  turnId: "turn-handoff-1",
  fromHarness: "claude-code",
  toHarness: "codex",
  modelId: "gpt-5",
  providerId: "provider-codex",
  handoffMode: "full_handoff",
  outcome: "new_thread",
  contextInjected: true,
  handoffId: "handoff-1",
  selectionEventId: "sel-1",
  ...overrides
});

const handoffEvent = (id, seq, type, payload) => ({
  id,
  sessionId: "s-handoff",
  seq,
  role: "system",
  type,
  payload,
  createdAt: `2026-12-20T00:00:0${seq}.000Z`
});

test("切换结果只由送达事件决定，计划模式不冒充完成且回退绝不显示续接成功", () => {
  const pendingInfo = {
    handoffId: "handoff-1",
    selectionEventId: "sel-1",
    fromHarness: "claude-code",
    toHarness: "codex",
    modelId: "gpt-5",
    handoffMode: "resume"
  };
  const pending = resolveHarnessSwitchResultLabel(pendingInfo);
  assert.equal(pending.outcome, "pending");
  assert.equal(pending.label, "已选择 Codex");
  assert.doesNotMatch(pending.label, /续接|线程/u);

  const withResult = (result) => resolveHarnessSwitchResultLabel({
    ...pendingInfo,
    handoffMode: result.handoffMode,
    result
  });
  assert.equal(withResult(handoffResult({ outcome: "resumed", contextInjected: false })).label, "已续接原线程");
  assert.equal(withResult(handoffResult({ outcome: "new_thread", contextInjected: true })).label, "已新开线程并带入上下文");
  assert.equal(withResult(handoffResult({ outcome: "new_thread", contextInjected: false })).label, "已新开线程");
  assert.equal(withResult(handoffResult({ outcome: "switched", contextInjected: false })).label, "已切换");

  const resumeFallback = withResult(handoffResult({
    outcome: "new_thread",
    contextInjected: true,
    fallbackReason: "resume_failed"
  }));
  assert.equal(resumeFallback.label, "已新开线程并带入上下文");
  assert.match(resumeFallback.detail, /原线程续接失败/u);
  assert.doesNotMatch(resumeFallback.label, /已续接/u);

  const contextFallback = withResult(handoffResult({
    outcome: "new_thread",
    contextInjected: false,
    fallbackReason: "context_window"
  }));
  assert.equal(contextFallback.label, "已新开线程");
  assert.match(contextFallback.detail, /上下文放不下/u);

  // 即使上游结果字段自相矛盾，只要带回落原因或接收方已变更，也不能显示续接成功。
  const contradictoryFallback = withResult(handoffResult({
    outcome: "resumed",
    contextInjected: true,
    fallbackReason: "resume_failed"
  }));
  assert.equal(contradictoryFallback.outcome, "new_thread");
  assert.equal(contradictoryFallback.label, "已新开线程并带入上下文");
  const receiverFallback = withResult(handoffResult({
    outcome: "resumed",
    contextInjected: true,
    receiverChanged: true,
    handoffId: undefined,
    fallbackReason: undefined
  }));
  assert.equal(receiverFallback.outcome, "new_thread");
  assert.equal(receiverFallback.label, "已新开线程并带入上下文");
});

test("harness_handoff_result 按 handoffId 或 selectionEventId 更新同一条切换记录", () => {
  const entries = projectEventsToChatEntries([
    handoffEvent("sel-1", 1, "harness_switched", handoffSelection()),
    handoffEvent("res-1", 2, "harness_handoff_result", handoffResult({ outcome: "resumed", contextInjected: false })),
    handoffEvent("turn-start", 3, "turn_started", {
      turnId: "turn-handoff-1",
      scene: "coding",
      modelId: "gpt-5",
      harnessId: "codex"
    })
  ]);
  assert.equal(entries.length, 2);
  assert.equal(entries[0].type, "harness_switched");
  assert.equal(entries[0].harnessSwitch.handoffId, "handoff-1");
  assert.equal(entries[0].harnessSwitch.selectionEventId, "sel-1");
  assert.equal(entries[0].harnessSwitch.result.turnId, "turn-handoff-1");
  assert.equal(resolveHarnessSwitchResultLabel(entries[0].harnessSwitch).label, "已续接原线程");
  assert.equal(entries[1].turnId, "turn-handoff-1");

  // 升级前没有 handoffId 的选择事件，仍可通过持久化事件 ID 关联结果。
  const legacy = projectEventsToChatEntries([
    handoffEvent("legacy-selection", 1, "harness_switched", handoffSelection({ handoffId: undefined })),
    handoffEvent("legacy-result", 2, "harness_handoff_result", handoffResult({
      handoffId: "new-handoff",
      selectionEventId: "legacy-selection",
      outcome: "switched",
      contextInjected: false,
      handoffMode: "none"
    }))
  ]);
  assert.equal(legacy.length, 1);
  assert.equal(legacy[0].harnessSwitch.selectionEventId, "legacy-selection");
  assert.equal(legacy[0].harnessSwitch.handoffId, "new-handoff");
  assert.equal(resolveHarnessSwitchResultLabel(legacy[0].harnessSwitch).label, "已切换");
});

test("独立结果、跨页关联、结果先到与重复 SSE 都保持幂等且不丢结果", () => {
  const selectionEntries = projectEventsToChatEntries([
    handoffEvent("sel-1", 1, "harness_switched", handoffSelection())
  ]);
  const resultOnlyEntries = projectEventsToChatEntries([
    handoffEvent("res-1", 10, "harness_handoff_result", handoffResult())
  ]);
  assert.equal(resultOnlyEntries.length, 1);
  assert.equal(resultOnlyEntries[0].harnessSwitch.resultOnly, true);
  assert.equal(hasHarnessHandoffMatch(selectionEntries, handoffResult()), true);

  const paginatedTurn = projectEventsToChatEntries([
    handoffEvent("turn-user", 8, "user_message", {
      turnId: "turn-handoff-1",
      content: "继续",
      attachments: [],
      attachedFiles: []
    }),
    handoffEvent("turn-start", 9, "turn_started", {
      turnId: "turn-handoff-1",
      scene: "coding",
      modelId: "gpt-5",
      harnessId: "codex"
    }),
    handoffEvent("res-page", 10, "harness_handoff_result", handoffResult())
  ]);
  assert.equal(paginatedTurn[0].type, "harness_switched");
  assert.equal(paginatedTurn[1].role, "user");
  assert.equal(paginatedTurn[2].role, "assistant");

  const crossPage = mergeHarnessHandoffEntries([...selectionEntries, ...resultOnlyEntries]);
  assert.equal(crossPage.length, 1);
  assert.equal(crossPage[0].harnessSwitch.resultOnly, undefined);
  assert.equal(resolveHarnessSwitchResultLabel(crossPage[0].harnessSwitch).label, "已新开线程并带入上下文");

  const resultBeforeLiveSelection = mergeHarnessHandoffEntries([
    ...resultOnlyEntries,
    ...paginatedTurn.slice(1),
    ...selectionEntries
  ]);
  assert.deepEqual(resultBeforeLiveSelection.map((entry) => entry.role), ["system", "user", "assistant"]);
  assert.equal(resultBeforeLiveSelection[0].id, "sel-1");
  assert.equal(resultBeforeLiveSelection[0].harnessSwitch.resultOnly, undefined);
  assert.equal(resultBeforeLiveSelection[0].harnessSwitch.result.outcome, "new_thread");

  const resultFirst = mergeHarnessHandoffEntries([...resultOnlyEntries, ...selectionEntries]);
  assert.equal(resultFirst.length, 1);
  assert.equal(resultFirst[0].id, "sel-1");
  assert.equal(resultFirst[0].harnessSwitch.result.outcome, "new_thread");

  // 同一 handoffId 的历史/实时重复选择，只保留一条，并合入独立结果。
  const duplicateSelection = projectEventsToChatEntries([
    handoffEvent("sel-live-dup", 2, "harness_switched", handoffSelection())
  ]);
  const duplicated = mergeHarnessHandoffEntries([
    ...selectionEntries,
    ...resultOnlyEntries,
    ...duplicateSelection
  ]);
  assert.equal(duplicated.length, 1);
  assert.equal(duplicated[0].id, "sel-1");
  assert.equal(duplicated[0].harnessSwitch.result.outcome, "new_thread");

  // 单独结果重复到达（包括 handoffId 丢失但 selectionEventId 相同的副本）只保留一条。
  const resultWithoutHandoff = resultOnlyEntries.map((entry) => ({
    ...entry,
    id: "res-dup",
    harnessSwitch: {
      ...entry.harnessSwitch,
      handoffId: undefined,
      result: { ...entry.harnessSwitch.result, handoffId: undefined }
    }
  }));
  const dedupedStandalone = mergeHarnessHandoffEntries([...resultOnlyEntries, ...resultWithoutHandoff]);
  assert.equal(dedupedStandalone.length, 1);

  const first = applyHarnessHandoffResult(selectionEntries, handoffResult());
  const repeated = applyHarnessHandoffResult(first, handoffResult());
  assert.deepEqual(repeated, first);
  assert.equal(repeated.length, 1);
  assert.equal(repeated[0].harnessSwitch.resultOnly, undefined);

  const resultBeforeSelection = projectEventsToChatEntries([
    handoffEvent("res-early", 1, "harness_handoff_result", handoffResult()),
    handoffEvent("sel-late", 2, "harness_switched", handoffSelection())
  ]);
  assert.equal(resultBeforeSelection.length, 1);
  assert.equal(resultBeforeSelection[0].id, "sel-late");
  assert.equal(resolveHarnessSwitchResultLabel(resultBeforeSelection[0].harnessSwitch).label, "已新开线程并带入上下文");
});

test("前端只读展示切换结果，菜单文案自然且 SSE 已接入结果事件", () => {
  const cardStart = messageCards.indexOf("export const HarnessSwitchedCard");
  const cardEnd = messageCards.indexOf("export const PendingApprovalCard", cardStart);
  assert.ok(cardStart >= 0 && cardEnd > cardStart);
  const cardSource = messageCards.slice(cardStart, cardEnd);
  assert.match(cardSource, /resolveHarnessSwitchResultLabel/u);
  assert.doesNotMatch(
    cardSource,
    /getHandoffCard|confirmHandoffSelection|cancelHandoffSelection|aria-expanded|交接卡|harness-handoff-card/u
  );
  assert.match(apiClient, /bind\("harness_handoff_result", handlers\.onHarnessHandoffResult\)/u);
  assert.match(workbench, /onHarnessHandoffResult:/u);
  assert.match(workbench, /applyHarnessHandoffResult\(prev, p/u);

  const modelPopover = readFileSync(new URL("../src/components/ComposerModelPopover.tsx", import.meta.url), "utf8");
  const menuStart = modelPopover.indexOf('data-testid="dual-em-left"');
  const menuEnd = modelPopover.indexOf("slim-mp-search-wrap", menuStart);
  assert.ok(menuStart >= 0 && menuEnd > menuStart);
  const menuSource = modelPopover.slice(menuStart, menuEnd);
  assert.match(menuSource, />\s*引擎\s*</u);
  assert.doesNotMatch(menuSource, /全新起步|新开会话|选择 Agent 执行引擎/u);
  assert.doesNotMatch(menuSource, /handoff\s*\?\s*handoff\.desc/u);
});

test("定时任务结果作为持久化系统消息回放，失败与取消原因不被隐藏", () => {
  const entries = projectEventsToChatEntries([
    {
      id: "schedule-result-1",
      sessionId: "s1",
      seq: 1,
      role: "system",
      type: "bot_schedule_result",
      payload: {
        scheduleId: "schedule-1",
        runId: "run-1",
        outcome: "failed",
        summary: "定时任务未成功：审批超时",
        notification: "on_anomaly"
      },
      createdAt: "2026-12-27T10:00:00.000Z"
    },
    {
      id: "schedule-result-2",
      sessionId: "s1",
      seq: 2,
      role: "system",
      type: "bot_schedule_result",
      payload: {
        scheduleId: "schedule-2",
        runId: "run-2",
        outcome: "cancelled",
        summary: "定时任务未成功：用户已取消",
        notification: "always"
      },
      createdAt: "2026-12-27T10:05:00.000Z"
    }
  ]);

  assert.equal(entries.length, 2);
  assert.equal(entries[0].role, "system");
  assert.equal(entries[0].type, "bot_schedule_result");
  assert.match(entries[0].content, /失败.*仅异常通知.*审批超时/u);
  assert.match(entries[1].content, /已取消.*每次汇报.*用户已取消/u);
});
