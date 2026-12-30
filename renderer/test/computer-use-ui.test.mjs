import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { toolAction } from "../src/utils/chatUi.ts";
import {
  COMPUTER_USE_VISION_TOGGLES, buildDesktopPermissionRows, computerUseAppearance,
  computerUseMissingRequiredPermissions, diagnosticsSummary, formatDesktopGrantSummary,
  formatVisionModelOption, formatVisionStatusText, macOsUpgradePermissionHint,
  permissionText, summarizeComputerUseTurn, visionModelLabel,
} from "../src/utils/computerUse.ts";
import { buildDesktopStatusPillModel, isSameDesktopPublicState } from "../src/utils/desktopStatusPill.ts";

const read = path => readFileSync(new URL(path, import.meta.url), "utf8");
const host = { available: true, helperVersion: "0.1.0", protocolVersion: 1, arch: "arm64", running: false,
  permissions: { accessibility: true, screenRecording: null, inputObservation: false } };
const base = {
  config: {
    enabled: true, stagePolicy: "adaptive", stage: "m3", visionModel: null,
    sessionImageProjection: false, externalImageProjection: false, visionServiceAllowed: false,
  },
  platform: "darwin", host, lease: null, quarantined: false, activeBindingCount: 0, telemetry: { categories: [] },
  tools: ["desktop_observe", "desktop_act"],
};

test("状态文案：隔离与不可用优先，严格区分已启用、待授权、已就绪和检测失败", () => {
  const closed = computerUseAppearance({ ...base, config: { ...base.config, enabled: false } });
  assert.equal(closed.label, "已关闭");
  assert.equal(closed.tone, "muted");
  assert.match(closed.detail, /不会启动底层辅助进程/u);

  const quarantined = computerUseAppearance({ ...base, quarantined: true });
  assert.equal(quarantined.label, "已隔离");
  assert.equal(quarantined.tone, "error");

  const unavailable = computerUseAppearance({ ...base, host: { ...host, available: false, detail: "清单摘要不符" } });
  assert.equal(unavailable.label, "不可用");
  assert.equal(unavailable.tone, "error");
  assert.equal(unavailable.detail, "清单摘要不符");

  const missingHost = computerUseAppearance({ ...base, host: null });
  assert.equal(missingHost.label, "宿主未接入");
  assert.equal(missingHost.tone, "warn");

  // 必需系统权限已全部授权 -> 绿色「已就绪」。
  const ready = computerUseAppearance(base);
  assert.equal(ready.label, "已就绪");
  assert.equal(ready.tone, "ok");
  assert.match(ready.detail, /确认应用、窗口与操作范围/u);

  // Mac 辅助功能未授权 -> 琥珀色「待授权」，绝不显示绿色「已开启 / 已就绪」。
  const macDenied = computerUseAppearance({
    ...base,
    host: { ...host, permissions: { accessibility: false, screenRecording: false, inputObservation: false } },
  });
  assert.equal(macDenied.label, "待授权");
  assert.equal(macDenied.tone, "warn");
  assert.match(macDenied.detail, /辅助功能/u);

  // 权限已修改但需重启 helper/应用生效 -> 仍为非绿色「待授权」。
  const needsRestart = computerUseAppearance({
    ...base,
    host: { ...host, permissions: { accessibility: false, screenRecording: false, inputObservation: false } },
  }, { restartTarget: "helper" });
  assert.equal(needsRestart.label, "待授权");
  assert.equal(needsRestart.tone, "warn");
  assert.match(needsRestart.detail, /重启 helper/u);

  // 必需权限尚未检测（null）或检测中 -> 非绿色「已启用」。
  const unknownPerm = computerUseAppearance({
    ...base,
    host: { ...host, permissions: { accessibility: null, screenRecording: null, inputObservation: null } },
  });
  assert.equal(unknownPerm.label, "已启用");
  assert.equal(unknownPerm.tone, "warn");
  assert.match(unknownPerm.detail, /尚未确认必需系统权限/u);

  const checking = computerUseAppearance(base, { checking: true });
  assert.equal(checking.label, "已启用");
  assert.equal(checking.tone, "muted");
  assert.match(checking.detail, /正在检测/u);

  // 权限探测失败 -> 红色「检测失败」。
  const probeFailed = computerUseAppearance(base, { failed: true, error: "helper 超时" });
  assert.equal(probeFailed.label, "检测失败");
  assert.equal(probeFailed.tone, "error");
  assert.match(probeFailed.detail, /helper 超时/u);

  const busy = computerUseAppearance({ ...base, lease: {
    sessionId: "s", sessionTitle: "周报", appName: "Notes", title: "测试文稿", since: "2026-12-26T00:00:00.000Z", phase: "dispatching",
  } });
  assert.equal(busy.label, "使用中");
  assert.equal(busy.tone, "ok");
  assert.match(busy.detail, /Notes · 测试文稿（执行中/u);
});

test("系统权限如实显示已授权、未授权与未检测；视觉模型统一模型名在前", () => {
  assert.equal(permissionText(true), "已授权");
  assert.equal(permissionText(false), "未授权");
  assert.equal(permissionText(null), "未检测");
  assert.equal(permissionText(undefined), "未检测");
  assert.match(visionModelLabel(null), /自动/u);
  assert.equal(visionModelLabel({ providerId: "p1", modelId: "vision-x" }, []), "vision-x · p1");
  assert.equal(visionModelLabel({ providerId: "p1", modelId: "vision-x" },
    [{ target: { providerId: "p1", modelId: "vision-x" }, providerName: "示例服务" }]), "vision-x · 示例服务");
  assert.equal(formatVisionModelOption({
    target: { providerId: "p1", modelId: "vision-x", connectionId: "c1" },
    providerName: "示例服务",
    connectionName: "共享连接",
    kind: "shared",
    context: { tokens: 128000, source: "builtin" },
  }), "vision-x · 示例服务（共享连接）");
});

test("自检说明只陈述走到哪一步，未通过时不会说成通过", () => {
  const at = "2026-12-26T00:00:00.000Z";
  const common = { at, reason: null, platform: null, arch: null, observations: 0, captures: 0, helperLog: [] };
  const passed = diagnosticsSummary({
    ...common, ok: true, stage: "done", error: null, helperVersion: "0.1.0", protocolVersion: 1, platform: "darwin",
    arch: "arm64", driverGeneration: 1, capabilities: null, permissions: null, targetCount: 7,
    durationMs: { start: 42, permissions: 3, targets: 120 },
  });
  assert.match(passed, /自检通过/u);
  assert.match(passed, /握手 42 ms/u);
  assert.match(passed, /7 个/u);
  const failed = diagnosticsSummary({ ...common, ok: false, stage: "start", error: "电脑操作原生驱动拒绝了请求",
    durationMs: { start: 0, permissions: 0, targets: 0 } });
  assert.match(failed, /自检未通过（helper 启动）/u);
  assert.doesNotMatch(failed, /自检通过/u);
});

test("工具活动用中文动作名展示 desktop_* 与宿主审计记录，并输出精简对话状态与展开明细", () => {
  assert.equal(toolAction("desktop_observe"), "观察应用窗口");
  assert.equal(toolAction("desktop_act"), "操作应用界面");
  assert.equal(toolAction("desktop_request_handoff"), "请求人工接管");
  assert.equal(toolAction("creaone_computer_use_trace"), "电脑操作");
  assert.deepEqual(COMPUTER_USE_VISION_TOGGLES.map(item => item.title), [
    "会话模型读取截图",
    "外部 Agent 接收截图",
    "视觉定位模型服务接收截图",
  ]);

  const steps = [
    {
      callId: "c1", toolName: "desktop_observe", args: {}, riskLevel: "L1", status: "done", ok: true, durationMs: 120,
      execution: { backend: "desktop", computerUse: { capability: "semantic" } },
    },
    {
      callId: "c2", toolName: "desktop_act", args: {}, riskLevel: "L1", status: "done", ok: true, durationMs: 240,
      execution: { backend: "desktop", computerUse: { capability: "semantic", actions: 3 } },
    },
    {
      callId: "c3", toolName: "desktop_screenshot", args: {}, riskLevel: "L1", status: "done", ok: true, durationMs: 180,
      execution: { backend: "desktop", computerUse: { capability: "visual", screenshots: 1 } },
    },
    // 同轮重复宿主 trace 必须被去重，不能双计工具次数。
    {
      callId: "creaone-computer-use:dup", toolName: "creaone_computer_use_trace", args: {}, riskLevel: "L1",
      status: "done", ok: true, durationMs: 10, summary: "desktop_act · 执行成功",
      mcp: { source: "computer_use", serverId: "creaone-computer-use", serverName: "CreaOne 电脑操作", toolName: "desktop_act" },
    },
  ];
  const doneSummary = summarizeComputerUseTurn(steps, { live: false });
  assert.equal(doneSummary.compactLabel, "已完成");
  assert.deepEqual(doneSummary.capabilityLabels, ["语义", "视觉"]);
  assert.equal(doneSummary.toolCount, 3);
  assert.equal(doneSummary.durationMs, 540);
  assert.equal(doneSummary.failureCount, 0);
  assert.equal(doneSummary.screenshotCount, 1);
  assert.equal(doneSummary.actionCount, 3);

  assert.equal(summarizeComputerUseTurn([
    { callId: "r1", toolName: "desktop_observe", args: {}, riskLevel: "L1", status: "running" },
  ], { live: true }).compactLabel, "正在读取窗口");
  assert.equal(summarizeComputerUseTurn([
    { callId: "r2", toolName: "desktop_act", args: {}, riskLevel: "L1", status: "running" },
  ], { live: true }).compactLabel, "正在操作应用");
  assert.equal(summarizeComputerUseTurn([], { live: true, missingPermission: true }).compactLabel, "等待权限");
  assert.equal(summarizeComputerUseTurn(steps, { live: true, waitingApproval: true }).compactLabel, "等待权限");
});

test("入口只有一张设置卡片：电脑操作不新增独立页签，卡片挂在「权限与偏好」且只调用设置路由", () => {
  const modal = read("../src/components/SettingsModal.tsx");
  const tabs = [...modal.matchAll(/\{ id: "([a-z]+)", label: "[^"]+", icon:/gu)];
  assert.deepEqual(tabs.map(tab => tab[1]), [
    "models", "harnesses", "preferences", "appearance", "shortcuts", "scenes",
    "memory", "plugins", "mcp", "orchestration", "about"
  ], "电脑操作仅挂在权限与偏好，外观与字体使用独立页签");
  assert.equal(modal.includes("computer-use"), false);

  const preferences = read("../src/components/settings/ModelsSecurityTab.tsx");
  assert.match(preferences, /<ComputerUseCard \/>/u);
  assert.ok(preferences.indexOf("<ComputerUseCard />") > preferences.indexOf('settingsTab === "preferences"'));
  assert.ok(preferences.indexOf("<ComputerUseCard />") < preferences.indexOf("后台摘要预生成"));

  const card = read("../src/components/settings/ComputerUseCard.tsx");
  const calls = [...card.matchAll(/apiClient\.(\w+)\(/gu)].map(match => match[1]).sort();
  assert.deepEqual([...new Set(calls)], ["acknowledgeComputerUseQuarantine", "clearComputerUseGrants", "getComputerUse",
    "getUtilityModelState", "patchComputerUse", "refreshComputerUsePermissions", "runComputerUseDiagnostics", "stopComputerUse",
    "testModelVision", "testUtilityModelVision"]);
  assert.equal(/desktop_(?:observe|act|read|screenshot)/u.test(card), false, "设置页不直接读取窗口或执行动作");
  assert.equal(card.includes("COMPUTER_USE_STAGE_OPTIONS"), false, "用户设置页不再暴露 M1/M2/M3 档位选择");
  assert.equal(card.includes("电脑操作开放能力"), false, "移除开放能力下拉框");
  assert.match(card, /COMPUTER_USE_VISION_TOGGLES/u, "复用带名称和用途说明的高级视觉开关行");
  assert.match(card, /formatVisionModelOption/u, "模型下拉框使用模型名在前格式");
  assert.match(card, /完成权限设置/u);
  assert.match(card, /前往系统设置/u);
  assert.match(card, /重新检测权限/u);
  assert.match(card, /重启 helper 并重新检测/u);
  assert.match(card, /高级视觉权限/u);
  assert.match(card, /高级诊断/u);
  assert.match(card, /仍须在对话中单独确认应用、窗口与范围/u);
  assert.match(card, /window\.addEventListener\("focus"/u);

  const activity = read("../src/components/chat/TurnActivity.tsx");
  assert.match(activity, /creaone_computer_use_trace/u);
  assert.match(activity, /isComputerUseHostTrace\) && tool\.summary\?\.endsWith\(" · 结果待确认"\)/u);
});

test("人工接管闭环：client、workbench 与 ChatStage 已接通 desktop_handoff 事件与交还操作", () => {
  const client = read("../src/api/client.ts");
  assert.match(client, /getDesktopState\(/u);
  assert.match(client, /resolveDesktopHandoff\(/u);
  assert.match(client, /bind\("desktop_handoff_required"/u);
  assert.match(client, /bind\("desktop_handoff_resolved"/u);
  assert.match(client, /bind\("desktop_state_updated"/u);

  const workbench = read("../src/stores/workbench.tsx");
  assert.match(workbench, /onDesktopHandoffRequired:/u);
  assert.match(workbench, /onDesktopHandoffResolved:/u);
  assert.match(workbench, /onDesktopStateUpdated:/u);
  assert.match(workbench, /apiClient\.resolveDesktopHandoff\(/u);

  const stage = read("../src/components/ChatStage.tsx");
  assert.match(stage, /desktopState\?\.handoffRequired/u);
  assert.match(stage, /resolveDesktopHandoff\("resume"\)/u);
  assert.match(stage, /resolveDesktopHandoff\("cancel"\)/u);

  const card = read("../src/components/settings/ComputerUseCard.tsx");
  assert.match(card, /支持图片输入/u);
  assert.match(card, /runComputerUseDiagnostics\(\);[\s\S]{0,120}await refresh\(\);/u);

  const summary = formatDesktopGrantSummary({
    windowBindingId: "b1", appName: "Notes", title: "测试文稿", appId: "com.example.notes",
    mode: "background", capabilities: ["read", "act"], grantedAt: "2026-12-26T10:00:00.000Z",
    expiresAt: "2026-12-26T10:30:00.000Z", grantScope: "session",
  });
  assert.equal(summary.target, "Notes · 测试文稿");
  assert.equal(summary.scope, "读取 / 常规操作");
  assert.match(summary.expiry, /当前会话有效/u);
  const taskSummary = formatDesktopGrantSummary({
    windowBindingId: "b2", appName: "Notes", title: "测试文稿", appId: "com.example.notes",
    mode: "background", capabilities: ["read", "act"], grantedAt: "2026-12-26T10:00:00.000Z",
    expiresAt: "2026-12-26T10:30:00.000Z", grantScope: "session",
    taskScope: { summary: "修改标题并保存", allowedActions: ["read", "form_edit", "save"] },
  });
  assert.equal(taskSummary.taskSummary, "修改标题并保存");
  assert.equal(taskSummary.scope, "读取 / 表单编辑 / 本地保存");
  assert.match(client, /revokeDesktopGrant\(/u);
  assert.match(workbench, /apiClient\.revokeDesktopGrant\(/u);
  assert.match(stage, /desktop-grant-bar/u);
  assert.match(stage, /撤销授权/u);
  assert.match(stage, /desktop-permission-banner/u);
  assert.match(stage, /继续当前任务/u);
  assert.match(stage, /openDesktopPermissionSettings/u);
});

test("独立权限行模型：区分检测中、失败、需重启与未检测，语义模式不强制屏幕录制与输入监控，Windows 不显示 macOS 专属向导", () => {
  const macRows = buildDesktopPermissionRows(base);
  assert.equal(macRows.length, 3);
  assert.equal(macRows[0].status, "granted");
  assert.equal(macRows[0].requirement, "required");
  assert.equal(macRows[1].status, "unknown");
  assert.equal(macRows[1].statusLabel, "未检测");
  assert.equal(macRows[1].requirement, "on_demand");
  assert.equal(macRows[2].status, "denied");
  assert.equal(macRows[2].requirement, "on_demand");
  assert.equal(macRows.every(row => row.canOpenSystemSettings), true);
  assert.equal(macRows[0].grantTargetHint, null, "已授权项不应再提示前往勾选");
  assert.match(macRows[2].grantTargetHint ?? "", /CreaOne/u);
  assert.deepEqual(computerUseMissingRequiredPermissions(base), [], "辅助功能已授权时语义模式不再要求其他权限");

  const checkingRows = buildDesktopPermissionRows(base, { checking: true });
  assert.equal(checkingRows.every(row => row.status === "checking" && row.statusLabel === "检测中…"), true);

  const failedRows = buildDesktopPermissionRows(base, { failed: true, error: "timeout" });
  assert.equal(failedRows.every(row => row.status === "failed" && row.statusLabel === "检测失败"), true);
  assert.equal(computerUseMissingRequiredPermissions(base, { failed: true }).length, 1, "检测失败必须视为尚未通过");

  const unknownAcc = { ...base, host: { ...host, permissions: { accessibility: null, screenRecording: null, inputObservation: null } } };
  assert.equal(computerUseMissingRequiredPermissions(unknownAcc).length, 1, "未检测态必须视为尚未确认通过");

  const visionOn = {
    ...base,
    config: { ...base.config, sessionImageProjection: true },
    host: { ...host, permissions: { accessibility: true, screenRecording: false, inputObservation: false } },
  };
  assert.deepEqual(computerUseMissingRequiredPermissions(visionOn).map(row => row.key), ["screenRecording"]);
  const appRestartRows = buildDesktopPermissionRows(visionOn, { restartTarget: "app" });
  assert.equal(appRestartRows[1].status, "needs_restart");
  assert.equal(appRestartRows[1].statusLabel, "需重启应用");

  const winRows = buildDesktopPermissionRows({ ...base, platform: "win32" });
  assert.equal(winRows.every(row => row.canOpenSystemSettings === false && row.grantTargetHint === null), true, "Windows 不显示 macOS 专属跳转");

  assert.match(macOsUpgradePermissionHint("darwin", { accessibility: false, screenRecording: null, inputObservation: null }), /覆盖升级/u);
  assert.equal(macOsUpgradePermissionHint("win32", { accessibility: false, screenRecording: false, inputObservation: false }), null);
  assert.match(formatVisionStatusText(base), /普通语义操作可直接正常使用/u);
});

test("紧凑桌面状态胶囊与等值比较：优先级清晰、状态未变不重渲染、浮层不占空间且无模糊滤镜", () => {
  const sampleBinding = {
    windowBindingId: "wb-1",
    appName: "Microsoft Edge",
    title: "非常长的财务季度汇总动态报表窗口标题用于验证省略显示效果",
    appId: "msedge.exe",
    mode: "background",
    capabilities: ["read", "act"],
    grantedAt: "2026-12-28T02:00:00.000Z",
    expiresAt: "2026-12-28T02:30:00.000Z",
    grantScope: "session",
    taskScope: { summary: "核对表格", allowedActions: ["read", "navigate"] },
  };
  const stateA = {
    sessionId: "s-1",
    supported: true,
    enabled: true,
    stage: "m3",
    binding: sampleBinding,
    leaseBusy: false,
    handoffRequired: false,
    handoffReason: null,
    actionPhase: "idle",
    blockingReason: null,
    missingPermission: null,
    driverGeneration: 1,
    error: null,
    platform: "win32",
    permissions: { accessibility: true, screenRecording: false, inputObservation: false },
  };
  const stateB = {
    ...stateA,
    binding: { ...sampleBinding, capabilities: ["read", "act"], taskScope: { summary: "核对表格", allowedActions: ["read", "navigate"] } },
    permissions: { ...stateA.permissions },
  };
  assert.equal(isSameDesktopPublicState(stateA, stateB), true);
  assert.equal(isSameDesktopPublicState(stateA, { ...stateB, actionPhase: "dispatching" }), false);
  assert.equal(isSameDesktopPublicState(stateA, { ...stateB, binding: { ...sampleBinding, title: "另一个标题" } }), false);
  assert.equal(isSameDesktopPublicState(stateA, { ...stateB, permissions: { ...stateA.permissions, accessibility: false } }), false);

  const hidden = buildDesktopStatusPillModel({
    desktopState: { ...stateA, binding: null },
    missingDesktopPermission: null,
    readyPermissionKey: null,
    loadingSessionData: false,
  });
  assert.equal(hidden.visible, false);

  const active = buildDesktopStatusPillModel({
    desktopState: stateA,
    missingDesktopPermission: null,
    readyPermissionKey: null,
    loadingSessionData: false,
  });
  assert.equal(active.visible, true);
  assert.equal(active.tone, "active");
  assert.equal(active.badge, "已授权");
  assert.equal(active.running, false);

  const running = buildDesktopStatusPillModel({
    desktopState: { ...stateA, actionPhase: "reading" },
    missingDesktopPermission: null,
    readyPermissionKey: null,
    loadingSessionData: false,
  });
  assert.equal(running.tone, "running");
  assert.equal(running.badge, "读取中");
  assert.equal(running.running, true);

  const missingPerm = buildDesktopStatusPillModel({
    desktopState: stateA,
    missingDesktopPermission: "accessibility",
    readyPermissionKey: null,
    loadingSessionData: false,
  });
  assert.equal(missingPerm.tone, "warn");
  assert.equal(missingPerm.badge, "待授权");

  const handoff = buildDesktopStatusPillModel({
    desktopState: { ...stateA, handoffRequired: true },
    missingDesktopPermission: "accessibility",
    readyPermissionKey: "accessibility",
    loadingSessionData: false,
  });
  assert.equal(handoff.tone, "warn");
  assert.equal(handoff.badge, "需接管");

  const stage = read("../src/components/ChatStage.tsx");
  const css = read("../src/styles/app.css");
  const slimCss = read("../src/styles/workbench-slim.css");
  const historyCss = read("../src/styles/history.css");
  assert.match(stage, /className="telemetry-right"[\s\S]*desktop-grant-bar/u);
  assert.match(stage, /createPortal\([\s\S]*desktop-status-popover/u);
  assert.match(css, /\.desktop-grant-bar\s*\{[^}]*height:\s*28px;[^}]*max-width:\s*min\(240px,\s*100%\);/u);
  assert.match(css, /\.desktop-grant-target\s*\{[^}]*text-overflow:\s*ellipsis;/u);
  assert.match(css, /\.composer-tools-row\s*\{[^}]*height:\s*30px;/u);
  assert.match(slimCss, /\.composer-tools-row\s*\{[^}]*flex-wrap:\s*nowrap;[^}]*height:\s*30px;/u);
  assert.doesNotMatch(slimCss, /\.composer-tools-row\s*\{[^}]*flex-wrap:\s*wrap;/u);
  const popoverCss = css.slice(css.indexOf(".desktop-status-popover {"), css.indexOf("}", css.indexOf(".desktop-status-popover {")) + 1);
  assert.match(popoverCss, /position:\s*fixed;/u);
  assert.doesNotMatch(popoverCss, /backdrop-filter/u);
  const jumpsCss = historyCss.slice(historyCss.indexOf(".history-jumps {"), historyCss.indexOf("}", historyCss.indexOf(".history-jumps {")) + 1);
  assert.match(jumpsCss, /position:\s*absolute;/u);
  assert.doesNotMatch(historyCss.slice(historyCss.indexOf(".history-jumps button {")), /backdrop-filter/u);

  // 新增：待审批优先级、目标类型与确认策略透出、窄窗口保留徽标与视口缩放监听
  const waiting = buildDesktopStatusPillModel({
    desktopState: { ...stateA, actionPhase: "dispatching" },
    missingDesktopPermission: null,
    readyPermissionKey: null,
    loadingSessionData: false,
    waitingApproval: true,
  });
  assert.equal(waiting.visible, true);
  assert.equal(waiting.tone, "warn");
  assert.equal(waiting.badge, "待审批");
  assert.equal(waiting.running, false);

  const browserGrant = formatDesktopGrantSummary({
    ...sampleBinding,
    targetKind: "desktop_browser",
    actionGrant: "window_once",
  });
  assert.equal(browserGrant.targetKindLabel, "本机浏览器");
  assert.equal(browserGrant.grantPolicyLabel, "任务范围一次确认");
  assert.equal(
    isSameDesktopPublicState(
      { ...stateA, binding: { ...sampleBinding, actionGrant: "strict" } },
      { ...stateA, binding: { ...sampleBinding, actionGrant: "window_once" } },
    ),
    false,
  );
  assert.match(stage, /visualViewport\?\.addEventListener\("resize"/u);
  assert.match(stage, /ResizeObserver/u);
  assert.doesNotMatch(css.slice(css.indexOf(".desktop-grant-bar { max-width: min(210px")), /\.desktop-grant-badge\s*\{\s*display:\s*none;/u);
});
