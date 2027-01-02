import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  SETTINGS_SAVE_MODE,
  buildCommandPaletteEntries,
  filterCommandPaletteEntries,
  resolveSettingsSaveMode,
} from "../src/utils/commandPalette.ts";
import { buildSlidingContainerProps, computeSlidingIndicatorMetrics } from "../src/utils/slidingIndicator.ts";
import { SETTINGS_SEARCH_ITEMS } from "../src/utils/settingsSearch.ts";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");

test("共享滑动指示器几何计算：无效或零宽返回 null，正常返回取整坐标", () => {
  assert.equal(computeSlidingIndicatorMetrics(0, 0, false), null);
  assert.equal(computeSlidingIndicatorMetrics(12, -4, true), null);
  assert.equal(computeSlidingIndicatorMetrics(Number.NaN, 48, false), null);
  assert.deepEqual(computeSlidingIndicatorMetrics(12.4, 88.6, false), {
    left: 12,
    width: 89,
    ready: false,
  });
  assert.deepEqual(computeSlidingIndicatorMetrics(96.2, 64.1, true), {
    left: 96,
    width: 64,
    ready: true,
  });
  assert.deepEqual(
    buildSlidingContainerProps({ left: 24, width: 72, ready: true, visible: true }),
    {
      "data-indicator-ready": "true",
      "data-indicator-visible": "true",
      style: {
        "--indicator-x": "24px",
        "--indicator-w": "72px",
      },
    },
  );
});

test("全局命令中枢：汇总视图/操作/会话/设置直达，待审批会话排在前面", () => {
  const entries = buildCommandPaletteEntries({
    osStyle: "mac",
    theme: "light",
    rightCollapsed: true,
    pendingSessionIds: new Set(["s-pending"]),
    sessions: [
      { id: "s-normal", title: "普通文档会话", updatedAt: "2027-01-02T10:00:00Z" },
      { id: "s-pending", title: "高风险审批会话", updatedAt: "2027-01-02T08:00:00Z" },
      { id: "s-bot", title: "助手话题", assistantTopicKind: "personal", updatedAt: "2027-01-02T12:00:00Z" },
    ],
  });

  const sessionEntries = entries.filter((item) => item.group === "会话");
  assert.equal(sessionEntries.length, 2, "助手话题不应混入工作区会话列表");
  assert.equal(sessionEntries[0].targetId, "s-pending");
  assert.equal(sessionEntries[0].subtitle, "待审批");

  const settingEntries = entries.filter((item) => item.group === "设置直达");
  assert.equal(settingEntries.length, SETTINGS_SEARCH_ITEMS.length);

  // 空查询只展示快捷操作、视图与前 5 条最近会话
  const defaultList = filterCommandPaletteEntries(entries, "");
  assert.ok(defaultList.some((item) => item.targetId === "new-session"));
  assert.ok(defaultList.some((item) => item.targetId === "tasks"));
  assert.ok(defaultList.every((item) => item.group !== "设置直达"));

  // 非空多词查询支持设置项直达
  const fontHits = filterCommandPaletteEntries(entries, "字号 界面");
  assert.ok(fontHits.length >= 1);
  assert.equal(fontHits[0].targetId, "ui-font-size");
});

test("设置生效模式覆盖全部 11 个设置分类且区分实时生效与显式保存", () => {
  const allTabs = [
    "models", "harnesses", "preferences", "appearance", "shortcuts",
    "scenes", "memory", "plugins", "mcp", "orchestration", "about",
  ];
  assert.equal(Object.keys(SETTINGS_SAVE_MODE).length, allTabs.length);
  for (const tab of allTabs) {
    const meta = resolveSettingsSaveMode(tab);
    assert.ok(meta.mode === "instant" || meta.mode === "explicit");
    assert.ok(meta.label.length > 0);
  }
  assert.equal(resolveSettingsSaveMode("appearance").mode, "instant");
  assert.equal(resolveSettingsSaveMode("models").mode, "explicit");
});

test("v3 组件与样式守卫：原生模态、IME 保护、减弱动效与原快捷键保留", () => {
  const cmdk = read("../src/components/CommandPalette.tsx");
  assert.match(cmdk, /<dialog\b/);
  assert.match(cmdk, /showModal\(\)/);
  assert.match(cmdk, /isComposing/);
  assert.match(cmdk, /creaone:locate-setting/);

  const app = read("../src/App.tsx");
  assert.match(app, /shortcutMatchesEvent\(appShortcuts\.searchSessions/);
  assert.match(app, /CommandOrControl\+Shift\+P/);
  assert.match(app, /<CommandPalette\b/);

  const titlebar = read("../src/components/TitleBar.tsx");
  assert.match(titlebar, /titlebar-cmdk/);
  assert.match(titlebar, /aria-label="命令中枢"/);

  const settingsModal = read("../src/components/SettingsModal.tsx");
  assert.match(settingsModal, /creaone:locate-setting/);
  assert.match(settingsModal, /settings-save-mode-badge/);

  const v3Css = read("../src/styles/workbench-v3.css");
  assert.match(v3Css, /prefers-reduced-motion: reduce/);
  assert.match(v3Css, /html\[data-reduced-motion="on"\]/);

  const motionCss = read("../src/styles/motion.css");
  assert.match(motionCss, /crea-shake-x/);
  assert.match(motionCss, /crea-shimmer/);
  assert.match(motionCss, /crea-sliding-tabs::before/);
});

test("阶段 B/C 接入守卫：推理滑动条、侧栏筛选角标、任务阻塞行动带、助手角标与 DAG 微交互", () => {
  const modelPopover = read("../src/components/ComposerModelPopover.tsx");
  assert.match(modelPopover, /useSlidingIndicator/);
  assert.match(modelPopover, /model-popover-reasoning-pills crea-sliding-tabs/);
  assert.match(modelPopover, /预览中 · 未应用/);

  const sidebar = read("../src/components/Sidebar.tsx");
  assert.match(sidebar, /useSlidingIndicator/);
  assert.match(sidebar, /session-filter-row crea-sliding-tabs/);
  assert.match(sidebar, /sidebar-filter-badge/);

  const taskCenter = read("../src/components/TaskCenter.tsx");
  assert.match(taskCenter, /task-blocking-banner/);
  assert.match(taskCenter, /前往处理 →/);

  const assistant = read("../src/components/PersonalAssistantPage.tsx");
  assert.match(assistant, /pa-tab-badge/);

  const v3Css = read("../src/styles/workbench-v3.css");
  assert.match(v3Css, /\.composer-box:focus-within/);
  assert.match(v3Css, /\.dag-node\.is-error/);
  assert.match(v3Css, /\.task-blocking-banner/);
  assert.match(v3Css, /\.sidebar-filter-badge/);
  assert.match(v3Css, /\.pa-tab-badge/);
});

test("收官系列守卫：全站滑动底板统一与搜索空态可点击建议芯片", () => {
  const studio = read("../src/components/studio/OrchestratorStudio.tsx");
  assert.match(studio, /useSlidingIndicator/);
  assert.match(studio, /studio-mode-switcher crea-sliding-tabs/);

  const conflict = read("../src/components/FileConflictCompare.tsx");
  assert.match(conflict, /useSlidingIndicator/);
  assert.match(conflict, /conflict-view-switch crea-sliding-tabs/);

  const taskCenter = read("../src/components/TaskCenter.tsx");
  assert.match(taskCenter, /task-history-ranges crea-sliding-tabs/);

  const settingsModal = read("../src/components/SettingsModal.tsx");
  assert.match(settingsModal, /search-suggest-chip/);

  const cmdk = read("../src/components/CommandPalette.tsx");
  assert.match(cmdk, /search-suggest-chip/);

  const v3Css = read("../src/styles/workbench-v3.css");
  assert.match(v3Css, /\.crea-sliding-tabs::before/);
  assert.doesNotMatch(v3Css, /\.crea-sliding-indicator/);
  assert.match(v3Css, /\.studio-mode-switcher\.crea-sliding-tabs/);
  assert.match(v3Css, /\.conflict-view-switch\.crea-sliding-tabs/);
  assert.match(v3Css, /\.task-history-ranges\.crea-sliding-tabs/);
  assert.match(v3Css, /\.search-suggest-chip/);
});

test("工作台 V3 实机修复守卫：命令搜索焦点克制、Bot 页签单一滑动底板", () => {
  const v3Css = read("../src/styles/workbench-v3.css");
  const slimCss = read("../src/styles/workbench-slim.css");
  const projectCss = read("../src/styles/project-control.css");
  const indicatorHook = read("../src/hooks/useSlidingIndicator.ts");
  const assistant = read("../src/components/PersonalAssistantPage.tsx");

  const globalFocusRule = ':where(button, input, textarea, select, summary):focus-visible,';
  const globalFocusAt = slimCss.lastIndexOf(globalFocusRule);
  assert.ok(globalFocusAt > 0, "不得删除全局焦点规则");
  assert.ok(
    slimCss.indexOf(".cmdk-search-input:focus-visible", globalFocusAt) > globalFocusAt,
    "命令搜索局部覆盖必须位于全局 focus-visible 规则之后",
  );
  assert.match(v3Css, /\.cmdk-search-input\s*\{[\s\S]*?caret-color:\s*var\(--text-primary\)/u);
  assert.match(v3Css, /\.cmdk-search-input:focus,\s*\n\.cmdk-search-input:focus-visible\s*\{[\s\S]*?outline:\s*none/u);
  assert.match(
    v3Css,
    /\.cmdk-item:hover,\s*\n\.cmdk-item\.is-selected\s*\{[\s\S]*?background:\s*var\(--bg-hover\)[\s\S]*?color:\s*var\(--text-primary\)/u,
  );
  assert.match(v3Css, /@media \(forced-colors: active\)[\s\S]*?\.cmdk-search-input:focus-visible/u);
  assert.match(v3Css, /@media \(forced-colors: active\)[\s\S]*?\.cmdk-item\.is-selected/u);

  const paBase = v3Css.match(/\.pa-tabs\.crea-sliding-tabs > \.pa-tab\s*\{([^}]*)\}/u)?.[1] ?? "";
  const paSelected = v3Css.match(
    /\.pa-tabs\.crea-sliding-tabs > \.pa-tab\[aria-selected="true"\]\s*\{([^}]*)\}/u,
  )?.[1] ?? "";
  assert.match(paBase, /font-weight:\s*500/u);
  assert.match(paBase, /box-shadow:\s*none/u);
  assert.match(paSelected, /font-weight:\s*500/u);
  assert.match(paSelected, /border(?:-color)?:\s*transparent|border(?:-color)?:\s*0/u);
  assert.match(paSelected, /box-shadow:\s*none/u);
  assert.doesNotMatch(paSelected, /accent-soft|inset 0 -2px/u);

  const noPreferenceMotion = slimCss.match(
    /@media \(prefers-reduced-motion: no-preference\)\s*\{([\s\S]*?)\n\}/u,
  )?.[1] ?? "";
  assert.doesNotMatch(noPreferenceMotion, /\.pa-tab/u);
  assert.match(
    slimCss,
    /\.pa-tabs\.crea-sliding-tabs > \.pa-tab:active:enabled\s*\{[\s\S]*?scale:\s*none/u,
  );
  assert.match(
    slimCss,
    /\.pa-tabs\.crea-sliding-tabs > \.pa-tab\s*\{[\s\S]*?transition:\s*background-color[\s\S]*?\}/u,
  );
  assert.match(projectCss, /\.pa-page-scroll\s*\{[\s\S]*?scrollbar-gutter:\s*stable/u);
  assert.match(
    projectCss,
    /\.pa-tab:focus-visible\s*\{[\s\S]*?outline:\s*2px solid var\(--text-primary\)[\s\S]*?outline-offset:\s*-2px[\s\S]*?box-shadow:\s*none/u,
  );

  assert.match(indicatorHook, /observer\?\.observe\(container\)/u);
  assert.match(indicatorHook, /for \(const child of container\.children\)/u);
  assert.match(indicatorHook, /observer\?\.observe\(child\)/u);
  const assistantHook = assistant.slice(
    assistant.indexOf("const paIndicator = useSlidingIndicator("),
    assistant.indexOf("const [settingsOpen", assistant.indexOf("const paIndicator = useSlidingIndicator(")),
  );
  assert.match(assistantHook, /pendingDraftCount/u);
  assert.match(
    assistant,
    /if \(setAssistantActiveTab\) setAssistantActiveTab\(next\);\s*\n\s*else setLocalTab\(next\);/u,
  );
});
